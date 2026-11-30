import Redis from 'ioredis';
import { instrumentRedisClient } from '../telemetry/redis.js';
import jwt from 'jsonwebtoken';
import { config } from '../config/config.js';
import prisma from '../config/prismaClient.js';
import { getJwtSecret } from '../utils/auth.utils.js';
import { assistantSettings } from './gateway/settings.js';
import { createIdentityResolver } from './gateway/identity.js';
import { createAssistantGateway } from './gateway/router.js';
import { RedisAdmission } from './gateway/redisAdmission.js';
import { unavailable } from './gateway/errors.js';
import { createAssistantHandler } from './handler.js';
import { generationSettings } from './generation/settings.js';
import { assistantServerSecret } from './gateway/serverSecret.js';
import { ThreadStore } from './conversation/threadStore.js';
import { registerSemanticSearch } from './knowledge/sharedSearch.js';
import { FeedbackStore } from './conversation/feedbackStore.js';

const settings = assistantSettings();
const generation = generationSettings();
const toolsFlag = process.env.ASSISTANT_TOOLS_ENABLED || 'false';
if (!['true', 'false'].includes(toolsFlag)) throw Error('ASSISTANT_TOOLS_ENABLED must be true or false');
// false: templates only. true: every read-tool answer narrated by the LLM. auto (A7): narrate only questions that ask
// for interpretation/comparison/advice; fact lookups use the template (no extra LLM call).
const narrationFlag = process.env.ASSISTANT_TOOL_NARRATION || 'false';
if (!['true', 'false', 'auto'].includes(narrationFlag)) throw Error('ASSISTANT_TOOL_NARRATION must be true, false or auto');
const toolNarration = narrationFlag !== 'false';

// ── Saved conversation history (signed-in users) ─────────────────────────────
// ASSISTANT_HISTORY_ENABLED (default true) and ASSISTANT_HISTORY_RETENTION_DAYS
// (default 30, sliding from last activity). Expired threads are hidden at once
// and deleted by an hourly purge.
const historyFlag = process.env.ASSISTANT_HISTORY_ENABLED || 'true';
if (!['true', 'false'].includes(historyFlag)) throw Error('ASSISTANT_HISTORY_ENABLED must be true or false');
const historyRetentionDays = Number(process.env.ASSISTANT_HISTORY_RETENTION_DAYS || 30);
if (!Number.isInteger(historyRetentionDays) || historyRetentionDays < 1 || historyRetentionDays > 365) throw Error('ASSISTANT_HISTORY_RETENTION_DAYS must be an integer from 1 to 365');
const threads = settings.enabled && historyFlag === 'true' ? new ThreadStore({ db: prisma, retentionDays: historyRetentionDays }) : null;
const getThreads = threads ? async () => threads : undefined;
// Feedback attaches to saved answers, so it follows history. ASSISTANT_FEEDBACK_ENABLED=false turns it off.
const feedbackFlag = process.env.ASSISTANT_FEEDBACK_ENABLED || 'true';
if (!['true', 'false'].includes(feedbackFlag)) throw Error('ASSISTANT_FEEDBACK_ENABLED must be true or false');
const feedbackHourly = Number(process.env.ASSISTANT_FEEDBACK_HOURLY_LIMIT || 60);
if (!Number.isInteger(feedbackHourly) || feedbackHourly < 1 || feedbackHourly > 1000) throw Error('ASSISTANT_FEEDBACK_HOURLY_LIMIT must be an integer from 1 to 1000');
const feedback = threads && feedbackFlag === 'true' ? new FeedbackStore({ db: prisma, hourlyLimit: feedbackHourly }) : null;
const getFeedback = feedback ? async () => feedback : undefined;
let purgeTimer;
if (threads && process.env.NODE_ENV !== 'test') {
  const purge = () => { void threads.purgeExpired().catch(() => { /* Retried next hour; expired rows are already hidden. */ }); };
  purgeTimer = setInterval(purge, 3_600_000); purgeTimer.unref(); setTimeout(purge, 60_000).unref();
}

let client;
let executor, executorPromise, executorRedis, recoveryTimer;
let generationRuntime, generationPromise, generationRedis;

async function getAdmission() {
  if (!client || client.status === 'end') {
    client = new Redis(config.redisUrl, {
      lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0,
      commandTimeout: settings.redisTimeoutMs, connectTimeout: settings.redisTimeoutMs,
      retryStrategy: times => Math.min(times * 200, 1000),
    });
    // Connection failures are represented by safe gateway errors, never credential-bearing logs.
    instrumentRedisClient(client, 'assistant');
    client.on('error', () => {});
  }
  try { if (client.status === 'wait') await client.connect(); } catch { throw unavailable(); }
  if (client.status !== 'ready') throw unavailable();
  return new RedisAdmission({ client, settings });
}

