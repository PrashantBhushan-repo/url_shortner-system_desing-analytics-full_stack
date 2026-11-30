// B3 (docs/assistant/IMPROVEMENT_PLAN.md): release-scoped grounded-answer cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createGroundedAnswerer } from '../src/assistant/generation/grounding.js';
import { AnswerCache, normalizeQuestion } from '../src/assistant/generation/answerCache.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';

const context = () => ({ requestId: randomUUID(), actorHash: 'a'.repeat(64) });
const route = { category: 'KNOWLEDGE' };
const fakeBudget = { async summary() { return { providerAttempts: 1 }; } };
const memoryRedis = () => {
  const data = new Map();
  return { data, sets: 0, async get(k) { return data.get(k) ?? null; }, async set(k, v, ex, ttl) { assert.equal(ex, 'EX'); assert.ok(ttl > 0); this.sets++; data.set(k, v); return 'OK'; } };
};

async function fixture({ provider, redis = memoryRedis(), releaseId = 'release-1', sectionId = 'locations:method', fingerprint = 'fp-1', ttlSeconds = 60 } = {}) {
  const corpus = await loadPackagedCorpus();
  const chunk = corpus.chunks.find(item => item.id === sectionId);
  const state = { releaseId };
  const store = { active: async () => ({ id: state.releaseId, corpus_hash: corpus.corpusHash }) };
  const retrieve = async () => ({ status: 'evidence', releaseId: state.releaseId, sections: [{ id: chunk.id, text: chunk.text, title: chunk.title }] });
  const answerCache = new AnswerCache({ client: redis, ttlSeconds, fingerprint });
  const answer = createGroundedAnswerer({ corpus, store, retrieve, provider, budget: fakeBudget, scope: () => 'a'.repeat(64), answerCache });
  return { answer, redis, state, chunk };
}
const counting = (text = 'Location uses IP geolocation [1].') => {
  const p = { calls: 0, async *streamGroundedAnswer() { p.calls++; yield text; } };
  return p;
};
const ask = (answer, message, extra = {}) => {
  const deltas = [];
  return answer({ ...context(), input: { message, tone: 'concise', ...extra }, route, actor: { kind: 'guest' }, onDelta: t => deltas.push(t) }).then(r => ({ ...r, deltas }));
};

test('normalised question: case, spacing and trailing punctuation do not matter', () => {
  assert.equal(normalizeQuestion('  How   accurate is LOCATION?? '), 'how accurate is location');
  assert.notEqual(normalizeQuestion('How accurate is location?'), normalizeQuestion('How accurate is my location?'));
});

test('second identical question is served from cache: no LLM call, same text, citations and streamed delta', async () => {
  const provider = counting();
  const { answer, chunk } = await fixture({ provider });
  const first = await ask(answer, 'How accurate is location?');
  const second = await ask(answer, 'how accurate is location');
  assert.equal(provider.calls, 1);
  assert.equal(first.data.answerMode, 'grounded-single-call');
  assert.equal(second.data.answerMode, 'grounded-cache-hit');
  assert.equal(second.message, first.message);
  assert.deepEqual(second.sources, first.sources);
  assert.equal(second.sources[0].articleId, chunk.articleId);
  assert.equal(second.deltas.join(''), second.message, 'cache hits still stream to the client');
});

test('a new knowledge release, a new prompt fingerprint, another tone or page all miss', async () => {
  const provider = counting();
  const redis = memoryRedis();
  const { answer, state } = await fixture({ provider, redis });
  await ask(answer, 'How accurate is location?');
  await ask(answer, 'How accurate is location?', { tone: 'detailed' });
  await ask(answer, 'How accurate is location?', { pageContext: '/analytics' });
  state.releaseId = 'release-2';
  await ask(answer, 'How accurate is location?');
  assert.equal(provider.calls, 4);
  const other = await fixture({ provider, redis, fingerprint: 'fp-2' });
  await ask(other.answer, 'How accurate is location?');
  assert.equal(provider.calls, 5, 'changed model/prompt never reuses old answers');
});

test('turns with conversation history are never cached or served from cache', async () => {
  const provider = counting();
  const redis = memoryRedis();
  const corpus = await loadPackagedCorpus();
  const chunk = corpus.chunks.find(item => item.id === 'locations:method');
  const store = { active: async () => ({ id: 'r', corpus_hash: corpus.corpusHash }) };
  const retrieve = async () => ({ status: 'evidence', releaseId: 'r', sections: [{ id: chunk.id, text: chunk.text, title: chunk.title }] });
  const historyStore = { async load() { return [{ role: 'user', content: 'earlier' }, { role: 'model', content: 'reply' }]; }, async append() {} };
  const answer = createGroundedAnswerer({ corpus, store, retrieve, provider, budget: fakeBudget, scope: () => 'a'.repeat(64), historyStore, answerCache: new AnswerCache({ client: redis, ttlSeconds: 60, fingerprint: 'f' }) });
  for (let i = 0; i < 2; i++) await ask(answer, 'and how accurate is it?', { conversationId: randomUUID() });
  assert.equal(provider.calls, 2);
  assert.equal(redis.sets, 0);
});

test('abstentions are cached; provider failures (fallback text) are not', async () => {
  const abstain = { calls: 0, async *streamGroundedAnswer() { abstain.calls++; yield 'INSUFFICIENT_EVIDENCE'; } };
  const a = await fixture({ provider: abstain });
  assert.equal((await ask(a.answer, 'What is the weather?')).code, 'INSUFFICIENT_EVIDENCE');
  assert.equal((await ask(a.answer, 'What is the weather?')).code, 'INSUFFICIENT_EVIDENCE');
  assert.equal(abstain.calls, 1);

  const failing = { calls: 0, async *streamGroundedAnswer() { failing.calls++; throw Object.assign(Error('down'), { providerHttpStatus: 503 }); } };
  const f = await fixture({ provider: failing });
  assert.equal((await ask(f.answer, 'How accurate is location?')).data.answerMode, 'approved-evidence-fallback');
  await ask(f.answer, 'How accurate is location?');
  assert.equal(failing.calls, 2, 'a fallback answer is never stored');
  assert.equal(f.redis.sets, 0);
});

test('Redis errors, corrupt entries and ttl 0 fall back to the normal LLM path', async () => {
  const broken = { async get() { throw Error('redis down'); }, async set() { throw Error('redis down'); } };
  const p1 = counting();
  const b = await fixture({ provider: p1, redis: broken });
  await ask(b.answer, 'q one'); await ask(b.answer, 'q one');
  assert.equal(p1.calls, 2);

  const p2 = counting();
  const redis = memoryRedis();
  const c = await fixture({ provider: p2, redis });
  await ask(c.answer, 'q two');
  for (const key of redis.data.keys()) redis.data.set(key, '{"message":"forged [7]","cited":[{"ref":7,"id":"nope"}]}');
  const after = await ask(c.answer, 'q two');
  assert.equal(p2.calls, 2, 'an entry citing evidence that is not present is ignored');
  assert.equal(after.data.answerMode, 'grounded-single-call');

  const p3 = counting();
  const off = await fixture({ provider: p3, ttlSeconds: 0 });
  await ask(off.answer, 'q three'); await ask(off.answer, 'q three');
  assert.equal(p3.calls, 2);
  assert.equal(off.redis.sets, 0);
});
