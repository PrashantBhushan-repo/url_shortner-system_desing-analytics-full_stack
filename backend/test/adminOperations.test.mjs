import assert from 'node:assert/strict';
import {mock,test} from 'node:test';
let auditArgs,loginArgs,loginReads,failAudit=false,request,event,providerCalls=0,webhookCalls=0,plan,sub,refundFailure=false;
mock.module('../src/config/config.js',{namedExports:{config:{razorpay:{}}}});
mock.module('../src/config/redisClient.js',{namedExports:{getRedisClient:()=>null,isRedisReady:()=>false}});
mock.module('../src/utils/mailer.js',{namedExports:{sendEmail:async()=>{}}});
mock.module('../src/middlewares/auth.middleware.js',{namedExports:{invalidateUserStatusCache:async()=>{}}});
mock.module('../src/services/planLimitService.js',{namedExports:{invalidateSubscriptionCache:async()=>{}}});
mock.module('../src/controllers/payments.controller.js',{namedExports:{processWebhookPayload:async()=>{webhookCalls++;}}});
mock.module('../src/services/billing.service.js',{namedExports:{syncBillingPayment:async()=>{},requestAdministrativeRefund:async()=>{providerCalls++;if(refundFailure)throw Error('Provider unavailable');return {status:'PENDING'};}}});
const db={
 user:{findMany:async()=>[{id:'admin-a',name:'Administrator',email:'admin@example.invalid'}]},
 adminAuditLog:{findMany:async args=>{auditArgs=args;if(failAudit)throw Error('Audit unavailable');return [];},count:async()=>0},
 loginEvent:{findMany:async args=>{loginReads++;loginArgs=args;return [];},count:async()=>150},
 approvalRequest:{findUnique:async()=>request,update:async({data})=>Object.assign(request,data)},
 payment:{findUnique:async()=>({id:'payment-fixture'})},
 subscription:{findUnique:async()=>sub,update:async({data})=>Object.assign(sub,data)},
 plan:{findUnique:async()=>plan},
 webhookEvent:{findUnique:async()=>event},
 $executeRaw:async()=>1,
};
let queue=Promise.resolve();
db.$transaction=fn=>{const job=queue.then(async()=>{const before=structuredClone(request),oldSub=structuredClone(sub);try{return await fn(db);}catch(error){request=before;sub=oldSub;throw error;}});queue=job.catch(()=>{});return job;};
mock.module('../src/config/prismaClient.js',{defaultExport:db});
const {listAuditLogsAdmin}=await import('../src/controllers/admin.controller.js');
const {decideApprovalAdmin}=await import('../src/controllers/adminBilling.controller.js');
const {reprocessWebhookEvent}=await import('../src/controllers/adminBusiness.controller.js');
async function call(fn,{query={},body={},userId='admin-b'}={}){let result,error;const req={params:{id:'fixture'},query,body,user:{id:userId,email:'approver@example.invalid'}};await fn(req,{status(){return this;},json(value){result=value;}},value=>{error=value;});return {result,error,req};}
test('audit filters apply to login events, retain full counts beyond 100, and propagate database failures',async()=>{
 loginReads=0;
 await call(listAuditLogsAdmin,{query:{includeLogins:'true',action:'coupon.create'}});assert.equal(loginReads,0);
 await call(listAuditLogsAdmin,{query:{includeLogins:'true',targetType:'Payment'}});assert.equal(loginReads,0);
 let response=await call(listAuditLogsAdmin,{query:{includeLogins:'true',action:'auth.login_failed',adminId:'admin-a',page:'12',limit:'10',search:'Administrator'}});
 assert.equal(loginArgs.where.success,false);assert.deepEqual(loginArgs.where.userId,{in:['admin-a']});
 assert.ok(loginArgs.where.OR.some(clause=>clause.userId?.in.includes('admin-a')));
 assert.equal(loginArgs.take,120);assert.equal(auditArgs.take,120);assert.equal(response.result.pagination.total,150);
 failAudit=true;response=await call(listAuditLogsAdmin,{query:{includeLogins:'true'}});assert.equal(response.error.message,'Audit unavailable');failAudit=false;
});
const reset=()=>{request={id:'fixture',action:'payment.refund',status:'PENDING',requester_id:'admin-a',target_id:'payment-fixture',reason:'Original request',payload:{amount:100,reason:'Fixture'}};providerCalls=0;refundFailure=false;};
test('approval rejects self-decisions and unsupported actions without executing a payment',async()=>{
 reset();assert.equal((await call(decideApprovalAdmin,{body:{status:'APPROVED'},userId:'admin-a'})).error.statusCode,403);assert.equal(providerCalls,0);
 request.action='unknown.action';assert.equal((await call(decideApprovalAdmin,{body:{status:'APPROVED'}})).error.statusCode,400);assert.equal(request.status,'PENDING');
});
test('concurrent approval decisions execute once, preserve requester reason, and record audit metadata',async()=>{
 reset();const responses=await Promise.all([call(decideApprovalAdmin,{body:{status:'APPROVED'}}),call(decideApprovalAdmin,{body:{status:'APPROVED'}})]);
 assert.equal(providerCalls,1);assert.equal(responses.filter(r=>r.result).length,1);assert.equal(responses.find(r=>r.error).error.statusCode,409);
 assert.equal(request.reason,'Original request');assert.equal(responses.find(r=>r.result).req.auditMetadata.decision,'APPROVED');
});
test('provider errors roll approval back; rejection does not call provider; plan changes validate before commit',async()=>{
 reset();refundFailure=true;assert.ok((await call(decideApprovalAdmin,{body:{status:'APPROVED'}})).error);assert.equal(request.status,'PENDING');
 reset();assert.equal((await call(decideApprovalAdmin,{body:{status:'REJECTED'}})).result.data.status,'REJECTED');assert.equal(providerCalls,0);
 reset();request.action='subscription.change_plan';request.payload={planKey:'pro',billingCycle:'INVALID'};plan={id:'pro',is_active:true};sub={user_id:'owner',billing_cycle:'MONTHLY'};
 assert.equal((await call(decideApprovalAdmin,{body:{status:'APPROVED'}})).error.statusCode,400);assert.equal(request.status,'PENDING');
 request.payload.billingCycle='MONTHLY';assert.equal((await call(decideApprovalAdmin,{body:{status:'APPROVED'}})).result.data.status,'APPROVED');assert.equal(sub.plan_id,'pro');
});
test('webhook retry processes only incomplete events; completed events are idempotent',async()=>{
 webhookCalls=0;event={id:'fixture',event_id:'evt_fixture',event_type:'payment.captured',payload:{},processed:true};
 assert.equal((await call(reprocessWebhookEvent)).result.success,true);assert.equal(webhookCalls,0);
 event.processed=false;assert.equal((await call(reprocessWebhookEvent)).result.success,true);assert.equal(webhookCalls,1);
 event=null;assert.equal((await call(reprocessWebhookEvent)).error.statusCode,404);
});
