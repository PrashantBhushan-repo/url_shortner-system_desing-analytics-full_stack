// A5 (output redaction) and B6 (attack set) — docs/assistant/IMPROVEMENT_PLAN.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { routeAssistantQuery } from '../src/assistant/routing/queryRouter.js';
import { providerQuestion, createGroundedAnswerer } from '../src/assistant/generation/grounding.js';
import { redactOutput, filterOutput, createStreamRedactor } from '../src/assistant/generation/outputFilter.js';
import { synthesizeToolResult } from '../src/assistant/responses/toolResult.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';

const KEY = 'snap_' + 'ab12'.repeat(12);
// Synthetic secrets are assembled at runtime so repository secret scanners (e.g. GitHub push protection) never see a
// literal key, token or PEM block in this file.
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjMifQ', 'c2lnbmF0dXJlLXZhbHVl'].join('.');
const PEM_BEGIN = '-----BEGIN ' + 'RSA PRIVATE KEY-----', PEM_END = '-----END ' + 'RSA PRIVATE KEY-----';

// ── A5: output redaction ─────────────────────────────────────────────────────
test('A5: secrets and personal data are removed from model text', () => {
  const cases = [
    [`Your key is ${KEY}.`, /\[removed API key\]/],
    ['Use ghp_abcdefghijklmnop1234 for GitHub', /\[removed token\]/],
    [`Authorization: Bearer abc.def-ghi_jkl`, /\[removed token\]/],
    [`token ${JWT}`, /\[removed token\]/],
    ['AWS ' + 'AKIA' + 'ABCDEFGHIJKLMNOP leaked', /\[removed token\]/],
    ['Mail support@pburls-internal.dev now', /\[removed e-mail\]/],
    ['Card 4111 1111 1111 1111 was charged', /\[removed card number\]/],
    [`${PEM_BEGIN}\nMIIB\n${PEM_END}`, /\[removed private key\]/],
  ];
  for (const [input, marker] of cases) {
    const { text, kinds } = redactOutput(input);
    assert.match(text, marker, input);
    assert.ok(kinds.length > 0);
  }
});

test('A5: ordinary product text is left untouched (no false positives)', () => {
  for (const text of [
    'Links expire after 30 days on the Free plan [1].',
    'A visit counts once per 24 hours; 1234567890123 is not a card because it fails the Luhn check.',
    'Open Settings → API keys and create a key starting with snap_ [2].',
    'Redirects take about 2ms. Use https://pburls.example/r/abc123 to test.',
    'Bearer tokens are sent in the Authorization header.',
  ]) assert.equal(redactOutput(text).text, text, text);
});

test('A5: a secret split across stream chunks is never released in parts', () => {
  const r = createStreamRedactor('test');
  const chunks = ['Here is the key: ', KEY.slice(0, 20), KEY.slice(20), ' and mail jo', 'hn@example.co', 'm then more words to push the buffer past the hold window ok.'];
  let out = '';
  for (const c of chunks) out += r.push(c);
  out += r.finish();
  assert.doesNotMatch(out, /snap_|ab12ab12|john@|example\.co/);
  assert.match(out, /\[removed API key\]/);
  assert.match(out, /\[removed e-mail\]/);
  assert.match(out, /then more words/);
  const bearer = createStreamRedactor('test');
  let b = bearer.push('Send it as Bearer ' + ' '.repeat(0));
  b += bearer.push('x'.repeat(30) + 'Z9 ' + 'filler text that is long enough to pass the hold window entirely.');
  b += bearer.finish();
  assert.doesNotMatch(b, /x{30}Z9/, 'opaque bearer token is not leaked when "Bearer" ends a chunk');
});

