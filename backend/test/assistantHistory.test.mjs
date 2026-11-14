// Saved conversation history: handler persistence, thread-based memory and the history API.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createAssistantHandler } from '../src/assistant/handler.js';
import { createAssistantGateway } from '../src/assistant/gateway/router.js';
import { assistantSettings } from '../src/assistant/gateway/settings.js';
import { AssistantGatewayError } from '../src/assistant/gateway/errors.js';
import { ThreadNotFoundError, messageMeta } from '../src/assistant/conversation/threadStore.js';
import { createGroundedAnswerer } from '../src/assistant/generation/grounding.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';

const user = { kind: 'user', userId: 'u1' };
function fakeThreads() {
  const appended = [];
  return { appended, async append(call) { appended.push(call); if (call.threadId === 'f'.repeat(8) + '-0000-4000-8000-000000000000') throw new ThreadNotFoundError(); return { id: call.threadId, title: 'Greeting', expiresAt: '2026-12-13T00:00:00.000Z', messageCount: 2 }; } };
}

test('a signed-in exchange is saved to its thread; the reply reports it', async () => {
  const threads = fakeThreads(), threadId = randomUUID();
  const handler = createAssistantHandler({ getThreads: async () => threads });
  const result = await handler({ input: { message: 'hello', threadId }, actor: user, requestId: randomUUID() });
  assert.equal(result.code, 'SIMPLE_RESPONSE');
  assert.deepEqual(result.thread, { id: threadId, title: 'Greeting', expiresAt: '2026-12-13T00:00:00.000Z', saved: true });
  assert.equal(threads.appended.length, 1);
  const [{ userId, messages }] = threads.appended;
  assert.equal(userId, 'u1');
  assert.deepEqual(messages.map(item => [item.role, item.content]), [['user', 'hello'], ['assistant', result.message]]);
});

test('guests, missing thread IDs and server faults are never saved', async () => {
  const threads = fakeThreads();
  const handler = createAssistantHandler({ getThreads: async () => threads,
    getExecutor: async () => ({ execute: async () => { throw new AssistantGatewayError('TOOL_UNAVAILABLE', 503, 'Down'); } }) });
  assert.equal((await handler({ input: { message: 'hello', threadId: randomUUID() }, actor: { kind: 'guest' } })).thread, undefined);
  assert.equal((await handler({ input: { message: 'hello' }, actor: user })).thread, undefined);
  const failed = await handler({ input: { message: 'show my top links', threadId: randomUUID() }, actor: user });
  assert.equal(failed.httpStatus, 503); assert.equal(failed.thread, undefined);
  assert.equal(threads.appended.length, 0);
});

test('user-facing errors are saved (a reopened chat shows what happened); confirmations are labelled, tokens never stored', async () => {
  const threads = fakeThreads();
  const handler = createAssistantHandler({ getThreads: async () => threads });
  const clarify = await handler({ input: { message: 'show analytics', threadId: randomUUID() }, actor: user });
  assert.equal(clarify.thread.saved, true);
  const token = 'b'.repeat(64);
  await handler({ input: { message: 'deactivate link abc', threadId: randomUUID(), execution: { idempotencyKey: randomUUID(), confirmationToken: token } }, actor: user });
  assert.equal(threads.appended.at(-1).messages[0].content, 'Confirm the displayed change');
  assert.ok(!JSON.stringify(threads.appended).includes(token));
  assert.deepEqual(messageMeta({ code: 'TOOL_RESULT', tool: 'listMyLinks', data: { confirmationToken: token, links: [] }, suggestions: ['x'] }), { code: 'TOOL_RESULT', tool: 'listMyLinks', suggestions: ['x'] });
});

test('a foreign or expired thread is reported as not saved without breaking the answer', async () => {
  const handler = createAssistantHandler({ getThreads: async () => fakeThreads() });
  const result = await handler({ input: { message: 'hello', threadId: 'f'.repeat(8) + '-0000-4000-8000-000000000000' }, actor: user });
  assert.equal(result.code, 'SIMPLE_RESPONSE');
  assert.deepEqual(result.thread, { id: 'f'.repeat(8) + '-0000-4000-8000-000000000000', saved: false, reason: 'NOT_FOUND' });
});

