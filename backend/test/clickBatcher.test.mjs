import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateRollups, createClickBatcher } from '../worker/clickBatcher.js';

// The old per-click logic (worker before Stage 4): create with the click's values, or update counters and the
// top_* fields under the same conditions as the old prisma upserts.
function applyOneByOne(existing, e, keyOf) {
  const key = `${e.urlId}|${keyOf(e)}`;
  const row = existing.get(key);
  if (!row) {
    existing.set(key, { total: e.total, unique: e.unique, bot: e.bot, topCountry: e.country || 'Unknown', topReferrer: e.referrerHost, topDevice: e.deviceType });
    return;
  }
  row.total += e.total; row.unique += e.unique; row.bot += e.bot;
  if (e.country && e.country !== 'Unknown') row.topCountry = e.country;
  if (e.referrerHost && e.referrerHost !== 'Direct' && e.referrerHost !== 'Unknown') row.topReferrer = e.referrerHost;
  if (e.deviceType) row.topDevice = e.deviceType;
}

// The new batched SQL: INSERT the aggregated row, or ON CONFLICT add counters and keep "known" top_* values.
function applyBatch(existing, rows) {
  for (const r of rows) {
    const key = `${r.urlId}|${r.bucket}`;
    const row = existing.get(key);
    if (!row) { existing.set(key, { total: r.total, unique: r.unique, bot: r.bot, topCountry: r.topCountry, topReferrer: r.topReferrer, topDevice: r.topDevice }); continue; }
    row.total += r.total; row.unique += r.unique; row.bot += r.bot;
    if (r.topCountry != null && r.topCountry !== 'Unknown') row.topCountry = r.topCountry;
    if (r.topReferrer != null && !['', 'Direct', 'Unknown'].includes(r.topReferrer)) row.topReferrer = r.topReferrer;
    row.topDevice = r.topDevice ?? row.topDevice;
  }
}

function randomClicks(n, seed) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const out = [];
  for (let i = 0; i < n; i++) {
    const bot = rnd() < 0.1, unique = rnd() < 0.5;
    const bucketStart = new Date(Date.UTC(2026, 10, 27 + Math.floor(rnd() * 2), Math.floor(rnd() * 3)));
    const bucketDate = new Date(bucketStart); bucketDate.setUTCHours(0, 0, 0, 0);
    out.push({
      urlId: BigInt(1 + Math.floor(rnd() * 3)), bucketStart, bucketDate,
      total: bot ? 0 : 1, unique: !bot && unique ? 1 : 0, bot: bot ? 1 : 0,
      country: pick([undefined, '', 'Unknown', 'India', 'United States', 'Germany']),
      referrerHost: pick(['', 'Direct', 'Unknown', 'Google Search', 'LinkedIn', 'example.org']),
      deviceType: pick(['desktop', 'smartphone', 'tablet']),
    });
  }
  return out;
}

test('batched rollups equal applying the clicks one by one (hourly and daily, with existing rows)', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const clicks = randomClicks(1 + (seed % 60), seed);
    for (const [name, keyOf] of [['hourly', (e) => e.bucketStart.toISOString()], ['daily', (e) => e.bucketDate.toISOString().slice(0, 10)]]) {
      // Some rows already exist before the batch (from earlier clicks), some are new.
      const earlier = randomClicks(5, seed + 1000);
      const sequential = new Map(), batched = new Map();
      for (const e of earlier) { applyOneByOne(sequential, e, keyOf); applyOneByOne(batched, e, keyOf); }
      for (const e of clicks) applyOneByOne(sequential, e, keyOf);
      // Split into several batches, as the batcher would.
      for (let i = 0; i < clicks.length; i += 7) applyBatch(batched, aggregateRollups(clicks.slice(i, i + 7))[name]);
      assert.deepEqual([...batched].sort(), [...sequential].sort(), `seed ${seed} ${name}`);
    }
  }
});

test('batcher writes in batches, one at a time, and resolves or rejects every job', async () => {
  const writes = [];
  let active = 0, maxActive = 0;
  const batcher = createClickBatcher({
    maxBatch: 10, maxWaitMs: 5,
    write: async (items) => { active++; maxActive = Math.max(maxActive, active); writes.push(items.length); await new Promise((r) => setTimeout(r, 10)); active--; if (items.includes('bad')) throw new Error('db down'); },
  });
  const ok = await Promise.allSettled(Array.from({ length: 35 }, (_, i) => batcher.add(i)));
  assert.equal(ok.filter((r) => r.status === 'fulfilled').length, 35);
  assert.equal(writes.reduce((a, b) => a + b, 0), 35);
  assert.ok(Math.max(...writes) <= 10);
  assert.equal(maxActive, 1, 'never two writes at once');
  const failed = await Promise.allSettled([batcher.add('bad'), batcher.add('x')]);
  assert.ok(failed.every((r) => r.status === 'rejected'), 'a failed batch fails every job in it (BullMQ retries them)');
});

test('clicks per link for the stored counter: every click counted once, links in a fixed order', async () => {
  const { countByUrl } = await import('../worker/clickBatcher.js');
  const items = [5n, 2n, 5n, 9n, 2n, 5n].map((urlId) => ({ rollup: { urlId } }));
  assert.deepEqual(countByUrl(items), [[2n, 2n], [5n, 3n], [9n, 1n]]);
  assert.equal(countByUrl(items).reduce((a, [, n]) => a + n, 0n), BigInt(items.length));
});
