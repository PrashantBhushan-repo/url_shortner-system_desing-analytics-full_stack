/**
 * approvedSearch.js: one documentation search for every assistant surface (docs/assistant/IMPROVEMENT_PLAN.md, A4).
 *
 * Before: the website assistant answered from the approved, source-pinned corpus (knowledge/content, pgvector), while
 * the MCP server searched its own hand-written registry (mcp/knowledge/docsRegistry.js) with its own keyword engine.
 * Two sources of truth drift apart, and the MCP one was never reviewed against the code.
 *
 * Now both read the same approved corpus:
 *   - semantic: the assistant's hybrid retriever (pgvector + lexical, RRF) when the generation runtime is running;
 *     one budget-accounted embedding call, shared with the Redis query-embedding cache (B4);
 *   - lexical:  an in-process keyword ranker over the same approved sections when it is not (no provider call).
 * Results carry the article/section ids and the help-page route, so clients can cite them.
 */
const STOP = new Set(('a an the is are was were be been do does did can could will would should may might must i me my we our you your it its this that ' +
  'these those there here what which who whom whose when where why how to of in on for with by from at as and or not no yes if then than so ' +
  'about into over under up down out please tell show give get want need know use using').split(' '));

export const terms = text => String(text ?? '').toLowerCase().normalize('NFKC').match(/[a-z0-9]+/g)?.filter(t => t.length > 1 && !STOP.has(t)) ?? [];

/** Small BM25-style ranker over corpus sections (title ×3, heading ×2, body ×1), at most 2 sections per article. */
export function createLexicalSearch(corpus) {
  const docs = corpus.chunks.filter(chunk => chunk.audience === 'public').map(chunk => {
    const bag = new Map();
    const add = (text, weight) => { for (const t of terms(text)) bag.set(t, (bag.get(t) ?? 0) + weight); };
    add(chunk.title, 3); add(chunk.heading.replace(/-/g, ' '), 2); add(chunk.text, 1);
    return { chunk, bag, length: [...bag.values()].reduce((s, v) => s + v, 0) };
  });
  const avgLength = docs.reduce((s, d) => s + d.length, 0) / Math.max(1, docs.length);
  const df = new Map();
  for (const d of docs) for (const t of d.bag.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = t => Math.log(1 + (docs.length - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));

  return function search(query, { limit = 3 } = {}) {
    const q = [...new Set(terms(query))];
    if (!q.length) return [];
    const scored = [];
    for (const d of docs) {
      let score = 0;
      for (const t of q) {
        const tf = d.bag.get(t);
        if (tf) score += idf(t) * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * d.length / avgLength));
      }
      if (score > 0) scored.push({ d, score });
    }
    scored.sort((a, b) => b.score - a.score || a.d.chunk.id.localeCompare(b.d.chunk.id));
    const perArticle = new Map(), out = [];
    for (const { d, score } of scored) {
      const n = perArticle.get(d.chunk.articleId) ?? 0;
      if (n >= 2) continue;
      perArticle.set(d.chunk.articleId, n + 1);
      out.push(sectionResult(d.chunk, { method: 'lexical', score: Number(score.toFixed(4)) }));
      if (out.length >= limit) break;
    }
    return out;
  };
}

export function sectionResult(chunk, scores) {
  return { id: chunk.id, articleId: chunk.articleId, sectionId: chunk.heading, title: chunk.title, text: chunk.text,
    href: chunk.citation?.routes?.[0] ?? null, version: chunk.version ?? null, ...scores };
}

/**
 * @param {object} opts
 * @param {object} opts.corpus                   approved corpus (loadPackagedCorpus)
 * @param {() => Promise<null|{retrieve:Function, scope:Function}>} [opts.getSemantic]  hybrid retriever when available
 */
export function createApprovedSearch({ corpus, getSemantic = async () => null }) {
  const lexical = createLexicalSearch(corpus);
  const byId = new Map(corpus.chunks.map(chunk => [chunk.id, chunk]));
  return async function searchApprovedKnowledge(query, { limit = 3, actor = null, requestId = null, signal } = {}) {
    if (typeof query !== 'string' || query.trim().length < 2 || query.length > 2000) return { method: 'none', results: [] };
    let semantic = null;
    try { semantic = await getSemantic(); } catch { semantic = null; }
    if (semantic && actor && requestId) {
      try {
        const actorHash = semantic.scope(actor, null);
        const result = await semantic.retrieve(query, { signal, requestId, actorHash });
        if (result.status === 'evidence') {
          const results = result.sections.map(s => byId.get(s.id)).filter(Boolean).slice(0, limit)
            .map(chunk => sectionResult(chunk, { method: 'hybrid' }));
          if (results.length) return { method: 'hybrid', release: result.releaseId, results };
        }
        if (result.status === 'insufficient_evidence') return { method: 'hybrid', release: result.releaseId, results: [] };
      } catch { /* provider/budget/DB problem: fall back to the lexical ranker over the same corpus */ }
    }
    return { method: 'lexical', results: lexical(query, { limit }) };
  };
}
