// Stage 2: validate local runtime, optionally make one bounded public knowledge request.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import pg from 'pg';
import Redis from 'ioredis';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { nativeDevelopmentEnvironment } from '../src/config/nativeDevelopment.js';
import { generationSettings } from '../src/assistant/generation/settings.js';
import { assistantSettings } from '../src/assistant/gateway/settings.js';
import { assistantServerSecret } from '../src/assistant/gateway/serverSecret.js';
import { createGenerationRuntime } from '../src/assistant/generation/runtime.js';
import { createRuntimeGemini } from '../src/assistant/generation/gemini.js';
import { DurableUsageBudget } from '../src/assistant/generation/budget.js';
import { embeddingProfile } from '../src/assistant/knowledge/embeddings.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';
import { routeAssistantQuery } from '../src/assistant/routing/queryRouter.js';
import { ownerHash } from '../src/assistant/conversation/store.js';

const root = fileURLToPath(new URL('../../', import.meta.url)), backend = path.join(root, 'backend');
const mode = process.argv[2] || 'check';
let db, pool, redis, runtime;
try {
  if (!['check', 'probe'].includes(mode) || mode === 'probe' && !process.argv.includes('--allow-provider')) throw Error('Use check or probe --allow-provider');
  const dockerEnv = fs.existsSync(path.join(root, '.env.development')) ? dotenv.parse(fs.readFileSync(path.join(root, '.env.development'))) : {};
  const env = nativeDevelopmentEnvironment({ role: 'backend', root: backend, dockerEnv });
  const database = new URL(env.DATABASE_URL), cache = new URL(env.REDIS_URL);
  if (!['127.0.0.1', 'localhost'].includes(database.hostname) || database.port !== '5435' || database.pathname !== '/url_shortener' ||
    !['127.0.0.1', 'localhost'].includes(cache.hostname)) throw Error('Local database and Redis required');
  const settings = generationSettings(env), gateway = assistantSettings(env), secret = assistantServerSecret(env);
  if (gateway.enabled || env.ASSISTANT_TOOLS_ENABLED !== 'false' || settings.conversationEnabled) throw Error('Stage 2 must keep the website/tools/context switches off');
  if (!settings.enabled) throw Error('Runtime generation configuration is not enabled');
  let missingKeysDenied = false;
  try { generationSettings({ ...env, GEMINI_API_KEY: '', GEMINI_GENERATION_API_KEY: '', GEMINI_EMBEDDING_API_KEY: '' }); } catch { missingKeysDenied = true; }
  if (!missingKeysDenied) throw Error('Missing-key guard failed');
  db = new PrismaClient({ datasources: { db: { url: database.toString() } } });
  pool = new pg.Pool({ connectionString: database.toString(), max: 1, connectionTimeoutMillis: 2000 }); pool.on('error', () => {});
  redis = new Redis(cache.toString(), { lazyConnect: true, enableOfflineQueue: false, connectTimeout: 1500, maxRetriesPerRequest: 0, retryStrategy: () => null });
  redis.on('error', () => {}); await redis.connect(); await redis.ping();
  const corpus = await loadPackagedCorpus();
  const active = (await pool.query('SELECT r.* FROM assistant_knowledge.active a JOIN assistant_knowledge.releases r ON a.release_id=r.id')).rows[0];
  if (!active || active.corpus_hash !== corpus.corpusHash || active.chunk_count !== corpus.chunks.length) throw Error('Active approved knowledge mismatch');
  await Promise.all([db.assistantOperation.count(), db.assistantUsageDay.count(), db.assistantUsageCall.count()]);
  const actor = { kind: 'guest' }, networkKey = 'local-stage2-runtime-check';
  const profile = embeddingProfile(), actorHash = ownerHash(secret, actor, networkKey, { budget: true });
  let fetches = 0, budgetDenied = false;
  const deniedProvider = createRuntimeGemini({ settings, embeddingProfile: profile,
    generationKey: env.GEMINI_GENERATION_API_KEY, embeddingKey: env.GEMINI_EMBEDDING_API_KEY,
    budget: new DurableUsageBudget({ db, settings: { ...settings, globalTokens: 1, actorTokens: 1, globalCost: 1, actorCost: 1 } }),
    fetchImpl: async () => { fetches++; throw Error('Budget check must prevent dispatch'); } });
  try { await deniedProvider.embedQuery('How does QR tracking work?', { requestId: randomUUID(), actorHash, signal: AbortSignal.timeout(10000) }); }
  catch (error) { budgetDenied = error.code === 'MODEL_DAILY_BUDGET_LIMIT'; }
  if (!budgetDenied || fetches !== 0) throw Error('Pre-dispatch budget guard failed');
  const report = { stage: 2, localOnly: true, mode, websiteEnabled: false, toolsEnabled: false, conversationEnabled: false,
    model: settings.model, embeddingModel: profile.model, dimensions: profile.dimensions,
    globalDaily: { tokens: settings.globalTokens, estimatedMicroUsd: settings.globalCost },
    actorDaily: { tokens: settings.actorTokens, estimatedMicroUsd: settings.actorCost },
    reviewedRatesMicroUsdPerMillion: { input: settings.inputRate, outputIncludingThinking: settings.outputRate, embedding: settings.embeddingRate },
    secretConfigured: true, missingKeysDenied, exhaustedBudgetDeniedBeforeFetch: budgetDenied, activeKnowledgeSections: active.chunk_count,
    billingBasis: 'configured paid-rate estimate; not a guaranteed provider billing cap' };
  if (mode === 'probe') {
    const input = { message: 'How does QR tracking work?', tone: 'concise' }, requestId = randomUUID();
    runtime = await createGenerationRuntime({ db, redis, secret, settings, database: { connectionString: database.toString() }, env });
    const start = performance.now();
    const answer = await runtime.answer({ input, route: routeAssistantQuery(input), requestId, actor, networkKey, signal: AbortSignal.timeout(25000) });
    if (!answer.success || answer.code !== 'GROUNDED_ANSWER' || !answer.sources?.length) throw Error('Live grounded answer did not pass');
    report.smoke = { question: input.message, code: answer.code, message: answer.message, sources: answer.sources,
      usage: answer.usage, latencyMs: Math.round((performance.now() - start) * 100) / 100, requestId };
    const rows = await db.assistantUsageCall.findMany({ where: { request_id: requestId, actor_hash: actorHash }, select: { kind: true, status: true, dispatched: true } });
    if (rows.length !== 2 || rows.some(row => !row.dispatched) || !rows.some(row => row.kind === 'generation') || !rows.some(row => row.kind === 'embedding')) throw Error('Runtime usage ledger did not record both provider attempts');
    report.smoke.accounting = rows;
    const output = path.join(root, '.artifacts/knowledge-evaluations'); fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(output, 'local-runtime-stage2-2026-11-05.json'), JSON.stringify(report, null, 2) + '\n');
  }
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  console.error(JSON.stringify({ stage: 2, completed: false, safeCode: typeof error.code === 'string' && /^[A-Z_]{1,80}$/.test(error.code) ? error.code : 'RUNTIME_CHECK_FAILED', message: 'Check local settings/services and the provider ledger. No automatic provider retry or raw error details displayed.' }));
  process.exitCode = 1;
} finally { await runtime?.close(); redis?.disconnect(); await pool?.end(); await db?.$disconnect(); }
