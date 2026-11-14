import { randomUUID, createHmac } from 'node:crypto';
import { AssistantGatewayError } from '../gateway/errors.js';
import { hasTool } from '../tools/registry.js';

const CLAIM=`
local owner=redis.call('HGET',KEYS[1],'owner')
if owner and owner~=ARGV[1] then return {'denied'} end
if not owner then redis.call('HSET',KEYS[1],'owner',ARGV[1],'revision','0','state','{}') end
redis.call('EXPIRE',KEYS[1],1200)
return {'ok',redis.call('HGET',KEYS[1],'revision'),redis.call('HGET',KEYS[1],'state')}`;

// SAVE Lua script — returns:
//   1  → saved successfully (revision incremented)
//   0  → revision mismatch or owner mismatch (optimistic concurrency miss)
//  -1  → turn limit reached: this was the 20th turn. The key is kept as a
//        closed tombstone (revision 20, state cleared) until TTL so load()
//        rejects the ID with CONVERSATION_LIMIT; deleting it would let the same
//        ID silently restart at revision 0.
//
// Returning -1 (instead of the old silent 0) lets the JS layer distinguish
// "limit reached" from "concurrent write conflict" and surface the right error.
const SAVE=`
if redis.call('HGET',KEYS[1],'owner')~=ARGV[1] or redis.call('HGET',KEYS[1],'revision')~=ARGV[2] then return 0 end
if tonumber(ARGV[2])>=19 then redis.call('HSET',KEYS[1],'revision','20','state','{}');redis.call('EXPIRE',KEYS[1],1200);return -1 end
redis.call('HSET',KEYS[1],'revision',tonumber(ARGV[2])+1,'state',ARGV[3]);redis.call('EXPIRE',KEYS[1],1200);return 1`;

export const ownerHash=(secret,actor,networkKey,{budget=false}={})=>{
  if(actor?.kind==='guest'&&!networkKey) throw new AssistantGatewayError('CONTEXT_UNAVAILABLE',503,'Conversation identity is not available.');
  const identity=actor.kind==='user'?['user',actor.userId,...(budget?[]:[actor.sessionId,actor.tokenVersion])]:['guest',networkKey];
  return createHmac('sha256',secret).update(JSON.stringify(identity)).digest('hex');
};
function validState(state) {
  if(!state||typeof state!=='object'||Array.isArray(state)) return false;
  if(!Object.keys(state).every(key=>['lastTool','lastLinkId','lastRange','lastArticleId'].includes(key))||Object.values(state).some(value=>typeof value!=='string'||value.length>80)) return false;
  if(state.lastLinkId&&(!/^[1-9][0-9]{0,18}$/.test(state.lastLinkId)||BigInt(state.lastLinkId)>9223372036854775807n)) return false;
  if(state.lastRange&&!['24h','7d','30d'].includes(state.lastRange)) return false;
  if(state.lastArticleId&&!/^[a-z][a-z0-9-]{1,63}$/.test(state.lastArticleId)) return false;
  // Any registered tool (built-in or plugin) is a valid typed reference.
  if(state.lastTool&&!hasTool(state.lastTool)) return false;
  return true;
}
export class ConversationStore {
  constructor({client,secret,prefix='assistant:v2:conversation:'}) {this.client=client;this.secret=secret;this.prefix=prefix;}
  async load({id=randomUUID(),actor,networkKey}) {
    if(!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid conversation ID');
    const owner=ownerHash(this.secret,actor,networkKey);let reply;
    try {reply=await this.client.eval(CLAIM,1,this.prefix+id,owner);}catch {throw new AssistantGatewayError('CONTEXT_UNAVAILABLE',503,'Conversation context is unavailable.');}
    if(reply[0]!=='ok') throw new AssistantGatewayError('CONVERSATION_UNAVAILABLE',409,'Start a new conversation for this account and session.');
    let state;try{state=JSON.parse(reply[2]);}catch{throw new AssistantGatewayError('CONTEXT_UNAVAILABLE',503,'Conversation context is invalid.');}
    if(Number(reply[1])>=20) throw new AssistantGatewayError('CONVERSATION_LIMIT',409,'This conversation has reached its turn limit. Start a new conversation.');
    // Only small typed references are trusted from Redis; no stored model prose.
    if(!validState(state)||Buffer.byteLength(reply[2])>1000) throw new AssistantGatewayError('CONTEXT_UNAVAILABLE',503,'Conversation context is invalid.');
    return {id,owner,revision:String(reply[1]),state};
  }

  /**
   * Persists the new conversation state atomically.
   *
   * Returns an object so callers can distinguish three outcomes:
   *   { saved: true,  limitReached: false } — state written, revision incremented
   *   { saved: false, limitReached: false } — optimistic concurrency miss (safe to ignore)
   *   { saved: false, limitReached: true  } — revision ≥20; key deleted; client must
   *                                           start a new conversation (surface as 409)
   */
  async save(context,state) {
    const text=JSON.stringify(state);
    if(!validState(state)||Buffer.byteLength(text)>1000) return {saved:false,limitReached:false};
    let result;
    try {result=Number(await this.client.eval(SAVE,1,this.prefix+context.id,context.owner,context.revision,text));}
    catch{return {saved:false,limitReached:false};}
    if(result===1)  return {saved:true,  limitReached:false};
    if(result===-1) return {saved:false, limitReached:true};
    return {saved:false,limitReached:false};
  }
}
