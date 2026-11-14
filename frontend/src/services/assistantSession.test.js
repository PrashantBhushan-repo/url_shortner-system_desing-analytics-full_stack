import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantSession, assistantIdentityKey } from './assistantSession.js';
import { displayData, normalizeAssistantResponse, safeInternalHref, safeWebHref } from './assistantClient.js';

const answer = patch => ({ message: 'Done', code: 'TOOL_RESULT', outcome: 'ANSWER', success: true, ...patch });
const response = patch => ({ answer: answer(patch), status: 200 });
const uuid = () => crypto.randomUUID();

test('source/navigation/QR rendering rejects executable and external sources without accepting model markup', () => {
  for (const href of ['javascript:alert(1)', '//evil.invalid/help', '/\\evil.invalid', '/admin', '/help\n']) assert.equal(safeInternalHref(href), null);
  assert.equal(safeInternalHref('/help#qr'), '/help#qr');
  assert.equal(safeInternalHref('/billing'), '/billing'); assert.equal(safeInternalHref('/#tools'), '/#tools');
  assert.equal(safeInternalHref('/auth?next=%2Fdashboard'), '/auth?next=%2Fdashboard');
  for (const href of ['javascript:alert(1)', 'data:text/html,hi', 'https://user:pass@example.invalid']) assert.equal(safeWebHref(href), null);
  const normalized = normalizeAssistantResponse(answer({ message: '<img src=x onerror=alert(1)>', sources: [{ href: '//evil.invalid', title: 'bad' }, { href: '/help#qr', title: 'QR' }], actions: [{ type: 'navigate', href: 'javascript:hi' }], data: { confirmationToken: 'private', password: 'private', nested: { secret: 'private', count: 2 }, qrDataUrl: 'data:image/svg+xml,<svg/>' } }));
  assert.equal(normalized.message, '<img src=x onerror=alert(1)>');
  assert.equal(normalized.sources.length, 1); assert.equal(normalized.actions.length, 0); assert.equal(normalized.qr, null);
  assert.equal(JSON.stringify(normalized.data).includes('private'), false);
  assert.deepEqual(displayData({ nested: { token: 'secret', count: 2 } }), { nested: { count: 2 } });
  assert.deepEqual(normalizeAssistantResponse(answer({ outcome: 'AUTH_REQUIRED' })).actions, [{ label: 'Sign in', href: '/auth' }]);
});

test('retries preserve original message, conversation and idempotency key; no automatic retry', async () => {
  const requests = []; let count = 0;
  const session = createAssistantSession({ send: async payload => { requests.push(payload); if (!count++) throw Object.assign(Error('Lost response'), { transport: true }); return response(); } });
  await session.ask('Create a short link for https://example.invalid');
  assert.equal(requests.length, 1); assert.ok(session.getSnapshot().retry);
  await session.retry();
  assert.deepEqual(requests[1], requests[0]); assert.equal(session.getSnapshot().messages.filter(item => item.role === 'user').length, 1);
  assert.equal(session.getSnapshot().retry, null); session.dispose();
});

test('exact confirmation preserves prepared request and expiry denies dispatch', async () => {
  let clock = 10000; const requests = [];
  const preview = { token: 'a'.repeat(64), expiresAt: new Date(clock + 1000).toISOString(), action: 'deactivateLink', link: { shortCode: 'hello', longUrl: 'https://example.invalid' }, patch: {} };
  const session = createAssistantSession({ now: () => clock, send: async payload => { requests.push(payload); return payload.execution.confirmationToken ? response() : response({ outcome: 'CONFIRM', confirmation: preview }); } });
  await session.ask('Deactivate link hello');
  await session.ask('yes'); assert.equal(requests.length, 1);
  await session.confirm();
  assert.equal(requests[1].message, requests[0].message);
  assert.equal(requests[1].execution.idempotencyKey, requests[0].execution.idempotencyKey);
  assert.equal(requests[1].execution.confirmationToken, preview.token);
  await session.ask('Deactivate link hello'); clock += 2000; await session.confirm();
  assert.equal(requests.length, 3); assert.match(session.getSnapshot().error, /expired/); session.dispose();
});

