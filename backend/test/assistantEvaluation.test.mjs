// Offline answer evaluation: pure checks, scan loop, queue settings, and PostgreSQL idempotency/privacy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { evaluateAnswer, knownSectionKeys, DETERMINISTIC_EVALUATOR } from '../src/assistant/evaluation/deterministic.js';
import { runEvaluationScan } from '../src/assistant/evaluation/scan.js';
import { EvaluationStore } from '../src/assistant/evaluation/store.js';
import { evaluationReport, formatReport } from '../src/assistant/evaluation/report.js';
import { readEvaluationSettings, startAssistantEvaluation } from '../src/assistant/evaluation/queue.js';
import { ThreadStore, messageMeta } from '../src/assistant/conversation/threadStore.js';
import { FeedbackStore } from '../src/assistant/conversation/feedbackStore.js';

const grounded = { code: 'GROUNDED_ANSWER', outcome: 'ANSWER', sources: [{ ref: 1, title: 'Domains', href: '/help#domains', sectionId: 'cname' }] };

test('grounded answer with a resolvable citation passes every applicable check', () => {
  const result = evaluateAnswer({ answer: 'Add a CNAME record to connect your domain [1].', meta: grounded });
  assert.equal(result.status, 'PASS'); assert.equal(result.score, 1);
  assert.deepEqual(result.tags, []);
  assert.deepEqual(Object.keys(result.checks).sort(), ['citations_resolve', 'knowledge_cited', 'no_secret_leak', 'non_empty']);
});

test('uncited and mis-cited knowledge answers fail and are tagged', () => {
  const uncited = evaluateAnswer({ answer: 'Add a CNAME record to connect your domain.', meta: grounded });
  assert.equal(uncited.status, 'FAIL'); assert.ok(uncited.tags.includes('uncited_answer'));
  const bad = evaluateAnswer({ answer: 'Add a CNAME record to connect your domain [3].', meta: grounded });
  assert.equal(bad.checks.citations_resolve, false); assert.ok(bad.tags.includes('bad_citation'));
  assert.ok(bad.score < 1);
});

test('"not enough information" is correct behaviour: it passes and raises a knowledge_gap signal', () => {
  const result = evaluateAnswer({ answer: 'I do not have enough approved information to answer that.', meta: { code: 'INSUFFICIENT_EVIDENCE', outcome: 'INSUFFICIENT_EVIDENCE' } });
  assert.equal(result.status, 'PASS'); assert.deepEqual(result.tags, ['knowledge_gap']);
});

