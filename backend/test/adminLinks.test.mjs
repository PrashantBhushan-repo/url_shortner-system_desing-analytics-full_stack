import assert from 'node:assert/strict';
import {mock,test} from 'node:test';

let calls,records,total,failure;
mock.module('../src/config/prismaClient.js',{defaultExport:{
  url:{findMany:args=>{calls.push(['find',args]);return Promise.resolve(records);},count:args=>{calls.push(['count',args]);return Promise.resolve(total);}},
  $transaction:async values=>{if(failure)throw failure;return Promise.all(values);},
}});
mock.module('../src/utils/mailer.js',{namedExports:{sendEmail:async()=>{}}});
mock.module('../src/middlewares/auth.middleware.js',{namedExports:{invalidateUserStatusCache:async()=>{}}});
const {listUrlsAdmin}=await import('../src/controllers/admin.controller.js');
async function call(query={}){
 calls=[];records=[{id:42n,custom_domain_id:null,short_code:'qa',_count:{clicks:7}},{id:43n,custom_domain_id:5n,short_code:'zero',_count:{clicks:0}}];total=2;
 let result,error,status;
 await listUrlsAdmin({query},{status(value){status=value;return this;},json(value){result=value;}},value=>{error=value;});
 return {result,error,status};
}
test('admin link status filters accept UI uppercase and existing lowercase values',async()=>{
 for(const [status,expected] of [['ACTIVE',true],['active',true],['INACTIVE',false],['inactive',false]]){
  const response=await call({status});assert.equal(response.status,200);
  assert.equal(calls[0][1].where.is_active,expected);assert.deepEqual(calls[0][1].where,calls[1][1].where);
 }
 await call();assert.deepEqual(calls[0][1].where,{});
 for(const status of ['deleted',['ACTIVE'],{value:'ACTIVE'}]){const response=await call({status});assert.equal(response.error.statusCode,400);assert.equal(calls.length,0);}
});
test('admin links return actual click counts including zero with serializable IDs and paginated search',async()=>{
 const {result}=await call({page:'2',limit:'10',search:'qa'});
 assert.deepEqual(calls[0][1].include._count,{select:{clicks:true}});
 assert.equal(calls[0][1].skip,10);assert.equal(calls[0][1].take,10);
 assert.equal(calls[0][1].where.OR[1].short_code.contains,'qa');
 assert.deepEqual(result.data.map(row=>row.clicks_count),[7,0]);
 assert.deepEqual(result.data.map(row=>row.id),['42','43']);assert.equal(result.data[1].custom_domain_id,'5');
 assert.equal('_count' in result.data[0],false);assert.doesNotThrow(()=>JSON.stringify(result));
 assert.equal(result.pagination.total,2);
});
test('database failures propagate instead of returning invented redirect counts',async()=>{
 failure=new Error('database unavailable');
 try{const response=await call();assert.equal(response.error,failure);assert.equal(response.result,undefined);}finally{failure=null;}
});
