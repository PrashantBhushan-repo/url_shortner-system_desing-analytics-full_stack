/**
 * queryEmbeddingCache.js: shared Redis cache of question embeddings (docs/assistant/IMPROVEMENT_PLAN.md, B4).
 *
 * The retriever keeps a small in-process cache (128 entries, 5 min). That is lost on every restart and is not shared
 * between backend instances, so the same popular question is embedded again and again (one paid provider call each).
 * This is the second layer: Redis, shared by every instance, kept for days.
 *
 * - Key: sha256(embedding profile hash + query). A different model, dimension or revision is a different key, so
 *   vectors from another profile are never reused (the simulated "simulated-1" revision included).
 * - Value: Float32 little-endian, base64 (768 dims ≈ 4 KB). The retriever re-validates the vector before use.
 * - Non-throwing: a Redis error or malformed value is a miss and the provider is called as before.
 * - No user, actor or conversation id is stored; keys are hashes.
 */
import { createHash } from 'node:crypto';
import client from 'prom-client';
import { metricsRegistry } from '../../telemetry/metrics.js';

const PREFIX = 'assistant:v2:qemb:';

const lookups = new client.Counter({
  name: 'pburls_assistant_query_embedding_cache_total',
  help: 'Question-embedding cache lookups (B4). layer: memory | redis | none (provider call); result: hit | miss | store | error',
  labelNames: ['layer', 'result'],
  registers: [metricsRegistry],
});
export const countEmbeddingLookup = (layer, result) => { try { lookups.inc({ layer, result }); } catch { /* metrics only */ } };

export class RedisQueryEmbeddingCache {
  constructor({ client: redis, ttlSeconds = 7 * 86400 }) { this.client = redis; this.ttlSeconds = ttlSeconds; }

  get enabled() { return Boolean(this.client && this.ttlSeconds > 0); }

  key(profileHash, query) { return PREFIX + createHash('sha256').update(JSON.stringify([profileHash, query])).digest('hex'); }

  /** @returns {Promise<number[]|null>} */
  async get(profileHash, query, dimensions) {
    if (!this.enabled) return null;
    try {
      const raw = await this.client.get(this.key(profileHash, query));
      if (!raw) { countEmbeddingLookup('redis', 'miss'); return null; }
      const bytes = Buffer.from(raw, 'base64');
      if (bytes.length !== dimensions * 4) { countEmbeddingLookup('redis', 'error'); return null; }
      const vector = Array.from({ length: dimensions }, (_, i) => bytes.readFloatLE(i * 4));
      if (!vector.every(Number.isFinite)) { countEmbeddingLookup('redis', 'error'); return null; }
      countEmbeddingLookup('redis', 'hit');
      return vector;
    } catch { countEmbeddingLookup('redis', 'error'); return null; }
  }

  async set(profileHash, query, vector) {
    if (!this.enabled) return;
    try {
      const bytes = Buffer.alloc(vector.length * 4);
      vector.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
      await this.client.set(this.key(profileHash, query), bytes.toString('base64'), 'EX', this.ttlSeconds);
      countEmbeddingLookup('redis', 'store');
    } catch { countEmbeddingLookup('redis', 'error'); }
  }
}
