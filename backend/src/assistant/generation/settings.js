import { simulatedProviderEnabled } from './simulatedGemini.js';
const integer=(env,key,fallback,min,max)=>{
  const value=env[key]??String(fallback);
  if(!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)<min||Number(value)>max) throw Error(`Invalid ${key}`);
  return Number(value);
};
const flag=(env,key)=>{const value=env[key]||'false';if(!['true','false'].includes(value))throw Error(`Invalid ${key}`);return value==='true';};
export function generationSettings(env=process.env) {
  const enabled=flag(env,'ASSISTANT_GENERATION_ENABLED');
  const model=env.ASSISTANT_GENERATION_MODEL||'gemini-3.5-flash-lite';
  if(model!=='gemini-3.5-flash-lite') throw Error('The selected generation model needs a reviewed adapter/profile');
  const settings={enabled,model,conversationEnabled:flag(env,'ASSISTANT_CONVERSATION_ENABLED'),
    timeoutMs:integer(env,'ASSISTANT_PROVIDER_TIMEOUT_MS',10000,1000,15000),
    circuitFailureThreshold:integer(env,'ASSISTANT_PROVIDER_CIRCUIT_FAILURES',5,1,100),
    circuitCooldownMs:integer(env,'ASSISTANT_PROVIDER_CIRCUIT_COOLDOWN_MS',30000,1000,600000),
    outputTokens:integer(env,'ASSISTANT_GENERATION_OUTPUT_TOKENS',512,128,1024),
    globalTokens:integer(env,'ASSISTANT_DAILY_TOKEN_BUDGET',0,0,1000000000),
    globalCost:integer(env,'ASSISTANT_DAILY_COST_MICROS',0,0,1000000000),
    actorTokens:integer(env,'ASSISTANT_ACTOR_DAILY_TOKEN_BUDGET',0,0,1000000000),
    actorCost:integer(env,'ASSISTANT_ACTOR_DAILY_COST_MICROS',0,0,1000000000),
    inputRate:integer(env,'ASSISTANT_INPUT_MICROS_PER_MILLION',0,0,1000000000),
    outputRate:integer(env,'ASSISTANT_OUTPUT_MICROS_PER_MILLION',0,0,1000000000),
    embeddingRate:integer(env,'ASSISTANT_EMBEDDING_MICROS_PER_MILLION',0,0,1000000000),
    // Optional price for prompt-cache hits (A6). 0 = not configured: cached tokens cost the full input rate.
    cachedInputRate:integer(env,'ASSISTANT_CACHED_INPUT_MICROS_PER_MILLION',0,0,1000000000),
  };
  // The simulated provider (load tests) needs no real keys; budgets and rates are still required so accounting runs.
  const keysNeeded=!simulatedProviderEnabled(env);
  if(enabled&&((keysNeeded&&!(env.GEMINI_GENERATION_API_KEY||env.GEMINI_API_KEY||env.GEMINI_EMBEDDING_API_KEY))||(keysNeeded&&!(env.GEMINI_EMBEDDING_API_KEY||env.GEMINI_API_KEY))||!settings.globalTokens||!settings.globalCost||!settings.actorTokens||!settings.actorCost||!settings.inputRate||!settings.outputRate||!settings.embeddingRate)) throw Error('Explicit provider keys, reviewed rates and global/actor budgets are required before enabling generation');
  return Object.freeze(settings);
}
