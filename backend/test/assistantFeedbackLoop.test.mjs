// A8 + B10 (docs/assistant/IMPROVEMENT_PLAN.md): thumbs-down → redacted candidate → human-approved gold case.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGoldCandidates, mergeApprovedCandidates, CANDIDATE_SQL } from '../src/assistant/evaluation/candidates.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';

const corpus = await loadPackagedCorpus();
const gold = { schemaVersion: 1, cases: [{ id: 'kb-x', question: 'Do repeated clicks count as new visitors?', expectedArticleIds: ['unique-visitors'], requiredSectionIds: [] }], liveDataCases: [] };

test('candidates: grouped by normalised question, diagnosed, with suggestions; private questions skipped; no ids/comments', () => {
  const rows = [
    { question: 'Why does my QR scan not count?', meta: { code: 'INSUFFICIENT_EVIDENCE' }, rating: 'down', reason: 'incomplete' },
    { question: 'why does my qr scan not count', meta: { code: 'INSUFFICIENT_EVIDENCE' }, rating: 'down', reason: 'incorrect' },
    { question: 'My password: hunter2 does not work', meta: {}, rating: 'down' },
    { question: 'Tell me a joke about cats please', meta: { code: 'SIMPLE_RESPONSE' }, rating: 'down', reason: 'irrelevant' },
    { question: 'How is visitor location estimated?', meta: { code: 'GROUNDED_ANSWER', sources: [{ title: corpus.articles.find(a => a.id === 'locations').title, href: '/help' }] }, eval_status: 'FAIL' },
  ];
  const r = buildGoldCandidates(rows, { corpus });
  assert.equal(r.skippedPrivate, 1);
  assert.equal(r.candidates.length, 3);
  const qr = r.candidates.find(c => /qr/i.test(c.question));
  assert.equal(qr.signal.downVotes, 2);
  assert.deepEqual(qr.signal.reasons, { incomplete: 1, incorrect: 1 });
  assert.equal(qr.diagnosis, 'knowledge_gap?');
  assert.ok(qr.suggestedArticleIds.includes('qr-tracking'), JSON.stringify(qr.suggestedArticleIds));
  assert.equal(r.candidates.find(c => /joke/.test(c.question)).diagnosis, 'misroute?');
  const loc = r.candidates.find(c => /location/.test(c.question));
  assert.equal(loc.diagnosis, 'wrong_or_weak_answer?');
  assert.deepEqual(loc.signal.citedArticles, ['locations']);
  for (const c of r.candidates) { assert.equal(c.approved, false); assert.match(c.id, /^fb-[a-f0-9]{10}$/); }
  assert.doesNotMatch(JSON.stringify(r), /hunter2|userId|thread|messageId|comment/);
});

test('candidates: e-mails inside otherwise fine questions never leave the database', () => {
  const r = buildGoldCandidates([{ question: 'Why can a@b.co not sign in?', meta: {}, rating: 'down' }], { corpus });
  assert.equal(r.candidates.length, 0);
  assert.equal(r.skippedPrivate, 1);
});

test('merge: only approved, valid, new cases are added; everything else is rejected with a reason', () => {
  const file = { candidates: [
    { id: 'fb-aaaaaaaaaa', approved: true, question: 'Why does my QR scan not count in analytics?', expectedArticleIds: ['qr-tracking'], requiredSectionIds: [] },
    { id: 'fb-bbbbbbbbbb', approved: false, question: 'Not reviewed yet, should be skipped', expectedArticleIds: ['qr-tracking'] },
    { id: 'fb-cccccccccc', approved: true, question: 'An approved case without articles', expectedArticleIds: [] },
    { id: 'fb-dddddddddd', approved: true, question: 'Refers to an article that does not exist', expectedArticleIds: ['no-such-article'] },
    { id: 'fb-eeeeeeeeee', approved: true, question: 'do repeated clicks count as new visitors', expectedArticleIds: ['unique-visitors'] },
    { id: 'fb-ffffffffff', approved: true, question: 'Why can a@b.co not sign in to the site?', expectedArticleIds: ['sign-in'] },
    { id: 'fb-gggggggggg', approved: true, question: 'Too short?', expectedArticleIds: ['sign-in'] },
    { id: 'fb-hhhhhhhhhh', approved: true, question: 'Section must exist in the approved corpus', expectedArticleIds: ['locations'], requiredSectionIds: ['locations:nope'] },
  ] };
  const { gold: next, added, rejected } = mergeApprovedCandidates(gold, file, { corpus });
  assert.deepEqual(added.map(c => c.id), ['fb-aaaaaaaaaa']);
  assert.equal(added[0].origin, 'feedback');
  assert.equal(next.cases.length, 2);
  assert.equal(gold.cases.length, 1, 'input is not mutated');
  const reasons = Object.fromEntries(rejected.map(r => [r.id, r.why.join('; ')]));
  assert.match(reasons['fb-cccccccccc'], /expectedArticleIds empty/);
  assert.match(reasons['fb-dddddddddd'], /unknown article/);
  assert.match(reasons['fb-eeeeeeeeee'], /duplicate question/);
  assert.match(reasons['fb-ffffffffff'], /credential or e-mail/);
  assert.match(reasons['fb-gggggggggg'], /too short/);
  assert.match(reasons['fb-hhhhhhhhhh'], /unknown section/);
});

test('SQL respects thread retention and only reads flagged answers', () => {
  assert.match(CANDIDATE_SQL, /t\.expires_at > now\(\)/);
  assert.match(CANDIDATE_SQL, /f\.rating = 'down' OR e\.status = 'FAIL'/);
  assert.doesNotMatch(CANDIDATE_SQL, /comment|user_id|email/);
});
