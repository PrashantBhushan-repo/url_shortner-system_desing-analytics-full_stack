import client from 'prom-client';
import { performance } from 'node:perf_hooks';
import { metricsRegistry } from '../../telemetry/metrics.js';
import { DETERMINISTIC_EVALUATOR, evaluateAnswer } from './deterministic.js';

// Bounded labels only: evaluator version, status, tag. Never message or user identifiers.
const evaluations = new client.Counter({
  name: 'pburls_assistant_evaluations_total', help: 'Assistant answers evaluated, by evaluator and status',
  labelNames: ['evaluator', 'status'], registers: [metricsRegistry],
});
const tagsTotal = new client.Counter({
  name: 'pburls_assistant_evaluation_tags_total', help: 'Routing tags raised by answer evaluation (e.g. knowledge_gap, tool_failure)',
  labelNames: ['evaluator', 'tag'], registers: [metricsRegistry],
});
const scoreHistogram = new client.Histogram({
  name: 'pburls_assistant_evaluation_score', help: 'Deterministic evaluation score (1 = every applicable check passed)',
  labelNames: ['evaluator'], buckets: [0, 0.25, 0.5, 0.75, 0.9, 1], registers: [metricsRegistry],
});

/**
 * One scan: evaluate answers that have no result yet, newest-feedback first,
 * in bounded batches under a wall-clock deadline. Safe to run concurrently or
 * repeatedly: results are idempotent per (answer, evaluator).
 *
 * A per-answer failure is recorded as status ERROR so one poison row can never
 * be retried forever or block the rest of the batch.
 */
export async function runEvaluationScan({
  store, getKnownSections = async () => undefined, evaluator = DETERMINISTIC_EVALUATOR,
  batch = 50, maxBatches = 4, deadlineMs = 45_000, sinceDays = 7, signal, clock = () => performance.now(),
}) {
  const started = clock();
  const summary = { evaluated: 0, passed: 0, failed: 0, errors: 0, skipped: 0, batches: 0 };
  const knownSections = await getKnownSections();
  for (let round = 0; round < maxBatches; round += 1) {
    signal?.throwIfAborted();
    if (clock() - started > deadlineMs) break;
    const rows = await store.pending({ evaluator, limit: batch, sinceDays });
    if (!rows.length) break;
    summary.batches += 1;
    for (const row of rows) {
      signal?.throwIfAborted();
      const meta = row.meta && typeof row.meta === 'object' ? row.meta : {};
      let result;
      try { result = evaluateAnswer({ answer: row.answer, meta, knownSections }); }
      catch { result = { status: 'ERROR', score: null, checks: {}, tags: ['eval_error'] }; }
      const written = await store.record({ messageId: row.id, evaluator, ...result, meta });
      if (!written) { summary.skipped += 1; continue; } // another worker got there first
      summary.evaluated += 1;
      if (result.status === 'PASS') summary.passed += 1; else if (result.status === 'FAIL') summary.failed += 1; else summary.errors += 1;
      evaluations.inc({ evaluator, status: result.status });
      if (result.score !== null) scoreHistogram.observe({ evaluator }, result.score);
      for (const tag of result.tags) tagsTotal.inc({ evaluator, tag });
    }
    if (rows.length < batch) break;
  }
  return summary;
}
