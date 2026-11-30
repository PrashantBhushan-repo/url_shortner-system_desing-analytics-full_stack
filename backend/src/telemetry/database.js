import { databaseDuration, pgPoolConnections, slowOperationsTotal,
  prismaPoolConnections, prismaActiveQueries, prismaPoolWaitSum, prismaPoolWaitCount } from './metrics.js';
import { logger } from './logger.js';

export const databaseOperation = query => {
  const first = String(query || '').trimStart().split(/\s+/, 1)[0].toUpperCase();
  return ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'BEGIN', 'COMMIT', 'ROLLBACK', 'WITH'].includes(first) ? first : 'OTHER';
};

const slowQueryMs = () => { const v = Number(process.env.OBS_SLOW_QUERY_MS ?? 500); return Number.isFinite(v) && v > 0 ? v : 500; };
// Slow queries are logged by operation and duration only: SQL text and
// parameters can contain user data and are never recorded.
const noteSlow = (client, operation, seconds) => {
  if (seconds * 1000 < slowQueryMs()) return;
  slowOperationsTotal.inc({ kind: 'db_query' });
  logger.warn('db.slow_query', { client, operation, duration_ms: Math.round(seconds * 1000), slow: true });
};

// Prisma delivers `query` events from its native engine, outside the request's
// async context, so a log written there can never carry trace_id/span_id. Once
// withSlowQueryContext() is installed, slow Prisma operations are logged from
// the extension instead (which runs inside the caller's context) and this
// handler only records the engine-reported duration histogram.
let contextualSlowLogs = false;

export const observePrismaQuery = event => {
  const operation = databaseOperation(event.query);
  const seconds = event.duration / 1000;
  databaseDuration.observe({ client: 'prisma', operation }, seconds);
  if (!contextualSlowLogs) noteSlow('prisma', operation, seconds);
};

/**
 * Returns the client extended with a slow-operation logger that runs in the
 * caller's async context, so `db.slow_query` carries the active trace_id and
 * span_id. Duration is wall time of the Prisma operation (it includes any wait
 * for a pooled connection). Operation is Prisma's name (findMany, $queryRaw...);
 * SQL text and parameters are never logged. Call $on / registerPrismaMetrics on
 * the base client: extended clients do not expose them.
 */
export const withSlowQueryContext = prisma => {
  if (typeof prisma?.$extends !== 'function') return prisma;
  contextualSlowLogs = true;
  return prisma.$extends({
    name: 'pburls-slow-query-context',
    query: {
      async $allOperations({ operation, args, query }) {
        const started = process.hrtime.bigint();
        try {
          return await query(args);
        } finally {
          noteSlow('prisma', operation, Number(process.hrtime.bigint() - started) / 1e9);
        }
      },
    },
  });
};

export const instrumentPool = pool => {
  const query = pool.query.bind(pool);
  pool.query = (...args) => {
    const started = process.hrtime.bigint();
    const labels = { client: 'pg', operation: databaseOperation(typeof args[0] === 'string' ? args[0] : args[0]?.text) };
    const done = () => {
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      databaseDuration.observe(labels, seconds);
      noteSlow('pg', labels.operation, seconds);
    };
    if (typeof args.at(-1) === 'function') {
      const callback = args.pop();
      args.push((...result) => { done(); callback(...result); });
      return query(...args);
    }
    return query(...args).finally(done);
  };
  pgPoolConnections.collect = function () {
    this.set({ state: 'total' }, pool.totalCount);
    this.set({ state: 'idle' }, pool.idleCount);
    this.set({ state: 'waiting' }, pool.waitingCount);
  };
  return pool;
};

/**
 * Publishes PrismaClient engine pool state through the shared registry.
 * Several clients can live in one process, so every series is labelled by
 * `name`. Needs previewFeatures = ["metrics"]; otherwise it does nothing.
 * State is read on each scrape (prom-client awaits async collect()).
 */
const registeredPrisma = new Map();
const lastTotals = new Map();
const delta = (counter, client, key, value) => {
  const id = `${client}:${key}`;
  const previous = lastTotals.get(id) ?? 0;
  if (value >= previous) counter.inc({ client }, value - previous);
  lastTotals.set(id, value);
};
let refreshing = null;
const refreshPrismaMetrics = () => (refreshing ??= readPrismaMetrics().finally(() => { refreshing = null; }));
const readPrismaMetrics = async () => {
  for (const [client, instance] of registeredPrisma) {
    let snapshot;
    try { snapshot = await instance.$metrics.json(); } catch { continue; }
    const gauge = key => snapshot.gauges?.find(item => item.key === key)?.value;
    for (const [state, key] of [['open', 'prisma_pool_connections_open'], ['busy', 'prisma_pool_connections_busy'], ['idle', 'prisma_pool_connections_idle']]) {
      const value = gauge(key);
      if (typeof value === 'number') prismaPoolConnections.set({ client, state }, value);
    }
    const active = gauge('prisma_client_queries_active');
    if (typeof active === 'number') prismaActiveQueries.set({ client }, active);
    const wait = snapshot.histograms?.find(item => item.key === 'prisma_client_queries_wait_histogram_ms');
    if (wait) {
      delta(prismaPoolWaitSum, client, 'wait_sum', Number(wait.value.sum) / 1000);
      delta(prismaPoolWaitCount, client, 'wait_count', Number(wait.value.count));
    }
  }
};
export const registerPrismaMetrics = (prisma, name) => {
  if (typeof prisma?.$metrics?.json !== 'function') return prisma;
  registeredPrisma.set(name, prisma);
  // Every metric shares one single-flight refresh: prom-client collects them in parallel.
  for (const metric of [prismaPoolConnections, prismaActiveQueries, prismaPoolWaitSum, prismaPoolWaitCount]) metric.collect = refreshPrismaMetrics;
  return prisma;
};
