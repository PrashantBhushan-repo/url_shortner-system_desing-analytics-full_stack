// Run with --experimental-test-module-mocks and an explicit LOCAL DATABASE_URL.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { mock } from 'node:test';
import express from 'express';
import pg from 'pg';
import jwt from 'jsonwebtoken';

if (!process.env.DATABASE_URL || !['localhost','127.0.0.1'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('Explicit local DATABASE_URL required; no production fixtures');
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || '../../.artifacts/observability/location-qa/node_modules/playwright');
const client = new pg.Client({connectionString:process.env.DATABASE_URL});
await client.connect(); await client.query('BEGIN');
let pending = Promise.resolve();
const query = (...args) => { const result = pending.then(() => client.query(...args)); pending = result.catch(() => {}); return result; };
const secret = 'browser-engagement-disposable-secret';
mock.module('../src/config/config.js', {namedExports:{config:{jwt:{secret},nodeEnv:'test',rateLimit:{createUrl:{windowMs:60000,max:100},redirect:{windowMs:60000,max:100}}}}});
mock.module('../src/config/db.js', {defaultExport:{query}});
mock.module('../src/config/redisClient.js', {namedExports:{getRedisClient:()=>null,isRedisReady:()=>false}});
const {default:tracking} = await import('../src/routes/tracking.routes.js');
const {engagementReport} = await import('../src/services/engagement.service.js');
const collector = express(); collector.use('/api/tracking',tracking);
collector.use((error,_req,res,_next) => res.status(error.statusCode||500).json({message:error.message}));
const collectorServer = collector.listen(0,'127.0.0.1'); await once(collectorServer,'listening');
const collectorBase = `http://127.0.0.1:${collectorServer.address().port}`;
const destination = express();
destination.use((_req,res) => res.type('html').send(`<!doctype html><html><head><script defer src="${collectorBase}/api/tracking/script.js"></script></head><body><section data-pb-section="hero" style="height:200px">Destination fixture</section><button>Activity</button><button id="pay" data-pb-label="pay-button" style="position:absolute;top:10px;left:10px">Pay</button><button id="opens" onclick="this.textContent='Opened'" style="position:absolute;top:10px;left:120px">Open</button><div style="height:1800px">More content</div></body></html>`));
const destinationServer = destination.listen(0,'127.0.0.1'); await once(destinationServer,'listening');
const origin = `http://127.0.0.1:${destinationServer.address().port}`;
let browser;
try {
  const user=randomUUID();
  await query('INSERT INTO "User" (id,name,email) VALUES ($1,$2,$3)',[user,'Browser Engagement QA',`${user}@example.invalid`]);
  const link=(await query('INSERT INTO "Url" (user_id,short_code,long_url,engagement_enabled) VALUES ($1,$2,$3,true) RETURNING id',[user,`BE${user.slice(0,8)}`,`${origin}/landing`])).rows[0];
  await query('INSERT INTO "ConnectedSite" (user_id,domain,site_key,verification_token,verified) VALUES ($1,$2,$3,$4,true)',[user,new URL(origin).hostname,user.replace(/-/g,'').slice(0,24),'browser-qa']);
  const token=jwt.sign({scope:'destination-engagement',urlId:String(link.id),iat:Math.floor(Date.now()/1000)-120},secret,{audience:origin,issuer:'pburls-engagement',jwtid:randomUUID(),expiresIn:'30m'});
  browser=await chromium.launch({headless:true,channel:'chrome'});
  const context=await browser.newContext();
  const page=await context.newPage(); const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.clock.install();
  await page.goto(`${origin}/landing?_pbv=${token}&private_query=not-collected`);
  await page.bringToFront();
  await page.waitForFunction(()=>Boolean(window.PBUrlsTracking));
  assert.ok(!page.url().includes('_pbv='));
  assert.equal((await engagementReport(String(link.id),'24h')).pageViews,0,'Consent is required before collecting');
  assert.equal(await page.evaluate(()=>window.PBUrlsTracking.start()),true);
  await page.clock.runFor(45000);
  async function reportWhen(check) {
    for(let i=0;i<50;i++) { const report=await engagementReport(String(link.id),'24h'); if(check(report))return report; await new Promise(resolve=>setTimeout(resolve,100)); }
    throw new Error('Timed out waiting for browser engagement events');
  }
  const idle=await reportWhen(report=>report.averageActiveSeconds>=29);
  assert.ok(idle.averageActiveSeconds<=31,'Idle page must stop counting after 30 seconds');
  assert.equal(idle.pages[0].page,'/landing','Query parameters must not be recorded');
  await page.clock.runFor(15000);
  const idleAgain=await reportWhen(report=>report.pageViews===1);
  assert.equal(idleAgain.averageActiveSeconds,idle.averageActiveSeconds);
  await page.evaluate(()=>dispatchEvent(new Event('pointerdown')));
  // Headless Chrome may keep every page visible/focused. Drive lifecycle state
  // explicitly so the visibility handler is tested deterministically.
  await page.evaluate(()=>{ Object.defineProperty(document,'hidden',{configurable:true,get:()=>true}); document.hasFocus=()=>false; document.dispatchEvent(new Event('visibilitychange')); });
  await page.clock.runFor(15000);
  const background=await reportWhen(report=>report.pageViews===1);
  assert.ok(background.averageActiveSeconds<=idle.averageActiveSeconds+1,`Background tab must not accumulate active time: before=${idle.averageActiveSeconds}, after=${background.averageActiveSeconds}, browser=${JSON.stringify(await page.evaluate(()=>({hidden:document.hidden,focused:document.hasFocus()})))}`);
  await page.evaluate(()=>{ delete document.hidden; delete document.hasFocus; document.dispatchEvent(new Event('visibilitychange')); });
  await page.evaluate(()=>{ dispatchEvent(new Event('pointerdown')); history.pushState({},'', '/pricing?secret=not-collected'); window.PBUrlsTracking.goal('signup'); window.PBUrlsTracking.goal('signup'); });
  const navigated=await reportWhen(report=>report.pageViews===2&&report.goals.length===1);
  assert.equal(navigated.sessions,1); assert.equal(navigated.goals[0].page_views,1);
  assert.deepEqual(navigated.pages.map(row=>row.page).sort(),['/landing','/pricing']);
  assert.ok(navigated.sections.some(row=>row.label==='hero'&&row.average_active_ms>0));
  // Problems on /pricing: rage + dead clicks on a no-op button, a working button (no dead click),
  // a JavaScript error containing an email, and a broken image.
  for (let i=0;i<3;i++) await page.click('#pay',{delay:0});
  await page.clock.runFor(1100);
  await page.click('#opens');
  await page.clock.runFor(1100);
  await page.evaluate(()=>{ const script=document.createElement('script'); script.textContent="throw new Error('Checkout failed for buyer@example.com')"; document.body.append(script); const img=document.createElement('img'); img.src='/missing.png'; document.body.append(img); });
  await page.waitForFunction(()=>document.querySelector('img[src="/missing.png"]')?.complete);
  await page.evaluate(()=>dispatchEvent(new Event('pointerdown')));
  await page.clock.runFor(16000);
  const troubled=await reportWhen(report=>report.issues.length>=4);
  const found=troubled.issues.filter(row=>row.page==='/pricing').map(row=>`${row.type}:${row.target}`).sort();
  assert.deepEqual(found,['broken_resource:img /missing.png','dead_click:pay-button','js_error:Uncaught Error: Checkout failed for [email]','rage_click:pay-button'],JSON.stringify(found));
  assert.equal(troubled.issues.find(row=>row.type==='dead_click').occurrences,1,'Overlapping clicks on one button produce one dead click');
  assert.ok(troubled.pages.find(row=>row.page==='/landing').average_load_ms>0,'First page records load time');
  assert.equal(troubled.pages.find(row=>row.page==='/pricing').average_load_ms,null,'SPA navigation has no page load');
  errors.length=0; // The thrown checkout error above was deliberate.
  await page.evaluate(()=>window.PBUrlsTracking.stop());
  const rowsBefore=Number((await query('SELECT COUNT(*) FROM "EngagementView" WHERE url_id=$1',[link.id])).rows[0].count);
  const privateContext=await browser.newContext();
  await privateContext.addInitScript(()=>Object.defineProperty(navigator,'globalPrivacyControl',{get:()=>true}));
  const privatePage=await privateContext.newPage(); await privatePage.goto(`${origin}/landing?_pbv=${token}`);
  await privatePage.waitForFunction(()=>Boolean(window.PBUrlsTracking));
  assert.equal(await privatePage.evaluate(()=>window.PBUrlsTracking.start()),false);
  assert.equal(Number((await query('SELECT COUNT(*) FROM "EngagementView" WHERE url_id=$1',[link.id])).rows[0].count),rowsBefore);
  assert.deepEqual(errors,[]);
  console.log('PASS: real cross-origin collector, consent gate, token removal, idle/background cutoff, SPA pages, section active time, goal deduplication and privacy opt-out.');
} finally {
  await browser?.close();
  await Promise.all([new Promise(resolve=>collectorServer.close(resolve)),new Promise(resolve=>destinationServer.close(resolve))]);
  await pending; await client.query('ROLLBACK'); await client.end();
}