const resolveIdentity = createIdentityResolver({
  verifyToken: token => jwt.verify(token, getJwtSecret(), { algorithms: ['HS256'] }),
  findUser: id => prisma.user.findUnique({ where: { id }, select: { id: true, role: true, status: true, tokenVersion: true } }),
  findSession: id => prisma.refreshToken.findUnique({ where: { id }, select: { userId: true, revoked: true, expiresAt: true } }),
});

async function getExecutor() {
  await getAdmission();
  if (!executorPromise || executorRedis !== client) {
    const selected = client; executorRedis = selected;
    executorPromise = import('./tools/runtime.js').then(({ runtimeToolExecutor }) => {
      if (client !== selected) throw unavailable();
      executor = runtimeToolExecutor(selected);
      return executor;
    });
    executorPromise.catch(() => { if (executorRedis === selected) executorPromise = null; });
  }
  return executorPromise;
}

async function getGenerationRuntime() {
  await getAdmission();
  if (!generationPromise || generationRedis !== client) {
    const selected = client; generationRedis = selected;
    generationPromise = import('./generation/runtime.js').then(async ({ createGenerationRuntime }) => {
      if (client !== selected) throw unavailable();
      await generationRuntime?.close();
      const created = await createGenerationRuntime({
        db: prisma, redis: selected,
        secret: assistantServerSecret(process.env, getJwtSecret()),
        settings: generation, database: config.db, threads,
      });
      if (client !== selected) { await created.close(); throw unavailable(); }
      generationRuntime = created; return generationRuntime;
    });
    generationPromise.catch(() => { if (generationRedis === selected) generationPromise = null; });
  }
  return generationPromise;
}

const handler = createAssistantHandler({
  getThreads,
  allowedOrigins: [...new Set([config.baseUrl, config.clientUrl].map(value => new URL(value).origin))],
  ...(toolsFlag === 'true' ? { getExecutor } : {}),
  ...(generation.enabled ? { getKnowledge: getGenerationRuntime } : {}),
  ...(generation.conversationEnabled ? { getConversation: async () => (await getGenerationRuntime()).conversation } : {}),
  // ── Registry-driven planner ───────────────────────────────────────────────
  // Fires only for outside_scope messages — zero cost on the common path
  // where the regex router already matched. Picks up new tools (registry /
  // plugins) and new knowledge articles automatically.
  ...(generation.enabled ? {
    getLlmClassifier: async () => (await getGenerationRuntime()).planner,
    getActorHash: async (actor, networkKey) => (await getGenerationRuntime()).scope(actor, networkKey),
  } : {}),
  // ── Tool Result Narration (opt-in) ────────────────────────────────────────
  // Deterministic templates + UI cards are instant; LLM narration of READ tool
  // results costs one extra model round trip. Enable with
  // ASSISTANT_TOOL_NARRATION=true. Writes always use exact templates.
  ...(generation.enabled && toolNarration ? { getToolSynthesizer: async () => (await getGenerationRuntime()).provider, toolNarrationMode: narrationFlag } : {}),
  // Note: conversation history (HistoryStore) is wired directly into
  // createGroundedAnswerer inside runtime.js — it does not flow through
  // handler.js. The historyStore is provisioned once per runtime and shared
  // across all grounding calls for the lifetime of the Redis connection.
});

// Streaming (/v2/stream) goes through the same handler as /v2/chat; knowledge
// answers forward text deltas via context.onDelta. No separate streamer.

if (settings.enabled && toolsFlag === 'true') {
  const recover = () => { void getExecutor().then(value => value.recoverCache()).catch(() => {}); };
  recoveryTimer = setInterval(recover, 30000); recoveryTimer.unref(); recover();
}

// A4: the MCP server's documentation search uses the same approved corpus and, when generation is on, this runtime's
// hybrid retriever (embedding calls are budget-accounted per user like website questions).
if (generation.enabled) registerSemanticSearch(async () => { const runtime = await getGenerationRuntime(); return runtime?.retrieve ? { retrieve: runtime.retrieve, scope: runtime.scope } : null; });

export const assistantGateway = createAssistantGateway({
  settings, getAdmission, resolveIdentity, handler, getThreads, getFeedback,
  capabilities: {
    tools: toolsFlag === 'true',
    knowledge: generation.enabled,
    conversation: generation.conversationEnabled,
    streaming: generation.enabled,
    history: Boolean(threads), historyRetentionDays,
  },
});

