import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadApprovedCorpus, compileCorpus, validateArticles, validateEvidence, sha256 } from '../src/assistant/knowledge/corpus.js';

const corpus = await loadApprovedCorpus();
const article = () => structuredClone(corpus.articles[0]);

test('approved corpus has validated source references, stable section IDs and all routing topics', () => {
  assert.equal(corpus.articles.length, 27);
  assert.equal(new Set(corpus.chunks.map(chunk => chunk.id)).size, corpus.chunks.length);
  assert.deepEqual([...new Set(corpus.chunks.flatMap(chunk => chunk.topics))].sort(), ['analytics','billing','domains','integrations','links','security','settings']);
  assert.ok(corpus.chunks.every(chunk => chunk.audience === 'public' && chunk.text.length <= 1400));
});
test('compilation is repeatable, order independent and invalidates edits', () => {
  assert.deepEqual(compileCorpus([...corpus.articles].reverse()), corpus);
  const edited = structuredClone(corpus.articles); edited[0].sections[0].text += ' Review this report before sharing.';
  const next = compileCorpus(edited);
  assert.notEqual(next.corpusHash, corpus.corpusHash);
  assert.notEqual(next.chunks[0].contentHash, corpus.chunks[0].contentHash);
  assert.deepEqual(next.chunks.slice(1), corpus.chunks.slice(1));
});
test('schema denies restricted drafts, unknown fields, invalid routes and private source paths', () => {
  for (const patch of [{audience:'admin'}, {status:'draft'}, {extra:'hidden'}, {routes:['//evil.example']}, {routes:['/admin/overview']}, {topics:['unknown']}]) {
    assert.throws(() => validateArticles([{...article(), ...patch}]));
  }
  for (const path of ['backend/.env', '../outside.js', 'backend/src/services/../../.env', 'docs/private.json']) {
    const value=article(); value.evidence[0].path=path;
    assert.throws(() => validateArticles([value]));
  }
});
test('duplicate IDs and sections cannot overwrite approved content', () => {
  assert.throws(() => validateArticles([article(),article()]), /Duplicate article/);
  const value=article(); value.sections.push(value.sections[0]);
  assert.throws(() => validateArticles([value]), /Duplicate section/);
});
test('content guards reject synthetic secrets, personal email and executable markup', () => {
  for (const text of ['password=syntheticSecret123', 'ghp_SYNTHETIC_NOT_A_REAL_TOKEN', 'person@example.com', '<script>alert(1)</script>', 'arn:aws:iam::000000000000:role/test']) {
    const value=article(); value.sections[0].text='Example disallowed content for a negative fixture: '+text;
    assert.throws(() => validateArticles([value]), /sensitive|Executable/);
  }
  const value=article(); value.sections[0].text='We offer guaranteed delivery of every webhook request.';
  assert.throws(() => validateArticles([value]), /Unsupported guarantee/);
});
test('source drift, absent anchors, stale reviews and unrelated inventory fail closed', async () => {
  const value=article(); value.evidence=[{path:'backend/src/services/example.js',anchor:'supportedFeature'}];
  const source='export const supportedFeature = true;\n';
  const reviews={'backend/src/services/example.js':{sha256:sha256(source),reviewedAt:value.reviewedAt}};
  await validateEvidence([value],reviews,async()=>source.replace(/\n/g,'\r\n'));
  await assert.rejects(validateEvidence([value],reviews,async()=>source+'// changed'), /source changed/);
  const missing=structuredClone(value); missing.evidence[0].anchor='absentSymbol';
  await assert.rejects(validateEvidence([missing],reviews,async()=>source), /Missing evidence/);
  const old=structuredClone(reviews); old['backend/src/services/example.js'].reviewedAt='2020-01-01';
  await assert.rejects(validateEvidence([value],old,async()=>source), /predates/);
  await assert.rejects(validateEvidence([value],{...reviews,other:{}},async()=>source), /inventory/);
});
test('retrieval expectation set covers every article and references existing evidence; this does not execute retrieval', async () => {
  const fixture=JSON.parse(await readFile(new URL('../src/assistant/knowledge/evaluation.json',import.meta.url),'utf8'));
  assert.equal(fixture.status,'retrieval-expectations-not-yet-executed');
  assert.equal(fixture.cases.length,54);
  assert.equal(new Set(fixture.cases.map(item=>item.id)).size,54);
  const ids=new Set(corpus.articles.map(item=>item.id)), chunks=new Set(corpus.chunks.map(item=>item.id));
  for(const item of fixture.cases) {
    assert.ok(item.question.length>15);
    assert.ok(item.expectedArticleIds.every(id=>ids.has(id)));
    assert.ok(item.requiredSectionIds.every(id=>chunks.has(id)));
  }
  assert.deepEqual([...new Set(fixture.cases.flatMap(item=>item.expectedArticleIds))].sort(), [...ids].sort());
  assert.equal(fixture.liveDataCases.length,4);
});
