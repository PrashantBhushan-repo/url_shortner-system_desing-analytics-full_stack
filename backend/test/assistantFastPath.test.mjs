// Phase 0–2 latency work: single-call grounded answers, unified streaming,
// single routing pass, release cache and stage timing.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { generationSettings } from '../src/assistant/generation/settings.js';
import { createRuntimeGemini } from '../src/assistant/generation/gemini.js';
import { createGroundedAnswerer, citedEvidence } from '../src/assistant/generation/grounding.js';
import { cachedActiveRelease } from '../src/assistant/generation/runtime.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';
import { embeddingProfile } from '../src/assistant/knowledge/embeddings.js';
import { createAssistantHandler } from '../src/assistant/handler.js';
import { createAssistantGateway } from '../src/assistant/gateway/router.js';
import { assistantSettings } from '../src/assistant/gateway/settings.js';
import { withStageTimings, timed, currentTimings, serverTimingHeader } from '../src/assistant/telemetry/stages.js';

const context = { requestId: randomUUID(), actorHash: 'a'.repeat(64) };
const fakeBudget = () => ({ async reserve(call) { return { id: randomUUID(), rates: call.rates }; }, async settle() {}, async summary() { return { providerAttempts: 1 }; } });
const route = { category: 'KNOWLEDGE' };

async function knowledgeFixture(provider) {
  const corpus = await loadPackagedCorpus();
  const chunk = corpus.chunks.find(item => item.id === 'locations:method');
  const store = { active: async () => ({ id: 'release', corpus_hash: corpus.corpusHash }) };
  const retrieve = async () => ({ status: 'evidence', releaseId: 'release', sections: [{ id: chunk.id, text: chunk.text, title: chunk.title }] });
  return { chunk, answer: createGroundedAnswerer({ corpus, store, retrieve, provider, budget: fakeBudget(), scope: () => context.actorHash }) };
}

test('fast path: one generation call, streamed deltas and citations mapped to real evidence', async () => {
  let calls = 0, received;
  const { chunk, answer } = await knowledgeFixture({
    selectEvidence: async () => { throw Error('legacy selection must not run on the fast path'); },
    async *streamGroundedAnswer(args) { calls++; received = args; yield 'Location uses '; yield 'IP geolocation [1].'; },
  });
  const deltas = [];
  const result = await answer({ ...context, input: { message: 'How accurate is location?', tone: 'concise', pageContext: '/analytics' }, route, actor: { kind: 'guest' }, onDelta: text => deltas.push(text) });
  assert.equal(calls, 1);
  assert.equal(result.code, 'GROUNDED_ANSWER');
  assert.equal(result.message, 'Location uses IP geolocation [1].');
  assert.equal(deltas.join(''), result.message);
  assert.equal(result.data.answerMode, 'grounded-single-call');
  assert.equal(result.sources[0].ref, 1);
  assert.equal(result.sources[0].articleId, chunk.articleId);
  assert.ok(received.evidence.every((item, index) => item.n === index + 1), 'evidence is numbered for citation');
  assert.equal(received.pageContext, '/analytics');
});

test('fast path: insufficient-evidence sentinel is never streamed to the user', async () => {
  const { answer } = await knowledgeFixture({ async *streamGroundedAnswer() { yield 'INSUFF'; yield 'ICIENT_'; yield 'EVIDENCE'; } });
  const deltas = [];
  const result = await answer({ ...context, input: { message: 'What is the weather?', tone: 'concise' }, route, actor: { kind: 'guest' }, onDelta: text => deltas.push(text) });
  assert.equal(result.code, 'INSUFFICIENT_EVIDENCE');
  assert.deepEqual(deltas, []);
});

test('fast path: forged citation numbers are ignored and provider failure falls back to approved text', async () => {
  assert.deepEqual(citedEvidence('See [9] and [0].', [{ id: 'x' }]), []);
  const { chunk, answer } = await knowledgeFixture({ async *streamGroundedAnswer() { throw Object.assign(Error('down'), { providerHttpStatus: 503 }); } });
  const deltas = [];
  const result = await answer({ ...context, input: { message: 'How accurate is location?', tone: 'concise' }, route, actor: { kind: 'guest' }, onDelta: text => deltas.push(text) });
  assert.equal(result.code, 'GROUNDED_ANSWER');
  assert.equal(result.data.answerMode, 'approved-evidence-fallback');
  assert.ok(result.message.includes(chunk.text));
  assert.equal(deltas.join(''), result.message, 'fallback text is streamed once');
});

test('runtime Gemini fast path sends one streaming request with numbered evidence and retries a pre-stream 503 once', async () => {
  const settings = { ...generationSettings(), enabled: true, inputRate: 100000, outputRate: 400000, embeddingRate: 20000 };
  const requests = [];
  const sse = 'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Answer [1].' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 0, totalTokenCount: 13 } }) + '\n\n';
  const provider = createRuntimeGemini({ settings, embeddingProfile: embeddingProfile({ dimensions: 8 }), generationKey: 'k', embeddingKey: 'k', budget: fakeBudget(), retryDelayMs: 1,
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return requests.length === 1 ? new Response(JSON.stringify({ error: { status: 'UNAVAILABLE' } }), { status: 503 }) : new Response(sse);
    } });
  let text = '';
  for await (const chunk of provider.streamGroundedAnswer({ question: 'q', evidence: [{ n: 1, id: 'a:b', title: 'T', text: 'E' }], tone: 'concise', pageContext: '/help' }, context)) text += chunk;
  assert.equal(text, 'Answer [1].');
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /streamGenerateContent\?alt=sse$/);
  const payload = JSON.parse(requests[1].body.contents.at(-1).parts[0].text);
  assert.deepEqual(payload.evidence, [{ n: 1, title: 'T', text: 'E' }]);
  assert.equal(payload.currentPage, '/help');
  assert.ok(!('id' in payload.evidence[0]), 'internal IDs are not sent to the model');
});

