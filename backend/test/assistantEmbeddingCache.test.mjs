// B4 (docs/assistant/IMPROVEMENT_PLAN.md): question embeddings shared through Redis across instances and restarts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createKnowledgeRetriever } from '../src/assistant/knowledge/retrieve.js';
import { RedisQueryEmbeddingCache } from '../src/assistant/knowledge/queryEmbeddingCache.js';
import { embeddingProfile } from '../src/assistant/knowledge/embeddings.js';

const profile = embeddingProfile({ dimensions: 768 });
const memoryRedis = () => { const data = new Map(); return { data, async get(k) { return data.get(k) ?? null; }, async set(k, v) { data.set(k, v); return 'OK'; } }; };
const unit = seed => { const v = Array.from({ length: 768 }, (_, i) => Math.sin(seed + i)); const n = Math.hypot(...v); return v.map(x => x / n); };
const store = { active: async () => ({ id: 'r', profile_hash: profile.hash }), candidates: async () => [] };
const countingEmbedder = () => { const e = { calls: 0, profile, async embed() { e.calls++; return [unit(e.calls)]; } }; return e; };

test('a second backend instance reuses the first one’s question embedding from Redis', async () => {
  const redis = memoryRedis();
  const e1 = countingEmbedder(), e2 = countingEmbedder();
  const a = createKnowledgeRetriever({ store, embedder: e1, sharedCache: new RedisQueryEmbeddingCache({ client: redis }) });
  const b = createKnowledgeRetriever({ store, embedder: e2, sharedCache: new RedisQueryEmbeddingCache({ client: redis }) });
  await a('How do QR codes work?');
  await b('How do QR codes work?');
  assert.equal(e1.calls, 1);
  assert.equal(e2.calls, 0, 'instance B got the vector from Redis');
  await b('How do QR codes work?');
  assert.equal(e2.calls, 0, 'and then from its own memory layer');
});

test('vectors round-trip through Float32 within float precision', async () => {
  const redis = memoryRedis();
  const cache = new RedisQueryEmbeddingCache({ client: redis });
  const v = unit(3);
  await cache.set(profile.hash, 'q', v);
  const back = await cache.get(profile.hash, 'q', 768);
  assert.ok(back.every((x, i) => Math.abs(x - v[i]) < 1e-6));
  assert.equal(await cache.get('other-profile', 'q', 768), null, 'another embedding profile never shares vectors');
});

test('Redis failures and corrupt values fall back to the provider', async () => {
  const broken = { async get() { throw Error('down'); }, async set() { throw Error('down'); } };
  const e = countingEmbedder();
  const r = createKnowledgeRetriever({ store, embedder: e, sharedCache: new RedisQueryEmbeddingCache({ client: broken }) });
  await r('q1');
  assert.equal(e.calls, 1);

  const redis = memoryRedis();
  const cache = new RedisQueryEmbeddingCache({ client: redis });
  redis.data.set(cache.key(profile.hash, 'q2'), Buffer.alloc(16).toString('base64'));
  const e2 = countingEmbedder();
  await createKnowledgeRetriever({ store, embedder: e2, sharedCache: cache })('q2');
  assert.equal(e2.calls, 1, 'wrong-length value ignored');

  const e3 = countingEmbedder();
  const off = createKnowledgeRetriever({ store, embedder: e3, sharedCache: new RedisQueryEmbeddingCache({ client: memoryRedis(), ttlSeconds: 0 }) });
  await off('q3');
  const off2 = createKnowledgeRetriever({ store, embedder: e3, sharedCache: new RedisQueryEmbeddingCache({ client: memoryRedis(), ttlSeconds: 0 }) });
  await off2('q3');
  assert.equal(e3.calls, 2, 'ttl 0 disables the shared layer');
});
