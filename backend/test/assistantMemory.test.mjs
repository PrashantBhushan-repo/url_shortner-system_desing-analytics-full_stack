// A2/A3/B5 (docs/assistant/IMPROVEMENT_PLAN.md): one memory policy for saved threads and session history,
// a token budget instead of a fixed message count, oldest-first trimming, and a no-LLM summary of older questions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fitHistory, fitPromptBytes, createConversationMemory, estimateTextTokens, geminiTurns } from '../src/assistant/conversation/memory.js';
import { createGroundedAnswerer } from '../src/assistant/generation/grounding.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';

const exchange = (i, size = 40) => [{ role: 'user', content: `Question ${i} ` + 'q'.repeat(size) }, { role: 'model', content: `Answer ${i} ` + 'a'.repeat(size) }];
const chat = (n, size) => Array.from({ length: n }, (_, i) => exchange(i + 1, size)).flat();

test('small history fits whole: no summary', () => {
  const r = fitHistory(chat(2), { tokenBudget: 1200 });
  assert.equal(r.turns.length, 4);
  assert.equal(r.summary, null);
  assert.equal(r.dropped, 0);
});

test('long history: newest turns kept within the token budget, user-first, older questions summarised', () => {
  const r = fitHistory(chat(10, 300), { tokenBudget: 600 });
  const used = r.turns.reduce((s, t) => s + estimateTextTokens(t.content), 0);
  assert.ok(used <= 600, `used ${used}`);
  assert.equal(r.turns[0].role, 'user');
  assert.match(r.turns.at(-1).content, /^Answer 10/);
  assert.ok(r.dropped > 0);
  assert.match(r.summary, /^Earlier in this conversation the user asked: /);
  const lastDropped = chat(10, 300).slice(0, r.dropped).filter(t => t.role === 'user').at(-1).content.slice(0, 11);
  assert.ok(r.summary.includes(lastDropped), 'the most recent dropped question is mentioned');
  assert.doesNotMatch(r.summary, /Answer \d/, 'model replies never enter the summary');
  assert.ok(r.summary.length <= 700);
});

test('the summary keeps the most recent earlier questions when there are too many', () => {
  const r = fitHistory(chat(40, 100), { tokenBudget: 100 });
  assert.match(r.summary, /Question 3\d/);
  assert.doesNotMatch(r.summary, /"Question 1 /);
});

test('budget 0 means no prior turns, only the summary note', () => {
  const r = fitHistory(chat(3), { tokenBudget: 0 });
  assert.equal(r.turns.length, 0);
  assert.match(r.summary, /Question 1.*Question 2.*Question 3/s);
});

test('prompt too large: oldest turns are dropped one by one, not all history', () => {
  const prior = geminiTurns(chat(6, 1000));
  const current = { role: 'user', parts: [{ text: 'x'.repeat(3000) }] };
  const build = contents => ({ contents });
  const { body, droppedTurns } = fitPromptBytes(build, prior, current, 8000);
  assert.ok(droppedTurns > 0 && droppedTurns < prior.length, `dropped ${droppedTurns} of ${prior.length}`);
  assert.equal(body.contents[0].role, 'user');
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 8000);
  assert.throws(() => fitPromptBytes(build, prior, { role: 'user', parts: [{ text: 'x'.repeat(9000) }] }, 8000, 'Grounded prompt too large'), /Grounded prompt too large/);
});

test('one policy for both sources: thread (signed-in) and session (Redis)', async () => {
  const long = chat(10, 300);
  const memory = createConversationMemory({
    historyStore: { async load() { return long; }, async append() {} },
    threadHistory: async () => long,
    tokenBudget: 500,
  });
  const fromThread = await memory.load({ actor: { kind: 'user', userId: 'u1' }, actorHash: 'a'.repeat(64), input: { threadId: randomUUID(), conversationId: 'c-1' } });
  const fromSession = await memory.load({ actor: { kind: 'guest' }, actorHash: 'a'.repeat(64), input: { conversationId: 'c-1' } });
  const none = await memory.load({ actor: { kind: 'guest' }, actorHash: 'a'.repeat(64), input: {} });
  assert.equal(fromThread.source, 'thread');
  assert.equal(fromThread.key, null, 'saved threads are appended by the handler, not here');
  assert.equal(fromSession.source, 'session');
  assert.ok(fromSession.key);
  assert.deepEqual(fromThread.turns, fromSession.turns);
  assert.equal(fromThread.summary, fromSession.summary);
  assert.equal(none.source, 'none');
});

test('grounded answer receives the fitted turns and the summary; turns with a summary are never cached', async () => {
  const corpus = await loadPackagedCorpus();
  const chunk = corpus.chunks.find(item => item.id === 'locations:method');
  const store = { active: async () => ({ id: 'r', corpus_hash: corpus.corpusHash }) };
  const retrieve = async () => ({ status: 'evidence', releaseId: 'r', sections: [{ id: chunk.id, text: chunk.text, title: chunk.title }] });
  let received;
  const provider = { async *streamGroundedAnswer(args) { received = args; yield 'It uses IP lookup [1].'; } };
  const sets = [];
  const answerCache = { enabled: true, key: () => 'k', async get() { return null; }, async set(k, v) { sets.push(v); } };
  const answer = createGroundedAnswerer({ corpus, store, retrieve, provider, budget: { async summary() { return {}; } }, scope: () => 'a'.repeat(64),
    historyStore: { async load() { return chat(10, 300); }, async append() {} }, historyTokenBudget: 400, answerCache });
  const result = await answer({ requestId: randomUUID(), input: { message: 'and how accurate is that?', tone: 'concise', conversationId: 'c-9' }, route: { category: 'KNOWLEDGE' }, actor: { kind: 'guest' } });
  assert.equal(result.code, 'GROUNDED_ANSWER');
  assert.ok(received.history.length > 0 && received.history.length < 20);
  assert.match(received.historySummary, /^Earlier in this conversation the user asked: "Question \d/);
  assert.equal(result.data.answerMode, 'grounded-single-call-with-memory');
  assert.equal(sets.length, 0);
});
