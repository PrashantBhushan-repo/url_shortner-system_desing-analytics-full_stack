// In-process cache of hot redirect lookups (performance report C19).
//
// Clicks are popularity-skewed: a few links get most of them. Each backend process keeps the most recently used links
// (an LRU: a Map in use order, the least recently used entry is dropped when full) so a popular redirect needs no
// Redis round trip at all. Lookup order: this cache -> Redis (cache.service.js) -> PostgreSQL.
//
// Staying correct when a link changes:
// - Every change that already invalidates the Redis entry (edit, deactivate, delete, tracking mode, assistant writes)
//   also calls forgetRedirects(), which publishes the short codes on a Redis channel; every process removes them.
// - An entry is only stored after Redis confirmed the value (a Redis hit, or a Redis fill the generation check
//   accepted), and never when a forget for that code arrived after the lookup started (lookupStarted()).
// - Entries expire after REDIRECT_MEMORY_CACHE_TTL_MS (default 30 s) as a backstop.
// - Without a live subscription (Redis down, reconnecting) the cache is bypassed, and a reconnect empties it, because
//   messages sent while disconnected are lost.
//
// Settings: REDIRECT_MEMORY_CACHE_MAX (default 10000 links, 0 = off), REDIRECT_MEMORY_CACHE_TTL_MS (default 30000).
import Redis from "ioredis";
import { config } from "../config/config.js";
import { getRedisClient, isRedisReady } from "../config/redisClient.js";
import { recordCacheHit, recordCacheMiss } from "../telemetry/metrics.js";

export const FORGET_CHANNEL = "pburls:redirect-cache:forget";
const FORGET_ALL = "*";

const setting = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

export function createRedirectMemoryCache({ max = 10000, ttlMs = 30000, now = Date.now } = {}) {
  const entries = new Map(); // shortCode -> { data, expiresAt }; Map keeps insertion order = use order
  const forgottenAt = new Map(); // shortCode -> forget sequence number, for lookups that were in flight
  let sequence = 0; // incremented by every forget
  let floor = 0; // lookups started before this sequence may never store (forgottenAt was cleared)
  let active = false;

  const forgetOne = (code) => {
    entries.delete(code);
    sequence += 1;
    if (forgottenAt.size >= 10000) { forgottenAt.clear(); floor = sequence; }
    forgottenAt.set(code, sequence);
  };

  return {
    get enabled() { return active && max > 0; },
    size: () => entries.size,
    setActive(value) {
      // Turning on (again) starts empty: forgets published while inactive were not received.
      if (value && !active) { entries.clear(); forgottenAt.clear(); sequence += 1; floor = sequence; }
      if (!value) entries.clear();
      active = value;
    },
    lookupStarted: () => sequence,
    get(code) {
      if (!active || max === 0) return null;
      const entry = entries.get(code);
      if (!entry) return null;
      entries.delete(code);
      if (entry.expiresAt <= now()) return null;
      entries.set(code, entry); // most recently used goes to the end
      return entry.data;
    },
    remember(code, data, startedAt) {
      if (!active || max === 0) return false;
      if (startedAt < floor || (forgottenAt.get(code) ?? -1) > startedAt) return false;
      entries.delete(code);
      entries.set(code, { data, expiresAt: now() + ttlMs });
      while (entries.size > max) entries.delete(entries.keys().next().value); // least recently used is first
      return true;
    },
    forget(codes) {
      for (const code of codes) {
        if (code === FORGET_ALL) { entries.clear(); forgottenAt.clear(); sequence += 1; floor = sequence; }
        else forgetOne(code);
      }
    },
  };
}

export const redirectMemoryCache = createRedirectMemoryCache({
  max: setting("REDIRECT_MEMORY_CACHE_MAX", 10000),
  ttlMs: setting("REDIRECT_MEMORY_CACHE_TTL_MS", 30000),
});

let subscriber = null;

// Called once at startup (server.js) after Redis is up. The cache stays bypassed until the subscription is live.
export function startRedirectMemoryCache() {
  if (subscriber || setting("REDIRECT_MEMORY_CACHE_MAX", 10000) === 0) return;
  subscriber = new Redis(config.redisUrl, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
    retryStrategy: (times) => Math.min(times * 50, 2000),
    connectionName: "pburls-redirect-cache",
  });
  subscriber.on("error", () => {});
  // ioredis re-subscribes after a reconnect and emits "ready" again; the cache is emptied then (setActive).
  subscriber.on("ready", () => {
    subscriber.subscribe(FORGET_CHANNEL).then(
      () => redirectMemoryCache.setActive(true),
      () => redirectMemoryCache.setActive(false),
    );
  });
  for (const event of ["close", "end", "reconnecting"]) subscriber.on(event, () => redirectMemoryCache.setActive(false));
  subscriber.on("message", (channel, message) => {
    if (channel !== FORGET_CHANNEL) return;
    try { redirectMemoryCache.forget(JSON.parse(message)); } catch { redirectMemoryCache.forget([FORGET_ALL]); }
  });
  subscriber.connect().catch(() => {});
}

export async function stopRedirectMemoryCache() {
  const current = subscriber;
  subscriber = null;
  redirectMemoryCache.setActive(false);
  if (current) await current.quit().catch(() => current.disconnect());
}

// Tells every backend process (this one included, through the same channel) to drop these short codes. Removes
// them locally at once as well, so this process never serves the old value while the message is in flight.
export async function forgetRedirects(codes) {
  const list = [...new Set(codes.filter(Boolean).map(String))];
  if (!list.length) return;
  redirectMemoryCache.forget(list);
  // Redis unreachable: the Redis invalidation failed as well (cache.service.js); other processes drop the entry
  // within the TTL at the latest, and processes whose subscription broke have emptied their cache already.
  if (!isRedisReady()) return;
  try {
    await getRedisClient().publish(FORGET_CHANNEL, JSON.stringify(list));
  } catch (error) {
    console.error("Redirect cache forget publish failed:", error.message);
  }
}

export const recordMemoryLookup = (hit) => (hit ? recordCacheHit("url_memory_cache") : recordCacheMiss("url_memory_cache"));
