// Batched click writes (performance report: Stage 4, finding F5).
//
// Before: every click job made 3 database round trips of its own (insert the click, upsert its hourly row,
// upsert its daily row). Under load the worker spent ~60% of its CPU in Prisma doing that.
// Now: each job still does its own per-click work (parsing, GeoIP, Redis), then hands its rows to this batcher and
// waits. The batcher writes up to `maxBatch` clicks together, at most `maxWaitMs` after the first one arrived, in ONE
// transaction of 3 statements: one multi-row INSERT of the clicks, and one multi-row upsert each for the hourly and
// daily rollups (clicks for the same link and hour/day are added together first).
//
// Guarantees kept:
// - A job completes only after its click is committed; if the batch fails, every job in it fails and BullMQ retries
//   it, exactly as when the single-click write failed.
// - Rollup results are identical to applying the clicks one by one in order (aggregateRollups, tested in
//   test/clickBatcher.test.mjs): counters add up; top_country / top_referrer keep the last *known* value
//   (country not "Unknown"; referrer not "", "Direct" or "Unknown"), otherwise the existing value, or for a new row
//   the first click's value; top_device is the last click's.
// - One batch is written at a time, so two transactions never update the same rollup rows concurrently.
import { Prisma } from "../src/generated/prisma/index.js";

const countryKnown = (c) => Boolean(c) && c !== "Unknown";
const referrerKnown = (r) => Boolean(r) && r !== "Direct" && r !== "Unknown";

// entries: [{ urlId: BigInt, bucketStart: Date, bucketDate: Date, total, unique, bot, country, referrerHost, deviceType }]
// in the order the clicks were processed. Returns { hourly: [...], daily: [...] }, each sorted by key.
export function aggregateRollups(entries) {
  const build = (keyOf, bucketOf) => {
    const rows = new Map();
    for (const e of entries) {
      const key = `${e.urlId}|${keyOf(e)}`;
      let r = rows.get(key);
      if (!r) {
        r = {
          key, urlId: e.urlId, bucket: bucketOf(e), total: 0, unique: 0, bot: 0,
          firstCountry: e.country || "Unknown", lastKnownCountry: null,
          firstReferrer: e.referrerHost, lastKnownReferrer: null, device: e.deviceType,
        };
        rows.set(key, r);
      }
      r.total += e.total; r.unique += e.unique; r.bot += e.bot;
      if (countryKnown(e.country)) r.lastKnownCountry = e.country;
      if (referrerKnown(e.referrerHost)) r.lastKnownReferrer = e.referrerHost;
      if (e.deviceType) r.device = e.deviceType;
    }
    return [...rows.values()]
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((r) => ({
        urlId: r.urlId, bucket: r.bucket, total: r.total, unique: r.unique, bot: r.bot,
        // Inserted value for a new row; on conflict the SQL keeps the existing value unless this one is "known".
        topCountry: r.lastKnownCountry ?? r.firstCountry,
        topReferrer: r.lastKnownReferrer ?? r.firstReferrer,
        topDevice: r.device,
      }));
  };
  return {
    hourly: build((e) => e.bucketStart.toISOString(), (e) => e.bucketStart.toISOString()),
    daily: build((e) => e.bucketDate.toISOString().slice(0, 10), (e) => e.bucketDate.toISOString().slice(0, 10)),
  };
}

const rollupValues = (rows, cast) => Prisma.join(rows.map((r) => Prisma.sql`(
  ${r.urlId}, ${r.bucket}::${Prisma.raw(cast)}, ${r.total}, ${r.unique}, ${r.bot}, ${r.topCountry}, ${r.topReferrer}, ${r.topDevice}
)`));

// Same rules as the old per-click upserts (see the header).
const ON_CONFLICT_SET = Prisma.raw(`
  total_clicks  = t.total_clicks  + EXCLUDED.total_clicks,
  unique_clicks = t.unique_clicks + EXCLUDED.unique_clicks,
  bot_clicks    = t.bot_clicks    + EXCLUDED.bot_clicks,
  top_country   = CASE WHEN EXCLUDED.top_country IS NOT NULL AND EXCLUDED.top_country <> 'Unknown' THEN EXCLUDED.top_country ELSE t.top_country END,
  top_referrer  = CASE WHEN EXCLUDED.top_referrer IS NOT NULL AND EXCLUDED.top_referrer NOT IN ('', 'Direct', 'Unknown') THEN EXCLUDED.top_referrer ELSE t.top_referrer END,
  top_device    = COALESCE(EXCLUDED.top_device, t.top_device)`);

// Clicks per link in a batch, sorted by link id (a fixed lock order).
export function countByUrl(items) {
  const counts = new Map();
  for (const i of items) counts.set(i.rollup.urlId, (counts.get(i.rollup.urlId) || 0n) + 1n);
  return [...counts].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export async function writeClickBatch(prisma, items) {
  const { hourly, daily } = aggregateRollups(items.map((i) => i.rollup));
  const perUrl = countByUrl(items);
  await prisma.$transaction([
    prisma.click.createMany({ data: items.map((i) => i.click) }),
    // Stored click count per link (C14): every click row, bots included, so it equals COUNT(*) in "Click".
    prisma.$executeRaw`UPDATE "Url" AS u SET clicks_count = u.clicks_count + v.n
      FROM (VALUES ${Prisma.join(perUrl.map(([id, n]) => Prisma.sql`(${id}::bigint, ${n}::bigint)`))}) AS v(id, n)
      WHERE u.id = v.id`,
    prisma.$executeRaw`INSERT INTO "UrlStatsHourly" AS t (url_id, bucket_start, total_clicks, unique_clicks, bot_clicks, top_country, top_referrer, top_device)
      VALUES ${rollupValues(hourly, 'timestamptz')}
      ON CONFLICT (url_id, bucket_start) DO UPDATE SET ${ON_CONFLICT_SET}`,
    prisma.$executeRaw`INSERT INTO "UrlStatsDaily" AS t (url_id, bucket_date, total_clicks, unique_clicks, bot_clicks, top_country, top_referrer, top_device)
      VALUES ${rollupValues(daily, 'date')}
      ON CONFLICT (url_id, bucket_date) DO UPDATE SET ${ON_CONFLICT_SET}`,
  ]);
}

// Collects clicks from concurrent jobs and writes them in batches, one batch at a time.
export function createClickBatcher({ write, maxBatch = 200, maxWaitMs = 20, onBatch = () => {} }) {
  let pending = [];
  let timer = null;
  let writing = null;

  const flush = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (writing || pending.length === 0) return;
    const batch = pending.slice(0, maxBatch);
    pending = pending.slice(batch.length);
    const started = Date.now();
    writing = (async () => {
      try {
        await write(batch.map((p) => p.item));
        batch.forEach((p) => p.resolve());
        onBatch({ size: batch.length, ms: Date.now() - started, ok: true });
      } catch (err) {
        batch.forEach((p) => p.reject(err));
        onBatch({ size: batch.length, ms: Date.now() - started, ok: false, err });
      }
    })();
    await writing;
    writing = null;
    // Clicks that arrived while this batch was being written: write them now (or when the batch fills).
    if (pending.length >= maxBatch) flush();
    else if (pending.length && !timer) timer = setTimeout(flush, maxWaitMs);
  };

  return {
    add(item) {
      return new Promise((resolve, reject) => {
        pending.push({ item, resolve, reject });
        if (pending.length >= maxBatch) flush();
        else if (!timer && !writing) timer = setTimeout(flush, maxWaitMs);
      });
    },
    pendingCount: () => pending.length,
  };
}
