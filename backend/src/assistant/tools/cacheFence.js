import { CACHE_FENCE, CACHE_UNFENCE, cacheKeys } from '../../services/urlCacheProtocol.js';
import { forgetRedirects } from '../../services/redirectMemoryCache.js';
import { AssistantGatewayError } from '../gateway/errors.js';
export function createCacheFence(client, forget = forgetRedirects) {
  let cursor='0', pending=[];
  const run=async(script,code,operation)=>{
    if(!/^[A-Za-z0-9_-]{1,64}$/.test(code)||!operation) throw Error('Invalid cache fence');
    try {
      if(client.status!=='ready') throw Error('Redis unavailable');
      if(Number(await client.eval(script,3,...cacheKeys(code),operation))!==1) throw Error('Fence conflict');
    } catch {throw new AssistantGatewayError('CACHE_WRITE_UNAVAILABLE',503,'This link cannot be changed safely right now. Please retry with the same idempotency key.');}
    // The Redis entry is gone; every backend process drops its in-memory copy as well (C19).
    await forget([code]);
  };
  return {fence:(code,id)=>run(CACHE_FENCE,code,id),clear:(code,id)=>run(CACHE_UNFENCE,code,id),
    async fences() {
      if(client.status!=='ready') return [];
      if(!pending.length) {const page=await client.scan(cursor,'MATCH','short-write:*','COUNT',20);cursor=page[0];pending=page[1];}
      const keys=pending.splice(0,20);if(!keys.length) return [];
      const owners=await client.mget(...keys);
      return keys.flatMap((key,index)=>/^[a-f0-9-]{36}$/.test(owners[index]||'')?[{code:key.slice('short-write:'.length),id:owners[index]}]:[]);
    }};
}