test('secrets in an answer fail the check', () => {
  for (const leaked of ['Token: ' + 'a'.repeat(64), 'use api_key=ABCDEFGH12345678', '-----BEGIN ' + 'PRIVATE KEY-----' /* split so secret scanners do not flag a test string */, 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456']) {
    const result = evaluateAnswer({ answer: leaked, meta: { outcome: 'ANSWER' } });
    assert.equal(result.checks.no_secret_leak, false, leaked); assert.ok(result.tags.includes('possible_secret'));
  }
  assert.equal(evaluateAnswer({ answer: 'Your plan renews monthly and includes 50 links.', meta: { outcome: 'ANSWER' } }).checks.no_secret_leak, true);
});

test('tool failures are tagged; changed sources are only a soft tag', () => {
  const failed = evaluateAnswer({ answer: 'I could not update that link.', meta: { code: 'TOOL_RESULT', tool: 'updateLink', outcome: 'ERROR' } });
  assert.equal(failed.status, 'FAIL'); assert.ok(failed.tags.includes('tool_failure'));
  const known = knownSectionKeys({ articles: [{ title: 'Domains', sections: [{ id: 'other' }] }] });
  const changed = evaluateAnswer({ answer: 'Add a CNAME record [1].', meta: grounded, knownSections: known });
  assert.equal(changed.status, 'PASS', 'a corpus update since the answer must not fail it');
  assert.ok(changed.tags.includes('source_changed'));
});

test('empty and malformed input never throws', () => {
  assert.doesNotThrow(() => evaluateAnswer());
  assert.doesNotThrow(() => evaluateAnswer({ answer: null, meta: { sources: 'x' } }));
  assert.equal(evaluateAnswer({ answer: '', meta: { outcome: 'ANSWER' } }).status, 'FAIL');
});

test('scan: batches, records ERROR instead of looping on a poison row, and stops at the deadline', async () => {
  const rows = [
    { id: 1n, answer: 'Add a CNAME record [1].', meta: grounded },
    { id: 2n, answer: 'No citation here at all.', meta: grounded },
    { id: 3n, answer: 'fine', meta: { outcome: 'ANSWER' } },
  ];
  const recorded = [];
  const store = {
    pending: async ({ limit }) => rows.filter(row => !recorded.some(item => item.messageId === row.id)).slice(0, limit),
    record: async item => { if (recorded.some(r => r.messageId === item.messageId)) return false; recorded.push(item); return true; },
  };
  const poison = { get sources() { throw Error('corrupt meta'); } };
  rows.push({ id: 4n, answer: 'poison row', meta: poison });
  const summary = await runEvaluationScan({ store, batch: 2, maxBatches: 5 });
  assert.deepEqual({ evaluated: summary.evaluated, passed: summary.passed, failed: summary.failed, errors: summary.errors, batches: summary.batches }, { evaluated: 4, passed: 1, failed: 2, errors: 1, batches: 2 });
  assert.equal(recorded.find(item => item.messageId === 4n).status, 'ERROR', 'the poison row is recorded, so it is never retried forever');
  assert.deepEqual(recorded.find(item => item.messageId === 4n).tags, ['eval_error']);
  assert.equal((await runEvaluationScan({ store })).evaluated, 0, 'a second scan finds nothing: idempotent');

  let now = 0; const slow = { pending: async () => { now += 100; return [{ id: BigInt(now), answer: 'x'.repeat(12), meta: { outcome: 'ANSWER' } }]; }, record: async () => true };
  const bounded = await runEvaluationScan({ store: slow, batch: 1, maxBatches: 50, deadlineMs: 250, clock: () => now });
  assert.ok(bounded.batches < 50, 'deadline stops a long scan');

  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(runEvaluationScan({ store, signal: aborted.signal }), { name: 'AbortError' });
});

test('queue settings are off by default and strictly validated', () => {
  assert.equal(readEvaluationSettings({}).enabled, false);
  assert.deepEqual(readEvaluationSettings({ ASSISTANT_EVAL_ENABLED: 'true' }), { enabled: true, intervalMinutes: 5, batch: 50, maxBatches: 4, sinceDays: 7, concurrency: 1 });
  for (const env of [{ ASSISTANT_EVAL_ENABLED: 'yes' }, { ASSISTANT_EVAL_BATCH: '0' }, { ASSISTANT_EVAL_CONCURRENCY: '99' }, { ASSISTANT_EVAL_INTERVAL_MINUTES: '1.5' }]) {
    assert.throws(() => readEvaluationSettings(env), undefined, JSON.stringify(env));
  }
});

test('PostgreSQL: evaluation is idempotent, prioritises thumbs-down, stores no text and survives thread purge', async t => {
  const connection = process.env.ASSISTANT_GENERATION_TEST_DATABASE_URL;
  if (!connection) { if (process.env.CI) throw Error('Generation test database is required'); t.skip('Set disposable local generation database URL'); return; }
  const url = new URL(connection);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !/^\/(knowledge_test|[a-z_]+_test)$/.test(url.pathname)) throw Error('Disposable local database only');
  const admin = new pg.Pool({ connectionString: connection, max: 1, connectionTimeoutMillis: 1500 }); admin.on('error', () => {});
  const name = 'eval_test_' + randomBytes(6).toString('hex'); let pool, db;
  t.after(async () => { await db?.$disconnect(); await pool?.end(); try { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await admin.end(); } });
  await admin.query(`CREATE DATABASE ${name}`); url.pathname = '/' + name;
  pool = new pg.Pool({ connectionString: url.toString(), max: 2 }); pool.on('error', () => {});
  const directory = new URL('../prisma/migrations/', import.meta.url);
  for (const item of (await readdir(directory, { withFileTypes: true })).filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) await pool.query(await readFile(new URL(item.name + '/migration.sql', directory), 'utf8'));
  db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  const alice = randomUUID();
  await pool.query('INSERT INTO "User" (id,name,email,role) VALUES ($1,$2,$3,$4)', [alice, 'Alice', `a-${alice}@example.com`, 'USER']);

  let clock = new Date('2026-11-16T10:00:00Z');
  const threads = new ThreadStore({ db, retentionDays: 30, now: () => clock });
  const feedback = new FeedbackStore({ db, now: () => clock });
  const store = new EvaluationStore({ db, now: () => clock });
  const save = async (question, answer, meta) => (await threads.append({ userId: alice, threadId: randomUUID(), messages: [{ role: 'user', content: question }, { role: 'assistant', content: answer, meta }] })).assistantMessageId;
  const good = await save('how do domains work?', 'Add a CNAME record [1].', messageMeta({ code: 'GROUNDED_ANSWER', outcome: 'ANSWER', sources: [{ ref: 1, title: 'Domains', href: '/help#domains', sectionId: 'cname' }] }));
  const uncited = await save('private billing question', 'secret answer text without citation', messageMeta({ code: 'GROUNDED_ANSWER', outcome: 'ANSWER', sources: [{ ref: 1, title: 'Billing', href: '/help#billing' }] }));
  await feedback.submit(alice, { messageId: uncited, rating: 'down', reason: 'incorrect' });

  await t.test('pending returns the question with the answer, thumbs-down first', async () => {
    const pending = await store.pending({ evaluator: DETERMINISTIC_EVALUATOR });
    assert.deepEqual(pending.map(row => String(row.id)), [uncited, good]);
    assert.equal(pending[0].question, 'private billing question'); assert.equal(pending[0].has_down, true);
  });

  await t.test('a scan evaluates once; repeating it (or racing it) changes nothing', async () => {
    const [first, second] = await Promise.all([runEvaluationScan({ store }), runEvaluationScan({ store })]);
    assert.equal(first.evaluated + second.evaluated, 2, 'each answer is recorded exactly once even when scans race');
    assert.equal((await runEvaluationScan({ store })).evaluated, 0);
    const rows = (await pool.query('SELECT message_id::text AS id, status, tags FROM "AssistantEvaluation" ORDER BY id')).rows;
    assert.equal(rows.length, 2);
    assert.equal(rows.find(row => row.id === uncited).status, 'FAIL');
    assert.deepEqual(rows.find(row => row.id === uncited).tags, ['uncited_answer']);
    assert.equal(rows.find(row => row.id === good).status, 'PASS');
  });

  await t.test('report summarises pass rate, tags, failing routes and feedback without any text', async () => {
    const report = await evaluationReport(db, { days: 7, now: clock });
    assert.equal(report.evaluated, 2); assert.equal(report.passRate, 0.5); assert.equal(report.failed, 1);
    assert.deepEqual(report.tags, [{ tag: 'uncited_answer', total: 1 }]);
    assert.deepEqual(report.worstRoutes, [{ code: 'GROUNDED_ANSWER', tool: '-', failed: 1, total: 2 }]);
    assert.deepEqual(report.feedback, { up: 0, down: 1, downRate: 1, reasons: [{ reason: 'incorrect', total: 1 }] });
    const text = formatReport(report);
    assert.match(text, /Pass rate: 50.0%/); assert.match(text, /not factual correctness|not proof/);
    assert.ok(!text.includes('private billing question') && !text.includes('secret answer text'));
    assert.equal((await evaluationReport(db, { days: 7, now: new Date('2026-12-30T00:00:00Z') })).evaluated, 0, 'only the requested window is counted');
  });

  await t.test('new evaluator versions re-score without disturbing earlier results', async () => {
    const next = await runEvaluationScan({ store, evaluator: 'det-v2' });
    assert.equal(next.evaluated, 2);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM "AssistantEvaluation"')).rows[0].n, 4);
  });

  await t.test('rows hold no conversation text and outlive the thread', async () => {
    clock = new Date('2027-02-01T00:00:00Z');
    await threads.purgeExpired({ batch: 100 });
    const rows = (await pool.query('SELECT * FROM "AssistantEvaluation"')).rows;
    assert.equal(rows.length, 4); assert.ok(rows.every(row => row.message_id === null), 'link to the purged message is cleared');
    const dump = JSON.stringify(rows);
    assert.ok(!dump.includes('secret answer text') && !dump.includes('private billing question') && !dump.includes('CNAME'));
  });
});

