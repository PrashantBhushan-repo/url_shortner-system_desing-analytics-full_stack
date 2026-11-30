// B9 (docs/assistant/IMPROVEMENT_PLAN.md): with the embedding provider down, help questions are still answered from
// the approved corpus (keyword retrieval); with generation down too, the approved text itself is shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createGroundedAnswerer } from '../src/assistant/generation/grounding.js';
import { AssistantGatewayError } from '../src/assistant/gateway/errors.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';

const corpus = await loadPackagedCorpus();
const store = { active: async () => ({ id: 'r', corpus_hash: corpus.corpusHash }) };
const down = () => { throw new AssistantGatewayError('PROVIDER_UNAVAILABLE', 503, 'down'); };
const ask = (answer, message) => answer({ requestId: randomUUID(), input: { message, tone: 'concise' }, route: { category: 'KNOWLEDGE' }, actor: { kind: 'guest' }, networkKey: 'n' });
const make = (provider, retrieve = async () => down()) => createGroundedAnswerer({ corpus, store, retrieve, provider, budget: { async summary() { return {}; } }, scope: () => 'a'.repeat(64) });

test('embeddings down, generation up: keyword retrieval feeds a normal grounded answer', async () => {
  let evidence;
  const answer = make({ async *streamGroundedAnswer(args) { evidence = args.evidence; yield 'Repeat visits from the same browser count once [1].'; } });
  const r = await ask(answer, 'Do repeated clicks count as new unique visitors?');
  assert.equal(r.code, 'GROUNDED_ANSWER');
  assert.equal(r.data.retrievalMode, 'lexical-fallback');
  assert.equal(r.data.answerMode, 'grounded-single-call');
  assert.ok(evidence.some(e => e.id.startsWith('unique-visitors:')), JSON.stringify(evidence.map(e => e.id)));
});

test('embeddings and generation both down: the approved text is shown, with sources', async () => {
  const answer = make({ async *streamGroundedAnswer() { down(); } });
  const r = await ask(answer, 'How is visitor location estimated?');
  assert.equal(r.code, 'GROUNDED_ANSWER');
  assert.equal(r.data.answerMode, 'approved-evidence-fallback');
  assert.equal(r.data.retrievalMode, 'lexical-fallback');
  assert.ok(r.sources.some(s => s.articleId === 'locations'), JSON.stringify(r.sources));
  assert.ok(r.message.length > 30);
});

test('only provider outages fall back; other retrieval errors still surface', async () => {
  const answer = make({ async *streamGroundedAnswer() { yield 'x [1]'; } }, async () => { throw new AssistantGatewayError('KNOWLEDGE_VERSION_MISMATCH', 503, 'mismatch'); });
  await assert.rejects(ask(answer, 'How is visitor location estimated?'), e => e.code === 'KNOWLEDGE_VERSION_MISMATCH');
  const healthy = make({ async *streamGroundedAnswer() { yield 'IP based [1].'; } }, async () => ({ status: 'evidence', releaseId: 'r', sections: [{ id: 'locations:method', ...(({ text, title }) => ({ text, title }))(corpus.chunks.find(c => c.id === 'locations:method')) }] }));
  assert.equal((await ask(healthy, 'How is visitor location estimated?')).data.retrievalMode, 'hybrid');
});
