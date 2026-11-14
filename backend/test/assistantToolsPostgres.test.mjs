import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { createToolExecutor } from '../src/assistant/tools/executor.js';
import { generateShortCode } from '../src/utils/generateShortCode.js';

test('live assistant tools: actual policies, PostgreSQL transactions and account isolation',async t=>{
  const connection=process.env.ASSISTANT_TOOLS_TEST_DATABASE_URL;
  if(!connection) {if(process.env.CI) throw Error('ASSISTANT_TOOLS_TEST_DATABASE_URL is required');t.skip('Set a local disposable tools test database URL');return;}
  const url=new URL(connection);
  if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname)||!/^\/(knowledge_test|[a-z_]+_test)$/.test(url.pathname)) throw Error('Refusing a non-disposable tools database');
  const admin=new pg.Pool({connectionString:connection,max:1,connectionTimeoutMillis:1500});admin.on('error',()=>{});
  const name='assistant_tools_test_'+randomBytes(6).toString('hex');let pool,db;
  t.after(async()=>{await db?.$disconnect();await pool?.end();try{await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);}finally{await admin.end();}});
  await admin.query(`CREATE DATABASE ${name}`);url.pathname='/'+name;
  pool=new pg.Pool({connectionString:url.toString(),max:4,connectionTimeoutMillis:1500});pool.on('error',()=>{});
  const directory=new URL('../prisma/migrations/',import.meta.url);
  for(const item of (await readdir(directory,{withFileTypes:true})).filter(item=>item.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name))) {
    await pool.query(await readFile(new URL(item.name+'/migration.sql',directory),'utf8'));
  }
  db=new PrismaClient({datasources:{db:{url:url.toString()}}});
  mock.module('../src/config/prismaClient.js',{defaultExport:db});
  mock.module('../src/config/db.js',{defaultExport:pool});
  mock.module('../src/config/redisClient.js',{namedExports:{getRedisClient:()=>({}),isRedisReady:()=>false}});
  mock.module('../src/generated/prisma/index.js',{namedExports:{PrismaClient:class{constructor(){return db;}}}});
  const policies=await import('../src/services/planLimitService.js');
  const realAnalytics=await import('../src/services/analytics.service.js');
  const repository=await import('../src/repositories/url.repository.js');
  const owner=await db.user.create({data:{name:'Synthetic owner',email:'owner@example.test',passwordHash:'not-a-real-password'}});
  const other=await db.user.create({data:{name:'Synthetic other',email:'other@example.test'}});
  const plan=await db.plan.create({data:{key:'free',name:'Test plan',price_monthly:12300,currency:'INR',limit:{create:{max_urls:20,analytics_retention_days:7,custom_alias_allowed:true,custom_expiry_allowed:true,custom_domain_allowed:true,qr_code_allowed:true,geo_analytics:true,device_browser_analytics:true}}},include:{limit:true}});
  const sub=await db.subscription.create({data:{user_id:owner.id,plan_id:plan.id,current_period_end:new Date(Date.now()+86400000)}});
  const session=await db.refreshToken.create({data:{userId:owner.id,tokenHash:randomUUID(),expiresAt:new Date(Date.now()+3600000)}});
  const actor={kind:'user',userId:owner.id,role:'USER',tokenVersion:0,sessionId:session.id,expiresAt:Date.now()+3600000,writeEligible:true};
  const a=await db.url.create({data:{user_id:owner.id,long_url:'https://example.com/a',short_code:'OwnCase',is_active:true}});
  const b=await db.url.create({data:{user_id:other.id,long_url:'https://example.com/private',short_code:'OtherCase',is_active:true}});
  await db.click.createMany({data:[{url_id:a.id,visitor_id:'visitor-one',is_bot:false},{url_id:a.id,visitor_id:'visitor-one',is_bot:false,is_qr_scan:true},{url_id:a.id,visitor_id:'crawler',is_bot:true}]});
  await db.click.create({data:{url_id:a.id,visitor_id:'outside-retention',clicked_at:new Date(Date.now()-14*86400000)}});
  let analyticsFailure=false,clearFailure=false,fenceFailure=false,onFence=null,afterAnalytics=null,orphanFences=[],cleared=0,fenced=0;
  const executor=createToolExecutor({db,policies,baseUrl:'https://pburls.example',confirmationSecret:'synthetic-confirmation-secret-at-least-thirty-two-characters',generateCode:generateShortCode,
    cache:{fence:async()=>{if(fenceFailure) throw Error('offline');fenced++;onFence?.();},clear:async()=>{if(clearFailure) throw Error('redis offline');cleared++;},fences:async()=>orphanFences},qr:async text=>'data:image/png;base64,'+Buffer.from(text).toString('base64'),
    analytics:{overview:async(...args)=>{if(analyticsFailure) throw Error('private database details');const result=await realAnalytics.getUrlOverview(...args);await afterAnalytics?.();return result;},timeseries:realAnalytics.getUrlTimeseries,geo:realAnalytics.getUrlGeo,devices:realAnalytics.getUrlDevices,referrers:realAnalytics.getUrlReferrers}});
  const call=(name,args={},extra={})=>executor.execute({name,args,actor,...extra});
  const context=()=>({conversationId:randomUUID(),execution:{idempotencyKey:randomUUID()}});
  const link={id:String(a.id)};
  await t.test('public prices are live and private reads contain no account secrets',async()=>{
    assert.equal((await call('getPublicPlans',{}, {actor:{kind:'guest'}})).plans[0].prices.MONTHLY,12300);
    await db.plan.update({where:{id:plan.id},data:{price_monthly:14500}});
    assert.equal((await call('getPublicPlans')).plans[0].prices.MONTHLY,14500);
    const result=await call('getMySubscription');assert.equal(result.plan.name,'Test plan');assert.equal(result.usage.urlsCount,1);
    assert.ok(!JSON.stringify(result).includes(owner.email));assert.ok(!JSON.stringify(result).includes('passwordHash'));
    await assert.rejects(call('getMySubscription',{}, {actor:{kind:'guest'}}),{status:401});
    await assert.rejects(call('getLinkDetails',{link:{id:String(b.id)}}),{code:'LINK_NOT_FOUND'});
    await assert.rejects(call('getLinkDetails',{link:{shortCode:'othercase'}}),{code:'LINK_NOT_FOUND'});
    await db.user.update({where:{id:owner.id},data:{role:'ADMIN'}});
    await assert.rejects(call('getLinkDetails',{link:{id:String(b.id)}},{actor:{...actor,role:'ADMIN'}}),{code:'LINK_NOT_FOUND'});
    await db.user.update({where:{id:owner.id},data:{role:'USER'}});
  });
  await t.test('bounded listing, QR, analytics and retention use current owner and plan',async()=>{
    const list=await call('listMyLinks',{limit:1,status:'active',search:'Own'});assert.equal(list.links.length,1);assert.equal(list.links[0].id,String(a.id));
    assert.equal((await call('listMyLinks',{status:'active',search:'Other'})).links.length,0);
    assert.equal((await call('generateLinkQr',{link})).trackedDestination,'https://pburls.example/r/OwnCase?src=qr');
    const report=await call('getLinkAnalytics',{link,range:'24h',breakdowns:['overview','timeseries','geo','devices','referrers']});
    assert.equal(report.metrics.overview.totalClicks,3);assert.equal(report.metrics.overview.uniqueClicks,1);assert.equal(report.metrics.overview.qrScans,1);assert.ok(report.retentionCutoff);
    assert.equal((await call('getMyTopLinks')).links[0].totalClicks,3);
    await db.planLimit.update({where:{plan_id:plan.id},data:{qr_code_allowed:false,geo_analytics:false}});
    await assert.rejects(call('generateLinkQr',{link}),{code:'PLAN_LIMIT'});
    await assert.rejects(call('getLinkAnalytics',{link,range:'7d',breakdowns:['geo']}),{code:'PLAN_LIMIT'});
    await db.planLimit.update({where:{plan_id:plan.id},data:{qr_code_allowed:true,geo_analytics:true}});
    analyticsFailure=true;await assert.rejects(call('getLinkAnalytics',{link,range:'7d'}),error=>error.code==='TOOL_UNAVAILABLE'&&!error.message.includes('private database'));analyticsFailure=false;
  });
  let created,creationContext;
  await t.test('in-flight ownership and entitlement changes discard the result',async()=>{
    afterAnalytics=()=>db.url.update({where:{id:a.id},data:{user_id:other.id}});
    await assert.rejects(call('getLinkAnalytics',{link,range:'7d'}),{code:'LINK_NOT_FOUND'});
    await db.url.update({where:{id:a.id},data:{user_id:owner.id}});
    afterAnalytics=()=>db.planLimit.update({where:{plan_id:plan.id},data:{geo_analytics:false}});
    await assert.rejects(call('getLinkAnalytics',{link,range:'7d'}),{code:'PLAN_CHANGED'});
    afterAnalytics=null;await db.planLimit.update({where:{plan_id:plan.id},data:{geo_analytics:true}});
  });
  await t.test('creation is atomic and idempotent across parallel requests and lost-response retries',async()=>{
    creationContext=context();const args={longUrl:'https://example.com/created'};
    const results=await Promise.all([call('createShortLink',args,creationContext),call('createShortLink',args,creationContext),call('createShortLink',args,creationContext)]);
    assert.equal(new Set(results.map(result=>result.link.id)).size,1);assert.equal(results.filter(result=>!result.replayed).length,1);created=results[0].link;
    assert.equal(await db.assistantOperation.count({where:{user_id:owner.id,operation_key:creationContext.execution.idempotencyKey}}),1);
    await assert.rejects(call('createShortLink',{longUrl:'https://example.com/different'},creationContext),{code:'OPERATION_CONFLICT'});
    await assert.rejects(call('createShortLink',args,{...creationContext,conversationId:randomUUID()}),{code:'OPERATION_CONFLICT'});
    await assert.rejects(call('createShortLink',args),{code:'WRITE_CONTEXT_REQUIRED'});
    await assert.rejects(call('createShortLink',args,{...context(),actor:{...actor,sessionId:null}}),{code:'WRITE_SESSION_REQUIRED'});
    await assert.rejects(call('createShortLink',args,{...context(),actor:{...actor,writeEligible:false}}),{code:'WRITE_SESSION_REQUIRED'});
  });
  await t.test('website and assistant creation share the quota lock',async()=>{
    const current=await db.url.count({where:{user_id:owner.id,is_active:true}});
    await db.planLimit.update({where:{plan_id:plan.id},data:{max_urls:current+1}});
    const race=await Promise.allSettled([call('createShortLink',{longUrl:'https://example.com/race'},context()),repository.createUrl('https://example.com/website','WebRace',false,null,owner.id)]);
    assert.equal(race.filter(result=>result.status==='fulfilled').length,1);
    assert.equal(await db.url.count({where:{user_id:owner.id,is_active:true}}),current+1);
    await db.planLimit.update({where:{plan_id:plan.id},data:{max_urls:20}});
  });
  await t.test('aliases, expiry, domain ownership and current DNS/TLS readiness are enforced',async()=>{
    await assert.rejects(call('createShortLink',{longUrl:'https://example.com',customAlias:'OwnCase'},context()),{code:'ALIAS_CONFLICT'});
    await assert.rejects(call('createShortLink',{longUrl:'https://example.com',expiresAt:'2020-01-01T00:00:00Z'},context()),{code:'INVALID_EXPIRY'});
    const domain=await db.customDomain.create({data:{user_id:owner.id,domain:'go.example.com',verified:true,verification_method:'dns-txt-v1',tls_ready:false}});
    await assert.rejects(call('createShortLink',{longUrl:'https://example.com',customDomainId:String(domain.id)},context()),{code:'PLAN_LIMIT'});
    await db.customDomain.update({where:{id:domain.id},data:{tls_ready:true}});
    const branded=await call('createShortLink',{longUrl:'https://example.com',customDomainId:String(domain.id)},context());assert.ok(branded.link.shortUrl.startsWith('https://go.example.com/'));
    await db.customDomain.update({where:{id:domain.id},data:{user_id:other.id}});
    await assert.rejects(call('createShortLink',{longUrl:'https://example.com',customDomainId:String(domain.id)},context()),{code:'PLAN_LIMIT'});
    await db.planLimit.update({where:{plan_id:plan.id},data:{custom_alias_allowed:false}});
    await assert.rejects(call('createShortLink',{longUrl:'https://example.com',customAlias:'NotAllowed'},context()),{code:'PLAN_LIMIT'});
    await db.planLimit.update({where:{plan_id:plan.id},data:{custom_alias_allowed:true}});
  });
  await t.test('the assistant creation budget counts recent website and assistant-created links',async()=>{
    const count=await db.url.count({where:{user_id:owner.id}});
    const limited=createToolExecutor({db,policies,baseUrl:'https://pburls.example',creationLimit:{max:count,windowMs:86400000},generateCode:generateShortCode});
    await assert.rejects(limited.execute({name:'createShortLink',args:{longUrl:'https://example.com/rate-limited'},actor,...context()}),{code:'CREATION_RATE_LIMIT'});
    assert.equal(await db.url.count({where:{user_id:owner.id}}),count);
  });
  await t.test('confirmation binds action, session, conversation, resource state and expiry',async()=>{
    const ctx=context(),args={link,patch:{longUrl:'https://example.com/new'}};
    const preview=await call('updateLink',args,ctx);assert.equal(preview.status,'confirmation_required');assert.equal((await db.url.findUnique({where:{id:a.id}})).long_url,'https://example.com/a');
    await assert.rejects(call('updateLink',args,{...ctx,conversationId:randomUUID(),execution:{...ctx.execution,confirmationToken:preview.confirmationToken}}),{code:'OPERATION_CONFLICT'});
    const anotherSession=await db.refreshToken.create({data:{userId:owner.id,tokenHash:randomUUID(),expiresAt:new Date(Date.now()+3600000)}});
    await assert.rejects(call('updateLink',args,{...ctx,actor:{...actor,sessionId:anotherSession.id},execution:{...ctx.execution,confirmationToken:preview.confirmationToken}}),{code:'OPERATION_CONFLICT'});
    await assert.rejects(call('updateLink',{link,patch:{longUrl:'https://example.com/altered'}},{...ctx,execution:{...ctx.execution,confirmationToken:preview.confirmationToken}}),{code:'OPERATION_CONFLICT'});
    await assert.rejects(call('updateLink',args,{...ctx,execution:{...ctx.execution,confirmationToken:'a'.repeat(64)}}),{code:'CONFIRMATION_INVALID'});
    await db.url.update({where:{id:a.id},data:{long_url:'https://example.com/website-edit'}});
    await assert.rejects(call('updateLink',args,{...ctx,execution:{...ctx.execution,confirmationToken:preview.confirmationToken}}),{code:'TARGET_CHANGED'});
    const exp=context(),p=await call('deactivateLink',{link},exp);
    await db.assistantOperation.update({where:{id:p.operationId},data:{expires_at:new Date(Date.now()-1000)}});
    await assert.rejects(call('deactivateLink',{link},{...exp,execution:{...exp.execution,confirmationToken:p.confirmationToken}}),{code:'CONFIRMATION_EXPIRED'});
  });
  await t.test('cache unavailability and cancellation after fencing cannot commit an unconfirmed change',async()=>{
    const ctx=context(),args={link,patch:{longUrl:'https://example.com/cache-check'}};
    const p=await call('updateLink',args,ctx), confirm={...ctx,execution:{...ctx.execution,confirmationToken:p.confirmationToken}};
    const before=(await db.url.findUnique({where:{id:a.id}})).long_url;
    fenceFailure=true;await assert.rejects(call('updateLink',args,confirm));fenceFailure=false;
    assert.equal((await db.url.findUnique({where:{id:a.id}})).long_url,before);
    const controller=new AbortController();onFence=()=>controller.abort();
    await assert.rejects(call('updateLink',args,{...confirm,signal:controller.signal}));onFence=null;
    for(let attempt=0;attempt<30;attempt++) {
      if((await db.assistantOperation.findUnique({where:{id:p.operationId}})).status==='EXPIRED') break;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal((await db.url.findUnique({where:{id:a.id}})).long_url,before);
    assert.equal((await db.assistantOperation.findUnique({where:{id:p.operationId}})).status,'EXPIRED');
  });
  await t.test('committed updates survive cache-ack failure, reconcile, and replay without another write',async()=>{
    const ctx=context(),args={link,patch:{longUrl:'https://example.com/final'}};
    const p=await call('updateLink',args,ctx);clearFailure=true;
    const confirm={...ctx,execution:{...ctx.execution,confirmationToken:p.confirmationToken}};
    const result=await call('updateLink',args,confirm);assert.equal(result.status,'completed');assert.equal(result.link.longUrl,args.patch.longUrl);assert.ok(fenced>0);
    assert.equal((await db.assistantOperation.findUnique({where:{id:p.operationId}})).cache_cleared,false);
    clearFailure=false;const replay=await call('updateLink',args,confirm);assert.equal(replay.replayed,true);assert.ok(cleared>0);
    assert.equal((await db.assistantOperation.findUnique({where:{id:p.operationId}})).cache_cleared,true);
    const before=cleared;orphanFences=[{code:'DeletedAccountLink',id:randomUUID()}];await executor.recoverCache();orphanFences=[];assert.ok(cleared>before,'A deleted account cannot leave an unrecoverable orphan fence');
    const off=context(),preview=await call('deactivateLink',{link},off);
    assert.equal((await db.url.findUnique({where:{id:a.id}})).is_active,true);
    const deactivated=await call('deactivateLink',{link},{...off,execution:{...off.execution,confirmationToken:preview.confirmationToken}});assert.equal(deactivated.link.status,'inactive');
    await assert.rejects(call('generateLinkQr',{link}),{code:'LINK_INACTIVE'});
    await db.url.delete({where:{id:BigInt(created.id)}});
    await assert.rejects(call('createShortLink',{longUrl:'https://example.com/created'},creationContext),{code:'LINK_NOT_FOUND'});
  });
  await t.test('revocation, account blocking, invalid input and explicit cancellation fail closed',async()=>{
    await db.refreshToken.update({where:{id:session.id},data:{revoked:true}});
    await assert.rejects(call('getMySubscription'),{code:'INVALID_SESSION'});
    await db.refreshToken.update({where:{id:session.id},data:{revoked:false}});
    await db.user.update({where:{id:owner.id},data:{tokenVersion:1}});
    await assert.rejects(call('getMySubscription'),{code:'INVALID_SESSION'});
    await db.user.update({where:{id:owner.id},data:{tokenVersion:0,status:'SUSPENDED'}});
    await assert.rejects(call('getMySubscription'),{code:'ACCOUNT_UNAVAILABLE'});
    await db.user.update({where:{id:owner.id},data:{status:'ACTIVE'}});
    await assert.rejects(call('getLinkDetails',{link,userId:other.id}),{code:'INVALID_TOOL_ARGUMENTS'});
    await assert.rejects(call('createShortLink',{longUrl:'javascript:alert(1)'},context()),{code:'INVALID_TOOL_ARGUMENTS'});
    const controller=new AbortController();controller.abort();await assert.rejects(call('listMyLinks',{}, {signal:controller.signal}));
  });
});
