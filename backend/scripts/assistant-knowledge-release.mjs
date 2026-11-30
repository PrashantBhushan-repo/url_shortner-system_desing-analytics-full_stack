// One-command knowledge release: stage -> evaluate (quality gate) -> activate.
// Same logic as ASSISTANT_KNOWLEDGE_AUTO_SYNC, but run on demand:  npm run knowledge:release
// Embeds only new/changed sections, never activates a release that fails the gate,
// and activation is compare-and-set against the currently active release.
import pg from 'pg';
import { readFile } from 'node:fs/promises';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';
import { embeddingProfile, createGeminiEmbedder } from '../src/assistant/knowledge/embeddings.js';
import { runKnowledgeRelease } from '../src/assistant/knowledge/release.js';
import { loadEnvironment } from '../src/config/environment.js';

loadEnvironment();

const connectionString = process.env.ASSISTANT_KNOWLEDGE_DATABASE_URL;
if (!connectionString) { console.error('Set ASSISTANT_KNOWLEDGE_DATABASE_URL (write-capable) in the selected environment.'); process.exit(1); }
const pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000, statement_timeout: 15000, query_timeout: 18000 });
pool.on('error', () => {});
try {
  const profile = embeddingProfile({ model: process.env.ASSISTANT_EMBEDDING_MODEL || 'gemini-embedding-001', dimensions: Number(process.env.ASSISTANT_EMBEDDING_DIMENSIONS || 768), revision: process.env.ASSISTANT_EMBEDDING_REVISION || '1' });
  const embedder = createGeminiEmbedder({ apiKey: process.env.GEMINI_EMBEDDING_API_KEY || process.env.GEMINI_API_KEY, profile, allowExternal: true });
  const fixture = JSON.parse(await readFile(new URL('../src/assistant/knowledge/evaluation.json', import.meta.url), 'utf8'));
  const { result, exitCode } = await runKnowledgeRelease({
    pool, corpus: await loadPackagedCorpus(), embedder, fixture,
    maxNewTexts: Number(process.env.ASSISTANT_KNOWLEDGE_MAX_NEW_EMBEDDINGS || 500),
    minRecall: Number(process.env.ASSISTANT_KNOWLEDGE_MIN_RECALL || 0.85),
    minMrr: Number(process.env.ASSISTANT_KNOWLEDGE_MIN_MRR || 0.7),
    signal: AbortSignal.timeout(600000),
  });
  if (result) console.log(JSON.stringify(result, null, 2));
  if (exitCode === 2) console.error('Release rejected by the quality gate; the previous release stays active.');
  if (exitCode === 1) throw Error('release failed');
  process.exitCode = exitCode;
} catch {
  // Never print pg/fetch errors: they can include database URLs, keys or query text.
  console.error('Knowledge release failed. Check ASSISTANT_KNOWLEDGE_DATABASE_URL, provider key and schema. No secret values displayed.');
  process.exitCode = 1;
} finally { await pool.end(); }