test('handler runs the LLM classifier at most once per request, even with conversation context', async () => {
  let classifierCalls = 0;
  const handler = createAssistantHandler({
    getLlmClassifier: async () => async () => { classifierCalls++; return null; },
    getConversation: async () => ({ store: { load: async () => ({ id: randomUUID(), state: {} }), save: async () => ({ saved: true }) }, articles: [] }),
  });
  await handler({ input: { message: 'tell me a joke about cats', conversationId: randomUUID() }, actor: { kind: 'guest' }, networkKey: 'ip', requestId: randomUUID() });
  assert.equal(classifierCalls, 1);
});

test('a history-patched message can never become a mutation', async () => {
  const handler = createAssistantHandler({
    // Simulates a classifier that (wrongly) maps the patched follow-up to a write.
    getLlmClassifier: async () => async () => ({ category: 'DYNAMIC', intent: 'link.deactivate', disposition: 'PREPARE_TOOL', tool: 'deactivateLink', arguments: { link: { id: '5' } }, missingFields: [], evidenceTopics: [] }),
    getConversation: async () => ({ store: { load: async () => ({ id: randomUUID(), state: { lastArticleId: 'locations' } }), save: async () => ({ saved: true }) }, articles: [{ id: 'locations', title: 'Locations' }] }),
    getExecutor: async () => ({ execute: async () => { throw Error('must not execute a write inferred from history'); } }),
  });
  const result = await handler({ input: { message: 'and what about that?', conversationId: randomUUID() }, actor: { kind: 'user', userId: '1' }, networkKey: 'ip', requestId: randomUUID() });
  assert.notEqual(result.code, 'TOOL_RESULT');
});

test('cachedActiveRelease collapses repeated release lookups (single flight + TTL)', async () => {
  let reads = 0;
  const store = { active: async () => { reads++; return { id: 'r1' }; }, other() { return 'kept'; } };
  const cached = cachedActiveRelease(store, 1000);
  await Promise.all([cached.active(), cached.active(), cached.active()]);
  await cached.active();
  assert.equal(reads, 1);
  assert.equal(cached.other(), 'kept');
  const uncached = cachedActiveRelease(store, 0);
  await uncached.active(); await uncached.active();
  assert.equal(reads, 3);
});

test('stage timings are per-request and rendered as Server-Timing', async () => {
  await withStageTimings(async () => {
    await timed('route', async () => {});
    await timed('llm.answer', async () => {});
    await timed('llm.answer', async () => {});
    const timings = currentTimings();
    assert.deepEqual(timings.map(item => item.stage), ['route', 'llm.answer']);
    assert.equal(timings[1].count, 2);
    assert.match(serverTimingHeader(timings), /^route;dur=\d+\.\d, llm\.answer;dur=\d+\.\d$/);
  });
  assert.deepEqual(currentTimings(), [], 'no timings leak outside a request');
});

async function gateway(t, handler) {
  const app = express();
  app.use('/api/assistant/v2', createAssistantGateway({ settings: { ...assistantSettings({}), enabled: true }, getAdmission: async () => ({ edge: async () => {}, actor: async () => {} }), resolveIdentity: async () => ({ kind: 'guest' }), handler }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}/api/assistant/v2`;
}
const events = text => text.split('\n\n').filter(Boolean).map(line => JSON.parse(line.replace(/^data: /, '')));

test('/stream routes every message through the handler: knowledge streams deltas, tools return one done event', async t => {
  const base = await gateway(t, async ({ input, onDelta }) => {
    if (input.message.startsWith('how')) { onDelta('Hello '); onDelta('world [1]'); return { success: true, category: 'KNOWLEDGE', code: 'GROUNDED_ANSWER', message: 'Hello world [1]', sources: [{ ref: 1 }] }; }
    return { success: true, category: 'DYNAMIC', code: 'TOOL_RESULT', message: 'You have 3 links.', data: { links: [] } };
  });
  const post = message => fetch(`${base}/stream`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) });

  const knowledge = await post('how does qr work?');
  assert.match(knowledge.headers.get('content-type'), /text\/event-stream/);
  const k = events(await knowledge.text());
  assert.deepEqual(k.filter(e => e.type === 'delta').map(e => e.text), ['Hello ', 'world [1]']);
  assert.equal(k.at(-1).type, 'done');
  assert.equal(k.at(-1).code, 'GROUNDED_ANSWER');
  assert.ok(Array.isArray(k.at(-1).timing));

  const tool = events(await (await post('list my links')).text());
  assert.equal(tool.length, 1);
  assert.equal(tool[0].code, 'TOOL_RESULT');
  assert.equal(tool[0].category, 'DYNAMIC');
});

test('/chat exposes Server-Timing for client-side latency inspection', async t => {
  const base = await gateway(t, async () => ({ success: true, category: 'SIMPLE', code: 'SIMPLE_RESPONSE', message: 'hi' }));
  const response = await fetch(`${base}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'hi' }) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('server-timing'), /identity;dur=.*handler;dur=/);
});
