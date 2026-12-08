import { getRedisClient, isRedisReady } from "../config/redisClient.js";
import { config } from "../config/config.js";
import { trace, SpanStatusCode } from "@opentelemetry/api";
import { recordCacheHit, recordCacheMiss } from "../telemetry/metrics.js";
import { CACHE_READ, CACHE_FILL, CACHE_INVALIDATE, cacheKeys } from './urlCacheProtocol.js';
import { forgetRedirects } from './redirectMemoryCache.js';

const CACHE_PREFIX = "short:";
const tracer = trace.getTracer("pburls-cache");

export const getCachedUrl = async (shortCode) => {
  if (!isRedisReady()) {
    return null;
  }

  const redis = getRedisClient();
  const cacheKey = `${CACHE_PREFIX}${shortCode}`;

  return tracer.startActiveSpan(
    "cache.get",
    {
      attributes: {
        "db.system": "redis",
        "cache.key": cacheKey,
        "cache.operation": "GET",
      },
    },
    async (span) => {
      try {
        const [cached, generation] = await redis.eval(CACHE_READ, 2, ...cacheKeys(shortCode).slice(0,2));
        const hit = Boolean(cached);
        span.setAttribute("cache.hit", hit);
        span.setStatus({ code: SpanStatusCode.OK });

        if (hit) {
          recordCacheHit("url_cache");
        } else {
          recordCacheMiss("url_cache");
        }

        if (!cached) return { cacheGeneration: generation };
        try {
          return { ...JSON.parse(cached), cacheGeneration: generation };
        } catch {
          return { id: null, longUrl: cached, cacheGeneration: generation };
        }
      } catch (error) {
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        console.error("Redis GET error:", error.message);
        return null;
      } finally {
        span.end();
      }
    }
  );
};

export const setCachedUrl = async (shortCode, urlData, ttl = config.cacheTtl, generation = '0') => {
  if (!isRedisReady()) {
    return;
  }

  const redis = getRedisClient();
  const cacheKey = `${CACHE_PREFIX}${shortCode}`;

  return tracer.startActiveSpan(
    "cache.set",
    {
      attributes: {
        "db.system": "redis",
        "cache.key": cacheKey,
        "cache.operation": "SET",
        "cache.ttl": ttl,
      },
    },
    async (span) => {
      try {
        const dataString = typeof urlData === "object" ? JSON.stringify(urlData) : JSON.stringify({ id: null, longUrl: urlData });
        // 1 = stored; 0 = refused because the link changed (generation) or is being changed (write fence) meanwhile.
        const stored = Number(await redis.eval(CACHE_FILL, 3, ...cacheKeys(shortCode), dataString, ttl, generation)) === 1;
        span.setStatus({ code: SpanStatusCode.OK });
        return stored;
      } catch (error) {
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        console.error("Redis SET error:", error.message);
        return false;
      } finally {
        span.end();
      }
    }
  );
};

export const invalidateCache = async (shortCode) => {
  if (!isRedisReady()) {
    await forgetRedirects([shortCode]); // at least this process drops it (other processes: TTL backstop)
    return;
  }

  const redis = getRedisClient();
  const cacheKey = `${CACHE_PREFIX}${shortCode}`;

  return tracer.startActiveSpan(
    "cache.del",
    {
      attributes: {
        "db.system": "redis",
        "cache.key": cacheKey,
        "cache.operation": "DEL",
      },
    },
    async (span) => {
      try {
        await redis.eval(CACHE_INVALIDATE, 2, ...cacheKeys(shortCode).slice(0,2));
        span.setStatus({ code: SpanStatusCode.OK });
      } catch (error) {
        span.recordException(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        console.error("Redis DEL error:", error.message);
      } finally {
        // Every backend process drops its in-memory copy too (C19). Only after the Redis entry is gone, so no process
        // can copy the old Redis value back into memory after receiving this.
        await forgetRedirects([shortCode]);
        span.end();
      }
    }
  );
};
