import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mock,test} from 'node:test';
import bcrypt from 'bcrypt';
import express from 'express';
import {isQrRequest,redirectTrackingTags} from '../src/utils/campaign.js';
import {passwordRedirectUrl} from '../../frontend/src/services/linkModel.js';

const events=[];
let passwordHash=null;
const noop=async()=>{};
mock.module('../src/services/url.service.js',{namedExports:{shortenUrl:noop,listUserUrlsPage:noop,getOriginalUrl:async()=>({id:'42',longUrl:'https://example.com/destination',passwordHash,customDomainId:null,trackingEnabled:false}),getUrlStats:noop,deactivateShortUrl:noop,updateShortUrl:noop,listUserUrls:noop,getUrlHealthStatus:noop,getUrlById:noop,generateUrlQrCode:noop}});
mock.module('../src/queues/clickQueue.js',{namedExports:{addClickJob:async value=>{events.push(value);}}});
mock.module('../src/config/config.js',{namedExports:{config:{baseUrl:'http://localhost:5173',clientUrl:'http://localhost:5173',nodeEnv:'test'}}});
mock.module('../src/config/prismaClient.js',{defaultExport:{}});
mock.module('../src/config/redisClient.js',{namedExports:{getRedisClient:()=>null}});
mock.module('../src/services/planLimitService.js',{namedExports:{getActiveSubscription:noop}});
mock.module('../src/services/engagement.service.js',{namedExports:{issueEngagementToken:noop}});
mock.module('../src/telemetry/businessSpans.js',{namedExports:{traceRedirect:async(_data,fn)=>fn({setAttribute:()=>{}})}});
const {redirectUrl}=await import('../src/controllers/url.controller.js');

test('QR markers are explicit and unrelated traffic does not become a scan',()=>{
  for(const value of [{src:'qr'},{qr:'true'},{qr:'1'}])assert.equal(isQrRequest(value),true);
  for(const value of [{},{src:'email'},{qr:'false'},{src:['qr','email']}])assert.equal(isQrRequest(value),false);
  assert.deepEqual(redirectTrackingTags({src:'qr',password:'secret',error:'true',utm_source:'poster'}),{utm_source:'poster',src:'qr'});
});
test('redirect queues QR clicks and preserves attribution through missing/wrong/correct password entry',async()=>{
  const app=express(); app.get('/r/:shortCode',(req,_res,next)=>{req.cookies={};next();},redirectUrl);
  app.use((error,_req,res,_next)=>res.status(error.statusCode||500).json({message:error.message}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening'); const base=`http://127.0.0.1:${server.address().port}`;
  try {
    for(const [query,expected] of [['?src=qr',true],['?qr=true',true],['?qr=1',true],['',false]]) {
      events.length=0; passwordHash=null; const response=await fetch(`${base}/r/QRtest${query}`,{redirect:'manual'});
      assert.equal(response.status,302);assert.equal(events.length,1);assert.equal(events[0].isQrScan,expected);
    }
    events.length=0;
    const tagged=await fetch(`${base}/r/QRtest?utm_source=linkedin&utm_medium=social&utm_campaign=launch`,{redirect:'manual'});
    const expectedTags={utm_source:'linkedin',utm_medium:'social',utm_campaign:'launch'};
    assert.equal(tagged.status,302);assert.deepEqual(events[0].utm,expectedTags);
    const destination=new URL(tagged.headers.get('location'));
    for(const [key,value] of Object.entries(expectedTags))assert.equal(destination.searchParams.get(key),value);
    events.length=0;
    await fetch(`${base}/r/QRtest`,{redirect:'manual'});
    assert.deepEqual(events[0].utm,{});
    passwordHash=await bcrypt.hash('test-password',4);events.length=0;
    const initial=await fetch(`${base}/r/QRtest?src=qr&utm_source=poster`,{redirect:'manual'});
    const prompt=new URL(initial.headers.get('location'));assert.equal(prompt.pathname,'/p/QRtest');assert.equal(prompt.searchParams.get('src'),'qr');assert.equal(events.length,0);
    const wrong=await fetch(passwordRedirectUrl(`${base}/api`,base,'QRtest','wrong',prompt.searchParams),{redirect:'manual'});
    const retry=new URL(wrong.headers.get('location'));assert.equal(retry.searchParams.get('error'),'true');assert.equal(retry.searchParams.get('src'),'qr');assert.equal(retry.searchParams.has('password'),false);assert.equal(events.length,0);
    const good=await fetch(passwordRedirectUrl(`${base}/api`,base,'QRtest','test-password',retry.searchParams),{redirect:'manual'});
    assert.equal(good.status,302);assert.equal(events.length,1);assert.equal(events[0].isQrScan,true);assert.equal(events[0].utm.utm_source,'poster');
  } finally {passwordHash=null;await new Promise(resolve=>server.close(resolve));}
});
