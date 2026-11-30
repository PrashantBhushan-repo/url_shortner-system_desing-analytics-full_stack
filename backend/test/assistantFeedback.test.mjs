// Answer feedback: HTTP contract (fake store) and PostgreSQL ownership/idempotency (disposable DB).
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { createAssistantGateway } from '../src/assistant/gateway/router.js';
import { assistantSettings } from '../src/assistant/gateway/settings.js';
import { FeedbackStore, feedbackInput, FeedbackRateLimitError } from '../src/assistant/conversation/feedbackStore.js';
import { ThreadStore, messageMeta } from '../src/assistant/conversation/threadStore.js';

async function gateway(t, { actor = { kind: 'user', userId: 'u1' }, feedback }) {
  const app = express();
  app.use('/v2', createAssistantGateway({
    settings: { ...assistantSettings({}), enabled: true },
    getAdmission: async () => ({ edge: async () => {}, actor: async () => {} }),
    resolveIdentity: async () => actor,
    handler: async () => ({ success: true, message: 'x' }),
    getThreads: async () => ({}), getFeedback: async () => feedback,
    capabilities: { history: true, historyRetentionDays: 30 },
  }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/v2`;
  const call = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  call.base = base;
  return call;
}

test('input schema: down-only reasons, bounded comment, no extra fields', () => {
  assert.ok(feedbackInput.safeParse({ messageId: '12', rating: 'up' }).success);
  assert.ok(feedbackInput.safeParse({ messageId: '12', rating: 'down', reason: 'incorrect', comment: 'wrong plan price' }).success);
  for (const bad of [
    { messageId: '12', rating: 'up', reason: 'incorrect' }, { messageId: '0', rating: 'up' }, { messageId: '1; DROP', rating: 'up' },
    { messageId: '12', rating: 'down', reason: 'because' }, { messageId: '12', rating: 'down', comment: 'x'.repeat(501) },
    { messageId: '12', rating: 'up', userId: 'other' },
  ]) assert.equal(feedbackInput.safeParse(bad).success, false, JSON.stringify(bad));
});

test('feedback API: identity comes from the session, never the body; 401, 400, 404 and 429 are distinct', async t => {
  const calls = [];
  const feedback = { submit: async (userId, input) => {
    calls.push([userId, input]);
    if (input.messageId === '404') return null;
    if (input.messageId === '429') throw new FeedbackRateLimitError();
    return { messageId: input.messageId, rating: input.rating, reason: input.reason ?? null };
  } };
  const call = await gateway(t, { feedback });
  const ok = await call('/feedback', { messageId: '7', rating: 'down', reason: 'outdated' });
  assert.equal(ok.status, 200); assert.equal((await ok.json()).data.rating, 'down');
  assert.deepEqual(calls.at(-1), ['u1', { messageId: '7', rating: 'down', reason: 'outdated' }]);
  assert.equal((await call('/feedback', { messageId: '7', rating: 'up', userId: 'victim' })).status, 400, 'a claimed identity is rejected, not honoured');
  assert.equal((await call('/feedback', { messageId: 'abc', rating: 'up' })).status, 400);
  const missing = await call('/feedback', { messageId: '404', rating: 'up' });
  assert.equal(missing.status, 404); assert.equal((await missing.json()).code, 'MESSAGE_NOT_FOUND');
  assert.equal((await call('/feedback', { messageId: '429', rating: 'up' })).status, 429);
  const guest = await gateway(t, { actor: { kind: 'guest' }, feedback });
  assert.equal((await guest('/feedback', { messageId: '7', rating: 'up' })).status, 401);
  assert.equal((await (await fetch(`${call.base}/capabilities`)).json()).feedback, true);
});

test('PostgreSQL: feedback is owned, idempotent, rate-limited, text-free and outlives thread purge', async t => {
  const connection = process.env.ASSISTANT_GENERATION_TEST_DATABASE_URL;
  if (!connection) { if (process.env.CI) throw Error('Generation test database is required'); t.skip('Set disposable local generation database URL'); return; }
  const url = new URL(connection);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !/^\/(knowledge_test|[a-z_]+_test)$/.test(url.pathname)) throw Error('Disposable local database only');
  const admin = new pg.Pool({ connectionString: connection, max: 1, connectionTimeoutMillis: 1500 }); admin.on('error', () => {});
  const name = 'feedback_test_' + randomBytes(6).toString('hex'); let pool, db;
  t.after(async () => { await db?.$disconnect(); await pool?.end(); try { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await admin.end(); } });
  await admin.query(`CREATE DATABASE ${name}`); url.pathname = '/' + name;
  pool = new pg.Pool({ connectionString: url.toString(), max: 2 }); pool.on('error', () => {});
  const directory = new URL('../prisma/migrations/', import.meta.url);
  for (const item of (await readdir(directory, { withFileTypes: true })).filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) await pool.query(await readFile(new URL(item.name + '/migration.sql', directory), 'utf8'));
  db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  const alice = randomUUID(), bob = randomUUID();
  await pool.query('INSERT INTO "User" (id,name,email,role) VALUES ($1,$2,$3,$4),($5,$6,$7,$4)', [alice, 'Alice', `a-${alice}@example.com`, 'USER', bob, 'Bob', `b-${bob}@example.com`]);

  let clock = new Date('2026-11-16T10:00:00Z');
  const threads = new ThreadStore({ db, retentionDays: 30, now: () => clock });
  const feedback = new FeedbackStore({ db, hourlyLimit: 3, now: () => clock });
  const save = async (userId, text) => (await threads.append({ userId, threadId: randomUUID(), messages: [
    { role: 'user', content: 'private question about my billing' },
    { role: 'assistant', content: text, meta: messageMeta({ code: 'GROUNDED_ANSWER', outcome: 'ANSWER', sources: [{ ref: 1, title: 'Billing', href: '/help#billing' }] }) },
  ] })).assistantMessageId;

  const aliceAnswer = await save(alice, 'secret answer text');
  assert.match(aliceAnswer, /^\d+$/, 'append returns the assistant message id for the client');

  await t.test('owner can vote; another user cannot, and gets the same result as a missing id', async () => {
    assert.equal(await feedback.submit(bob, { messageId: aliceAnswer, rating: 'down', reason: 'incorrect' }), null);
    assert.equal(await feedback.submit(bob, { messageId: '999999', rating: 'up' }), null);
    const own = await feedback.submit(alice, { messageId: aliceAnswer, rating: 'down', reason: 'outdated', comment: 'old price' });
    assert.deepEqual(own, { messageId: aliceAnswer, rating: 'down', reason: 'outdated' });
    assert.deepEqual((await pool.query('SELECT user_id FROM "AssistantFeedback"')).rows.map(row => row.user_id), [alice]);
  });

  await t.test('user messages cannot be rated, and re-voting updates instead of duplicating', async () => {
    const [{ id: userMessage }] = (await pool.query(`SELECT id FROM "AssistantMessage" WHERE role='user' LIMIT 1`)).rows;
    assert.equal(await feedback.submit(alice, { messageId: String(userMessage), rating: 'up' }), null);
    for (let index = 0; index < 5; index += 1) await feedback.submit(alice, { messageId: aliceAnswer, rating: index % 2 ? 'up' : 'down' });
    const rows = (await pool.query('SELECT rating, reason FROM "AssistantFeedback"')).rows;
    assert.equal(rows.length, 1, 'one vote per user per answer');
    assert.deepEqual(rows[0], { rating: 'down', reason: null });
    assert.deepEqual(await feedback.mine(alice, [aliceAnswer, '1234']), { [aliceAnswer]: 'down' });
    assert.deepEqual(await feedback.mine(bob, [aliceAnswer]), {}, 'votes are private to their owner');
  });

  await t.test('hourly cap limits new votes but not changing an existing one', async () => {
    const ids = [await save(alice, 'a2'), await save(alice, 'a3')];
    for (const id of ids) await feedback.submit(alice, { messageId: id, rating: 'up' });
    const extra = await save(alice, 'a4');
    await assert.rejects(feedback.submit(alice, { messageId: extra, rating: 'up' }), FeedbackRateLimitError);
    assert.ok(await feedback.submit(alice, { messageId: ids[0], rating: 'down', reason: 'other' }), 'changing a vote is still allowed');
    clock = new Date(clock.getTime() + 3_700_000);
    assert.ok(await feedback.submit(alice, { messageId: extra, rating: 'up' }), 'the window slides');
  });

  await t.test('snapshot holds routing metadata only, and survives thread expiry without conversation text', async () => {
    const stored = (await pool.query('SELECT snapshot FROM "AssistantFeedback" WHERE message_id = $1', [aliceAnswer])).rows[0].snapshot;
    assert.deepEqual(stored, { code: 'GROUNDED_ANSWER', outcome: 'ANSWER', sources: ['/help#billing'] });
    clock = new Date('2027-02-01T00:00:00Z');
    await threads.purgeExpired({ batch: 100 });
    const left = (await pool.query('SELECT message_id FROM "AssistantFeedback" ORDER BY id')).rows;
    assert.ok(left.length >= 4 && left.every(row => row.message_id === null), 'aggregate signal remains; the link to the message is gone');
    const dump = JSON.stringify((await pool.query('SELECT * FROM "AssistantFeedback"')).rows);
    assert.ok(!dump.includes('secret answer text') && !dump.includes('private question'));
  });
});
