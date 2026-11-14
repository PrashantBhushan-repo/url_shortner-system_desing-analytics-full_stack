import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { assistantSettings } from '../src/assistant/gateway/settings.js';
import { RedisAdmission, ADMIT_LUA } from '../src/assistant/gateway/redisAdmission.js';
import { UsageBudget } from '../src/assistant/gateway/usageBudget.js';

function context() {
  const controller = new AbortController(), cleanups = [];
  return {
    requestId: randomUUID(), deadlineAt: Date.now() + 30000, signal: controller.signal,
    onCleanup: fn => cleanups.push(fn), finish: () => Promise.allSettled(cleanups.map(fn => fn())),
    abort: () => controller.abort(new Error('cancelled')),
    wait(promise) {
      return new Promise((resolve, reject) => {
        const abort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(promise).then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', abort));
      });
    },
  };
}

test('real Redis: admission, lease expiry and model budget races', async t => {
  const url = process.env.ASSISTANT_TEST_REDIS_URL;
  if (!url) { if (process.env.CI) throw Error('ASSISTANT_TEST_REDIS_URL is required in CI');t.skip('Set an explicitly local ASSISTANT_TEST_REDIS_URL');return; }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw Error('Assistant integration tests require a local Redis endpoint');
  const client = new Redis(url, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0, connectTimeout: 1000, commandTimeout: 1000 });
  const second = client.duplicate();client.on('error', () => {});second.on('error', () => {});
  await Promise.all([client.connect(), second.connect()]);
  const prefix = `assistant-test:{${randomUUID()}}:`;
  t.after(async () => {
    try {
      let cursor = '0';
      do { const result = await client.scan(cursor, 'MATCH', prefix + '*', 'COUNT', 100);cursor = result[0];if (result[1].length) await client.del(...result[1]); } while (cursor !== '0');
    } finally { client.disconnect();second.disconnect(); }
  });
  const settings = { ...assistantSettings({}), enabled: true, globalConcurrent: 100, ipConcurrent: 20 };
  let seq = 0;
  const store = overrides => new RedisAdmission({ client, settings: { ...settings, ...overrides }, prefix: `${prefix}${seq++}:` });

  await t.test('sliding-window rate admission is atomic across clients and expired entries are pruned', async () => {
    const a = store(), b = new RedisAdmission({ client: second, settings, prefix: a.prefix });
    const rules = [{ key: 'rate', kind: 'rate', limit: 5, code: 'TEST_RATE' }];
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).admit(rules, context())));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 5);
    for (const result of results.filter(result => result.status === 'rejected')) { assert.equal(result.reason.code, 'TEST_RATE');assert.ok(result.reason.retryAfter > 0); }
    assert.equal(await client.zcard(a.prefix + 'rate'), 5);assert.ok(await client.pttl(a.prefix + 'rate') > 0);
    await client.del(a.prefix + 'rate');await client.zadd(a.prefix + 'rate', Date.now() - 61000, 'expired');await a.admit(rules, context());assert.equal(await client.zcard(a.prefix + 'rate'), 1);
  });

  await t.test('rotating conversation IDs cannot bypass account concurrency; normal cleanup releases leases', async () => {
    const a = store(), c1 = context(), c2 = context(), c3 = context();
    const actor = { kind: 'user', userId: 'owner-a' };
    await a.actor(actor, randomUUID(), c1);await a.actor(actor, randomUUID(), c2);
    await assert.rejects(a.actor(actor, randomUUID(), c3), { code: 'ACTOR_CONCURRENCY_LIMIT' });
    await c1.finish();await a.actor(actor, randomUUID(), context());await c2.finish();
  });

  await t.test('one conversation is serialized, and guest IP budgets survive new conversation IDs', async () => {
    const a = store(), conversationId = randomUUID(), c1 = context(), c2 = context();
    await a.actor({ kind: 'user', userId: 'owner-a' }, conversationId, c1);
    await assert.rejects(a.actor({ kind: 'user', userId: 'owner-a' }, conversationId, c2), { code: 'CONVERSATION_BUSY' });await c1.finish();
    const g = store({ guestPerMinute: 2 });
    for (let i = 0; i < 2; i++) { const c = context();c.networkKey = 'same-ip';await g.actor({ kind: 'guest' }, randomUUID(), c);await c.finish(); }
    const third = context();third.networkKey = 'same-ip';await assert.rejects(g.actor({ kind: 'guest' }, randomUUID(), third), { code: 'ACTOR_RATE_LIMIT' });
  });

  await t.test('IP, deployment concurrency and daily budgets reject before more work', async () => {
    const a = store({ globalConcurrent: 1 });const c = context();await a.edge('127.0.0.1', c);
    await assert.rejects(a.edge('127.0.0.2', context()), { code: 'GLOBAL_CONCURRENCY_LIMIT' });await c.finish();await a.edge('127.0.0.2', context());
    const ip = store({ ipConcurrent: 1 });await ip.edge('127.0.0.1', context());await assert.rejects(ip.edge('127.0.0.1', context()), { code: 'IP_CONCURRENCY_LIMIT' });
    const daily = store({ globalPerDay: 1 });const d = context();await daily.actor({ kind: 'user', userId: 'a' }, randomUUID(), d);await d.finish();
    await assert.rejects(daily.actor({ kind: 'user', userId: 'b' }, randomUUID(), context()), { code: 'GLOBAL_DAILY_REQUEST_LIMIT' });
  });

  await t.test('expired crash leases are removed and failed Redis decisions never admit work', async () => {
    const a = store({ globalConcurrent: 1 });await client.zadd(a.prefix + 'lease:global', Date.now() - 1, 'dead-process');await a.edge('127.0.0.1', context());
    const broken = new RedisAdmission({ client: { eval: async () => { throw Error('private connection details'); } }, settings, prefix: a.prefix });
    await assert.rejects(broken.edge('127.0.0.1', context()), { code: 'ASSISTANT_UNAVAILABLE' });
  });

  await t.test('late admission after disconnect releases leases, including when cleanup ran earlier', async () => {
    const a = store();
    const delayed = { eval: async (...args) => { if (args[0] === ADMIT_LUA) await new Promise(resolve => setTimeout(resolve, 60));return client.eval(...args); } };
    const slow = new RedisAdmission({ client: delayed, settings, prefix: a.prefix }), c = context();
    const work = slow.edge('127.0.0.1', c);const rejected = assert.rejects(work);c.abort();await c.finish();await rejected;
    await new Promise(resolve => setTimeout(resolve, 120));assert.equal(await client.zcard(a.prefix + 'lease:global'), 0);
  });

  await t.test('cost/token reservations are atomic; unknown usage stays charged and settlement is idempotent', async () => {
    const budget = new UsageBudget({ client, settings: { ...settings, dailyTokens: 100, dailyCostMicros: 100 }, prefix: `${prefix}money:` });
    const reserve = () => budget.reserve({ reservationId: randomUUID(), tokens: 60, costMicros: 60 });
    const results = await Promise.allSettled([reserve(), reserve(), reserve()]);assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const reservation = results.find(result => result.status === 'fulfilled').value;
    assert.equal((await budget.settle(reservation, null)).state, 'unknown');await assert.rejects(reserve(), { code: 'MODEL_DAILY_BUDGET_LIMIT' });
    assert.equal((await budget.settle(reservation, { tokens: 20, costMicros: 20 })).changed, true);
    assert.equal((await budget.settle(reservation, { tokens: 0, costMicros: 0 })).changed, false);
    await reserve();assert.equal(await client.hget(reservation.dayKey, 'tokens'), '80');
  });

  await t.test('budget replay and unconfigured provider spending fail closed; overruns are recorded honestly', async () => {
    const disabled = new UsageBudget({ client, settings, prefix: `${prefix}disabled:` });
    await assert.rejects(disabled.reserve({ reservationId: randomUUID(), tokens: 1, costMicros: 1 }), { code: 'MODEL_BUDGET_DISABLED' });
    const budget = new UsageBudget({ client, settings: { ...settings, dailyTokens: 100, dailyCostMicros: 100 }, prefix: `${prefix}overrun:` });
    const request = { reservationId: randomUUID(), tokens: 10, costMicros: 10 };const reservation = await budget.reserve(request);
    await assert.rejects(budget.reserve(request), { code: 'RESERVATION_REUSED' });
    await budget.settle(reservation, { tokens: 110, costMicros: 120 });assert.equal(await client.hget(reservation.dayKey, 'cost'), '120');
    await assert.rejects(budget.reserve({ reservationId: randomUUID(), tokens: 1, costMicros: 1 }), { code: 'MODEL_DAILY_BUDGET_LIMIT' });
  });
});