test('stopped, reset and previous-account responses cannot enter a new conversation', async () => {
  let release, current = true, signal;
  const session = createAssistantSession({ isCurrent: () => current, send: (_payload, value) => { signal = value; return new Promise(resolve => { release = resolve; }); } });
  const first = session.ask('hello'); session.cancel(); assert.equal(signal.aborted, true);
  const retryKey = session.getSnapshot().retry.execution.idempotencyKey;
  assert.ok(retryKey); release(response({ message: 'Old cancelled response' })); await first;
  assert.equal(session.getSnapshot().messages.length, 1);
  const previousConversation = session.getSnapshot().conversationId;
  const second = session.ask('hello again'); session.reset(); release(response({ message: 'Old reset response' })); await second;
  assert.notEqual(session.getSnapshot().conversationId, previousConversation); assert.deepEqual(session.getSnapshot().messages, []);
  const third = session.ask('private question'); current = false; release(response({ message: 'Old account secret' })); await third;
  assert.equal(session.getSnapshot().messages.some(item => item.message === 'Old account secret'), false); session.dispose();
});

test('one request at a time and cooldown survive new conversation', async () => {
  let clock = 1000, calls = 0, release;
  const session = createAssistantSession({ now: () => clock, send: () => { calls++; return new Promise(resolve => { release = resolve; }); } });
  const pending = session.ask('hello'); await session.ask('hello'); assert.equal(calls, 1);
  release({ answer: answer({ success: false, code: 'RATE_LIMITED' }), status: 429, retryAfter: 5 }); await pending;
  session.reset(); await session.ask('again'); assert.equal(calls, 1);
  clock += 6000; const next = session.ask('again'); release(response()); await next; assert.equal(calls, 2); session.dispose();
});

test('context is bounded in memory and never sends transcripts or private results', async () => {
  const requests = [];
  const session = createAssistantSession({ send: async payload => { requests.push(payload); return response({ data: { private: 'Only this response' } }); } });
  for (let index = 0; index < 40; index++) await session.ask(`question ${index}`);
  assert.equal(session.getSnapshot().messages.length, 60);
  assert.ok(requests.every(payload => !payload.context && !JSON.stringify(payload).includes('Only this response')));
  session.dispose(); await session.ask('after dispose'); assert.equal(requests.length, 40);
});

test('UI identity resets on session/version/account change but not ordinary refresh', () => {
  const token = claims => `unused.${btoa(JSON.stringify(claims))}.unused`;
  const user = { id: 'one' }, claims = { userId: 'one', sessionId: 'session-one', tokenVersion: 2 };
  assert.equal(assistantIdentityKey(user, token({ ...claims, iat: 1 }), 0), assistantIdentityKey(user, token({ ...claims, iat: 2 }), 0));
  for (const change of [{ sessionId: 'new' }, { tokenVersion: 3 }, { userId: 'two' }]) {
    assert.notEqual(assistantIdentityKey(user, token(claims), 0), assistantIdentityKey(change.userId ? { id: 'two' } : user, token({ ...claims, ...change }), 0));
  }
  assert.notEqual(assistantIdentityKey(user, token(claims), 0), assistantIdentityKey(user, token(claims), 1));
  assert.match(assistantIdentityKey(null, null, 1), /^guest:/); assert.ok(uuid());
});

// ── Streaming ─────────────────────────────────────────────────────────────────
import { readEventStream, streamAssistantRequest } from './assistantClient.js';

const sseBody = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')).body;

test('streamed deltas build a draft that is replaced by the final answer', async () => {
  const drafts = [];
  const session = createAssistantSession({ send: async (_payload, _signal, { onDelta }) => {
    onDelta('Hello '); onDelta('world [1]');
    await new Promise(resolve => setTimeout(resolve, 60));
    return response({ message: 'Hello world [1]', code: 'GROUNDED_ANSWER' });
  } });
  session.subscribe(() => drafts.push(session.getSnapshot().draft));
  await session.ask('How does QR work?');
  assert.ok(drafts.includes('Hello world [1]'), 'draft is emitted while streaming');
  const snapshot = session.getSnapshot();
  assert.equal(snapshot.draft, '');
  assert.equal(snapshot.messages.at(-1).message, 'Hello world [1]');
  session.dispose();
});

