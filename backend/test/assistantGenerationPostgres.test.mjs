import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes,randomUUID } from 'node:crypto';
import { readdir,readFile } from 'node:fs/promises';
import pg from 'pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { DurableUsageBudget } from '../src/assistant/generation/budget.js';
import { generationSettings } from '../src/assistant/generation/settings.js';
import { createRuntimeGemini } from '../src/assistant/generation/gemini.js';
import { createGroundedAnswerer } from '../src/assistant/generation/grounding.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';
import { migrateKnowledge } from '../src/assistant/knowledge/migrate.js';
import { KnowledgeStore } from '../src/assistant/knowledge/store.js';
import { embeddingProfile } from '../src/assistant/knowledge/embeddings.js';
import { ingestKnowledge } from '../src/assistant/knowledge/ingest.js';
import { createKnowledgeRetriever } from '../src/assistant/knowledge/retrieve.js';

test('PostgreSQL: durable provider accounting and complete grounded retrieval pipeline with synthetic HTTP',async t=>{
  const connection=process.env.ASSISTANT_GENERATION_TEST_DATABASE_URL;
  if(!connection){if(process.env.CI)throw Error('Generation test database is required');t.skip('Set disposable local generation database URL');return;}
  const url=new URL(connection);if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||!/^\/(knowledge_test|[a-z_]+_test)$/.test(url.pathname))throw Error('Disposable local database only');
  const admin=new pg.Pool({connectionString:connection,max:1,connectionTimeoutMillis:1500});admin.on('error',()=>{});
  const name='generation_test_'+randomBytes(6).toString('hex');let pool,db;
  t.after(async()=>{await db?.$disconnect();await pool?.end();try{await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);}finally{await admin.end();}});
  await admin.query(`CREATE DATABASE ${name}`);url.pathname='/'+name;
  pool=new pg.Pool({connectionString:url.toString(),connectionTimeoutMillis:1500,max:3});pool.on('error',()=>{});
  const directory=new URL('../prisma/migrations/',import.meta.url);
  for(const item of (await readdir(directory,{withFileTypes:true})).filter(item=>item.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name)))await pool.query(await readFile(new URL(item.name+'/migration.sql',directory),'utf8'));
  db=new PrismaClient({datasources:{db:{url:url.toString()}}});
  const settings={...generationSettings(),enabled:true,globalTokens:100000000,globalCost:100000000,actorTokens:100000000,actorCost:100000000,inputRate:1000000,outputRate:2000000,embeddingRate:1000000};
  const rates={input:1000000,output:1000000},actorHash='a'.repeat(64),requestId=randomUUID();
  const call=()=>({requestId,actorHash,kind:'generation',model:settings.model,estimate:{inputTokens:100,outputTokens:0,thinkingTokens:0},rates});
  const reset=async()=>{await db.assistantUsageCall.deleteMany();await db.assistantUsageDay.deleteMany();};
  await t.test('independent reservations serialize at global and actor ceilings; actual settlement is idempotent',async()=>{
    const budget=new DurableUsageBudget({db,settings:{...settings,globalTokens:500,actorTokens:500}});
    const results=await Promise.allSettled(Array.from({length:9},()=>budget.reserve(call()))),reserved=results.filter(item=>item.status==='fulfilled').map(item=>item.value);
    assert.equal(reserved.length,5);assert.ok(results.filter(item=>item.status==='rejected').every(item=>item.reason.code==='MODEL_DAILY_BUDGET_LIMIT'));
    for(const item of reserved)await budget.settle(item,{inputTokens:20,outputTokens:0,thinkingTokens:0});
    await budget.settle(reserved[0],{inputTokens:20,outputTokens:0,thinkingTokens:0});
    const rows=await db.assistantUsageDay.findMany();assert.ok(rows.every(row=>row.tokens===100n));
    const extra=await budget.reserve(call());await budget.settle(extra,{inputTokens:1000,outputTokens:0,thinkingTokens:0});
    await assert.rejects(budget.reserve(call()),{code:'MODEL_DAILY_BUDGET_LIMIT'});
    const summary=await budget.summary(requestId,actorHash);assert.equal(summary.knownTokens,1100);assert.equal(summary.providerAttempts,6);
    await reset();
  });
  await t.test('a process restart or unknown outcome does not erase reserved spending',async()=>{
    const budget=new DurableUsageBudget({db,settings:{...settings,globalTokens:100,actorTokens:100}}),reservation=await budget.reserve(call());
    const restarted=new DurableUsageBudget({db,settings:{...settings,globalTokens:100,actorTokens:100}});
    await assert.rejects(restarted.reserve(call()),{code:'MODEL_DAILY_BUDGET_LIMIT'});
    assert.equal((await restarted.summary(requestId,actorHash)).unresolvedReservations,1);
    await restarted.settle(reservation,null);assert.equal((await restarted.summary(requestId,actorHash)).uncertainCalls,1);
    await assert.rejects(restarted.reserve(call()),{code:'MODEL_DAILY_BUDGET_LIMIT'});
    await restarted.settle(reservation,{inputTokens:20,outputTokens:0,thinkingTokens:0});
    assert.equal((await restarted.summary(requestId,actorHash)).uncertainCalls,0);
    await reset();
  });
  await t.test('actor limits are separate from the global budget and frozen pricing is retained',async()=>{
    const budget=new DurableUsageBudget({db,settings:{...settings,actorTokens:100}}),first=await budget.reserve(call());
    await assert.rejects(budget.reserve(call()),{code:'MODEL_DAILY_BUDGET_LIMIT'});
    await budget.reserve({...call(),actorHash:'b'.repeat(64)});
    const record=await db.assistantUsageCall.findUnique({where:{id:first.id}});assert.equal(record.input_rate,1000000n);assert.equal(record.output_rate,1000000n);
    assert.equal((await budget.summary(requestId,'c'.repeat(64))).reservations,0);
    await reset();
  });
  await t.test('real pgvector, runtime embedding, evidence selection and usage accounting compose without live API calls',async()=>{
    await migrateKnowledge(pool);const store=new KnowledgeStore(pool),corpus=await loadPackagedCorpus(),profile=embeddingProfile();
    const vector=first=>[first?1:0,first?0:1,...Array(profile.dimensions-2).fill(0)];
    const staged=await ingestKnowledge({store,corpus,embedder:{profile,embed:async texts=>texts.map(text=>vector(text.startsWith('Location accuracy')))}});await store.activate(staged.id,null);
    const budget=new DurableUsageBudget({db,settings});let calls=0,errorMode=false;const bodies=[];
    const provider=createRuntimeGemini({settings,embeddingProfile:profile,budget,generationKey:'synthetic-only',embeddingKey:'synthetic-only',fetchImpl:async(url,options)=>{
      calls++;const body=JSON.parse(options.body);bodies.push(body);
      if(url.endsWith(':embedContent'))return new Response(JSON.stringify({embedding:{values:vector(true)},usageMetadata:{promptTokenCount:7,totalTokenCount:7}}));
      if(errorMode)return new Response('synthetic failure',{status:429});
      // Single-call grounded answer: numbered evidence in, streamed text with [n] citations out.
      assert.ok(url.endsWith(':streamGenerateContent?alt=sse'));
      const prompt=JSON.parse(body.contents.at(-1).parts[0].text),n=prompt.evidence.find(item=>/location/i.test(item.title)).n;
      assert.ok(prompt.evidence.every(item=>!('id' in item)),'internal evidence IDs are not sent to the provider');
      const sse=['Location is estimated ',`from network data [${n}].`].map((text,index)=>'data: '+JSON.stringify({candidates:[{content:{parts:[{text}]}}],...(index?{usageMetadata:{promptTokenCount:30,candidatesTokenCount:5,thoughtsTokenCount:3,totalTokenCount:38}}:{})})+'\n\n').join('');
      return new Response(sse);
    }});
    const retrieve=createKnowledgeRetriever({store,embedder:{profile,embed:async(texts,{context})=>[await provider.embedQuery(texts[0],context)]}});
    const answer=createGroundedAnswerer({corpus,store,retrieve,provider,budget,scope:()=>actorHash});
    const query={input:{message:'Explain location accuracy',context:{messages:[{role:'assistant',content:'private@example.com confirmationToken=do-not-send'}]}},route:{category:'KNOWLEDGE'},requestId:randomUUID(),actor:{kind:'guest'}};
    const result=await answer(query);assert.equal(result.code,'GROUNDED_ANSWER');assert.ok(result.sources.some(source=>source.articleId==='locations'));assert.equal(result.usage.providerAttempts,2);assert.equal(result.usage.knownTokens,45);assert.equal(result.usage.estimatedCostMicros,53);
    assert.ok(!JSON.stringify(bodies).includes('private@example.com'));assert.ok(!JSON.stringify(bodies).includes('do-not-send'));
    const again=await answer({...query,requestId:randomUUID()});assert.equal(again.usage.providerAttempts,1,'Query-vector cache skips a provider request, without caching an answer');assert.equal(calls,3);
    // Provider outage (429 twice): the user still gets the approved text; the
    // failed call stays charged and is reported as uncertain.
    errorMode=true;const failedId=randomUUID();const degraded=await answer({...query,requestId:failedId});
    assert.equal(degraded.code,'GROUNDED_ANSWER');assert.equal(degraded.data.answerMode,'approved-evidence-fallback');
    const summary=await budget.summary(failedId,actorHash);assert.equal(summary.uncertainCalls,1);assert.equal(summary.providerAttempts,1);assert.ok(summary.estimatedCostMicros>0);
    const row=await db.assistantUsageCall.findFirst();assert.ok(!['prompt','response','email','user_id'].some(key=>Object.hasOwn(row,key)));
  });
});
