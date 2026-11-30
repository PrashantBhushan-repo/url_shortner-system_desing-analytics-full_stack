// `npm run knowledge:release` — outcomes, exit codes and "a failed release never replaces the active one".
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrateKnowledge } from '../src/assistant/knowledge/migrate.js';
import { KnowledgeStore } from '../src/assistant/knowledge/store.js';
import { embeddingProfile } from '../src/assistant/knowledge/embeddings.js';
import { loadPackagedCorpus, compileCorpus } from '../src/assistant/knowledge/corpus.js';
import { runKnowledgeRelease } from '../src/assistant/knowledge/release.js';

const script = fileURLToPath(new URL('../scripts/assistant-knowledge-release.mjs', import.meta.url));
const backend = fileURLToPath(new URL('..', import.meta.url));

test('exit codes: current and activated succeed, rejected is 2, unexpected errors are 1 without leaking text', async () => {
  const ok = status => runKnowledgeRelease({ sync: async () => ({ status, releaseId: 'a'.repeat(64) }) });
  assert.equal((await ok('current')).exitCode, 0);
  assert.equal((await ok('activated')).exitCode, 0);
  const rejected = await ok('rejected');
  assert.equal(rejected.exitCode, 2);
  assert.equal(rejected.result.status, 'rejected');

  const failed = await runKnowledgeRelease({ sync: async () => { throw Error('postgresql://user:hunter2@host/db exploded'); } });
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.result, null, 'the error (which may hold URLs or keys) is not returned');
});

test('options are passed through to the sync unchanged', async () => {
  let seen;
  await runKnowledgeRelease({ sync: async options => { seen = options; return { status: 'current' }; }, minRecall: 0.9, minMrr: 0.6, maxNewTexts: 7 });
  assert.deepEqual([seen.minRecall, seen.minMrr, seen.maxNewTexts], [0.9, 0.6, 7]);
  assert.equal('sync' in seen, false);
});

function run(env) {
  return spawnSync(process.execPath, [script], {
    cwd: backend, encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NODE_ENV: 'test', ...env },
  });
}

test('script: missing write URL exits 1 and explains how to fix it', () => {
  const result = run({});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ASSISTANT_KNOWLEDGE_DATABASE_URL/);
});

test('script: unreachable database exits 1 and never prints the connection string or key', () => {
  const result = run({ ASSISTANT_KNOWLEDGE_DATABASE_URL: 'postgresql://user:hunter2-secret@127.0.0.1:1/none', GEMINI_API_KEY: 'key-secret-123' });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /hunter2-secret|key-secret-123/);
  assert.match(result.stderr, /Knowledge release failed/);
});

test('PostgreSQL: current / activated / rejected, and a rejected release leaves the active release untouched', async t => {
  const connection = process.env.ASSISTANT_KNOWLEDGE_TEST_DATABASE_URL;
  if (!connection) { if (process.env.CI) throw Error('Knowledge test database URL is required in CI'); t.skip('Set explicitly disposable local ASSISTANT_KNOWLEDGE_TEST_DATABASE_URL'); return; }
  const url = new URL(connection);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !/^\/(?:knowledge_test|[a-z_]+_test)$/.test(url.pathname)) throw Error('Knowledge integration requires a local disposable test database');
  const admin = new pg.Pool({ connectionString: connection, connectionTimeoutMillis: 1500, query_timeout: 5000, max: 1 }); admin.on('error', () => {});
  const name = 'release_test_' + randomBytes(6).toString('hex'); let pool;
  t.after(async () => { await pool?.end(); try { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await admin.end(); } });
  await admin.query(`CREATE DATABASE ${name}`); url.pathname = '/' + name;
  pool = new pg.Pool({ connectionString: url.toString(), connectionTimeoutMillis: 1500, query_timeout: 15000, max: 4 }); pool.on('error', () => {});
  await migrateKnowledge(pool);
  const store = new KnowledgeStore(pool);

  // Identical vectors: ranking is decided by the real full-text half of hybrid search.
  const profile = embeddingProfile({ provider: 'test', model: 'synthetic-fixture', dimensions: 8 });
  const embedder = { profile, embed: async texts => texts.map(() => [0, 0, 1, 0, 0, 0, 0, 0]) };
  const packaged = await loadPackagedCorpus();
  const domains = packaged.articles.find(article => article.id === 'domains');
  const fixture = { cases: [{ id: 'domains', question: 'custom domain cname dns', expectedArticleIds: ['domains'] }] };
  const release = corpus => runKnowledgeRelease({ pool, store, corpus, embedder, fixture, minRecall: 1, minMrr: 0.5 });

  // First release: nothing active yet, so it activates.
  const first = await release(packaged);
  assert.equal(first.result.status, 'activated');
  assert.equal(first.exitCode, 0);
  assert.equal((await store.active()).id, first.result.releaseId);

  // Nothing changed: current, exit 0, active release unchanged.
  const current = await release(packaged);
  assert.deepEqual(current.result, { status: 'current', releaseId: first.result.releaseId });
  assert.equal(current.exitCode, 0);

  // A new article that passes the gate is activated and replaces the previous release.
  const added = structuredClone(domains);
  added.id = 'link-in-bio'; added.title = 'Link in bio pages';
  added.sections = added.sections.map(section => ({ ...section, text: `Link in bio pages: ${section.text}` }));
  const grown = compileCorpus([...packaged.articles, added]);
  const growFixture = { cases: [...fixture.cases, { id: 'bio', question: 'link in bio pages', expectedArticleIds: ['link-in-bio'] }] };
  const second = await runKnowledgeRelease({ pool, store, corpus: grown, embedder, fixture: growFixture, minRecall: 1, minMrr: 0.5 });
  assert.equal(second.result.status, 'activated');
  assert.equal(second.result.previous, first.result.releaseId);
  assert.equal((await store.active()).id, second.result.releaseId);

  // A release that fails the gate: exit 2, reasons reported, active release exactly as before.
  const before = await store.active();
  const broken = compileCorpus(grown.articles.filter(article => article.id !== 'domains'));
  const rejected = await runKnowledgeRelease({ pool, store, corpus: broken, embedder, fixture: growFixture, minRecall: 1, minMrr: 0.5 });
  assert.equal(rejected.result.status, 'rejected');
  assert.equal(rejected.exitCode, 2);
  assert.ok(rejected.result.reasons.length > 0);
  const after = await store.active();
  assert.equal(after.id, before.id, 'active release id unchanged');
  assert.equal(after.corpus_hash, before.corpus_hash, 'active corpus unchanged');
  assert.notEqual(rejected.result.releaseId, before.id, 'the rejected candidate is a different, staged-only release');

  // Unexpected database failure mid-release: exit 1 and still the same active release.
  const failing = await runKnowledgeRelease({ pool, store: { active: async () => { throw Error('connection reset'); } }, corpus: broken, embedder, fixture, minRecall: 1, minMrr: 0.5 });
  assert.equal(failing.exitCode, 1);
  assert.equal((await store.active()).id, before.id);
});
