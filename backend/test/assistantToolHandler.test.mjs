import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createAssistantHandler } from '../src/assistant/handler.js';
import { validateAssistantRequest } from '../src/assistant/gateway/request.js';
import { AssistantGatewayError } from '../src/assistant/gateway/errors.js';

test('enabled tool handler routes structured results and keeps plain yes non-executable',async()=>{
  const calls=[];let confirm=false;
  const handler=createAssistantHandler({allowedOrigins:['https://example.com'],getExecutor:async()=>({execute:async input=>{
    calls.push(input);return confirm?{status:'confirmation_required',confirmationToken:'a'.repeat(64)}:{status:'completed',link:{id:'1'}};
  }})});
  const actor={kind:'user',userId:'synthetic-user'},conversationId=randomUUID(),execution={idempotencyKey:randomUUID()};
  const input=validateAssistantRequest({message:'shorten https://example.com',conversationId,execution});
  const result=await handler({input,actor});assert.equal(result.success,true);assert.equal(calls[0].execution.idempotencyKey,execution.idempotencyKey);
  confirm=true;
  const prepared=await handler({input:{message:'deactivate link id 1',conversationId,execution},actor});assert.equal(prepared.code,'CONFIRMATION_REQUIRED');
  const count=calls.length;await handler({input:{message:'yes',conversationId,execution:{...execution,confirmationToken:'a'.repeat(64)}},actor});assert.equal(calls.length,count);
});
test('operation context cannot introduce identity, arbitrary tools or unknown confirmation fields',()=>{
  const valid={message:'show my links',conversationId:randomUUID(),execution:{idempotencyKey:randomUUID(),confirmationToken:'a'.repeat(64)}};
  assert.equal(validateAssistantRequest(valid).execution.idempotencyKey,valid.execution.idempotencyKey);
  for(const execution of [{...valid.execution,userId:'another-account'},{...valid.execution,tool:'arbitrary'},{...valid.execution,confirmationToken:'yes'},{idempotencyKey:'not-a-uuid'}]) assert.throws(()=>validateAssistantRequest({...valid,execution}));
});
test('tool failures retain correct HTTP status and never turn into fake success',async()=>{
  const handler=createAssistantHandler({getExecutor:async()=>({execute:async()=>{throw new AssistantGatewayError('LINK_NOT_FOUND',404,'This link is not available in your account.');}})});
  const result=await handler({input:{message:'show details for link id 1'},actor:{kind:'user',userId:'user'}});
  assert.equal(result.httpStatus,404);assert.equal(result.success,false);assert.equal(result.code,'LINK_NOT_FOUND');
});