test('stopping mid-stream keeps the partial answer, marked incomplete, and offers a retry', async () => {
  let release;
  const session = createAssistantSession({ send: (_payload, signal, { onDelta }) => new Promise((_, reject) => {
    onDelta('Partial text'); release = () => {}; signal.addEventListener('abort', () => reject(Object.assign(Error('aborted'), { code: 'ERR_CANCELED' })));
  }) });
  const pending = session.ask('Explain analytics');
  await new Promise(resolve => setTimeout(resolve, 60));
  session.cancel(); await pending; void release;
  const last = session.getSnapshot().messages.at(-1);
  assert.equal(last.partial, true); assert.equal(last.message, 'Partial text');
  assert.ok(session.getSnapshot().retry);
  session.dispose();
});

test('SSE reader parses split frames and ignores malformed lines', async () => {
  const encoder = new TextEncoder();
  const chunks = ['data: {"type":"delta","te', 'xt":"a"}\n\ndata: not-json\n\n', 'data: {"type":"done","code":"X"}\n\n'];
  const body = new ReadableStream({ start(controller) { chunks.forEach(chunk => controller.enqueue(encoder.encode(chunk))); controller.close(); } });
  const events = []; await readEventStream(body, event => events.push(event));
  assert.deepEqual(events, [{ type: 'delta', text: 'a' }, { type: 'done', code: 'X' }]);
});

test('streamAssistantRequest forwards deltas, returns the done envelope and handles JSON admission errors', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  const deltas = [];
  globalThis.fetch = async () => new Response(sseBody([
    { type: 'delta', text: 'Use ' }, { type: 'delta', text: 'QR codes [1].' },
    { type: 'done', success: true, outcome: 'ANSWER', code: 'GROUNDED_ANSWER', message: 'Use QR codes [1].', sources: [{ ref: 1, title: 'QR', href: '/help#qr' }], suggestions: ['List my links'], requestId: 'r1', httpStatus: 200 },
  ]), { headers: { 'content-type': 'text/event-stream' } });
  const result = await streamAssistantRequest({ message: 'qr?' }, new AbortController().signal, { onDelta: text => deltas.push(text) });
  assert.deepEqual(deltas, ['Use ', 'QR codes [1].']);
  assert.equal(result.status, 200); assert.equal(result.answer.code, 'GROUNDED_ANSWER');
  assert.equal(result.answer.sources[0].ref, 1); assert.deepEqual(result.answer.suggestions, ['List my links']);

  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, outcome: 'RATE_LIMITED', code: 'RATE_LIMITED', message: 'Slow down', requestId: 'r2' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '12' } });
  const limited = await streamAssistantRequest({ message: 'x' }, new AbortController().signal);
  assert.equal(limited.status, 429); assert.equal(limited.retryAfter, 12); assert.equal(limited.answer.code, 'RATE_LIMITED');

  globalThis.fetch = async () => { throw TypeError('network down'); };
  await assert.rejects(streamAssistantRequest({ message: 'x' }, new AbortController().signal), error => error.transport === true);
});

// ── Saved conversation history ───────────────────────────────────────────────
import { getAssistantThread } from './assistantClient.js';
import { expiryLabel, historyGroup } from './assistantHistoryFormat.js';

test('signed-in sessions send a saved-thread id; guests never do', async () => {
  const sent = [];
  const send = async payload => { sent.push(payload); return response({ thread: { id: payload.threadId, saved: true, title: 'Hello' } }); };
  const saved = createAssistantSession({ send, history: true });
  await saved.ask('Hello');
  assert.match(sent[0].threadId, /^[0-9a-f-]{36}$/);
  assert.equal(saved.getSnapshot().threadTitle, 'Hello');
  assert.equal(saved.getSnapshot().savedCount, 1, 'history list is told to refresh');
  const guest = createAssistantSession({ send });
  await guest.ask('Hello');
  assert.equal('threadId' in sent[1], false);
  saved.dispose(); guest.dispose();
});

