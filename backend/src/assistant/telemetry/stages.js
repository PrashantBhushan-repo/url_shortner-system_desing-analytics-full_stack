import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import client from 'prom-client';
import { metricsRegistry } from '../../telemetry/metrics.js';

/**
 * Per-stage latency instrumentation for the assistant pipeline.
 *
 * Every pipeline stage (admission, identity, route, embed, search, llm calls,
 * budget, tools …) is wrapped in `timed(stage, fn)`. Each observation goes to:
 *   1. Prometheus histogram  pburls_assistant_stage_duration_seconds{stage,outcome}
 *   2. The per-request timing list (AsyncLocalStorage) — surfaced to clients as
 *      a `Server-Timing` header and to logs as one `assistant.request.timing` line.
 *
 * Stage names are a fixed vocabulary chosen by code, never by user input, so
 * label cardinality stays bounded.
 */
const storage = new AsyncLocalStorage();

const stageDuration = new client.Histogram({
  name: 'pburls_assistant_stage_duration_seconds',
  help: 'Assistant pipeline stage duration in seconds',
  labelNames: ['stage', 'outcome'],
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15],
  registers: [metricsRegistry],
});

const STAGE_NAME = /^[a-z][a-z0-9_.]{0,47}$/;

/** Run `fn` with a fresh per-request timing collector. */
export function withStageTimings(fn) {
  return storage.run([], fn);
}

/** Record an already-measured duration (milliseconds). */
export function recordStage(stage, ms, outcome = 'ok') {
  if (!STAGE_NAME.test(stage) || !Number.isFinite(ms) || ms < 0) return;
  stageDuration.observe({ stage, outcome }, ms / 1000);
  storage.getStore()?.push({ stage, ms, outcome });
}

/** Time an async (or sync) stage. Errors are re-thrown unchanged. */
export async function timed(stage, fn) {
  const start = performance.now();
  let outcome = 'ok';
  try {
    return await fn();
  } catch (error) {
    outcome = error?.name === 'AbortError' || error?.code === 'CLIENT_DISCONNECTED' ? 'aborted' : 'error';
    throw error;
  } finally {
    recordStage(stage, performance.now() - start, outcome);
  }
}

/** Timings recorded so far for the current request (aggregated by stage). */
export function currentTimings() {
  const totals = new Map();
  for (const { stage, ms } of storage.getStore() ?? []) {
    const item = totals.get(stage) ?? { stage, ms: 0, count: 0 };
    item.ms += ms; item.count += 1;
    totals.set(stage, item);
  }
  return [...totals.values()];
}

/** RFC 8673 Server-Timing header value, e.g. `route;dur=0.4, llm.answer;dur=812.1`. */
export function serverTimingHeader(timings = currentTimings()) {
  return timings.slice(0, 30).map(({ stage, ms }) => `${stage};dur=${ms.toFixed(1)}`).join(', ');
}

/** Compact one-line summary for structured logs. */
export function timingSummary(timings = currentTimings()) {
  return timings.map(({ stage, ms, count }) => `${stage}=${Math.round(ms)}${count > 1 ? `x${count}` : ''}`).join(' ');
}