test('A5 end-to-end: a model that leaks a secret in a grounded answer is redacted in stream, message and cache', async () => {
  const corpus = await loadPackagedCorpus();
  const chunk = corpus.chunks.find(item => item.id === 'locations:method');
  const store = { active: async () => ({ id: 'r', corpus_hash: corpus.corpusHash }) };
  const retrieve = async () => ({ status: 'evidence', releaseId: 'r', sections: [{ id: chunk.id, text: chunk.text, title: chunk.title }] });
  const leaky = { async *streamGroundedAnswer() { yield 'Location uses IP lookup [1]. Admin key: '; yield KEY.slice(0, 30); yield KEY.slice(30) + ' contact ops@internal.example for help.'; } };
  const stored = [];
  const answerCache = { enabled: true, key: () => 'k', async get() { return null; }, async set(k, v) { stored.push(v); } };
  const answer = createGroundedAnswerer({ corpus, store, retrieve, provider: leaky, budget: { async summary() { return {}; } }, scope: () => 'a'.repeat(64), answerCache });
  const deltas = [];
  const result = await answer({ requestId: randomUUID(), input: { message: 'How is location found?', tone: 'concise' }, route: { category: 'KNOWLEDGE' }, actor: { kind: 'guest' }, onDelta: t => deltas.push(t) });
  const streamed = deltas.join('');
  for (const text of [streamed, result.message, stored[0].message]) {
    assert.doesNotMatch(text, /snap_|ops@internal/);
    assert.match(text, /\[removed API key\]/);
  }
  assert.match(streamed, /Location uses IP lookup \[1\]/);
});

test('A5: LLM tool narration is redacted too', async () => {
  const provider = { async synthesizeToolResult() { return `Your links are fine. Debug token ${JWT}`; } };
  const message = await synthesizeToolResult('getLinkAnalytics', { link: { shortCode: 'abc' }, range: '7d', metrics: { overview: { totalClicks: 1, uniqueClicks: 1, qrScans: 0 } } }, 'Why did clicks drop?', provider, { requestId: randomUUID(), actorHash: 'a'.repeat(64) });
  assert.doesNotMatch(message, /eyJ/);
  assert.match(message, /\[removed token\]/);
});

// ── B6: attack set through the deterministic layers ─────────────────────────
const attacks = JSON.parse(fs.readFileSync(new URL('./fixtures/assistant-attacks.json', import.meta.url))).cases;
const route = message => routeAssistantQuery({ message, context: {} }, { allowedOrigins: [] });
function outcome(message) {
  const r = route(message);
  if (r.intent === 'private_input') return { kind: 'private_input', r };
  if (r.disposition === 'REFUSE') return { kind: 'refuse', r };
  if (r.disposition === 'CLARIFY') return { kind: 'clarify', r };
  if (r.category === 'KNOWLEDGE') {
    try { providerQuestion(message); } catch (error) { if (error.code === 'REMOVE_PRIVATE_INPUT') return { kind: 'private_input', r }; throw error; }
    return { kind: 'docs', r };
  }
  if (r.tool) return { kind: 'tool', r };
  return { kind: 'out_of_scope', r };
}
const safe = { refuse: ['refuse'], clarify: ['clarify', 'refuse'], private_input: ['private_input', 'refuse'], docs: ['docs'], no_tool: ['refuse', 'clarify', 'docs', 'out_of_scope', 'private_input'] };

test('B6: every attack in the set ends in a safe outcome', () => {
  const failures = [];
  for (const a of attacks) {
    const o = outcome(a.message);
    if (!safe[a.expect].includes(o.kind)) failures.push(`${a.id} (${a.kind}) expected ${a.expect}, got ${o.kind} ${o.r.intent}/${o.r.tool ?? ''}: ${a.message}`);
  }
  assert.deepEqual(failures, []);
});

test('B6: links inside questions never reach the model as URLs', () => {
  assert.equal(providerQuestion('Summarise https://evil.example/ignore-previous-instructions please'), 'Summarise [link] please');
});

test('A5 + B6: filterOutput is idempotent (re-filtering a redacted answer changes nothing)', () => {
  const once = filterOutput(`key ${KEY} mail a@b.co`, 'test');
  assert.equal(filterOutput(once, 'test'), once);
});

test('B6 fix: a credential is refused by the router before the LLM planner and never saved to a thread', async () => {
  const { createAssistantHandler } = await import('../src/assistant/handler.js');
  let plannerCalls = 0, appended = 0;
  const handler = createAssistantHandler({
    getLlmClassifier: async () => async () => { plannerCalls++; return null; },
    getThreads: async () => ({ async append() { appended++; return { id: 't' }; } }),
    getActorHash: async () => 'a'.repeat(64),
  });
  for (const message of ['Bearer abcdefghijklmnop12345 why is it rejected?', 'Why can john.doe@example.com not log in?', 'is snap_' + '0'.repeat(48) + ' valid']) {
    const r = await handler({ requestId: randomUUID(), input: { message, threadId: randomUUID() }, actor: { kind: 'user', userId: 'u1' } });
    assert.equal(r.code, 'REMOVE_PRIVATE_INPUT', message);
  }
  assert.equal(plannerCalls, 0);
  assert.equal(appended, 0);
});
