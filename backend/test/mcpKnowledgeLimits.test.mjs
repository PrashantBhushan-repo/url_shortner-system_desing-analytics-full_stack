// A4 + A9 (docs/assistant/IMPROVEMENT_PLAN.md): the MCP knowledge tool reads the approved corpus (not the old
// hand-written registry, never platform-wide metrics), and MCP sessions are bounded. No database needed.
// Run: node --experimental-test-module-mocks --test test/mcpKnowledgeLimits.test.mjs
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

process.env.MCP_MAX_SESSIONS_PER_USER = '2';
process.env.MCP_SESSION_IDLE_MINUTES = '30';

const planDoc = { id: 'dynamic-subscription-plans', title: 'Live Platform Subscription Plans', content: '* **PRO PLAN**: ₹499/month' };
mock.module('../src/mcp/knowledge/dynamicRegistry.js', { namedExports: { dynamicKnowledgeRegistry: { dynamicDocs: [planDoc], async sync() {} } } });
mock.module('../src/mcp/observability/mcpLogger.js', { namedExports: { mcpLogger: { logInvocation() {} } } });

let authImpl = async key => ({ user: { id: key === 'k-other' ? 'u2' : 'u1' } });
mock.module('../src/mcp/auth/mcpAuth.js', { namedExports: { authenticateApiKey: key => authImpl(key) } });
mock.module('../src/mcp/createMcpServer.js', { namedExports: { createMcpServer: async () => ({ async connect() {} }) } });
mock.module('@modelcontextprotocol/sdk/server/sse.js', { namedExports: { SSEServerTransport: class { constructor() { this.sessionId = randomUUID(); } close() {} async handlePostMessage(_req, res) { res.status(202).json({ ok: true }); } } } });

const { registerKnowledgeLayer } = await import('../src/mcp/knowledge/index.js');
const { registerSemanticSearch } = await import('../src/assistant/knowledge/sharedSearch.js');
const { handleSseConnection, handlePostMessage, sweepMcpSessions, mcpSessionStats } = await import('../src/mcp/transports/sse.transport.js');

function fakeServer() {
  const s = { tools: {}, resources: {} };
  s.tool = (name, _d, _schema, handler) => { s.tools[name] = handler; };
  s.resource = (name, _uri, handler) => { s.resources[name] = handler; };
  registerKnowledgeLayer(s, { userId: 'u1', requestId: randomUUID(), clientType: 'sse' });
  return s;
}
const call = async (s, args) => JSON.parse((await s.tools.search_knowledge_base(args)).content[0].text);

// ── A4 ───────────────────────────────────────────────────────────────────────
test('A4: MCP search returns approved-corpus sections with article ids and help links', async () => {
  registerSemanticSearch(null);
  const r = await call(fakeServer(), { query: 'Do repeated clicks count as unique visitors?', limit: 3 });
  assert.equal(r.source, 'approved-help-corpus');
  assert.equal(r.method, 'lexical');
  assert.ok(r.sections.length > 0);
  assert.ok(r.sections.some(s => s.articleId === 'unique-visitors'), JSON.stringify(r.sections.map(s => s.articleId)));
  for (const s of r.sections) { assert.ok(s.articleId && s.sectionId && s.text); }
  assert.equal(r.livePlans, undefined, 'plan prices only for plan questions');
});

