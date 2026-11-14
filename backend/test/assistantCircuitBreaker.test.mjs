import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generationSettings } from '../src/assistant/generation/settings.js';
import { createRuntimeGemini } from '../src/assistant/generation/gemini.js';
import { createCircuitBreaker, isProviderOutage } from '../src/assistant/generation/circuitBreaker.js';
import { embeddingProfile } from '../src/assistant/knowledge/embeddings.js';
import { AssistantGatewayError } from '../src/assistant/gateway/errors.js';

const settings = { ...generationSettings(), enabled: true, inputRate: 100000, outputRate: 400000, embeddingRate: 20000, circuitFailureThreshold: 2, circuitCooldownMs: 1000 };
const profile = embeddingProfile({ dimensions: 8 });
const context = () => ({ requestId: randomUUID(), actorHash: 'a'.repeat(64) });
const fakeBudget = () => ({ reservations: 0, async reserve(call) { this.reservations++; return { id: randomUUID(), rates: call.rates }; }, async settle() {} });
const vector = { embedding: { values: [1, 0, 0, 0, 0, 0, 0, 0] } };
const unavailable = () => new Response(JSON.stringify({ error: { status: 'UNAVAILABLE' } }), { status: 503 });

test('breaker: opens after threshold, rejects while open, half-open admits one probe', () => {
  let clock = 0;
  const states = [];
  const breaker = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 100, now: () => clock, onStateChange: s => states.push(s) });
  assert.ok(breaker.tryAcquire()); breaker.failure();
  assert.equal(breaker.state, 'CLOSED');
  assert.ok(breaker.tryAcquire()); breaker.failure();
  assert.equal(breaker.state, 'OPEN');
  assert.equal(breaker.tryAcquire(), false);
  clock = 100;
  assert.ok(breaker.tryAcquire(), 'probe admitted after cooldown');
  assert.equal(breaker.tryAcquire(), false, 'only one concurrent probe');
  breaker.failure();
  assert.equal(breaker.state, 'OPEN', 'failed probe reopens');
  clock = 200;
  assert.ok(breaker.tryAcquire()); breaker.success();
  assert.equal(breaker.state, 'CLOSED');
  assert.deepEqual(states, ['OPEN', 'HALF_OPEN', 'OPEN', 'HALF_OPEN', 'CLOSED']);
});

test('breaker: success resets consecutive failures; release frees a probe without judging', () => {
  let clock = 0;
  const breaker = createCircuitBreaker({ failureThreshold: 2, cooldownMs: 10, now: () => clock });
  breaker.tryAcquire(); breaker.failure();
  breaker.tryAcquire(); breaker.success();
  breaker.tryAcquire(); breaker.failure();
  assert.equal(breaker.state, 'CLOSED');
  breaker.tryAcquire(); breaker.failure();
  clock = 10;
  assert.ok(breaker.tryAcquire()); breaker.release();
  assert.equal(breaker.state, 'HALF_OPEN');
  assert.ok(breaker.tryAcquire(), 'released probe slot is reusable');
});

test('outage classification: 5xx/429/transport count, caller errors and user cancels do not', () => {
  assert.equal(isProviderOutage({ providerHttpStatus: 503 }), true);
  assert.equal(isProviderOutage({ providerHttpStatus: 429 }), true);
  assert.equal(isProviderOutage({ providerHttpStatus: 400 }), false);
  assert.equal(isProviderOutage(new TypeError('fetch failed')), true);
  const cancelled = new AbortController(); cancelled.abort();
  assert.equal(isProviderOutage(new DOMException('aborted', 'AbortError'), cancelled.signal), false);
  assert.equal(isProviderOutage(new DOMException('timed out', 'TimeoutError'), AbortSignal.abort(new DOMException('t', 'TimeoutError'))), true);
});

