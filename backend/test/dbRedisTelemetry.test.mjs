import assert from 'node:assert/strict';
import test from 'node:test';
import Redis from 'ioredis';
import { metricsRegistry } from '../src/telemetry/metrics.js';
import { instrumentRedisClient } from '../src/telemetry/redis.js';
import { registerPrismaMetrics, observePrismaQuery } from '../src/telemetry/database.js';

const text = () => metricsRegistry.metrics();

test('prisma pool state and waits are exported with a client label', async () => {
  const fake = { $metrics: { json: async () => ({
    gauges: [{ key: 'prisma_pool_connections_open', value: 9 }, { key: 'prisma_pool_connections_busy', value: 9 }, { key: 'prisma_pool_connections_idle', value: 0 }, { key: 'prisma_client_queries_active', value: 4 }],
    histograms: [{ key: 'prisma_client_queries_wait_histogram_ms', value: { sum: 2500, count: 5 } }],
  }) } };
  registerPrismaMetrics(fake, 'test');
  const out = await text();
  assert.match(out, /pburls_prisma_pool_connections\{[^}]*client="test"[^}]*state="busy"[^}]*\} 9/);
  assert.match(out, /pburls_prisma_queries_active\{[^}]*client="test"[^}]*\} 4/);
  assert.match(out, /pburls_prisma_pool_wait_seconds_sum\{[^}]*client="test"[^}]*\} 2\.5/);
});

test('slow Prisma queries are counted without recording SQL text', async () => {
  process.env.OBS_SLOW_QUERY_MS = '10';
  const lines = []; const original = console.log; console.log = line => lines.push(String(line));
  try { observePrismaQuery({ query: 'SELECT secret FROM "User" WHERE email = $1', duration: 50 }); } finally { console.log = original; }
  assert.match(await text(), /pburls_slow_operations_total\{[^}]*kind="db_query"[^}]*\} 1/);
  assert.ok(lines.some(line => line.includes('db.slow_query')));
  assert.ok(!lines.join('').includes('secret'));
});

test('redis commands are timed per client and failures are labelled', async () => {
  const redis = new Redis({ lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, retryStrategy: () => null, connectionName: 'unit' });
  instrumentRedisClient(redis, 'unit');
  redis.on('error', () => {});
  await assert.rejects(redis.get('x')); // not connected: fails fast, still measured
  const out = await text();
  assert.match(out, /pburls_redis_command_duration_seconds_count\{[^}]*client="unit"[^}]*command="get"[^}]*outcome="error"[^}]*\} 1/);
  assert.match(out, /pburls_redis_connection_ready\{[^}]*client="unit"[^}]*\} 0/);
  redis.disconnect();
});
