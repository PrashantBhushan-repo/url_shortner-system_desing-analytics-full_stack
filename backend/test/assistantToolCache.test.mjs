import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { CACHE_READ,CACHE_FILL,CACHE_INVALIDATE,CACHE_FENCE,CACHE_UNFENCE,cacheKeys } from '../src/services/urlCacheProtocol.js';
import { createCacheFence } from '../src/assistant/tools/cacheFence.js';

test('real Redis: mutation fence and generations prevent stale fills before/after commit',async t=>{
  const url=process.env.ASSISTANT_TEST_REDIS_URL;
  if(!url) {if(process.env.CI) throw Error('Redis is required in CI');t.skip('Set local Redis URL');return;}
  if(!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname)) throw Error('Local Redis only');
  const client=new Redis(url,{lazyConnect:true,enableOfflineQueue:false,maxRetriesPerRequest:0,retryStrategy:null,connectTimeout:1000,commandTimeout:1000});
  client.on('error',()=>{});const keys=cacheKeys('ToolQA'+randomUUID().replaceAll('-','').slice(0,20));
  t.after(async()=>{try {if(client.status==='ready') await client.del(...keys);}finally{client.disconnect();}});
  await client.connect();
  const fill=(value,generation)=>client.eval(CACHE_FILL,3,...keys,value,60,generation);
  assert.equal(await fill('old','0'),1);const [,before]=await client.eval(CACHE_READ,2,...keys.slice(0,2));
  assert.equal(await client.eval(CACHE_FENCE,3,...keys,'operation-one'),1);
  assert.equal(await client.ttl(keys[2]),-1,'A crashed operation must not revive old cache on TTL expiry');
  assert.equal(await fill('stale-read-before-write',before),0);
  const [,during]=await client.eval(CACHE_READ,2,...keys.slice(0,2));
  assert.equal(await fill('stale-read-during-write',during),0);
  assert.equal(await client.eval(CACHE_FENCE,3,...keys,'operation-two'),0);
  assert.equal(await client.eval(CACHE_UNFENCE,3,...keys,'operation-two'),0);
  assert.equal(await client.eval(CACHE_UNFENCE,3,...keys,'operation-one'),1);
  assert.equal(await fill('late-old-read-after-commit',during),0);
  const [,after]=await client.eval(CACHE_READ,2,...keys.slice(0,2));
  assert.equal(await fill('new',after),1);
  assert.equal((await client.eval(CACHE_READ,2,...keys.slice(0,2)))[0],'new');
  await client.eval(CACHE_INVALIDATE,2,...keys.slice(0,2));
  assert.equal(await fill('late-old-read-after-website-edit',after),0);
  const fenced=createCacheFence(client);await fenced.fence(keys[0].slice(6),'operation-three');await fenced.clear(keys[0].slice(6),'operation-three');
  await assert.rejects(createCacheFence({status:'end'}).fence('code','operation'),{code:'CACHE_WRITE_UNAVAILABLE'});
});
