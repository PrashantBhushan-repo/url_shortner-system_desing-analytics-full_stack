import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import * as actual from '../src/services/customDomain.service.js';

let records = [], proof = true, sequence = 0;
mock.module('../src/config/config.js', { namedExports: { config: { baseUrl: 'https://pburls.online' } } });
mock.module('../src/services/planLimitService.js', { namedExports: { hasFeature: async () => true } });
mock.module('../src/services/customDomain.service.js', { namedExports: { ...actual, verifyDnsOwnership: async () => { if (!proof) throw Object.assign(new Error('TXT proof is missing'), { statusCode: 409 }); }, verifyDnsRouting: async () => true } });
mock.module('../src/config/prismaClient.js', { defaultExport: {
  customDomain: { findMany: async () => records, update: async ({ where, data }) => { const row = records.find(item => item.id === where.id); Object.assign(row, data); return row; } },
  user: { findUnique: async () => ({ status: 'ACTIVE' }) }, $disconnect: async () => {},
} });
async function run(...args) {
  const previous = process.argv, lines = [];
  const log = mock.method(console, 'log', value => lines.push(value));
  process.argv = ['node', 'custom-domains.mjs', ...args];
  try { await import(`../scripts/custom-domains.mjs?test=${++sequence}`); return lines.length ? JSON.parse(lines[0]) : null; }
  finally { process.argv = previous; log.mock.restore(); }
}
const active = () => ({ id: 5n, user_id: 'owner', domain: 'go.brand.com', verification_token: 'proof', verified: true, verification_method: actual.DOMAIN_PROOF, tls_ready: true });

test('renewal failures preserve readiness, postpone renewal, and never postpone missing ownership checks', async () => {
  records = [active()]; proof = true;
  await run('status', '5', 'renewal-failed');
  assert.equal(records[0].tls_ready, true);
  const manifest = await run('list');
  assert.deepEqual(manifest, [{ id: '5', domain: 'go.brand.com', retryCertificate: false }]);
  proof = false;
  assert.deepEqual(await run('list'), []);
  assert.equal(records[0].tls_ready, false);
  assert.equal(records[0].tls_error, 'TXT proof is missing');
});
test('initial certificate failures remain unavailable during retry delay; successful activation clears errors', async () => {
  records = [active()]; proof = true;
  await run('status', '5', 'failed');
  assert.equal(records[0].tls_ready, false);
  assert.deepEqual(await run('list'), []);
  records[0].tls_checked_at = new Date(Date.now() - 3600001);
  assert.equal((await run('list'))[0].retryCertificate, true);
  await run('status', '5', 'ready');
  assert.equal(records[0].tls_ready, true); assert.equal(records[0].tls_error, null);
});