test('A4: old registry content and platform-wide metrics are gone; live plan prices stay for plan questions', async () => {
  const s = fakeServer();
  const r = await call(s, { query: 'What plans and pricing are available?' });
  assert.match(r.livePlans.content, /PRO PLAN/);
  const text = JSON.stringify(await call(s, { query: 'total links total clicks system telemetry scale' }));
  assert.doesNotMatch(text, /Total Short Links Shortened|Live Platform Health|HyperLogLog/);
  await assert.rejects(s.resources['knowledge-doc'](new URL('pburls://knowledge/docs/dynamic-system-metrics'), { docId: 'dynamic-system-metrics' }), /not found/);
  await assert.rejects(s.resources['knowledge-doc'](new URL('pburls://knowledge/docs/url-shortening-redirection-qr'), { docId: 'url-shortening-redirection-qr' }), /not found/, 'old hand-written article id');
  const doc = await s.resources['knowledge-doc'](new URL('pburls://knowledge/docs/unique-visitors'), { docId: 'unique-visitors' });
  assert.match(doc.contents[0].text, /^# /);
});

test('A4: uses the hybrid retriever (budget-scoped to the user) when the assistant runtime is on; falls back on failure', async () => {
  const seen = [];
  registerSemanticSearch(async () => ({
    scope: actor => { seen.push(actor); return 'a'.repeat(64); },
    retrieve: async () => ({ status: 'evidence', releaseId: 'rel-1', sections: [{ id: 'locations:method' }] }),
  }));
  const r = await call(fakeServer(), { query: 'How is visitor location estimated?' });
  assert.equal(r.method, 'hybrid');
  assert.equal(r.release, 'rel-1');
  assert.equal(r.sections[0].articleId, 'locations');
  assert.deepEqual(seen[0], { kind: 'user', userId: 'u1' });

  registerSemanticSearch(async () => ({ scope: () => 'a'.repeat(64), retrieve: async () => { throw Error('budget exhausted'); } }));
  const fallback = await call(fakeServer(), { query: 'How is visitor location estimated?' });
  assert.equal(fallback.method, 'lexical');
  assert.ok(fallback.sections.length > 0);

  registerSemanticSearch(async () => ({ scope: () => 'a'.repeat(64), retrieve: async () => ({ status: 'insufficient_evidence', releaseId: 'rel-1', sections: [] }) }));
  const none = await call(fakeServer(), { query: 'Does PBUrls accept Bitcoin?' });
  assert.equal(none.found, false);
  assert.match(none.message, /does not cover/);
  registerSemanticSearch(null);
});

// ── A9 ───────────────────────────────────────────────────────────────────────
const fakeRes = () => { const r = { headers: {}, statusCode: 200, body: null, headersSent: false };
  r.setHeader = (k, v) => { r.headers[k] = v; }; r.status = c => { r.statusCode = c; return r; }; r.json = b => { r.body = b; r.headersSent = true; return r; }; return r; };
const fakeReq = (key, query = {}) => ({ query, headers: { 'x-api-key': key }, on() {}, body: {} });

test('A9: API keys are accepted only in headers; a key in the URL is rejected without being looked up', async () => {
  let looked = 0;
  const saved = authImpl;
  authImpl = async () => { looked++; return { user: { id: 'u9' } }; };
  const inUrl = fakeRes();
  await handleSseConnection({ query: { apiKey: 'snap_x' }, headers: {}, on() {} }, inUrl);
  assert.equal(inUrl.statusCode, 400);
  assert.match(inUrl.body.error, /no longer accepted/);
  const missing = fakeRes();
  await handleSseConnection({ query: {}, headers: {}, on() {} }, missing);
  assert.equal(missing.statusCode, 401);
  const bearer = fakeRes();
  await handleSseConnection({ query: {}, headers: { authorization: 'Bearer snap_y' }, on() {} }, bearer);
  assert.equal(bearer.statusCode, 200);
  assert.equal(looked, 1, 'only the header request reached key lookup');
  sweepMcpSessions(Date.now() + 25 * 60 * 60 * 1000);
  authImpl = saved;
});

test('A9: per-user session cap (429), other users unaffected, idle sessions are swept', async () => {
  const opened = [];
  for (let i = 0; i < 2; i++) { const res = fakeRes(); await handleSseConnection(fakeReq('k1'), res); assert.equal(res.statusCode, 200); opened.push(res); }
  const third = fakeRes();
  await handleSseConnection(fakeReq('k1'), third);
  assert.equal(third.statusCode, 429);
  assert.equal(third.headers['Retry-After'], '60');
  const other = fakeRes();
  await handleSseConnection(fakeReq('k-other'), other);
  assert.equal(other.statusCode, 200);
  assert.equal(mcpSessionStats().total, 3);
  sweepMcpSessions(Date.now() + 31 * 60 * 1000);
  assert.equal(mcpSessionStats().total, 0, 'idle sessions closed');
});

test('A9: server faults return a generic message; auth errors keep theirs', async () => {
  authImpl = async () => { throw Object.assign(Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2'), {}); };
  const res = fakeRes();
  await handleSseConnection(fakeReq('k1'), res);
  assert.equal(res.statusCode, 500);
  assert.doesNotMatch(JSON.stringify(res.body), /ECONNREFUSED|hunter2|10\.0\.0\.5/);
  authImpl = async () => { throw Object.assign(Error('Invalid or revoked API key.'), { statusCode: 401 }); };
  const unauthorized = fakeRes();
  await handleSseConnection(fakeReq('bad'), unauthorized);
  assert.equal(unauthorized.statusCode, 401);
  assert.match(unauthorized.body.error, /Invalid or revoked/);
  const missing = fakeRes();
  await handlePostMessage({ query: { sessionId: 'nope' }, headers: {} }, missing);
  assert.equal(missing.statusCode, 404);
});
