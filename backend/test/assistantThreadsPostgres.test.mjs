// Saved assistant conversations against real PostgreSQL (disposable database).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { ThreadStore, ThreadNotFoundError, messageMeta, threadTitle } from '../src/assistant/conversation/threadStore.js';

test('PostgreSQL: saved assistant conversations are private, expiring, bounded and resumable', async t => {
  const connection = process.env.ASSISTANT_GENERATION_TEST_DATABASE_URL;
  if (!connection) { if (process.env.CI) throw Error('Generation test database is required'); t.skip('Set disposable local generation database URL'); return; }
  const url = new URL(connection);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !/^\/(knowledge_test|[a-z_]+_test)$/.test(url.pathname)) throw Error('Disposable local database only');
  const admin = new pg.Pool({ connectionString: connection, max: 1, connectionTimeoutMillis: 1500 }); admin.on('error', () => {});
  const name = 'threads_test_' + randomBytes(6).toString('hex'); let pool, db;
  t.after(async () => { await db?.$disconnect(); await pool?.end(); try { await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); } finally { await admin.end(); } });
  await admin.query(`CREATE DATABASE ${name}`); url.pathname = '/' + name;
  pool = new pg.Pool({ connectionString: url.toString(), max: 2 }); pool.on('error', () => {});
  const directory = new URL('../prisma/migrations/', import.meta.url);
  for (const item of (await readdir(directory, { withFileTypes: true })).filter(item => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) await pool.query(await readFile(new URL(item.name + '/migration.sql', directory), 'utf8'));
  db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  const alice = randomUUID(), bob = randomUUID();
  await pool.query('INSERT INTO "User" (id,name,email,role) VALUES ($1,$2,$3,$4),($5,$6,$7,$4)', [alice, 'Alice', `a-${alice}@example.com`, 'USER', bob, 'Bob', `b-${bob}@example.com`]);

  let clock = new Date('2026-11-13T10:00:00Z');
  const store = new ThreadStore({ db, retentionDays: 30, maxThreads: 3, maxMessages: 10, now: () => clock });
  const thread = randomUUID();

  await t.test('first exchange creates the thread with a title and sliding expiry', async () => {
    const saved = await store.append({ userId: alice, threadId: thread, messages: [
      { role: 'user', content: '  How do   custom domains work?  ' },
      { role: 'assistant', content: 'Add a CNAME record [1].', meta: messageMeta({ code: 'GROUNDED_ANSWER', outcome: 'ANSWER', sources: [{ ref: 1, title: 'Domains', href: '/help#domains' }, { title: 'bad', href: 'https://evil.example' }], data: { confirmationToken: 'a'.repeat(64) } }) },
    ] });
    assert.equal(saved.title, 'How do custom domains work?');
    assert.equal(saved.messageCount, 2);
    assert.equal(saved.expiresAt, '2026-12-13T10:00:00.000Z');
    const full = await store.get(alice, thread);
    assert.deepEqual(full.messages.map(item => item.role), ['user', 'assistant']);
    assert.deepEqual(full.messages[1].sources, [{ ref: 1, title: 'Domains', href: '/help#domains' }], 'only internal sources are kept');
    assert.ok(!JSON.stringify(full).includes('a'.repeat(64)), 'tool data / tokens are never stored');
  });

  await t.test('activity extends expiry; the title stays the first question', async () => {
    clock = new Date('2026-11-20T10:00:00Z');
    const saved = await store.append({ userId: alice, threadId: thread, messages: [{ role: 'user', content: 'And SSL?' }, { role: 'assistant', content: 'TLS is automatic.' }] });
    assert.equal(saved.expiresAt, '2026-12-20T10:00:00.000Z');
    assert.equal(saved.title, 'How do custom domains work?');
    assert.deepEqual(await store.recentTurns(alice, thread, { turns: 3 }), [
      { role: 'model', content: 'Add a CNAME record [1].' }, { role: 'user', content: 'And SSL?' }, { role: 'model', content: 'TLS is automatic.' },
    ]);
  });

  await t.test('another user cannot read, continue, rename or delete the thread', async () => {
    await assert.rejects(store.get(bob, thread), ThreadNotFoundError);
    await assert.rejects(store.append({ userId: bob, threadId: thread, messages: [{ role: 'user', content: 'hijack' }] }), ThreadNotFoundError);
    await assert.rejects(store.rename(bob, thread, 'mine'), ThreadNotFoundError);
    await assert.rejects(store.remove(bob, thread), ThreadNotFoundError);
    assert.deepEqual(await store.recentTurns(bob, thread), []);
    assert.equal((await store.list(bob)).threads.length, 0);
    assert.equal((await store.get(alice, thread)).messageCount, 4, 'hijack attempt wrote nothing');
  });

  await t.test('messages and threads are bounded; oldest are pruned', async () => {
    for (let i = 0; i < 4; i++) await store.append({ userId: alice, threadId: thread, messages: [{ role: 'user', content: `q${i}` }, { role: 'assistant', content: `a${i}` }] });
    const full = await store.get(alice, thread);
    assert.equal(full.messageCount, 10); assert.equal(full.messages.length, 10);
    assert.equal(full.messages.at(-1).content, 'a3');
    for (let i = 0; i < 3; i++) { clock = new Date(clock.getTime() + 60000); await store.append({ userId: alice, threadId: randomUUID(), messages: [{ role: 'user', content: `topic ${i}` }] }); }
    const { threads } = await store.list(alice);
    assert.equal(threads.length, 3, 'only the newest maxThreads are kept');
    assert.deepEqual(threads.map(item => item.title), ['topic 2', 'topic 1', 'topic 0']);
    await assert.rejects(store.get(alice, thread), ThreadNotFoundError, 'the oldest thread was pruned');
  });

  await t.test('list paginates newest first', async () => {
    const first = await store.list(alice, { limit: 2 });
    assert.equal(first.threads.length, 2); assert.ok(first.nextCursor); assert.equal(first.retentionDays, 30);
    const second = await store.list(alice, { limit: 2, before: first.nextCursor });
    assert.deepEqual(second.threads.map(item => item.title), ['topic 0']); assert.equal(second.nextCursor, null);
  });

  await t.test('expired threads disappear immediately, cannot be continued, and are purged', async () => {
    const { threads } = await store.list(alice);
    clock = new Date(clock.getTime() + 31 * 86400000);
    assert.equal((await store.list(alice)).threads.length, 0);
    await assert.rejects(store.get(alice, threads[0].id), ThreadNotFoundError);
    await assert.rejects(store.append({ userId: alice, threadId: threads[0].id, messages: [{ role: 'user', content: 'revive' }] }), ThreadNotFoundError);
    assert.equal(await store.purgeExpired(), 3);
    assert.equal(Number((await pool.query('SELECT count(*) FROM "AssistantMessage"')).rows[0].count), 0, 'messages cascade');
  });

  await t.test('rename, delete one, delete all, and account deletion cascades', async () => {
    const a = randomUUID(), b = randomUUID();
    await store.append({ userId: alice, threadId: a, messages: [{ role: 'user', content: 'one' }] });
    await store.append({ userId: alice, threadId: b, messages: [{ role: 'user', content: 'two' }] });
    assert.equal((await store.rename(alice, a, '  Domains   setup ')).title, 'Domains setup');
    await store.remove(alice, a);
    await assert.rejects(store.remove(alice, a), ThreadNotFoundError);
    assert.equal(await store.removeAll(alice), 1);
    await store.append({ userId: bob, threadId: randomUUID(), messages: [{ role: 'user', content: 'bob' }] });
    await pool.query('DELETE FROM "User" WHERE id=$1', [bob]);
    assert.equal(Number((await pool.query('SELECT count(*) FROM "AssistantThread"')).rows[0].count), 0);
  });

  assert.equal(threadTitle('x'.repeat(200)).length, 80);
  assert.equal(threadTitle('   '), 'New conversation');
});
