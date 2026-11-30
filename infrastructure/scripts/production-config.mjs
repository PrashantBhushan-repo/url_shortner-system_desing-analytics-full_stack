// Standalone: Node built-ins only, so this also works in CloudShell without npm ci.
import fs from 'node:fs';
export function readProductionFile(filename) {
  return parseProductionText(fs.readFileSync(filename, 'utf8'));
}
export function parseProductionText(text) {
  const values = {};
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim(); if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Z][A-Z0-9_]*)\s*=(.*)$/);
    if (!match) throw Error(`Invalid configuration line ${index + 1}`);
    const [, key, tail] = match;
    if (Object.hasOwn(values, key)) throw Error(`Duplicate setting: ${key}`);
    let value = tail.trim();
    try {
      if (value.startsWith('"')) value = JSON.parse(value);
      else if (value.startsWith("'")) { if (!value.endsWith("'")) throw Error(); value = value.slice(1, -1); }
      else value = value.split(' #')[0].trimEnd();
    } catch { throw Error(`Invalid quoted value for ${key}`); }
    if (typeof value !== 'string' || /[\r\n]/.test(value)) throw Error(`Use a single-line value for ${key}`);
    values[key] = value;
  }
  return values;
}
const monitoringKeys = ['OTLP_ENDPOINT', 'OTLP_USERNAME', 'OTLP_PASSWORD', 'OBS_POSTGRES_PASSWORD'];
export const renderProductionText = values => Object.entries(values).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join('\n') + '\n';
const render = renderProductionText;
function required(values, keys) { for (const key of keys) if (!values[key] || /^(?:YOUR_|REPLACE_)/.test(values[key])) throw Error(`Configure ${key}`); }
export function productionPlan(values, { prefix = values.PARAMETER_PREFIX || '/pburls/production', tier = 'Standard' } = {}) {
  if (values.NODE_ENV !== 'production') throw Error('NODE_ENV must be production');
  if (!/^\/[A-Za-z0-9_/-]+$/.test(prefix) || prefix.endsWith('/')) throw Error('Invalid parameter prefix');
  if (!['Standard', 'Advanced'].includes(tier)) throw Error('Tier must be Standard or Advanced');
  required(values, ['DOMAIN', 'BASE_URL', 'CLIENT_URL', 'LETSENCRYPT_EMAIL', 'DATABASE_URL', 'REDIS_URL', 'JWT_SECRET']);
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(values.DOMAIN)) throw Error('DOMAIN must be a DNS hostname');
  for (const key of ['BASE_URL', 'CLIENT_URL']) if (![ `https://${values.DOMAIN}`, `https://${values.DOMAIN}/` ].includes(values[key])) throw Error(`${key} must match the HTTPS DOMAIN`);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.LETSENCRYPT_EMAIL)) throw Error('Invalid LETSENCRYPT_EMAIL');
  if (values.JWT_SECRET.length < 32) throw Error('JWT_SECRET must contain at least 32 characters');
  if (values.BYPASS_EMAIL_ERROR === 'true') throw Error('BYPASS_EMAIL_ERROR cannot be enabled in production');
  // The simulated AI provider is for load tests only (backend/src/assistant/generation/simulatedGemini.js).
  if (values.ASSISTANT_PROVIDER === 'simulated') throw Error('ASSISTANT_PROVIDER=simulated cannot be used in production');
  for (const key of ['ASSISTANT_V2_ENABLED', 'ASSISTANT_TOOLS_ENABLED', 'ASSISTANT_GENERATION_ENABLED', 'ASSISTANT_CONVERSATION_ENABLED', 'ASSISTANT_EVAL_ENABLED', 'OBSERVABILITY_ENABLED']) if (values[key] && !['true', 'false'].includes(values[key])) throw Error(`Invalid ${key}`);
  let db, redis; try { db = new URL(values.DATABASE_URL); redis = new URL(values.REDIS_URL); } catch { throw Error('Invalid database or Redis connection'); }
  if (!['postgres:', 'postgresql:'].includes(db.protocol) || !['redis:', 'rediss:'].includes(redis.protocol)) throw Error('Invalid database or Redis protocol');
  if (values.DB_PASSWORD && decodeURIComponent(db.password) !== values.DB_PASSWORD) throw Error('DB_PASSWORD must match DATABASE_URL');
  if (values.ASSISTANT_GENERATION_ENABLED === 'true') {
    if (!(values.GEMINI_GENERATION_API_KEY || values.GEMINI_API_KEY || values.GEMINI_EMBEDDING_API_KEY) || !(values.GEMINI_EMBEDDING_API_KEY || values.GEMINI_API_KEY)) throw Error('Configure Gemini runtime keys');
    if ((values.ASSISTANT_SERVER_SECRET || values.JWT_SECRET).length < 32) throw Error('Configure a strong assistant server secret');
    for (const key of ['ASSISTANT_DAILY_TOKEN_BUDGET','ASSISTANT_ACTOR_DAILY_TOKEN_BUDGET','ASSISTANT_DAILY_COST_MICROS','ASSISTANT_ACTOR_DAILY_COST_MICROS','ASSISTANT_INPUT_MICROS_PER_MILLION','ASSISTANT_OUTPUT_MICROS_PER_MILLION','ASSISTANT_EMBEDDING_MICROS_PER_MILLION']) if (!/^[1-9][0-9]*$/.test(values[key] || '')) throw Error(`Configure ${key}`);
  }
  const excluded = key => monitoringKeys.includes(key) || /^(?:MAXMIND_|GHCR_|AWS_|PARAMETER_|DOCKER_|VITE_|DEV_API_|BACKEND_HOST_|FRONTEND_HOST_|DB_HOST_PORT|REDIS_HOST_PORT|BACKEND_ENV_FILE)/.test(key);
  const parameters = [], runtime = Object.fromEntries(Object.entries(values).filter(([key,value]) => value !== '' && !excluded(key)));
  // Deterministic answer evaluation (worker; no LLM, no cost; reads saved assistant threads within their retention) is
  // on in production unless the operator sets ASSISTANT_EVAL_ENABLED="false" explicitly (owner decision 2026-11-30).
  if (!Object.hasOwn(runtime, 'ASSISTANT_EVAL_ENABLED')) runtime.ASSISTANT_EVAL_ENABLED = 'true';
  const suppliedMonitoring = monitoringKeys.filter(key => values[key]);
  if (suppliedMonitoring.length && suppliedMonitoring.length !== monitoringKeys.length) throw Error(`Complete all monitoring settings: ${monitoringKeys.join(', ')}`);
  if (suppliedMonitoring.length) {
    const endpoint = new URL(values.OTLP_ENDPOINT);
    if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.grafana.net') || endpoint.username || endpoint.password || endpoint.query || endpoint.fragment) throw Error('Invalid Grafana OTLP endpoint');
    if (!/^\d+$/.test(values.OTLP_USERNAME) || !/^[a-f0-9]{64}$/.test(values.OBS_POSTGRES_PASSWORD)) throw Error('Invalid Grafana instance ID or monitoring password');
    parameters.push({ suffix: 'observability-env', value: render(Object.fromEntries(monitoringKeys.map(key => [key, values[key]]))) });
  }
  if (values.GHCR_PULL_TOKEN) parameters.push({ suffix: 'ghcr-token', value: values.GHCR_PULL_TOKEN });
  if (values.MAXMIND_ACCOUNT_ID || values.MAXMIND_LICENSE_KEY) {
    required(values, ['MAXMIND_ACCOUNT_ID', 'MAXMIND_LICENSE_KEY']);
    if (!/^\d+$/.test(values.MAXMIND_ACCOUNT_ID)) throw Error('Invalid MaxMind account ID');
    parameters.push({ suffix: 'maxmind-credentials', value: JSON.stringify({ accountId: values.MAXMIND_ACCOUNT_ID, licenseKey: values.MAXMIND_LICENSE_KEY }) });
  }
  parameters.push({ suffix: 'runtime-env', value: render(runtime) });
  for (const parameter of parameters) {
    parameter.name = prefix + '/' + parameter.suffix; parameter.bytes = Buffer.byteLength(parameter.value);
    if (parameter.bytes > (tier === 'Standard' ? 4096 : 8192)) throw Error(`${parameter.suffix} exceeds ${tier} parameter size; review settings or select Advanced explicitly`);
  }
  return { prefix, tier, parameters, preserveMonitoring: values.OBSERVABILITY_ENABLED === 'true' && !suppliedMonitoring.length };
}
