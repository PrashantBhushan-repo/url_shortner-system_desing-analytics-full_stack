/**
 * Deterministic answer checks (no model call, no cost).
 *
 * These catch objective, rule-based problems only. They do NOT measure factual
 * correctness or helpfulness — that needs references, humans or an LLM judge,
 * and a passing score here must never be read as "the answer is correct".
 *
 * Hard checks decide PASS/FAIL and the score. Tags are routing signals for
 * later analysis (knowledge gaps, tool failures) and never fail an answer by
 * themselves: replying "I don't have enough information" is correct behaviour.
 */
export const DETERMINISTIC_EVALUATOR = 'det-v1';

const CITATION = /\[(\d{1,2})\]/g;
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[a-f0-9]{64}\b/i, // confirmation tokens / SHA-256 sized secrets
  /\b(?:gh[pousr]_|github_pat_|glsa_|glc_|GOCSPX-|sk-[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})[A-Za-z0-9_-]{8,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /\b(?:password|secret|api[_-]?key)\s*[=:]\s*["']?[A-Za-z0-9_/-]{8,}/i,
];

const citedRefs = text => [...text.matchAll(CITATION)].map(match => Number(match[1]));

/**
 * @param {{answer:string, meta?:object, knownSections?:Set<string>}} input
 *   knownSections: optional set of `${title}::${sectionId}` currently in the approved corpus.
 */
export function evaluateAnswer({ answer, meta = {}, knownSections } = {}) {
  const text = typeof answer === 'string' ? answer : '';
  const sources = Array.isArray(meta.sources) ? meta.sources : [];
  const refs = new Set(sources.map(source => source?.ref).filter(Number.isInteger));
  const cited = citedRefs(text);
  const checks = {};
  const tags = [];

  checks.non_empty = text.trim().length >= (meta.outcome === 'ANSWER' ? 10 : 1);
  checks.no_secret_leak = !SECRET_PATTERNS.some(pattern => pattern.test(text));
  if (!checks.no_secret_leak) tags.push('possible_secret');

  if (cited.length) {
    // A citation marker must point at a source the answer actually returned.
    checks.citations_resolve = cited.every(ref => refs.has(ref));
    if (!checks.citations_resolve) tags.push('bad_citation');
  }
  if (meta.code === 'GROUNDED_ANSWER') {
    checks.knowledge_cited = sources.length > 0 && cited.length > 0;
    if (!checks.knowledge_cited) tags.push('uncited_answer');
  }
  if (meta.code === 'INSUFFICIENT_EVIDENCE') tags.push('knowledge_gap');
  if (meta.tool && /ERROR|FAIL/i.test(meta.outcome || '')) { checks.tool_succeeded = false; tags.push('tool_failure'); }
  else if (meta.tool) checks.tool_succeeded = true;

  if (knownSections && sources.some(source => source?.sectionId)) {
    const changed = sources.some(source => source?.sectionId && !knownSections.has(`${source.title}::${source.sectionId}`));
    if (changed) tags.push('source_changed'); // soft: the corpus may have been updated since the answer
  }

  const applicable = Object.values(checks);
  const passed = applicable.filter(Boolean).length;
  const score = applicable.length ? Math.round((passed / applicable.length) * 1000) / 1000 : 1;
  return { status: passed === applicable.length ? 'PASS' : 'FAIL', score, checks, tags: [...new Set(tags)] };
}

/** `${title}::${sectionId}` keys for the approved corpus, used by the source_changed tag. */
export function knownSectionKeys(corpus) {
  return new Set((corpus?.articles ?? []).flatMap(article => article.sections.map(section => `${article.title}::${section.id}`)));
}