test('provider: open circuit fails fast without network or budget reservation', async () => {
  let calls = 0;
  const budget = fakeBudget();
  const events = [];
  const provider = createRuntimeGemini({ settings, embeddingProfile: profile, generationKey: 'k', embeddingKey: 'k', budget,
    fetchImpl: async () => { calls++; return unavailable(); }, onDiagnostic: e => events.push(e) });
  for (let i = 0; i < 2; i++) await assert.rejects(provider.embedQuery('how do domains work', context()), { code: 'PROVIDER_UNAVAILABLE' });
  assert.equal(calls, 2);
  const reserved = budget.reservations;
  await assert.rejects(provider.embedQuery('how do domains work', context()), { code: 'PROVIDER_UNAVAILABLE' });
  assert.equal(calls, 2, 'no network call while open');
  assert.equal(budget.reservations, reserved, 'no budget reservation while open');
  assert.ok(events.some(e => e.reason === 'CIRCUIT_OPEN' && e.kind === 'embedding'));
});

test('provider: embedding and generation circuits are independent', async () => {
  let generationCalls = 0;
  const selection = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ insufficientEvidence: false, evidenceIds: ['a:b'] }) }] } }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
  const provider = createRuntimeGemini({ settings, embeddingProfile: profile, generationKey: 'k', embeddingKey: 'k', budget: fakeBudget(), retryDelayMs: 0,
    fetchImpl: async url => {
      if (String(url).includes('embedContent')) return unavailable();
      generationCalls++; return new Response(JSON.stringify(selection));
    } });
  for (let i = 0; i < 3; i++) await assert.rejects(provider.embedQuery('q', context()), { code: 'PROVIDER_UNAVAILABLE' });
  await provider.selectEvidence({ question: 'q', evidence: [{ id: 'a:b', text: 'Approved evidence' }], tone: 'concise' }, context());
  assert.equal(generationCalls, 1, 'generation still reaches the provider while the embedding circuit is open');
});

test('provider: budget accounting failures do not trip the circuit', async () => {
  let calls = 0;
  const failingBudget = { async reserve() { throw new AssistantGatewayError('ASSISTANT_BUDGET_EXHAUSTED', 429, 'Budget exhausted'); }, async settle() {} };
  const provider = createRuntimeGemini({ settings, embeddingProfile: profile, generationKey: 'k', embeddingKey: 'k', budget: failingBudget,
    fetchImpl: async () => { calls++; return new Response(JSON.stringify(vector)); } });
  for (let i = 0; i < 4; i++) await assert.rejects(provider.embedQuery('q', context()), { code: 'ASSISTANT_BUDGET_EXHAUSTED' });
  const healthy = createRuntimeGemini({ settings, embeddingProfile: profile, generationKey: 'k', embeddingKey: 'k', budget: fakeBudget(),
    fetchImpl: async () => { calls++; return new Response(JSON.stringify(vector)); } });
  assert.equal((await healthy.embedQuery('q', context())).length, 8);
  assert.equal(calls, 1);
});

test('provider: recovers after cooldown when the probe succeeds', async () => {
  let down = true, calls = 0;
  let clock = 0;
  const breakers = {
    generation: createCircuitBreaker({ failureThreshold: 2, cooldownMs: 50, now: () => clock }),
    embedding: createCircuitBreaker({ failureThreshold: 2, cooldownMs: 50, now: () => clock }),
  };
  const provider = createRuntimeGemini({ settings, embeddingProfile: profile, generationKey: 'k', embeddingKey: 'k', budget: fakeBudget(), breakers,
    fetchImpl: async () => { calls++; return down ? unavailable() : new Response(JSON.stringify(vector)); } });
  await assert.rejects(provider.embedQuery('q', context()));
  await assert.rejects(provider.embedQuery('q', context()));
  assert.equal(breakers.embedding.state, 'OPEN');
  down = false; clock = 50;
  assert.equal((await provider.embedQuery('q', context())).length, 8);
  assert.equal(breakers.embedding.state, 'CLOSED');
  assert.equal(calls, 3);
});

test('settings: circuit thresholds are validated', () => {
  assert.equal(generationSettings({}).circuitFailureThreshold, 5);
  assert.equal(generationSettings({}).circuitCooldownMs, 30000);
  assert.throws(() => generationSettings({ ASSISTANT_PROVIDER_CIRCUIT_FAILURES: '0' }));
  assert.throws(() => generationSettings({ ASSISTANT_PROVIDER_CIRCUIT_COOLDOWN_MS: 'soon' }));
});