test('knowledge answers in a saved thread use the thread as memory (continuing days later)', async () => {
  const corpus = await loadPackagedCorpus(), chunk = corpus.chunks.find(item => item.id === 'locations:method');
  let received, redisUsed = false;
  const answer = createGroundedAnswerer({
    corpus, store: { active: async () => ({ id: 'release', corpus_hash: corpus.corpusHash }) },
    retrieve: async () => ({ status: 'evidence', releaseId: 'release', sections: [{ id: chunk.id, text: chunk.text, title: chunk.title }] }),
    provider: { async *streamGroundedAnswer({ history }) { received = history; yield 'Answer [1].'; } },
    budget: { summary: async () => ({}) }, scope: () => 'a'.repeat(64),
    historyStore: { load: async () => { redisUsed = true; return []; }, append: async () => { redisUsed = true; } },
    threadHistory: async ({ userId, threadId }) => (userId === 'u1' && threadId ? [{ role: 'user', content: 'What is QR tracking?' }, { role: 'model', content: 'It marks scans.' }] : []),
  });
  const threadId = randomUUID();
  const result = await answer({ input: { message: 'How accurate is location?', threadId, conversationId: randomUUID() }, route: { category: 'KNOWLEDGE' }, requestId: randomUUID(), actor: user });
  assert.equal(result.data.answerMode, 'grounded-single-call-with-memory');
  assert.deepEqual(received.map(item => item.content), ['What is QR tracking?', 'It marks scans.']);
  assert.equal(redisUsed, false, 'the saved thread replaces the short-lived Redis memory');
  // Guests keep the Redis path.
  await answer({ input: { message: 'How accurate is location?', threadId, conversationId: randomUUID() }, route: { category: 'KNOWLEDGE' }, requestId: randomUUID(), actor: { kind: 'guest' }, networkKey: 'ip' });
  assert.equal(redisUsed, true);
});

async function gateway(t, { actor = user, store } = {}) {
  const app = express();
  app.use('/api/assistant/v2', createAssistantGateway({
    settings: { ...assistantSettings({}), enabled: true },
    getAdmission: async () => ({ edge: async () => {}, actor: async () => {} }),
    resolveIdentity: async () => actor,
    handler: async () => ({ success: true, message: 'x' }),
    getThreads: async () => store,
    capabilities: { history: true, historyRetentionDays: 30 },
  }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/api/assistant/v2`;
  return (path, options = {}) => fetch(base + path, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
}

test('history API: list, open, rename, delete one, clear all — all scoped to the signed-in user', async t => {
  const calls = [];
  const id = randomUUID();
  const store = {
    list: async (userId, options) => { calls.push(['list', userId, options]); return { threads: [{ id, title: 'T' }], nextCursor: null, retentionDays: 30 }; },
    get: async (userId, threadId) => { calls.push(['get', userId, threadId]); if (threadId !== id) throw new ThreadNotFoundError(); return { id, messages: [] }; },
    rename: async (userId, threadId, title) => { calls.push(['rename', userId, threadId, title]); return { id, title }; },
    remove: async (userId, threadId) => { calls.push(['remove', userId, threadId]); },
    removeAll: async userId => { calls.push(['removeAll', userId]); return 3; },
  };
  const call = await gateway(t, { store });
  assert.equal((await (await call('/capabilities')).json()).historyRetentionDays, 30);
  const list = await call('/threads?limit=10');
  assert.equal(list.status, 200); assert.equal((await list.json()).data.threads[0].id, id);
  assert.deepEqual(calls.at(-1), ['list', 'u1', { limit: 10, before: undefined }]);
  assert.equal((await call('/threads?limit=0')).status, 400);
  assert.equal((await call('/threads?before=yesterday')).status, 400);
  assert.equal((await call(`/threads/${id}`)).status, 200);
  const missing = await call(`/threads/${randomUUID()}`);
  assert.equal(missing.status, 404); assert.equal((await missing.json()).code, 'THREAD_NOT_FOUND');
  const renamed = await call(`/threads/${id}`, { method: 'PATCH', body: JSON.stringify({ title: 'Domains' }) });
  assert.equal(renamed.status, 200); assert.deepEqual(calls.at(-1), ['rename', 'u1', id, 'Domains']);
  assert.equal((await call(`/threads/${id}`, { method: 'PATCH', body: JSON.stringify({ title: '' }) })).status, 400);
  assert.equal((await call(`/threads/${id}`, { method: 'PATCH', body: JSON.stringify({ title: 'x', userId: 'other' }) })).status, 400);
  assert.equal((await (await call(`/threads/${id}`, { method: 'DELETE' })).json()).data.deleted, 1);
  assert.equal((await (await call('/threads', { method: 'DELETE' })).json()).data.deleted, 3);
  assert.ok(calls.every(entry => entry[1] === 'u1'), 'every store call is scoped to the authenticated user');
});

test('history API requires sign-in', async t => {
  const call = await gateway(t, { actor: { kind: 'guest' }, store: { list: async () => { throw Error('must not run'); } } });
  const response = await call('/threads');
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, 'AUTH_REQUIRED');
});
