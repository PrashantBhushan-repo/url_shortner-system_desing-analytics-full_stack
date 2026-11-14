import assert from 'node:assert/strict';
import {mock,test} from 'node:test';
let events=[],payments=[],coupons=[],providerCalls=[],queryCalls=[],affected=1;
mock.module('../src/config/config.js',{namedExports:{config:{razorpay:{}}}});
mock.module('../src/config/redisClient.js',{namedExports:{getRedisClient:()=>null,isRedisReady:()=>false}});
mock.module('../src/services/planLimitService.js',{namedExports:{invalidateSubscriptionCache:async()=>{}}});
mock.module('../src/controllers/payments.controller.js',{namedExports:{processWebhookPayload:async()=>{}}});
mock.module('../src/services/billing.service.js',{namedExports:{
 syncBillingPayment:async(...args)=>{providerCalls.push(['sync',...args]);return {status:'CREATED'};},
 requestAdministrativeRefund:async(...args)=>{providerCalls.push(['refund',...args]);return {id:'refund-fixture',status:'PENDING'};},
}});
mock.module('../src/config/prismaClient.js',{defaultExport:{
 webhookEvent:{findMany:async()=>events,count:async()=>0},
 payment:{findMany:async args=>{queryCalls.push(args);return payments;},findUnique:async({where})=>payments.find(p=>p.id===where.id)},
 coupon:{findMany:async()=>coupons,findUnique:async({where})=>coupons.find(c=>c.code===where.code||c.id===where.id),create:async({data})=>{const row={id:'coupon-fixture',is_active:true,...data};coupons.push(row);return row;},update:async({where,data})=>{const row=coupons.find(c=>c.id===where.id);Object.assign(row,data);return row;}},
 $executeRaw:async()=>affected,$queryRaw:async()=>[],
}});
const billing=await import('../src/controllers/adminBilling.controller.js');
const business=await import('../src/controllers/adminBusiness.controller.js');
const recovery=await import('../src/controllers/billingRecovery.controller.js');
async function call(fn,body={},id='payment-fixture'){
 const req={body,params:{id},user:{id:'admin-fixture'}};let result,error,status=200;
 await fn(req,{status(value){status=value;return this;},json(value){result=value;}},value=>{error=value;});
 return {req,result,error,status};
}
test('captured webhook mismatches include AUTHORIZED orders and do not match empty IDs',async()=>{
 const old=new Date(Date.now()-48*3600000);
 payments=[{id:'payment-fixture',user_id:'owner',user:{email:'fixture@example.invalid'},created_at:old,status:'AUTHORIZED',gateway_order_id:'order_1',gateway_payment_id:null}];
 events=[{event_id:'event-fixture',received_at:new Date(),payload:{payload:{payment:{entity:{order_id:'order_1',id:'pay_1'}}}}}];
 let response=await call(billing.getReconciliationLogs);assert.equal(response.result.data[0].type,'STATUS_MISMATCH');
 assert.ok(queryCalls.at(-1).where.status.in.includes('AUTHORIZED'));
 events=[{payload:{},event_id:'empty'}];response=await call(billing.getReconciliationLogs);assert.equal(response.result.data[0].type,'STALE_ABANDONED');
});
test('coupon creation, duplicate protection, listing and activation toggles work on isolated records',async()=>{
 coupons=[];
 let response=await call(business.createCoupon,{code:' qa10 ',discount_type:'PERCENT',discount_value:10});
 assert.equal(response.status,201);assert.equal(response.result.data.code,'QA10');
 assert.equal((await call(business.createCoupon,{code:'qa10',discount_type:'PERCENT',discount_value:10})).error.statusCode,400);
 assert.equal((await call(business.listCoupons)).result.data.length,1);
 assert.equal((await call(business.updateCoupon,{is_active:false},'coupon-fixture')).result.data.is_active,false);
 assert.equal((await call(business.updateCoupon,{is_active:true},'coupon-fixture')).result.data.is_active,true);
});
test('refund and reconcile actions delegate to verified billing services rather than changing status blindly',async()=>{
 providerCalls=[];
 const response=await call(business.refundPaymentAdmin,{amount:100,reason:'Fixture test'});
 assert.equal(response.status,202);assert.deepEqual(providerCalls[0],['refund','payment-fixture',100,'Fixture test']);
 const sync=await call(billing.reconcilePaymentSync);assert.equal(sync.result.data.status,'CREATED');assert.deepEqual(providerCalls[1],['sync','owner','payment-fixture']);
 assert.equal((await call(billing.reconcilePaymentSync,{},'missing')).error.statusCode,404);
});
test('recovery retry schedules eligible jobs and rejects missing or leased jobs',async()=>{
 affected=1;assert.equal((await call(recovery.retryBillingRecovery)).result.success,true);
 affected=0;assert.equal((await call(recovery.retryBillingRecovery)).error.statusCode,409);
});
