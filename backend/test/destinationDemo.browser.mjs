import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {mock} from 'node:test';
import express from 'express';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import {startDestinationDemo} from '../../infrastructure/scripts/destination-demo.mjs';

if(!process.env.DATABASE_URL||!['127.0.0.1','localhost'].includes(new URL(process.env.DATABASE_URL).hostname))throw Error('Explicit local DATABASE_URL is required');
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE_PATH||'../../.artifacts/observability/location-qa/node_modules/playwright');
const db=new pg.Client({connectionString:process.env.DATABASE_URL});await db.connect();
const rawQuery=db.query.bind(db);let pending=Promise.resolve();
const query=(...args)=>{const task=pending.then(()=>rawQuery(...args));pending=task.catch(()=>{});return task;};
await query('BEGIN');
const secret='destination-demo-test-only';
mock.module('../src/config/config.js',{namedExports:{config:{jwt:{secret},nodeEnv:'test',rateLimit:{createUrl:{windowMs:60000,max:100},redirect:{windowMs:60000,max:100}}}}});
mock.module('../src/config/db.js',{defaultExport:{query:(...args)=>query(...args)}});
mock.module('../src/config/redisClient.js',{namedExports:{getRedisClient:()=>null,isRedisReady:()=>false}});
const {default:tracking}=await import('../src/routes/tracking.routes.js');
const {engagementReport}=await import('../src/services/engagement.service.js');
const app=express();app.use('/api/tracking',tracking);app.use((error,_req,res,_next)=>res.status(error.statusCode||500).json({message:error.message}));
const collector=app.listen(0,'127.0.0.1');await once(collector,'listening');const platform=`http://127.0.0.1:${collector.address().port}`;
const destination=await startDestinationDemo({port:0,platform});const origin=`http://127.0.0.1:${destination.address().port}`;
let browser;
try{
 const user=randomUUID();await query('INSERT INTO "User" (id,name,email) VALUES ($1,$2,$3)',[user,'Destination Demo QA',user+'@example.invalid']);
 const link=(await query('INSERT INTO "Url" (short_code,long_url,user_id,engagement_enabled) VALUES ($1,$2,$3,true) RETURNING id',['QA'+user.slice(0,8),origin+'/',user])).rows[0];
 await query('INSERT INTO "ConnectedSite" (user_id,domain,site_key,verification_token,verified) VALUES ($1,$2,$3,$4,true)',[user,'127.0.0.1',user.replace(/-/g,'').slice(0,24),'demo-qa']);
 const token=()=>jwt.sign({scope:'destination-engagement',urlId:String(link.id),iat:Math.floor(Date.now()/1000)-120},secret,{audience:origin,issuer:'pburls-engagement',jwtid:randomUUID(),expiresIn:'30m'});
 browser=await chromium.launch({headless:true,channel:'chrome'});const context=await browser.newContext();const page=await context.newPage();page.setDefaultTimeout(15000);await page.clock.install();
 const errors=[],requests=[];page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>{if(request.url().includes('/api/tracking/'))requests.push(request.url());});
 await page.goto(origin+'/?_pbv='+token());await page.bringToFront();await page.clock.runFor(20000);
 assert.equal(requests.length,0,'Declining or waiting must not load the tracker or send telemetry');
 await page.getByRole('button',{name:'Allow analytics',exact:true}).click();await page.waitForFunction(()=>window.PBUrlsTracking&&document.getElementById('tracking-status').textContent.startsWith('Analytics enabled'));
 assert.ok(!page.url().includes('_pbv='));await page.clock.runFor(16000);
 await page.getByRole('link',{name:'Features',exact:true}).click();await page.waitForFunction(()=>window.PBUrlsTracking);await page.bringToFront();await page.clock.runFor(16000);
 await page.getByRole('link',{name:'Pricing',exact:true}).click();await page.waitForFunction(()=>window.PBUrlsTracking);await page.bringToFront();await page.getByRole('button',{name:'Try demo signup',exact:true}).click();await page.clock.runFor(16000);
 let report;for(let i=0;i<50;i++){report=await engagementReport(String(link.id),'24h');if(report.pages.length===3&&report.goals.some(row=>row.label==='demo_signup')&&report.averageActiveSeconds>0)break;await new Promise(resolve=>setTimeout(resolve,100));}
 assert.equal(report.sessions,1);assert.equal(report.pageViews,3);assert.ok(report.averageActiveSeconds>0);assert.ok(report.goals.some(row=>row.label==='demo_signup'));
 await page.getByRole('button',{name:'Stop analytics',exact:true}).click();const count=requests.length;await page.clock.runFor(20000);assert.equal(requests.length,count);
 // A previous refusal must not consume the token before a visitor changes their choice.
 await page.goto(origin+'/?_pbv='+token());await page.getByRole('button',{name:'Allow analytics',exact:true}).click();await page.waitForFunction(()=>document.getElementById('tracking-status').textContent.startsWith('Analytics enabled'));
 assert.deepEqual(errors,[]);
 const unsupported=await fetch(origin+'/missing');assert.equal(unsupported.status,404);
 console.log('PASS: real demo consent gate, three page views in one session, active time, goal reporting, withdrawal and a later opt-in. Fixtures rolled back.');
}finally{
 await browser?.close();await Promise.all([new Promise(resolve=>collector.close(resolve)),new Promise(resolve=>destination.close(resolve))]);await query('ROLLBACK');await db.end();
}
