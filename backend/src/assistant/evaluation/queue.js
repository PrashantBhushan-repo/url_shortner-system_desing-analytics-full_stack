import { Queue, Worker } from 'bullmq';
import { EvaluationStore } from './store.js';
import { runEvaluationScan } from './scan.js';
import { knownSectionKeys } from './deterministic.js';
import { loadPackagedCorpus } from '../knowledge/corpus.js';

export const EVALUATION_QUEUE = 'assistant-evaluation';
export const SCAN_JOB = 'assistant-eval-scan';

/** Off by default: it reads stored conversations, so it must be enabled deliberately. */
export function readEvaluationSettings(env = process.env) {
  const flag = env.ASSISTANT_EVAL_ENABLED || 'false';
  if (!['true', 'false'].includes(flag)) throw Error('ASSISTANT_EVAL_ENABLED must be true or false');
  const integer = (name, fallback, min, max) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw Error(`${name} must be an integer from ${min} to ${max}`);
    return value;
  };
  return {
    enabled: flag === 'true',
    intervalMinutes: integer('ASSISTANT_EVAL_INTERVAL_MINUTES', 5, 1, 1440),
    batch: integer('ASSISTANT_EVAL_BATCH', 50, 1, 200),
    maxBatches: integer('ASSISTANT_EVAL_MAX_BATCHES', 4, 1, 20),
    sinceDays: integer('ASSISTANT_EVAL_LOOKBACK_DAYS', 7, 1, 90),
    concurrency: integer('ASSISTANT_EVAL_CONCURRENCY', 1, 1, 4),
  };
}

/**
 * Starts the evaluation queue inside the existing worker process.
 *  • Redis/queue problems never touch the answer path: this runs only in the worker.
 *  • Retries: 3 attempts, exponential backoff (30 s base). A permanently broken
 *    scan therefore ends in BullMQ's failed set, which the queue-errors alert watches.
 *  • The scan is idempotent and discovers work from the database, so a lost job,
 *    a restart or a replay never loses or duplicates evaluations.
 * @returns {Promise<{queue:Queue, worker:Worker}|null>}
 */
export async function startAssistantEvaluation({ connection, db, wrapWorkerJob, settings = readEvaluationSettings(), log = console, queueName = EVALUATION_QUEUE }) {
  if (!settings.enabled) return null;
  const store = new EvaluationStore({ db });
  let cache = { at: 0, value: undefined };
  const getKnownSections = async () => {
    if (Date.now() - cache.at < 3_600_000) return cache.value;
    try { cache = { at: Date.now(), value: knownSectionKeys(await loadPackagedCorpus()) }; } catch { cache = { at: Date.now(), value: undefined }; }
    return cache.value;
  };

  const worker = new Worker(queueName, wrapWorkerJob(queueName, async () => {
    const summary = await runEvaluationScan({ store, getKnownSections, batch: settings.batch, maxBatches: settings.maxBatches, sinceDays: settings.sinceDays });
    if (summary.evaluated) log.log(`Assistant evaluation: ${JSON.stringify(summary)}`);
    return summary;
  }), { connection, concurrency: settings.concurrency, lockDuration: 120_000 });
  worker.on('failed', (job, error) => log.error(`Assistant evaluation job failed: ${job?.id}. Error: ${error.message}`));

  const queue = new Queue(queueName, {
    connection,
    defaultJobOptions: { attempts: 3, backoff: { type: 'exponential', delay: 30_000 }, removeOnComplete: { count: 20 }, removeOnFail: { count: 100 } },
  });
  for (const job of await queue.getRepeatableJobs()) await queue.removeRepeatableByKey(job.key);
  await queue.add(SCAN_JOB, {}, { repeat: { every: settings.intervalMinutes * 60_000 } });
  await queue.add(`${SCAN_JOB}-startup`, {});
  return { queue, worker };
}
