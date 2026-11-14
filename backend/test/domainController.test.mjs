import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
let record, records, lookups, attached;
mock.module('node:dns/promises',{namedExports:{Resolver:class { async resolveTxt(){lookups++;return records;} }}});
mock.module('../src/config/config.js',{namedExports:{config:{baseUrl:'https://pburls.online',nodeEnv:'production'}}});
mock.module('../src/config/prismaClient.js',{defaultExport:{
  customDomain:{
    count:async()=>record?1:0,
    create:async({data})=>record={id:5n,verified:false,tls_ready:false,...data},
    findFirst:async({where})=>record?.user_id===where.user_id?record:null,
    update:async({data})=>record={...record,...data},
    findMany:async({where})=>record?.user_id===where.user_id?[record]:[],
    delete:async()=>{record=null;},
  },url:{count:async()=>attached},
}});
const {createDomain,verifyDomain,listDomains,deleteDomain}=await import('../src/controllers/domain.controller.js');
beforeEach(()=>{record=null;records=[];lookups=0;attached=0;});
async function call(action,user='owner',body={}){let result,error;await action({params:{id:'5'},body,user:{id:user}},{status(){return this;},json(value){result=value;}},failure=>{error=failure;});return {result,error};}
test('registration returns exact DNS instructions; wrong TXT cannot mark a domain verified',async()=>{
  const added=await call(createDomain,'owner',{domain:'go.brand.com'});
  assert.equal(added.result.data.ready,false);assert.equal(added.result.data.dns.cnameTarget,'pburls.online');
  assert.equal(added.result.data.dns.txtName,'_pburls-challenge.go.brand.com');
  records=[['wrong']];const failed=await call(verifyDomain);assert.equal(failed.error.statusCode,409);assert.equal(record.verified,false);
  records=[[record.verification_token]];const verified=await call(verifyDomain);
  assert.equal(verified.result.data.verified,true);assert.equal(verified.result.data.ready,false);
  assert.equal(verified.result.data.status,'https_pending');
});
test('another account cannot verify, list or delete a hostname',async()=>{
  await call(createDomain,'owner',{domain:'go.brand.com'});
  assert.equal((await call(verifyDomain,'other')).error.statusCode,404);assert.equal(lookups,0);
  assert.deepEqual((await call(listDomains,'other')).result.data,[]);
  assert.equal((await call(deleteDomain,'other')).error.statusCode,404);assert.ok(record);
});
test('attached links prevent deletion; detached domain can be removed',async()=>{
  await call(createDomain,'owner',{domain:'go.brand.com'});attached=1;
  assert.equal((await call(deleteDomain)).error.statusCode,409);assert.ok(record);
  attached=0;assert.equal((await call(deleteDomain)).result.success,true);assert.equal(record,null);
});
