// A4: retrieval quality of the keyword ranker MCP uses when the assistant runtime is off (approvedSearch.js), on the
// 54 knowledge gold questions. Fully offline and deterministic (no embeddings, no LLM), so the numbers are real.
// Usage (repo root): node bench/assistant/lexical-recall.mjs [--k 3]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadPackagedCorpus } from '../../backend/src/assistant/knowledge/corpus.js';
import { createLexicalSearch } from '../../backend/src/assistant/knowledge/approvedSearch.js';

const { values: args } = parseArgs({ options: { k: { type: 'string', default: '3' } } });
const k = Number(args.k);
const gold = JSON.parse(readFileSync('backend/src/assistant/knowledge/evaluation.json', 'utf8')).cases;
const search = createLexicalSearch(await loadPackagedCorpus());
const rows = gold.map(c => {
  const results = search(c.question, { limit: k });
  const articles = results.map(r => r.articleId);
  const first = articles.findIndex(a => c.expectedArticleIds.includes(a));
  const sections = new Set(results.map(r => `${r.articleId}:${r.sectionId}`));
  return { id: c.id, hit: first >= 0, rr: first >= 0 ? 1 / (first + 1) : 0,
    sectionCoverage: c.requiredSectionIds?.length ? c.requiredSectionIds.filter(s => sections.has(s)).length / c.requiredSectionIds.length : null, articles };
});
const mean = xs => xs.reduce((s, x) => s + x, 0) / xs.length;
const cov = rows.filter(r => r.sectionCoverage !== null);
const summary = { k, questions: rows.length, hitRateAtK: mean(rows.map(r => r.hit ? 1 : 0)), mrr: mean(rows.map(r => r.rr)), sectionCoverage: cov.length ? mean(cov.map(r => r.sectionCoverage)) : null,
  misses: rows.filter(r => !r.hit).map(r => `${r.id} → ${r.articles.join(', ') || '(none)'}`) };
console.log(JSON.stringify(summary, null, 2));
const out = join('D:/bench/assistant-eval', `${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-lexical-recall`);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'summary.json'), JSON.stringify({ ...summary, rows }, null, 2));
console.log(`output: ${out}`);
