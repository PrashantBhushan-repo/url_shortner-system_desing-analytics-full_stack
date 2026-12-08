// C21: short-lived analytics answer cache. Run: node --test test/analyticsCache.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyticsCacheKey, cachedAnalytics, normalizeRange, retentionKey } from '../src/services/analyticsCache.js';

function fakeRedis() {
  const store = new Map();
  return { store, sets: [], async get(key) { return store.has(key) ? store.get(key) : null; },
    async set(key, value, mode, ttl) { this.sets.push({ key, mode, ttl }); store.set(key, value); return 'OK'; } };
}

const now = Date.UTC(2026, 11, 8, 12);
const parts = { operation: 'overview', urlId: '42', clicks: 10n, range: '30d', cutoff: null, now };

test('the key changes with every saved click, range, plan retention and link', () => {
  const key = analyticsCacheKey(parts);
  assert.equal(key, 'analytics:v1:overview:42:10:30d:all');
  assert.notEqual(analyticsCacheKey({ ...parts, clicks: 11n }), key);
  assert.notEqual(analyticsCacheKey({ ...parts, range: '24h' }), key);
  assert.notEqual(analyticsCacheKey({ ...parts, urlId: '43' }), key);
  assert.notEqual(analyticsCacheKey({ ...parts, operation: 'geo' }), key);
  const thirtyDays = new Date(now - 30 * 86400000);
  assert.equal(retentionKey(thirtyDays, now), '30');
  assert.notEqual(analyticsCacheKey({ ...parts, cutoff: thirtyDays }), key);
  // The same plan a few seconds later still shares the entry.
  assert.equal(retentionKey(new Date(now - 30 * 86400000 + 5000), now), '30');
});

test('unknown ranges share the 7-day entry (they are answered as 7 days)', () => {
  assert.equal(normalizeRange(undefined), '7d');
  assert.equal(normalizeRange('1y'), '7d');
  assert.equal(normalizeRange(['7d', '30d']), '7d');
  assert.equal(normalizeRange('24h'), '24h');
});

test('a miss computes and stores the JSON with the TTL; a hit returns the stored text without computing', async () => {
  const redis = fakeRedis();
  let computed = 0;
  const compute = async () => { computed += 1; return { totalClicks: 10, when: new Date(0) }; };
  const first = await cachedAnalytics(parts, compute, { redis, ttl: 30 });
  assert.equal(first.hit, false);
  assert.deepEqual(JSON.parse(first.json), { totalClicks: 10, when: '1970-01-01T00:00:00.000Z' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(redis.sets.map(({ mode, ttl }) => [mode, ttl]), [['EX', 30]]);
  const second = await cachedAnalytics(parts, compute, { redis, ttl: 30 });
  assert.equal(second.hit, true);
  assert.equal(second.json, first.json);
  assert.equal(computed, 1);
  // A new click: new key, computed again.
  assert.equal((await cachedAnalytics({ ...parts, clicks: 11n }, compute, { redis, ttl: 30 })).hit, false);
  assert.equal(computed, 2);
});

test('TTL 0, no Redis, Redis errors, or no click count: always computed', async () => {
  let computed = 0;
  const compute = async () => { computed += 1; return { ok: true }; };
  const redis = fakeRedis();
  await cachedAnalytics(parts, compute, { redis, ttl: 0 });
  await cachedAnalytics(parts, compute, { redis: null, ttl: 30 });
  await cachedAnalytics({ ...parts, clicks: undefined }, compute, { redis, ttl: 30 });
  const broken = { async get() { throw new Error('down'); }, async set() { throw new Error('down'); } };
  const result = await cachedAnalytics(parts, compute, { redis: broken, ttl: 30 });
  assert.equal(result.hit, false);
  assert.equal(computed, 4);
  assert.equal(redis.store.size, 0);
});
