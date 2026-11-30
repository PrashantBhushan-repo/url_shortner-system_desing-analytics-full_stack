// A1 (docs/assistant/IMPROVEMENT_PLAN.md): the upfront reservation must stay above real usage (so the daily ceiling
// holds) while no longer counting JSON bytes as tokens (which reserved ~5x real usage).
import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCallTokens } from '../src/assistant/generation/budget.js';

const oldEstimate = body => Buffer.byteLength(JSON.stringify(body), 'utf8') + 1024;
const evidence = Array.from({ length: 4 }, (_, i) => ({ n: i + 1, title: `Section ${i}`, text: 'PBUrls counts a visit when someone opens the short link. Bots are filtered out before analytics. '.repeat(6) }));
const grounded = {
  systemInstruction: { parts: [{ text: 'Answer only from the evidence. Cite every claim as [n]. If the evidence does not answer, reply INSUFFICIENT_EVIDENCE.' }] },
  contents: [{ role: 'user', parts: [{ text: JSON.stringify({ question: 'How are clicks counted?', tone: 'concise', evidence }) }] }],
  generationConfig: { candidateCount: 1, maxOutputTokens: 512, thinkingConfig: { thinkingLevel: 'MINIMAL' } },
};

test('English prompt: above a 4-chars-per-token count, far below the old byte estimate', () => {
  const est = estimateCallTokens(grounded, { defaultOutputTokens: 512 });
  const text = grounded.systemInstruction.parts[0].text + grounded.contents[0].parts[0].text;
  assert.ok(est.inputTokens >= Math.ceil(text.length / 4), 'never below the typical English token count');
  assert.ok(est.inputTokens < oldEstimate(grounded) * 0.5, `${est.inputTokens} vs old ${oldEstimate(grounded)}`);
  assert.equal(est.outputTokens, 512);
  assert.equal(est.thinkingTokens, 0);
});

test('non-ASCII text reserves at least one token per character', () => {
  const hindi = 'मेरे लिंक पर कितने क्लिक आए? '.repeat(20);
  const est = estimateCallTokens({ contents: [{ role: 'user', parts: [{ text: hindi }] }] });
  const nonAscii = [...hindi].filter(ch => ch.charCodeAt(0) >= 128).length;
  assert.ok(est.inputTokens >= nonAscii);
});

test('uses the call’s own maxOutputTokens; embeddings reserve no output', () => {
  const planner = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { maxOutputTokens: 256 } };
  assert.equal(estimateCallTokens(planner, { defaultOutputTokens: 512 }).outputTokens, 256);
  assert.equal(estimateCallTokens({ contents: [{ parts: [{ text: 'hi' }] }] }, { defaultOutputTokens: 512 }).outputTokens, 512);
  assert.equal(estimateCallTokens({ content: { parts: [{ text: 'hi' }] } }, { kind: 'embedding', defaultOutputTokens: 512 }).outputTokens, 0);
});

test('tool declarations and the response JSON schema are counted; other settings are not', () => {
  const base = { contents: [{ parts: [{ text: 'q' }] }] };
  const withTools = { ...base, tools: [{ functionDeclarations: [{ name: 'getLinkStats', description: 'Click totals for one of the user’s links', parameters: { type: 'object', properties: { shortCode: { type: 'string' } } } }] }] };
  const withSchema = { ...base, generationConfig: { responseJsonSchema: { type: 'object', properties: { evidenceIds: { type: 'array', items: { type: 'string' } } } } } };
  const withSettings = { ...base, generationConfig: { temperature: 0, candidateCount: 1, thinkingConfig: { thinkingLevel: 'MINIMAL' } } };
  const b = estimateCallTokens(base).inputTokens;
  assert.ok(estimateCallTokens(withTools).inputTokens > b + 20);
  assert.ok(estimateCallTokens(withSchema).inputTokens > b);
  assert.equal(estimateCallTokens(withSettings).inputTokens, b);
});

// A6: prompt-cache hits (cachedContentTokenCount) are read, priced and never exceed the prompt.
import { parseProviderUsage, usageCost } from '../src/assistant/generation/budget.js';
import { createSimulatedGeminiFetch } from '../src/assistant/generation/simulatedGemini.js';

test('cachedContentTokenCount is parsed as a subset of input tokens', () => {
  const meta = c => ({ usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 50, totalTokenCount: 1050, ...(c === undefined ? {} : { cachedContentTokenCount: c }) } });
  assert.equal(parseProviderUsage(meta(undefined), 'generation').cachedTokens, 0);
  assert.equal(parseProviderUsage(meta(800), 'generation').cachedTokens, 800);
  assert.equal(parseProviderUsage(meta(1001), 'generation'), null, 'more cached than prompt is malformed');
  assert.equal(parseProviderUsage(meta(-1), 'generation'), null);
});

test('cached tokens use the cached rate only when configured', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 0, thinkingTokens: 0, cachedTokens: 750_000 };
  assert.equal(usageCost(usage, { input: 100, output: 400 }), 100, 'no cached rate: full input price');
  assert.equal(usageCost(usage, { input: 100, output: 400, cachedInput: 25 }), 25 + 19, '250k at 100 + 750k at 25 (rounded up)');
  assert.throws(() => usageCost({ ...usage, cachedTokens: 2_000_000 }, { input: 100, output: 400 }));
});

test('simulated provider can report cache hits', async () => {
  const f = createSimulatedGeminiFetch({ ttftMs: 0, tokensPerSecond: 1e6, jitter: 0, cachedFraction: 0.5 });
  const res = await f('https://x/v1beta/models/m:generateContent', { method: 'POST', body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: JSON.stringify({ toolName: 't', data: { a: 'x'.repeat(400) } }) }] }] }) });
  const usage = parseProviderUsage(await res.json(), 'generation');
  assert.ok(usage.cachedTokens > 0 && usage.cachedTokens <= usage.inputTokens / 2 + 1);
});
