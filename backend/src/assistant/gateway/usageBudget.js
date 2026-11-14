import { AssistantGatewayError, unavailable } from './errors.js';

const RESERVE_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then return {-1} end
local tokens = tonumber(redis.call('HGET', KEYS[1], 'tokens') or '0')
local cost = tonumber(redis.call('HGET', KEYS[1], 'cost') or '0')
if tokens + tonumber(ARGV[1]) > tonumber(ARGV[3]) or cost + tonumber(ARGV[2]) > tonumber(ARGV[4]) then return {0} end
redis.call('HINCRBY', KEYS[1], 'tokens', ARGV[1])
redis.call('HINCRBY', KEYS[1], 'cost', ARGV[2])
redis.call('HSET', KEYS[2], 'tokens', ARGV[1], 'cost', ARGV[2], 'state', 'reserved', 'dayKey', KEYS[1])
redis.call('EXPIRE', KEYS[1], 259200)
redis.call('EXPIRE', KEYS[2], 259200)
return {1}
`;
const SETTLE_LUA = `
if redis.call('HGET', KEYS[2], 'dayKey') ~= KEYS[1] then return -1 end
if redis.call('HGET', KEYS[2], 'state') == 'settled' then return 0 end
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
local tokens = tonumber(redis.call('HGET', KEYS[2], 'tokens'))
local cost = tonumber(redis.call('HGET', KEYS[2], 'cost'))
redis.call('HINCRBY', KEYS[1], 'tokens', tonumber(ARGV[1]) - tokens)
redis.call('HINCRBY', KEYS[1], 'cost', tonumber(ARGV[2]) - cost)
redis.call('HSET', KEYS[2], 'state', 'settled')
return 1
`;
const units = value => Number.isSafeInteger(value) && value >= 0 && value <= 1000000000;

// Internal service, not an HTTP operation. Reserve a conservative upper bound before a provider call.
export class UsageBudget {
  constructor({ client, settings, prefix = 'assistant:v2:{gateway}:', now = Date.now }) { Object.assign(this, { client, settings, prefix, now }); }

  async reserve({ reservationId, tokens, costMicros }) {
    if (!/^[a-f0-9-]{36}$/.test(reservationId) || !units(tokens) || !units(costMicros) || tokens === 0 || costMicros === 0) throw new TypeError('A unique reservation and positive bounded token/cost estimate are required');
    if (!this.settings.dailyTokens || !this.settings.dailyCostMicros) throw new AssistantGatewayError('MODEL_BUDGET_DISABLED', 503, 'Model execution is not enabled.');
    const dayKey = `${this.prefix}budget:${new Date(this.now()).toISOString().slice(0, 10)}`;
    const reservationKey = `${this.prefix}reservation:${reservationId}`;
    let reply;
    try { reply = await this.client.eval(RESERVE_LUA, 2, dayKey, reservationKey, tokens, costMicros, this.settings.dailyTokens, this.settings.dailyCostMicros); } catch { throw unavailable(); }
    if (Number(reply[0]) === -1) throw new AssistantGatewayError('RESERVATION_REUSED', 409, 'This model reservation has already been used.');
    if (Number(reply[0]) !== 1) throw new AssistantGatewayError('MODEL_DAILY_BUDGET_LIMIT', 429, 'The assistant model usage budget has been reached.', 60);
    return Object.freeze({ dayKey, reservationKey });
  }

  async settle(reservation, actual) {
    // Unknown provider usage retains the full reservation. Never book interrupted usage as zero.
    if (actual === null) return { state: 'unknown', reserved: true };
    if (!units(actual?.tokens) || !units(actual?.costMicros)) throw new TypeError('Actual token and cost usage must be bounded non-negative integers');
    if (!reservation?.dayKey?.startsWith(`${this.prefix}budget:`) || !reservation?.reservationKey?.startsWith(`${this.prefix}reservation:`)) throw new TypeError('Invalid budget reservation');
    let result;
    try { result = await this.client.eval(SETTLE_LUA, 2, reservation.dayKey, reservation.reservationKey, actual.tokens, actual.costMicros); } catch { throw unavailable(); }
    if (Number(result) < 0) throw unavailable();
    return { state: 'settled', changed: Number(result) === 1 };
  }
}
