import client from 'prom-client';
import { metricsRegistry } from '../../telemetry/metrics.js';

/**
 * Provider usage metrics. Labels are bounded (kind: embedding|generation,
 * model: configured gemini-* id, status). Never label by user, conversation
 * or question text — those belong in the database / logs.
 *
 * Cost is a configured-rate ESTIMATE (micro-currency units), not a provider invoice.
 */
const tokens = new client.Counter({
  name: 'pburls_assistant_tokens_total',
  help: 'Provider tokens settled by the assistant',
  labelNames: ['kind', 'model', 'type'],
  registers: [metricsRegistry],
});
const cost = new client.Counter({
  name: 'pburls_assistant_estimated_cost_micros_total',
  help: 'Estimated provider cost in micro-units from configured rates (not an invoice)',
  labelNames: ['kind', 'model'],
  registers: [metricsRegistry],
});
const calls = new client.Counter({
  name: 'pburls_assistant_provider_calls_total',
  help: 'Assistant provider calls by settlement status',
  labelNames: ['kind', 'model', 'status'],
  registers: [metricsRegistry],
});

/** status: settled | unknown. Never throws: metrics must not affect accounting. */
export function recordProviderUsage({ kind, model, usage, costMicros, status } = {}) {
  try {
    calls.inc({ kind, model, status });
    if (status !== 'settled' || !usage) return;
    tokens.inc({ kind, model, type: 'input' }, usage.inputTokens);
    if (usage.outputTokens) tokens.inc({ kind, model, type: 'output' }, usage.outputTokens);
    if (usage.thinkingTokens) tokens.inc({ kind, model, type: 'thinking' }, usage.thinkingTokens);
    // Subset of input: prompt-cache hits (A6). Cache hit ratio = cached_input / input.
    if (usage.cachedTokens) tokens.inc({ kind, model, type: 'cached_input' }, usage.cachedTokens);
    cost.inc({ kind, model }, costMicros);
  } catch { /* observability only */ }
}