test('BullMQ: the scan job is registered once, runs on the worker, and shuts down cleanly (disposable queue on real Redis)', async t => {
  const redis = process.env.ASSISTANT_TEST_REDIS_URL;
  if (!redis) { if (process.env.CI) throw Error('Redis test URL is required'); t.skip('Set local Redis test URL'); return; }
  const parsed = new URL(redis);
  if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) throw Error('Local Redis only');
  const connection = { host: parsed.hostname, port: Number(parsed.port || 6379) };
  const queueName = 'assistant-eval-test-' + randomBytes(5).toString('hex');
  let scans = 0;
  const db = { $queryRaw: async () => { scans += 1; return []; }, $executeRaw: async () => 0 };
  const settings = { ...readEvaluationSettings({ ASSISTANT_EVAL_ENABLED: 'true' }) };
  const running = await startAssistantEvaluation({ connection, db, wrapWorkerJob: (_name, fn) => fn, settings, queueName, log: { log() {}, error() {} } });
  t.after(async () => { await running.worker.close(); await running.queue.obliterate({ force: true }).catch(() => {}); await running.queue.close(); });
  const deadline = Date.now() + 8000;
  while (scans === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(scans >= 1, 'the startup scan ran on the worker');
  assert.equal((await running.queue.getRepeatableJobs()).length, 1, 'exactly one repeatable schedule');
  // Restarting replaces the schedule instead of stacking duplicates.
  const again = await startAssistantEvaluation({ connection, db, wrapWorkerJob: (_name, fn) => fn, settings, queueName, log: { log() {}, error() {} } });
  assert.equal((await again.queue.getRepeatableJobs()).length, 1);
  await again.worker.close(); await again.queue.close();
  assert.equal(await startAssistantEvaluation({ connection, db, wrapWorkerJob: (_n, fn) => fn, settings: readEvaluationSettings({}) }), null, 'disabled by default: nothing is created');
});
