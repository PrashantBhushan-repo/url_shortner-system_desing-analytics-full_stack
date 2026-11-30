/**
 * candidates.js: closes the feedback loop (docs/assistant/IMPROVEMENT_PLAN.md, A8 + B10).
 *
 *   thumbs-down / failed evaluation ──► candidate list (redacted, grouped, diagnosed) ──► HUMAN review
 *        ──► approved cases merged into knowledge/evaluation.json ──► router gate + eval runs test them forever
 *
 * Privacy:
 *   - only answers in threads that still exist (the user's 30-day retention is respected; nothing is read after expiry)
 *   - questions carrying a credential or e-mail are skipped entirely; everything else passes the output redactor
 *   - free-text comments are not exported (reasons are); no user, thread or message ids leave the database
 *   - nothing is ever added to the gold set automatically: merge only takes cases a reviewer marked approved
 */
import { createHash } from 'node:crypto';
import { containsPrivateInput } from '../routing/privateInput.js';
import { redactOutput } from '../generation/outputFilter.js';
import { routeAssistantQuery } from '../routing/queryRouter.js';
import { createLexicalSearch } from '../knowledge/approvedSearch.js';
import { normalizeQuestion } from '../generation/answerCache.js';

/** SQL for a pg-style client: rated-down or evaluation-failed answers with the question that preceded them. */
export const CANDIDATE_SQL = `
  SELECT q.content AS question, m.meta, f.rating, f.reason, e.status AS eval_status, e.tags AS eval_tags
  FROM "AssistantMessage" m
  JOIN "AssistantThread" t ON t.id = m.thread_id AND t.expires_at > now()
  LEFT JOIN "AssistantFeedback" f ON f.message_id = m.id
  LEFT JOIN "AssistantEvaluation" e ON e.message_id = m.id
  JOIN LATERAL (SELECT u.content FROM "AssistantMessage" u WHERE u.thread_id = m.thread_id AND u.role = 'user' AND u.id < m.id
                ORDER BY u.id DESC LIMIT 1) q ON true
  WHERE m.role = 'assistant' AND m.created_at > now() - make_interval(days => $1::int)
    AND (f.rating = 'down' OR e.status = 'FAIL' OR 'knowledge_gap' = ANY(coalesce(e.tags, '{}')))
  ORDER BY m.id DESC LIMIT $2::int`;

const diagnose = (route, code) => {
  if (route.category !== 'KNOWLEDGE' || route.intent === 'outside_scope' || route.confidence === 'low') return 'misroute?';
  if (code === 'INSUFFICIENT_EVIDENCE' || code === 'KNOWLEDGE_NOT_READY') return 'knowledge_gap?';
  if (code === 'GROUNDED_ANSWER') return 'wrong_or_weak_answer?';
  return 'review';
};

/**
 * Pure: rows → candidate cases (grouped by normalised question).
 * @param {{question:string, meta:object, rating?:string, reason?:string, eval_status?:string, eval_tags?:string[]}[]} rows
 */