// ── Automatic knowledge release (opt-in) ─────────────────────────────────────
// ASSISTANT_KNOWLEDGE_AUTO_SYNC=true: on startup, if the packaged articles
// differ from the active release, embed only changed sections, run the
// retrieval evaluation gate and activate. Uses the explicit write-capable
// ASSISTANT_KNOWLEDGE_DATABASE_URL (the runtime pool is read-only).
const autoSyncFlag = process.env.ASSISTANT_KNOWLEDGE_AUTO_SYNC || 'false';
if (!['true', 'false'].includes(autoSyncFlag)) throw Error('ASSISTANT_KNOWLEDGE_AUTO_SYNC must be true or false');
let autoSyncController;
if (settings.enabled && generation.enabled && autoSyncFlag === 'true' && process.env.NODE_ENV !== 'test') {
  autoSyncController = new AbortController();
  const timer = setTimeout(() => { void runKnowledgeAutoSync(autoSyncController.signal); }, 2000);
  timer.unref();
}

async function runKnowledgeAutoSync(signal) {
  const started = Date.now();
  const { logger } = await import('../telemetry/logger.js');
  const connectionString = process.env.ASSISTANT_KNOWLEDGE_DATABASE_URL;
  if (!connectionString) { logger.warn('assistant.knowledge.autosync', { outcome: 'skipped', error_type: 'WRITE_URL_MISSING' }); return; }
  const [{ default: pg }, { readFile }, { loadPackagedCorpus }, { embeddingProfile, createGeminiEmbedder }, { autoSyncKnowledge }] = await Promise.all([
    import('pg'), import('node:fs/promises'), import('./knowledge/corpus.js'), import('./knowledge/embeddings.js'), import('./knowledge/autoSync.js'),
  ]);
  const pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 1000, statement_timeout: 15000, query_timeout: 18000 });
  pool.on('error', () => {});
  try {
    const profile = embeddingProfile({ model: process.env.ASSISTANT_EMBEDDING_MODEL || 'gemini-embedding-001', dimensions: Number(process.env.ASSISTANT_EMBEDDING_DIMENSIONS || 768), revision: process.env.ASSISTANT_EMBEDDING_REVISION || '1' });
    const embedder = createGeminiEmbedder({ apiKey: process.env.GEMINI_EMBEDDING_API_KEY || process.env.GEMINI_API_KEY, profile, allowExternal: true });
    const fixture = JSON.parse(await readFile(new URL('./knowledge/evaluation.json', import.meta.url), 'utf8'));
    const number = (name, fallback) => { const value = Number(process.env[name] ?? fallback); if (!Number.isFinite(value)) throw Error(`Invalid ${name}`); return value; };
    const result = await autoSyncKnowledge({
      pool, corpus: await loadPackagedCorpus(), embedder, fixture,
      maxNewTexts: number('ASSISTANT_KNOWLEDGE_MAX_NEW_EMBEDDINGS', 500),
      minRecall: number('ASSISTANT_KNOWLEDGE_MIN_RECALL', 0.85), minMrr: number('ASSISTANT_KNOWLEDGE_MIN_MRR', 0.7),
      signal: AbortSignal.any([signal, AbortSignal.timeout(600000)]),
    });
    logger[result.status === 'rejected' ? 'warn' : 'info']('assistant.knowledge.autosync', {
      outcome: result.status, duration_ms: Date.now() - started, knowledge_release: result.releaseId?.slice(0, 12),
      knowledge_detail: JSON.stringify({ newEmbeddings: result.newEmbeddings, candidate: result.candidate, baseline: result.baseline, reasons: result.reasons }),
    });
  } catch (error) {
    // Never log raw errors: they can contain connection strings or provider details.
    if (!signal.aborted) logger.error('assistant.knowledge.autosync', { outcome: 'failed', duration_ms: Date.now() - started, error_type: error?.code || error?.name || 'AUTOSYNC_ERROR' });
  } finally { await pool.end().catch(() => {}); }
}

// Expose the raw handler for the legacy /api/assistant/chat adapter.
// The gateway wraps this handler with admission control, identity resolution,
// and request validation — the adapter must supply those itself.
export { handler as assistantHandler };

export function closeAssistantGateway() {
  clearInterval(recoveryTimer); clearInterval(purgeTimer); autoSyncController?.abort(); executor = null; executorPromise = null; executorRedis = null;
  void generationRuntime?.close().catch(() => {}); generationRuntime = null; generationPromise = null; generationRedis = null;
  client?.disconnect(); client = null;
}
