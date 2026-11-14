import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mock,test} from 'node:test';
import {config} from '../src/config/config.js';
import {PrismaClient} from '../src/generated/prisma/index.js';

test('local PostgreSQL serializes independent approval decisions and preserves the losing decision',async t=>{
 const host=config.db.connectionString?new URL(config.db.connectionString).hostname:config.db.host;
 if(!['localhost','127.0.0.1','::1'].includes(host)){t.skip('Local database fixtures only');return;}
 const prisma=new PrismaClient();const id=randomUUID();let created=false;
 try{
  mock.module('../src/config/prismaClient.js',{defaultExport:prisma});
  mock.module('../src/config/redisClient.js',{namedExports:{getRedisClient:()=>null,isRedisReady:()=>false}});
  mock.module('../src/services/planLimitService.js',{namedExports:{invalidateSubscriptionCache:async()=>{}}});
  mock.module('../src/services/billing.service.js',{namedExports:{syncBillingPayment:async()=>{},requestAdministrativeRefund:async()=>{throw Error('Provider calls forbidden in this fixture');}}});
  const {decideApprovalAdmin}=await import('../src/controllers/adminBilling.controller.js');
  await prisma.approvalRequest.create({data:{id,action:'fixture.reject_only',target_id:id,payload:{},requester_id:'qa-requester',requester_email:'requester@example.invalid',reason:'Isolated concurrency test'}});created=true;
  async function decide(userId){let result,error;await decideApprovalAdmin({params:{id},body:{status:'REJECTED',reason:'Fixture rejected'},user:{id:userId,email:'approver@example.invalid'}},{status(){return this;},json(value){result=value;}},value=>{error=value;});return {result,error};}
  const results=await Promise.all([decide('qa-a'),decide('qa-b')]);
  assert.equal(results.filter(row=>row.result).length,1);assert.equal(results.find(row=>row.error).error.statusCode,409);
  const saved=await prisma.approvalRequest.findUnique({where:{id}});assert.equal(saved.status,'REJECTED');assert.ok(['qa-a','qa-b'].includes(saved.approver_id));
 }finally{if(created)await prisma.approvalRequest.delete({where:{id}});await prisma.$disconnect();}
});