test('opening a saved thread restores messages and continues it with fresh short-term context', async () => {
  const sent = [];
  const session = createAssistantSession({ history: true, send: async payload => { sent.push(payload); return response({ thread: { id: payload.threadId, saved: true, title: 'Domains' } }); } });
  const before = session.getSnapshot().conversationId;
  const thread = { id: '11111111-1111-4111-8111-111111111111', title: 'Domains', messages: [{ role: 'user', message: 'How do domains work?' }, { role: 'assistant', message: 'Add a CNAME [1].', sources: [] }] };
  session.openThread(thread);
  const opened = session.getSnapshot();
  assert.equal(opened.threadId, thread.id); assert.equal(opened.threadTitle, 'Domains');
  assert.deepEqual(opened.messages.map(item => item.message), ['How do domains work?', 'Add a CNAME [1].']);
  assert.notEqual(opened.conversationId, before);
  await session.ask('And SSL?');
  assert.equal(sent[0].threadId, thread.id, 'new messages continue the saved thread');
  assert.equal(session.getSnapshot().messages.length, 4);
  session.forgetThread('other'); assert.equal(session.getSnapshot().threadId, thread.id);
  session.forgetThread(thread.id); assert.notEqual(session.getSnapshot().threadId, thread.id, 'deleting the open thread starts a new one');
  assert.equal(session.getSnapshot().messages.length, 0);
  session.dispose();
});

test('an expired thread and a reached turn limit are handled without losing the answer', async () => {
  let reply = {};
  const session = createAssistantSession({ history: true, send: async payload => response({ ...reply(payload) }) });
  const { threadId, conversationId } = session.getSnapshot();
  reply = payload => ({ thread: { id: payload.threadId, saved: false, notFound: true } });
  await session.ask('hello');
  assert.notEqual(session.getSnapshot().threadId, threadId);
  assert.match(session.getSnapshot().notice, /expired or was deleted/);
  assert.equal(session.getSnapshot().messages.at(-1).message, 'Done');
  reply = () => ({ contextLimit: true });
  await session.ask('again');
  assert.notEqual(session.getSnapshot().conversationId, conversationId, 'context rotates at the turn limit');
  assert.equal(session.getSnapshot().notice, '');
  session.dispose();
});

test('saved threads load as chat messages; stored answers never carry live data or tokens', async t => {
  const { default: API } = await import('./urlApi.js');
  const original = API.get; t.after(() => { API.get = original; });
  API.get = async () => ({ data: { data: {
    id: '22222222-2222-4222-8222-222222222222', title: 'QR', messageCount: 2, updatedAt: '2026-11-13T10:00:00Z', expiresAt: '2026-12-13T10:00:00Z',
    messages: [{ role: 'user', content: 'qr?' }, { role: 'assistant', content: 'Scans count [1].', code: 'GROUNDED_ANSWER', sources: [{ ref: 1, title: 'QR', href: '/help#qr' }, { title: 'x', href: 'javascript:alert(1)' }] }, { role: 'system', content: 'ignored' }],
  } } });
  const thread = await getAssistantThread('22222222-2222-4222-8222-222222222222');
  assert.deepEqual(thread.messages.map(item => item.role), ['user', 'assistant']);
  assert.equal(thread.messages[1].sources.length, 1, 'unsafe sources are dropped');
  assert.equal(thread.messages[1].data, null, "saved answers have no live result data");
  await assert.rejects(getAssistantThread('../admin'));
});

test('history labels group by recency and show remaining retention', () => {
  const now = new Date('2026-11-13T15:00:00').getTime();
  assert.equal(historyGroup('2026-11-13T09:00:00', now), 'Today');
  assert.equal(historyGroup('2026-11-12T09:00:00', now), 'Yesterday');
  assert.equal(historyGroup('2026-11-09T09:00:00', now), 'Previous 7 days');
  assert.equal(historyGroup('2026-10-20T09:00:00', now), 'Previous 30 days');
  assert.equal(historyGroup('2026-01-01T09:00:00', now), 'Older');
  assert.equal(expiryLabel(new Date(now + 3.2 * 86400000).toISOString(), now), 'Expires in 4 days');
  assert.equal(expiryLabel(new Date(now + 3600000).toISOString(), now), 'Expires today');
  assert.equal(expiryLabel(new Date(now + 86400001).toISOString(), now), 'Expires in 2 days');
});
