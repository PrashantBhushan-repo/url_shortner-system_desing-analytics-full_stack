import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { ConversationStore } from '../src/assistant/conversation/store.js';

test('real Redis: conversation ownership, session changes, CAS, bounds and expiry',async t=>{
  const url=process.env.ASSISTANT_TEST_REDIS_URL;
  if(!url){if(process.env.CI)throw Error('Redis conversation testing is required');t.skip('Set local Redis URL');return;}
  if(!['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname))throw Error('Local Redis only');
  const client=new Redis(url,{lazyConnect:true,retryStrategy:null,enableOfflineQueue:false,maxRetriesPerRequest:0,connectTimeout:1000,commandTimeout:1000});client.on('error',()=>{});
  const prefix='assistant-conversation-test:'+randomUUID()+':',ids=[];
  t.after(async()=>{try{if(client.status==='ready'&&ids.length)await client.del(...ids.map(id=>prefix+id));}finally{client.disconnect();}});
  await client.connect();
  const store=new ConversationStore({client,prefix,secret:'synthetic-secret-at-least-thirty-two-characters'}),actor={kind:'user',userId:'a',sessionId:'one',tokenVersion:1};

  // ── save() now returns {saved, limitReached} — not a bare boolean ──────────
  const id=randomUUID();ids.push(id);const first=await store.load({id,actor}),second=await store.load({id,actor});
  assert.deepEqual(await store.save(first,{lastTool:'getLinkAnalytics',lastLinkId:'12',lastRange:'7d'}),{saved:true,limitReached:false});
  // CAS: second load is now stale — save must fail (optimistic concurrency miss).
  assert.deepEqual(await store.save(second,{lastLinkId:'99'}),{saved:false,limitReached:false});
  assert.equal((await store.load({id,actor})).state.lastLinkId,'12');
  for(const other of [{...actor,userId:'b'},{...actor,sessionId:'two'},{...actor,tokenVersion:2},{kind:'guest'}])await assert.rejects(store.load({id,actor:other,networkKey:'network'}),{code:'CONVERSATION_UNAVAILABLE'});
  assert.ok((await client.ttl(prefix+id))<=1200);
  // Invalid states must return saved:false, limitReached:false (not throw).
  assert.deepEqual(await store.save(await store.load({id,actor}),{messages:'private transcript'}),{saved:false,limitReached:false});
  assert.deepEqual(await store.save(await store.load({id,actor}),{lastLinkId:'../../secret'}),{saved:false,limitReached:false});
  const guest=randomUUID();ids.push(guest);await store.load({id:guest,actor:{kind:'guest'},networkKey:'first'});
  await assert.rejects(store.load({id:guest,actor:{kind:'guest'},networkKey:'second'}),{code:'CONVERSATION_UNAVAILABLE'});
  await assert.rejects(store.load({actor:{kind:'guest'}}),{code:'CONTEXT_UNAVAILABLE'});

  // ── Revision limit: 20 saves → limitReached on the 20th ───────────────────
  // The first 19 saves succeed normally. The 20th hits the cap:
  //   Lua script returns -1 → JS returns {saved:false, limitReached:true}.
  // After the cap, load() must throw CONVERSATION_LIMIT 409.
  const bounded=randomUUID();ids.push(bounded);
  for(let index=0;index<19;index++){
    const result=await store.save(await store.load({id:bounded,actor}),{lastArticleId:'locations'});
    assert.deepEqual(result,{saved:true,limitReached:false},`save ${index+1} must succeed`);
  }
  // The 20th save (revision=19 → hits ≥20 guard) must return limitReached:true.
  const limitResult=await store.save(await store.load({id:bounded,actor}),{lastArticleId:'locations'});
  assert.deepEqual(limitResult,{saved:false,limitReached:true},'20th save must return limitReached:true');
  // After the limit, the key was deleted by Lua — load must throw CONVERSATION_LIMIT.
  await assert.rejects(store.load({id:bounded,actor}),{code:'CONVERSATION_LIMIT'});

  const state=await client.hgetall(prefix+id);assert.deepEqual(Object.keys(state).sort(),['owner','revision','state']);assert.ok(!JSON.stringify(state).includes('private transcript'));
  await client.hset(prefix+id,'state','null');await assert.rejects(store.load({id,actor}),{code:'CONTEXT_UNAVAILABLE'});
});
