const integer = (env, name, fallback, min, max) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < min || Number(raw) > max) throw new Error(`${name} must be an integer between ${min} and ${max}`);
  return Number(raw);
};

export function assistantSettings(env = process.env) {
  const flag = env.ASSISTANT_V2_ENABLED || 'false';
  if (!['true', 'false'].includes(flag)) throw new Error('ASSISTANT_V2_ENABLED must be true or false');
  return Object.freeze({
    enabled: flag === 'true',
    deadlineMs: integer(env, 'ASSISTANT_DEADLINE_MS', 30000, 1000, 60000),
    redisTimeoutMs: integer(env, 'ASSISTANT_REDIS_TIMEOUT_MS', 1000, 100, 3000),
    ipPerMinute: integer(env, 'ASSISTANT_IP_PER_MINUTE', 60, 1, 1000),
    guestPerMinute: integer(env, 'ASSISTANT_GUEST_PER_MINUTE', 10, 1, 100),
    userPerMinute: integer(env, 'ASSISTANT_USER_PER_MINUTE', 20, 1, 200),
    guestPerDay: integer(env, 'ASSISTANT_GUEST_PER_DAY', 50, 1, 1000),
    userPerDay: integer(env, 'ASSISTANT_USER_PER_DAY', 300, 1, 10000),
    globalPerDay: integer(env, 'ASSISTANT_GLOBAL_PER_DAY', 2000, 1, 100000),
    globalConcurrent: integer(env, 'ASSISTANT_GLOBAL_CONCURRENCY', 10, 1, 100),
    ipConcurrent: integer(env, 'ASSISTANT_IP_CONCURRENCY', 4, 1, 20),
    userConcurrent: integer(env, 'ASSISTANT_USER_CONCURRENCY', 2, 1, 10),
    // No provider is wired in Step 2. Later calls require explicit reservation first.
    dailyTokens: integer(env, 'ASSISTANT_DAILY_TOKEN_BUDGET', 0, 0, 100000000),
    dailyCostMicros: integer(env, 'ASSISTANT_DAILY_COST_MICROS', 0, 0, 1000000000),
  });
}
