import test from 'node:test';
import assert from 'node:assert/strict';
import { metricsRegistry } from '../src/telemetry/metrics.js';
import { recordProviderUsage } from '../src/assistant/telemetry/usage.js';

const value = async (name, labels) => {
  const metric = (await metricsRegistry.getMetricsAsJSON()).find(item => item.name === name);
  return metric?.values.find(item => Object.entries(labels).every(([key, expected]) => item.labels[key] === expected))?.value ?? 0;
};

test('settled usage is exported as bounded-label token, cost and call counters', async () => {
  const base = { kind: 'generation', model: 'gemini-test' };
  recordProviderUsage({ ...base, usage: { inputTokens: 100, outputTokens: 20, thinkingTokens: 5 }, costMicros: 42, status: 'settled' });
  assert.equal(await value('pburls_assistant_tokens_total', { ...base, type: 'input' }), 100);
  assert.equal(await value('pburls_assistant_tokens_total', { ...base, type: 'output' }), 20);
  assert.equal(await value('pburls_assistant_tokens_total', { ...base, type: 'thinking' }), 5);
  assert.equal(await value('pburls_assistant_estimated_cost_micros_total', base), 42);
  assert.equal(await value('pburls_assistant_provider_calls_total', { ...base, status: 'settled' }), 1);
});

test('unknown usage counts the call but invents no tokens or cost', async () => {
  const base = { kind: 'embedding', model: 'gemini-test-embed' };
  recordProviderUsage({ ...base, status: 'unknown' });
  assert.equal(await value('pburls_assistant_provider_calls_total', { ...base, status: 'unknown' }), 1);
  assert.equal(await value('pburls_assistant_tokens_total', { ...base, type: 'input' }), 0);
  assert.equal(await value('pburls_assistant_estimated_cost_micros_total', base), 0);
});

test('malformed input never throws into the accounting path', () => {
  assert.doesNotThrow(() => recordProviderUsage({ kind: 'generation', model: 'gemini-test', usage: { inputTokens: -1 }, costMicros: NaN, status: 'settled' }));
  assert.doesNotThrow(() => recordProviderUsage());
});
