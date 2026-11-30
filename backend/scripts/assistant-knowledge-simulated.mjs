// Loads the approved help articles into the BENCHMARK database with simulated embeddings, so assistant load tests can
// run the full retrieval path without calling Gemini (docs/assistant/IMPROVEMENT_PLAN.md, B2).
// - Refuses any database other than pburls_bench.
// - Uses loadApprovedCorpus, so the source-review pins must be current (same gate as a real release).
// - Uses its own embedding revision ("simulated-1"): fake vectors never share a cache or release with real ones, so a
//   later real-model evaluation on the same database can't reuse them. The bench backend must run with
//   ASSISTANT_EMBEDDING_REVISION=simulated-1 (compose.bench.yml) so its query embeddings match this release.
// Usage (inside the bench backend container): node scripts/assistant-knowledge-simulated.mjs
import pg from 'pg';
import { loadApprovedCorpus } from '../src/assistant/knowledge/corpus.js';
import { embeddingProfile, createGeminiEmbedder } from '../src/assistant/knowledge/embeddings.js';
import { migrateKnowledge } from '../src/assistant/knowledge/migrate.js';
import { KnowledgeStore } from '../src/assistant/knowledge/store.js';
import { ingestKnowledge } from '../src/assistant/knowledge/ingest.js';
import { createSimulatedGeminiFetch } from '../src/assistant/generation/simulatedGemini.js';

const url = process.env.ASSISTANT_KNOWLEDGE_DATABASE_URL;
if (!url) throw Error('ASSISTANT_KNOWLEDGE_DATABASE_URL is not set');
if (new URL(url).pathname.replace('/', '') !== 'pburls_bench') throw Error('Refusing: simulated knowledge may only be loaded into pburls_bench');

const pool = new pg.Pool({ connectionString: url, max: 2 });
try {
  const profile = embeddingProfile({ model: 'gemini-embedding-001', dimensions: 768, revision: 'simulated-1' });
  const corpus = await loadApprovedCorpus();
  console.log(JSON.stringify({ step: 'migrate', result: await migrateKnowledge(pool) }));
  const store = new KnowledgeStore(pool);
  const embedder = createGeminiEmbedder({ apiKey: 'simulated', profile, allowExternal: true, fetchImpl: createSimulatedGeminiFetch({ embedMs: 0, jitter: 0 }) });
  const staged = await ingestKnowledge({ store, corpus, embedder, maxNewTexts: 1000 });
  console.log(JSON.stringify({ step: 'stage', ...staged, articles: corpus.articles.length, sections: corpus.chunks.length }));
  const active = await store.active();
  if (active?.id !== staged.id) console.log(JSON.stringify({ step: 'activate', result: await store.activate(staged.id, active?.id ?? null) }));
  console.log(JSON.stringify({ step: 'done', active: (await store.active())?.id }));
} finally { await pool.end(); }
