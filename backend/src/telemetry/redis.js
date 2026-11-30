import Redis from 'ioredis';
import { redisCommandDuration, redisConnectionReady, redisReconnectsTotal, redisErrorsTotal } from './metrics.js';

// Client-side Redis telemetry. Redis server metrics (redis_exporter) show how
// busy the server is; these show what the application actually waits for,
// including network and ioredis queueing, split by logical client.
//
// The prototype is patched once, so BullMQ's internal connections (same
// ioredis copy) are measured too. Labels are bounded: command names come from
// Redis itself and `client` is a fixed set of logical names.

const logicalName = Symbol.for('pburls.redis.name');
const clientName = instance => {
  if (instance?.[logicalName]) return instance[logicalName];
  const name = String(instance?.options?.connectionName || '');
  if (!name) return 'unnamed';
  return /bull/i.test(name) ? 'bullmq' : name.replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'unnamed';
};

const patched = Symbol.for('pburls.redis.patched');
if (!Redis.prototype[patched]) {
  Object.defineProperty(Redis.prototype, patched, { value: true });
  const original = Redis.prototype.sendCommand;
  Redis.prototype.sendCommand = function (command, stream) {
    const result = original.call(this, command, stream);
    const promise = command?.promise;
    if (promise && typeof promise.then === 'function') {
      const started = process.hrtime.bigint();
      const labels = { client: clientName(this), command: String(command.name || 'unknown').toLowerCase().slice(0, 24) };
      const finish = outcome => redisCommandDuration.observe({ ...labels, outcome }, Number(process.hrtime.bigint() - started) / 1e9);
      promise.then(() => finish('ok'), () => finish('error'));
    }
    return result;
  };
}

/** Track connection health for a named client. Safe to call once per instance. */
export const instrumentRedisClient = (instance, name) => {
  if (!instance || instance[Symbol.for('pburls.redis.tracked')]) return instance;
  instance[Symbol.for('pburls.redis.tracked')] = true;
  const client = String(name || clientName(instance)).replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'unnamed';
  instance[logicalName] = client;
  redisConnectionReady.set({ client }, instance.status === 'ready' ? 1 : 0);
  instance.on('ready', () => redisConnectionReady.set({ client }, 1));
  for (const event of ['close', 'end']) instance.on(event, () => redisConnectionReady.set({ client }, 0));
  instance.on('reconnecting', () => redisReconnectsTotal.inc({ client }));
  instance.on('error', () => redisErrorsTotal.inc({ client }));
  return instance;
};
