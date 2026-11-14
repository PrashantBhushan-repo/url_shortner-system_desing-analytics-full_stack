import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { mock, test } from 'node:test';
import express from 'express';

const calls = [];
mock.module('../src/config/config.js', { namedExports: { config: { baseUrl: 'http://localhost:5173', nodeEnv: 'test' } } });
mock.module('../src/middlewares/auth.middleware.js', { namedExports: { authMiddleware: (req, _res, next) => { req.user = { id: 'user-1' }; next(); } } });
mock.module('../src/middlewares/rateLimit.middleware.js', { namedExports: { createLimiter: () => (_req, _res, next) => next() } });
mock.module('../src/config/db.js', { defaultExport: { query: async (sql, args) => {
  calls.push({ sql, args });
  if (/COUNT/.test(sql)) return { rows: [{ count: '0' }] };
  return { rows: [{ id: 5, user_id: args[0], domain: args[1], site_key: args[2], verification_token: args[3], verified: false, install_method: args[4], last_seen_at: null }] };
} } });
const { default: sitesRoutes } = await import('../src/routes/sites.routes.js');

test('POST /api/sites receives a parsed JSON body once mounted the way app.js mounts it', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/sites', sitesRoutes);
  app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/sites`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ domain: 'chatgpt.com', installMethod: 'snippet' }) });
    const body = await response.json();
    assert.equal(response.status, 201, JSON.stringify(body));
    assert.equal(body.data.domain, 'chatgpt.com'); assert.equal(body.data.verified, false);
    assert.equal(body.data.dns.txtName, '_pburls-challenge.chatgpt.com');
    assert.match(body.data.dns.txtValue, /^pburls-site-verification=[a-f0-9]{32}$/);
    assert.equal(calls.find(call => /INSERT INTO "ConnectedSite"/.test(call.sql)).args[1], 'chatgpt.com');
  } finally { server.close(); }
});

test('app.js mounts /api/sites after express.json() so request bodies are parsed', () => {
  const source = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8');
  const json = source.indexOf('app.use(express.json())'), sites = source.indexOf("app.use('/api/sites'");
  assert.ok(json > 0 && sites > json, 'sites routes mounted before the JSON body parser would receive an empty body');
});