export function buildGoldCandidates(rows, { corpus }) {
  const search = createLexicalSearch(corpus);
  // Saved answer meta keeps source title/href (threadStore.messageMeta), not the article id.
  const articleByTitle = new Map(corpus.articles.map(a => [a.title, a.id]));
  const groups = new Map();
  let skippedPrivate = 0;
  for (const row of rows) {
    if (typeof row.question !== 'string' || !row.question.trim()) continue;
    if (containsPrivateInput(row.question)) { skippedPrivate++; continue; }
    const question = redactOutput(row.question.trim().slice(0, 500)).text;
    const key = normalizeQuestion(question);
    const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
    const g = groups.get(key) ?? { question, downVotes: 0, evaluationFails: 0, reasons: {}, answerCodes: {}, citedArticles: new Set() };
    if (row.rating === 'down') { g.downVotes++; if (row.reason) g.reasons[row.reason] = (g.reasons[row.reason] ?? 0) + 1; }
    if (row.eval_status === 'FAIL' || (row.eval_tags ?? []).includes('knowledge_gap')) g.evaluationFails++;
    if (meta.code) g.answerCodes[meta.code] = (g.answerCodes[meta.code] ?? 0) + 1;
    for (const s of Array.isArray(meta.sources) ? meta.sources : []) {
      const id = s?.articleId ?? articleByTitle.get(s?.title);
      if (id) g.citedArticles.add(id);
    }
    groups.set(key, g);
  }
  const candidates = [...groups.entries()].map(([key, g]) => {
    const route = routeAssistantQuery({ message: g.question, context: {} }, { allowedOrigins: [] });
    const topCode = Object.entries(g.answerCodes).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const suggested = search(g.question, { limit: 3 }).map(r => r.articleId);
    return {
      id: `fb-${createHash('sha256').update(key).digest('hex').slice(0, 10)}`,
      question: g.question,
      signal: { downVotes: g.downVotes, evaluationFails: g.evaluationFails, reasons: g.reasons, answerCodes: g.answerCodes, citedArticles: [...g.citedArticles] },
      routeNow: { category: route.category, intent: route.intent, tool: route.tool, plannerNeeded: route.intent === 'outside_scope' || route.confidence === 'low' },
      diagnosis: diagnose(route, topCode),
      suggestedArticleIds: [...new Set(suggested)],
      // Reviewer fills these and sets approved: true. Nothing is merged otherwise.
      approved: false, expectedArticleIds: [], requiredSectionIds: [], reviewFocus: '',
    };
  }).sort((a, b) => (b.signal.downVotes + b.signal.evaluationFails) - (a.signal.downVotes + a.signal.evaluationFails) || a.id.localeCompare(b.id));
  return { generatedFrom: rows.length, skippedPrivate, candidates };
}

/**
 * Pure: merge reviewer-approved candidates into the gold file. Validates everything; returns the new gold object and
 * a report. Throws nothing for bad candidates: they are listed in `rejected` with the reason.
 */
export function mergeApprovedCandidates(gold, candidateFile, { corpus }) {
  const articles = new Set(corpus.articles.map(a => a.id));
  const sections = new Set(corpus.chunks.map(c => c.id));
  const existing = new Set(gold.cases.map(c => normalizeQuestion(c.question)));
  const ids = new Set(gold.cases.map(c => c.id));
  const added = [], rejected = [];
  for (const c of candidateFile.candidates ?? []) {
    if (c.approved !== true) continue;
    const why = [];
    if (typeof c.question !== 'string' || c.question.trim().length <= 15) why.push('question missing or too short (gold set requires more than 15 characters)');
    else if (containsPrivateInput(c.question)) why.push('question carries a credential or e-mail');
    if (!Array.isArray(c.expectedArticleIds) || !c.expectedArticleIds.length) why.push('expectedArticleIds empty');
    else for (const a of c.expectedArticleIds) if (!articles.has(a)) why.push(`unknown article ${a}`);
    for (const s of c.requiredSectionIds ?? []) if (!sections.has(s)) why.push(`unknown section ${s}`);
    if (existing.has(normalizeQuestion(c.question ?? ''))) why.push('duplicate question');
    if (ids.has(c.id)) why.push('duplicate id');
    if (why.length) { rejected.push({ id: c.id, why }); continue; }
    const kase = { id: c.id, question: c.question.trim(), expectedArticleIds: c.expectedArticleIds, requiredSectionIds: c.requiredSectionIds ?? [],
      reviewFocus: c.reviewFocus || 'Added from user feedback (B10).', origin: 'feedback' };
    added.push(kase); ids.add(c.id); existing.add(normalizeQuestion(c.question));
  }
  return { gold: { ...gold, cases: [...gold.cases, ...added] }, added, rejected };
}
