// The simulated Gemini (load tests) must drive the REAL provider code path: budget reserve/settle with token usage,
// SSE streaming, embeddings, planner, failures through retry and the circuit breaker; and it must never switch on
// without the explicit acknowledgement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRuntimeGemini } from '../src/assistant/generation/gemini.js';
import { generationSettings } from '../src/assistant/generation/settings.js';
import { embeddingProfile, createGeminiEmbedder } from '../src/assistant/knowledge/embeddings.js';
import { createSimulatedGeminiFetch, simulatedProviderEnabled, simulatedVector, estimateTokens } from '../src/assistant/generation/simulatedGemini.js';

const settings = { ...generationSettings({}), enabled: true, inputRate: 100000, outputRate: 400000, embeddingRate: 20000 };
const profile = embeddingProfile({ dimensions: 768 });
const context = () => ({ requestId: randomUUID(), actorHash: 'a'.repeat(64) });
const fakeBudget = () => ({ reservations: [], settlements: [], async reserve(call) { this.reservations.push(call); return { id: randomUUID(), rates: call.rates }; }, async settle(...args) { this.settlements.push(args); } });
const fast = { ttftMs: 5, tokensPerSecond: 100000, embedMs: 1, jitter: 0 };
const provider = (fetchImpl, budget = fakeBudget()) => createRuntimeGemini({ settings, embeddingProfile: profile, generationKey: 'simulated', embeddingKey: 'simulated', budget, fetchImpl, retryDelayMs: 0 });

test('streamed grounded answer cites evidence and settles real token usage', async () => {
  const budget = fakeBudget();
  const p = provider(createSimulatedGeminiFetch(fast), budget);
  const evidence = [{ n: 1, title: 'Locations', text: 'PBUrls estimates a visitor location from the IP address.' }, { n: 2, title: 'Privacy', text: 'No precise GPS.' }];
  let text = '';
  for await (const chunk of p.streamGroundedAnswer({ question: 'How is location found?', evidence, tone: 'plain' }, context())) text += chunk;
  assert.match(text, /\[1\]/);
  assert.match(text, /Locations/);
  assert.equal(budget.reservations.length, 1);
  const [, usage, meta] = budget.settlements[0];
  assert.equal(meta.dispatched, true);
  assert.ok(usage.inputTokens > 10 && usage.outputTokens === estimateTokens(text), 'usage comes from the simulated usageMetadata');
});

test('no evidence gives the INSUFFICIENT_EVIDENCE sentinel', async () => {
  const p = provider(createSimulatedGeminiFetch(fast));
  let text = '';
  for await (const chunk of p.streamGroundedAnswer({ question: 'x', evidence: [], tone: 'plain' }, context())) text += chunk;
  assert.equal(text, 'INSUFFICIENT_EVIDENCE');
});

test('query and document embeddings are deterministic 768-d unit vectors', async () => {
  const p = provider(createSimulatedGeminiFetch(fast));
  const a = await p.embedQuery('same text', context()), b = await p.embedQuery('same text', context());
  assert.equal(a.length, 768);
  assert.deepEqual(a, b);
  assert.ok(Math.abs(Math.hypot(...a) - 1) < 1e-3);
  const embedder = createGeminiEmbedder({ apiKey: 'simulated', profile, allowExternal: true, fetchImpl: createSimulatedGeminiFetch(fast) });
  const docs = await embedder.embed(['one', 'two'], { purpose: 'document' });
  assert.equal(docs.length, 2);
  // validVector re-normalises; same direction as the simulated vector (cosine ≈ 1).
  const ref = simulatedVector('one');
  assert.ok(docs[0].reduce((sum, v, i) => sum + v * ref[i], 0) > 0.99999);
});

test('planner gets no function call, so the keyword router decides', async () => {
  const p = provider(createSimulatedGeminiFetch(fast));
  const plan = await p.planToolCall({ message: 'hi', declarations: [{ name: 'getLinkStats', description: 'x', parameters: { type: 'object', properties: {} } }], system: 'plan' }, context());
  assert.equal(plan, null);
});

test('injected 503s go through the real retry and fail as PROVIDER_UNAVAILABLE; the budget is still settled', async () => {
  const budget = fakeBudget();
  const f = createSimulatedGeminiFetch({ ...fast, faults: { errorRate: 1, errorStatus: 503 } });
  const p = provider(f, budget);
  await assert.rejects(p.synthesizeToolResult({ question: 'q', toolName: 't', data: {} }, context()), err => err.code === 'PROVIDER_UNAVAILABLE');
  assert.equal(f.stats.calls, 2, 'one automatic retry on 503');
  assert.equal(budget.settlements.length, 1);
});

