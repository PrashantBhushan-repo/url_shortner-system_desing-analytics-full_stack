import assert from 'node:assert/strict';
import {test} from 'node:test';
import {capturedPaymentEntity,refundTimeline,subscriptionCohorts} from '../src/services/financeReports.js';
const now=new Date('2026-11-03T10:00:00Z');
const active={status:'ACTIVE',started_at:new Date('2026-08-01Z'),current_period_end:new Date('2027-08-01Z')};
const user=subscriptions=>({createdAt:new Date('2026-08-01Z'),subscriptions});
test('cohorts measure month-end coverage, deduplicate renewals, and preserve past coverage after cancellation',()=>{
 const canceled={...active,status:'CANCELED',canceled_at:new Date('2026-10-15Z')};
 const row=subscriptionCohorts([user([active,active]),user([canceled])],now)[0];
 assert.deepEqual(row,{cohort:'Aug 2026',size:2,m0:100,m1:100,m2:50,m3:50});
 const scheduled={...active,canceled_at:new Date('2026-08-10Z'),cancel_at_period_end:true};
 assert.equal(subscriptionCohorts([user([scheduled])],now)[0].m1,100);
 const expired={...active,status:'EXPIRED',current_period_end:new Date('2026-10-01Z')};
 assert.equal(subscriptionCohorts([user([expired])],now)[0].m2,0);
 const delayed={...active,started_at:new Date('2026-10-01Z')};
 assert.equal(subscriptionCohorts([user([delayed])],now)[0].m1,0);
});
test('future retention cells are unknown, current month uses now, and empty cohorts stay empty',()=>{
 const row=subscriptionCohorts([{createdAt:new Date('2026-10-10Z'),subscriptions:[active]}],now)[0];
 assert.equal(row.m1,100);assert.equal(row.m2,null);assert.equal(row.m3,null);
 assert.deepEqual(subscriptionCohorts([],now),[]);
});
test('refunds use first confirmation month, count partial refunds once, and expose undated history',()=>{
 const entity={id:'rfnd_1',payment_id:'pay_1',amount:2500};
 const event={payload:{payload:{refund:{entity}}},received_at:new Date('2026-10-31T23:59:59Z')};
 const result=refundTimeline([
  {id:'r1',payment_id:'p1',gateway_refund_id:'rfnd_1',amount:2500,processed_at:new Date('2026-11-01Z')},
  {id:'legacy',payment_id:'p2',gateway_refund_id:'rfnd_legacy',amount:500,processed_at:null},
 ],[event,{...event,received_at:now},{payload:{refund:{entity:{...entity,id:'rfnd_2',amount:1000}}},received_at:now}],
 [{id:'p1',gateway_payment_id:'pay_1',refunded_amount:3500},{id:'p2',gateway_payment_id:'pay_2',refunded_amount:500}],now);
 assert.equal(result.refunds.find(row=>row.month==='Oct 2026').refunded,2500);
 assert.equal(result.refunds.find(row=>row.month==='Nov 2026').refunded,1000);
 assert.equal(result.refundReporting.unattributedAmount,500);
 assert.equal(result.refunds.length,12);
});
test('reconciliation understands standard and historical webhook shapes without manufacturing identifiers',()=>{
 const entity={id:'pay_1',order_id:'order_1'};
 for(const payload of [{payload:{payment:{entity}}},{payment:{entity}},{entity}])assert.equal(capturedPaymentEntity(payload),entity);
 assert.deepEqual(capturedPaymentEntity({}),{});
  assert.deepEqual(capturedPaymentEntity(null),{});
});
