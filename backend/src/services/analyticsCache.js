// Short-lived cache of analytics answers (performance report C21).
//
// One analytics page sends 6 requests, each a heavy query over the link's clicks plus a large JSON answer. The same
// answer is often asked again: page refreshes, several open tabs or viewers, the 30-second poll, focus refreshes.
//
// When is a cached answer still right?
// - The key contains the link's stored click count (Url.clicks_count, raised in the same transaction that writes the
//   clicks: C14). A new click changes the key, so a cached answer never hides a saved click; the live "click-tick"
//   refresh still shows the new click.
// - Time moves on: windows end "now", and the overview has a "last 15 minutes" figure. The TTL (default 30 s, setting
//   ANALYTICS_CACHE_TTL_SECONDS, 0 = off) bounds that drift.
// - Plan retention is part of the key (whole days of history the plan allows), so plans never share answers.
// - Access is checked on every request before the cache is read (the controller calls this after checkOwnership).
//
// Only the JSON text is stored; a hit is sent as text without parsing and re-serialising it.
import { getRedisClient, isRedisReady } from "../config/redisClient.js";
import { recordCacheHit, recordCacheMiss } from "../telemetry/metrics.js";

const RANGES = new Set(["24h", "7d", "30d"]);

export const analyticsCacheTtl = () => {
  const value = Number(process.env.ANALYTICS_CACHE_TTL_SECONDS ?? 30);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 30;
};

// Unknown ranges are answered as 7 days by analyticsWindow, so they share the 7-day entry.
export const normalizeRange = (range) => (RANGES.has(range) ? range : "7d");

export const retentionKey = (cutoff, now = Date.now()) =>
  cutoff == null ? "all" : String(Math.round((now - new Date(cutoff).getTime()) / 86400000));

export const analyticsCacheKey = ({ operation, urlId, clicks, range, cutoff, now }) =>
  `analytics:v1:${operation}:${urlId}:${clicks}:${normalizeRange(range)}:${retentionKey(cutoff, now)}`;

// Returns { json, hit }: json is the text of `data`. compute() runs only on a miss.
export async function cachedAnalytics(keyParts, compute, { redis = isRedisReady() ? getRedisClient() : null, ttl = analyticsCacheTtl() } = {}) {
  const usable = redis && ttl > 0 && keyParts.clicks !== undefined && keyParts.clicks !== null;
  const key = usable ? analyticsCacheKey(keyParts) : null;
  if (key) {
    try {
      const cached = await redis.get(key);
      if (cached !== null) {
        recordCacheHit("analytics_cache");
        return { json: cached, hit: true };
      }
      recordCacheMiss("analytics_cache");
    } catch {
      // Redis trouble: answer from PostgreSQL as before.
    }
  }
  const json = JSON.stringify(await compute());
  if (key && json !== undefined) redis.set(key, json, "EX", ttl).catch(() => {});
  return { json, hit: false };
}
