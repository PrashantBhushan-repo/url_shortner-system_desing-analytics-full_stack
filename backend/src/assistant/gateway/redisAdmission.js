import { createHash } from 'node:crypto';
import { ipKeyGenerator } from 'express-rate-limit';
import { AssistantGatewayError, unavailable } from './errors.js';

// All keys use one Redis hash tag: each bounded admission decision is atomic.
export const ADMIT_LUA = `
local rules = cjson.decode(ARGV[1])
local stamp = redis.call('TIME')
local now = tonumber(stamp[1]) * 1000 + math.floor(tonumber(stamp[2]) / 1000)
local day = math.floor(now / 86400000)
for i, rule in ipairs(rules) do
  local used = 0
  local retry = 1
  if rule.kind == 'daily' then
    if tonumber(redis.call('HGET', KEYS[i], 'day')) == day then used = tonumber(redis.call('HGET', KEYS[i], 'count') or '0') end
    retry = math.ceil(((day + 1) * 86400000 - now) / 1000)
  else
    local cutoff = rule.kind == 'lease' and now or now - 60000
    redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', cutoff)
    used = redis.call('ZCARD', KEYS[i])
    local first = redis.call('ZRANGE', KEYS[i], 0, 0, 'WITHSCORES')
    if #first > 0 then retry = math.max(1, math.ceil((tonumber(first[2]) + (rule.kind == 'lease' and 0 or 60000) - now) / 1000)) end
  end
  if used >= rule.limit then return {0, rule.code, retry} end
end
for i, rule in ipairs(rules) do
  if rule.kind == 'daily' then
    if tonumber(redis.call('HGET', KEYS[i], 'day')) ~= day then redis.call('HSET', KEYS[i], 'day', day, 'count', 0) end
    redis.call('HINCRBY', KEYS[i], 'count', 1)
    redis.call('PEXPIRE', KEYS[i], 172800000)
  else
    redis.call('ZADD', KEYS[i], rule.kind == 'lease' and now + tonumber(ARGV[3]) or now, ARGV[2])
    redis.call('PEXPIRE', KEYS[i], rule.kind == 'lease' and tonumber(ARGV[3]) + 1000 or 61000)
  end
end
return {1, 'OK', 0}
`;

const RELEASE_LUA = `for _, key in ipairs(KEYS) do redis.call('ZREM', key, ARGV[1]) end return 1`;
const digest = value => createHash('sha256').update(value).digest('hex');

export class RedisAdmission {
  constructor({ client, settings, prefix = 'assistant:v2:{gateway}:' }) {
    this.client = client;this.settings = settings;this.prefix = prefix;
  }

  async admit(rules, context) {
    const leases = rules.filter(rule => rule.kind === 'lease').map(rule => this.prefix + rule.key);
    const release = async () => { if (leases.length) await this.client.eval(RELEASE_LUA, leases.length, ...leases, context.requestId); };
    context.onCleanup(release);
    const ttl = Math.max(1, context.deadlineAt - Date.now()) + this.settings.redisTimeoutMs * 2;
    try {
      const task = this.client.eval(ADMIT_LUA, rules.length, ...rules.map(rule => this.prefix + rule.key), JSON.stringify(rules.map(({ kind, limit, code }) => ({ kind, limit, code }))), context.requestId, ttl);
      // A timed-out/disconnected request can finish admission late. Release any resulting leases.
      const reply = await context.wait(task.then(async result => {
        if (context.signal.aborted) { await release();context.signal.throwIfAborted(); }
        return result;
      }));
      if (Number(reply[0]) !== 1) throw new AssistantGatewayError(reply[1], 429, 'Assistant request limit reached. Please wait before trying again.', Number(reply[2]));
    } catch (error) {
      if (error instanceof AssistantGatewayError) throw error;
      context.signal.throwIfAborted();
      throw unavailable();
    }
  }

  async edge(ip, context) {
    if (!ip) throw unavailable();
    const identity = digest(ipKeyGenerator(ip));
    context.networkKey = identity;
    const s = this.settings;
    await this.admit([
      { key: `rate:ip:${identity}`, kind: 'rate', limit: s.ipPerMinute, code: 'IP_RATE_LIMIT' },
      { key: 'lease:global', kind: 'lease', limit: s.globalConcurrent, code: 'GLOBAL_CONCURRENCY_LIMIT' },
      { key: `lease:ip:${identity}`, kind: 'lease', limit: s.ipConcurrent, code: 'IP_CONCURRENCY_LIMIT' },
    ], context);
  }

  async actor(actor, conversationId, context) {
    const s = this.settings, isUser = actor.kind === 'user';
    const identity = isUser ? digest(`user:${actor.userId}`) : `guest:${context.networkKey}`;
    const conversation = digest(`${identity}:${conversationId || 'default'}`);
    await this.admit([
      { key: `rate:actor:${identity}`, kind: 'rate', limit: isUser ? s.userPerMinute : s.guestPerMinute, code: 'ACTOR_RATE_LIMIT' },
      { key: `daily:actor:${identity}`, kind: 'daily', limit: isUser ? s.userPerDay : s.guestPerDay, code: 'DAILY_REQUEST_LIMIT' },
      { key: 'daily:global', kind: 'daily', limit: s.globalPerDay, code: 'GLOBAL_DAILY_REQUEST_LIMIT' },
      { key: `lease:actor:${identity}`, kind: 'lease', limit: isUser ? s.userConcurrent : 1, code: 'ACTOR_CONCURRENCY_LIMIT' },
      { key: `lease:conversation:${conversation}`, kind: 'lease', limit: 1, code: 'CONVERSATION_BUSY' },
    ], context);
  }
}