test('enabled only with the explicit acknowledgement', () => {
  assert.equal(simulatedProviderEnabled({}), false);
  assert.throws(() => simulatedProviderEnabled({ ASSISTANT_PROVIDER: 'simulated' }), /ACK/);
  assert.equal(simulatedProviderEnabled({ ASSISTANT_PROVIDER: 'simulated', ASSISTANT_SIMULATED_PROVIDER_ACK: 'not-for-real-users' }), true);
});

test('settings: simulated needs no real keys but still needs budgets and rates', () => {
  const base = { ASSISTANT_GENERATION_ENABLED: 'true', ASSISTANT_PROVIDER: 'simulated', ASSISTANT_SIMULATED_PROVIDER_ACK: 'not-for-real-users' };
  const full = { ...base, ASSISTANT_DAILY_TOKEN_BUDGET: '1000', ASSISTANT_DAILY_COST_MICROS: '1000', ASSISTANT_ACTOR_DAILY_TOKEN_BUDGET: '100', ASSISTANT_ACTOR_DAILY_COST_MICROS: '100', ASSISTANT_INPUT_MICROS_PER_MILLION: '1', ASSISTANT_OUTPUT_MICROS_PER_MILLION: '1', ASSISTANT_EMBEDDING_MICROS_PER_MILLION: '1' };
  assert.equal(generationSettings(full).enabled, true);
  assert.throws(() => generationSettings(base), /budgets/);
  const { ASSISTANT_PROVIDER, ASSISTANT_SIMULATED_PROVIDER_ACK, ...real } = full;
  assert.throws(() => generationSettings(real), /keys/);
});

test('real-API shape: an embedding without usageMetadata settles at the reservation estimate, not UNKNOWN', async () => {
  const budget = fakeBudget();
  const p = provider(createSimulatedGeminiFetch(fast), budget);
  await p.embedQuery('How do I create my first short URL?', context());
  const [reservation, usage, meta] = budget.settlements[0];
  assert.equal(meta.dispatched, true);
  assert.ok(usage && usage.inputTokens > 0 && usage.outputTokens === 0, JSON.stringify(usage));
  assert.equal(usage.inputTokens, budget.reservations[0].estimate.inputTokens, 'settled at the estimate');
  assert.ok(reservation.id);
});

test('budget: explicit provider rejections (429/503) settle at zero; timeouts stay UNKNOWN (null usage)', async () => {
  for (const status of [503, 429]) {
    const budget = fakeBudget();
    const p = provider(createSimulatedGeminiFetch({ ...fast, faults: { errorRate: 1, errorStatus: status } }), budget);
    await assert.rejects(p.synthesizeToolResult({ question: 'q', toolName: 't', data: {} }, context()), e => e.code === 'PROVIDER_UNAVAILABLE');
    const [, usage, meta] = budget.settlements[0];
    assert.deepEqual(usage, { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 }, `status ${status}`);
    assert.equal(meta.dispatched, true);
    // streaming path too
    const sb = fakeBudget();
    const sp = provider(createSimulatedGeminiFetch({ ...fast, faults: { errorRate: 1, errorStatus: status } }), sb);
    await assert.rejects((async () => { for await (const _ of sp.streamGroundedAnswer({ question: 'q', evidence: [{ n: 1, title: 't', text: 'x' }], tone: 'plain' }, context())); })());
    assert.deepEqual(sb.settlements[0][1], { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 }, `stream status ${status}`);
  }
  const tb = fakeBudget();
  const s = { ...settings, timeoutMs: 1000 };
  const tp = createRuntimeGemini({ settings: s, embeddingProfile: profile, generationKey: 'simulated', embeddingKey: 'simulated', budget: tb, retryDelayMs: 0,
    fetchImpl: createSimulatedGeminiFetch({ ...fast, faults: { timeoutRate: 1 } }) });
  await assert.rejects(tp.synthesizeToolResult({ question: 'q', toolName: 't', data: {} }, context()));
  assert.equal(tb.settlements[0][1], null, 'a timeout may have been billed: stays UNKNOWN');
});
