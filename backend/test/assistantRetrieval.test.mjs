import test from 'node:test';
import assert from 'node:assert/strict';
import { embeddingProfile, validVector, createGeminiEmbedder } from '../src/assistant/knowledge/embeddings.js';
import { fuseCandidates, createKnowledgeRetriever } from '../src/assistant/knowledge/retrieve.js';
import { ingestKnowledge } from '../src/assistant/knowledge/ingest.js';
import { compileCorpus, loadApprovedCorpus } from '../src/assistant/knowledge/corpus.js';
import { evaluateRetrieval } from '../src/assistant/knowledge/evaluate.js';

const profile=embeddingProfile({provider:'test',model:'deterministic-fixture',dimensions:8});
const vector=[1,0,0,0,0,0,0,0];
const candidate=(id,kind='semantic',rank=1,similarity=.8)=>({id,article_id:id.split(':')[0],title:'Guide',heading:'limits',body:'Evidence',routes:['/help'],kind,rank,similarity});

test('embedding profiles bind model, dimensions, revision and input format',()=>{
  assert.notEqual(profile.hash,embeddingProfile({...profile,dimensions:16}).hash);
  assert.notEqual(profile.hash,embeddingProfile({...profile,revision:'2'}).hash);
  assert.throws(()=>embeddingProfile({dimensions:0}));
  for(const input of [[0,0], [Infinity,1], [NaN,1], [1]]) assert.throws(()=>validVector(input,2));
  assert.deepEqual(validVector([3,4],2),[.6,.8]);
});
test('Gemini provider requires opt-in, uses retrieval modes, bounded batches and header authentication',async()=>{
  assert.throws(()=>createGeminiEmbedder({apiKey:'synthetic-only'}));
  const calls=[]; const p=embeddingProfile({dimensions:8});
  const provider=createGeminiEmbedder({apiKey:'synthetic-only',profile:p,allowExternal:true,fetchImpl:async(url,options)=>{
    calls.push({url,options}); return new Response(JSON.stringify({embeddings:[{values:vector}]}));
  }});
  assert.deepEqual(await provider.embed(['Public document']),[vector]);
  await provider.embed(['Question'],{purpose:'query'});
  assert.equal(JSON.parse(calls[0].options.body).requests[0].taskType,'RETRIEVAL_DOCUMENT');
  assert.equal(JSON.parse(calls[1].options.body).requests[0].taskType,'RETRIEVAL_QUERY');
  assert.equal(calls[0].options.headers['x-goog-api-key'],'synthetic-only');
  assert.ok(!calls[0].url.includes('synthetic-only'));
  await assert.rejects(provider.embed(Array(17).fill('text')));
  await assert.rejects(provider.embed(['a'.repeat(6001)]));
});
test('provider failures and malformed responses are safe and never silently retried',async()=>{
  let attempts=0;
  for(const response of [new Response('secret failure',{status:429}),new Response('{}'),new Response(JSON.stringify({embeddings:[{values:[0]}]}))]) {
    const provider=createGeminiEmbedder({apiKey:'synthetic-only',allowExternal:true,fetchImpl:async()=>{attempts++;return response;}});
    await assert.rejects(provider.embed(['public']),error=>!error.message.includes('secret')&&error.message.includes('unavailable'));
  }
  assert.equal(attempts,3);
});
test('hybrid rank fusion deduplicates results, limits one article dominance and abstains on weak vector-only evidence',()=>{
  const result=fuseCandidates([candidate('a:one'),candidate('a:one','lexical',2),candidate('a:two'),candidate('a:three'),candidate('b:one'),candidate('weak:one','semantic',1,.1)]);
  assert.equal(result[0].id,'a:one'); assert.equal(result.filter(item=>item.articleId==='a').length,2);
  assert.ok(!result.some(item=>item.articleId==='weak'));
  assert.deepEqual(fuseCandidates([candidate('weak:one','semantic',1,.1)]),[]);
});
test('retrieval uses compatible query embeddings, bounded cache and no stale result cache',async()=>{
  let active={id:'a',profile_hash:profile.hash}, calls=0, searches=0;
  const retrieve=createKnowledgeRetriever({store:{active:async()=>active,candidates:async()=>{searches++;return [candidate('a:one')];}},embedder:{profile,embed:async()=>{calls++;return [vector];}}});
  assert.equal((await retrieve('location')).status,'evidence'); await retrieve('location');
  assert.equal(calls,1); assert.equal(searches,2);
  active={id:'b',profile_hash:'different'}; await assert.rejects(retrieve('location'),/profile/); assert.equal(calls,1);
  active=null; assert.equal((await retrieve('location')).status,'not_ready');
});
test('concurrent activation drops old evidence and cancellation prevents embedding',async()=>{
  let reads=0;
  const retrieve=createKnowledgeRetriever({store:{active:async()=>({id:++reads===1?'a':'b',profile_hash:profile.hash}),candidates:async()=>[candidate('old:one')]},embedder:{profile,embed:async()=>[vector]}});
  assert.deepEqual((await retrieve('location')).sections,[]);
  const controller=new AbortController();controller.abort();
  await assert.rejects(retrieve('location',{signal:controller.signal}),{name:'AbortError'});
});
test('ingestion respects allowance, reuses embeddings and never stages a partial release',async()=>{
  const corpus=compileCorpus((await loadApprovedCorpus()).articles.slice(0,1)), cache=new Map(); let staged=0,calls=0,exists=false;
  const store={release:async()=>exists?{}:null,cached:async()=>new Map(cache),cache:async(_p,entries)=>entries.forEach(([hash,value])=>cache.set(hash,value)),stage:async({id,chunks})=>{staged++;assert.equal(chunks.length,corpus.chunks.length);exists=true;return{id,created:true};}};
  const embedder={profile,embed:async texts=>{calls++;return texts.map(()=>vector);}};
  await assert.rejects(ingestKnowledge({store,corpus,embedder,maxNewTexts:0}),/allowance/); assert.equal(calls,0);
  const result=await ingestKnowledge({store,corpus,embedder}); assert.equal(result.newEmbeddings,corpus.chunks.length);assert.equal(staged,1);
  await ingestKnowledge({store,corpus,embedder}); assert.equal(calls,1);
  exists=false;await ingestKnowledge({store,corpus,embedder});assert.equal(calls,1);
  cache.clear(); exists=false;
  await assert.rejects(ingestKnowledge({store,corpus,embedder:{profile,embed:async()=>{throw Error('offline');}}}),/offline/); assert.equal(staged,2);
});
test('evaluation reports retrieval metrics without claiming answer correctness',async()=>{
  let clock=0;
  const result=await evaluateRetrieval({fixture:{cases:[{id:'a',question:'first',expectedArticleIds:['a']},{id:'b',question:'second',expectedArticleIds:['b']}]},
    retrieve:async query=>({status:'evidence',sections:[{articleId:query==='first'?'a':'wrong'}]}),now:()=>clock+=10});
  assert.equal(result.recallAtK,.5);assert.equal(result.meanReciprocalRank,.5);assert.equal(result.latencyMs.p95,10);
  assert.equal(result.evaluation,'retrieval-only-not-answer-quality');
});
