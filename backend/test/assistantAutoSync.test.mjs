// Automatic knowledge release against real PostgreSQL + pgvector.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrateKnowledge } from '../src/assistant/knowledge/migrate.js';
import { KnowledgeStore } from '../src/assistant/knowledge/store.js';
import { embeddingProfile } from '../src/assistant/knowledge/embeddings.js';
import { loadPackagedCorpus, compileCorpus } from '../src/assistant/knowledge/corpus.js';
import { autoSyncKnowledge } from '../src/assistant/knowledge/autoSync.js';

test('auto-sync: activates new knowledge behind the evaluation gate, embeds only changes, never regresses', async t => {
  const connection = process.env.ASSISTANT_KNOWLEDGE_TEST_DATABASE_URL;
  if (!connection) { if (process.env.CI) throw Error('Knowledge test database URL is required in CI'); t.skip('Set explicitly disposable local ASSISTANT_KNOWLEDGE_TEST_DATABASE_URL'); return; }
  const url = new URL(connection);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !/^\/(?:knowledge_test|[a-z_]+_test)$/.test(url.pathname)) throw Error('Knowledge integration requires a local disposable test database');
  const admin = new pg.Pool({ connectionString: connection, connectionTimeoutMillis: 1500, query_timeout: 5000, max: 1 }); admin.on('error', () => {});
  const name = 'autosync_test_' + randomBytes(6).toString('hex'); let pool;
  t.after(async () => { await pool?.end(); try { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await admin.end(); } });
  await admin.query(`CREATE DATABASE ${name}`); url.pathname = '/' + name;
  pool = new pg.Pool({ connectionString: url.toString(), connectionTimeoutMillis: 1500, query_timeout: 15000, max: 4 }); pool.on('error', () => {});
  await migrateKnowledge(pool);
  const store = new KnowledgeStore(pool);

  // Synthetic embedder: identical vectors, so ranking is decided by the real
  // full-text half of hybrid search. Counts every embedded text.
  const profile = embeddingProfile({ provider: 'test', model: 'synthetic-fixture', dimensions: 8 });
  let embedded = 0;
  const embedder = { profile, embed: async (texts, { purpose } = {}) => { if (purpose !== 'query') embedded += texts.length; return texts.map(() => [0, 0, 1, 0, 0, 0, 0, 0]); } };

  const packaged = await loadPackagedCorpus();
  const domains = packaged.articles.find(article => article.id === 'domains');
  const fixture = { cases: [{ id: 'domains', question: 'custom domain cname dns', expectedArticleIds: ['domains'] }] };

  const first = await autoSyncKnowledge({ pool, store, corpus: packaged, embedder, fixture, minRecall: 1, minMrr: 0.5 });
  assert.equal(first.status, 'activated');
  assert.equal(first.previous, null);
  assert.equal((await store.active()).id, first.releaseId);
  const initialEmbeddings = embedded;
  assert.ok(initialEmbeddings > 0);

  const again = await autoSyncKnowledge({ pool, store, corpus: packaged, embedder, fixture, minRecall: 1, minMrr: 0.5 });
  assert.deepEqual(again, { status: 'current', releaseId: first.releaseId });
  assert.equal(embedded, initialEmbeddings, 'unchanged knowledge embeds nothing');

  // A newly added article is detected and goes live; only its sections are embedded.
  const added = structuredClone(domains);
  added.id = 'link-in-bio'; added.title = 'Link in bio pages';
  added.sections = added.sections.map(section => ({ ...section, text: `Link in bio pages: ${section.text}` }));
  const grown = compileCorpus([...packaged.articles, added]);
  const growFixture = { cases: [...fixture.cases, { id: 'bio', question: 'link in bio pages', expectedArticleIds: ['link-in-bio'] }] };
  const second = await autoSyncKnowledge({ pool, store, corpus: grown, embedder, fixture: growFixture, minRecall: 1, minMrr: 0.5 });
  assert.equal(second.status, 'activated');
  assert.equal(second.previous, first.releaseId);
  assert.equal(embedded - initialEmbeddings, added.sections.length, 'only the new sections were embedded');
  assert.equal(second.newEmbeddings, added.sections.length);

  // A release that fails the gate never replaces the serving release.
  const broken = compileCorpus(grown.articles.filter(article => article.id !== 'domains'));
  const rejected = await autoSyncKnowledge({ pool, store, corpus: broken, embedder, fixture: growFixture, minRecall: 1, minMrr: 0.5 });
  assert.equal(rejected.status, 'rejected');
  assert.ok(rejected.reasons.length > 0);
  assert.equal((await store.active()).id, second.releaseId);

  // Concurrent instances: one activates, the other observes the same release.
  const another = compileCorpus([...grown.articles.map(article => article.id === 'link-in-bio' ? { ...article, version: article.version + 1, sections: article.sections.map((section, index) => index ? section : { ...section, text: section.text + ' Updated.' }) } : article)]);
  const race = await Promise.all([1, 2].map(() => autoSyncKnowledge({ pool, store, corpus: another, embedder, fixture: growFixture, minRecall: 1, minMrr: 0.5 })));
  assert.deepEqual(race.map(item => item.releaseId), [race[0].releaseId, race[0].releaseId]);
  assert.ok(race.some(item => item.status === 'activated'));
  assert.equal((await store.active()).id, race[0].releaseId);
});
