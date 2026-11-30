import pg from 'pg';
import { ConversationStore,ownerHash } from '../conversation/store.js';
import { HistoryStore } from '../conversation/historyStore.js';
import { loadPackagedCorpus } from '../knowledge/corpus.js';
import { embeddingProfile } from '../knowledge/embeddings.js';
import { KnowledgeStore } from '../knowledge/store.js';
import { createKnowledgeRetriever } from '../knowledge/retrieve.js';
import { DurableUsageBudget } from './budget.js';
import { createRuntimeGemini } from './gemini.js';
import { createSimulatedGeminiFetch, simulatedOptionsFromEnv, simulatedProviderEnabled } from './simulatedGemini.js';
import { createGroundedAnswerer } from './grounding.js';
import { AnswerCache } from './answerCache.js';
import { RedisQueryEmbeddingCache } from '../knowledge/queryEmbeddingCache.js';
import { createToolPlanner } from '../routing/planner.js';
import { logger } from '../../telemetry/logger.js';

export async function createGenerationRuntime({db,redis,secret,settings,database,threads=null,env=process.env}) {
  if(typeof secret!=='string'||secret.length<32) throw Error('A strong server secret is required for scoped context and accounting');
  const corpus=await loadPackagedCorpus();
  const conversation={store:new ConversationStore({client:redis,secret}),articles:corpus.articles};
  // ── Conversation history store ─────────────────────────────────────────────
  // Provisioned unconditionally so the history key is always available even
  // when generation is disabled (the historyStore is just never called in that
  // case because grounding.js is never reached).
  const historyStore=new HistoryStore({client:redis});
  if(!settings.enabled) return {conversation,historyStore,close:async()=>{}};
  const profile=embeddingProfile({model:env.ASSISTANT_EMBEDDING_MODEL||'gemini-embedding-001',dimensions:Number(env.ASSISTANT_EMBEDDING_DIMENSIONS||768),revision:env.ASSISTANT_EMBEDDING_REVISION||'1'});
  const budget=new DurableUsageBudget({db,settings});
  // Load tests only: replace the network call to Gemini with a local simulation (generation/simulatedGemini.js).
  // Everything else (budget, circuit breaker, retries, validation, streaming) still runs. Needs an explicit
  // acknowledgement, and is logged loudly, so it can never be switched on for real users by accident.
  const simulated=simulatedProviderEnabled(env);
  if(simulated) logger.warn('assistant.provider.simulated',{message:'ASSISTANT_PROVIDER=simulated: answers come from a local simulation, not Gemini. Load testing only.'});
  const provider=createRuntimeGemini({settings,embeddingProfile:profile,budget,
    ...(simulated?{fetchImpl:createSimulatedGeminiFetch(simulatedOptionsFromEnv(env))}:{}),
    generationKey:simulated?'simulated':env.GEMINI_GENERATION_API_KEY||env.GEMINI_API_KEY||env.GEMINI_EMBEDDING_API_KEY,
    embeddingKey:simulated?'simulated':env.GEMINI_EMBEDDING_API_KEY||env.GEMINI_API_KEY,
    onDiagnostic:event=>logger.warn('assistant.provider.failure',{status_code:event.httpStatus,error_type:event.reason,outcome:event.kind})});
  const readUrl=env.ASSISTANT_KNOWLEDGE_READ_DATABASE_URL||database.connectionString;
  const pool=new pg.Pool({...(readUrl?{connectionString:readUrl}:{host:database.host,port:database.port,database:database.name,user:database.user,password:database.password}),
    max:3,connectionTimeoutMillis:2000,idleTimeoutMillis:10000,statement_timeout:5000,query_timeout:5500,options:'-c default_transaction_read_only=on'});
  pool.on('error',()=>{});
  // The active-release pointer changes only on an operator activation, but was
  // read ~4× per question. A short TTL cache removes those round trips; the
  // hybrid search SQL still re-checks the pointer in its own statement snapshot.
  const store=cachedActiveRelease(new KnowledgeStore(pool),Number(env.ASSISTANT_RELEASE_CACHE_MS||5000));
  // B4: question embeddings shared through Redis by all instances (0 = off). Default 7 days; keyed by embedding profile.
  const embeddingTtl=Number(env.ASSISTANT_QUERY_EMBEDDING_CACHE_TTL_SECONDS??604800);
  if(!Number.isSafeInteger(embeddingTtl)||embeddingTtl<0||embeddingTtl>2592000) throw Error('ASSISTANT_QUERY_EMBEDDING_CACHE_TTL_SECONDS must be an integer between 0 and 2592000');
  const retrieve=createKnowledgeRetriever({store,sharedCache:new RedisQueryEmbeddingCache({client:redis,ttlSeconds:embeddingTtl}),embedder:{profile,embed:async(texts,{context})=>{
    if(texts.length!==1) throw Error('Runtime query embedding must contain one text');return [await provider.embedQuery(texts[0],context)];
  }}});

  const scope=(actor,networkKey)=>ownerHash(secret,actor,networkKey,{budget:true});

  // One answerer serves both /chat and /stream (stream passes onDelta).
  // B3: repeated stateless help questions are served from Redis (0 = off). Default 24 h; a new knowledge release,
  // model or prompt changes the key, so stale answers are never served.
  const answerTtl=Number(env.ASSISTANT_ANSWER_CACHE_TTL_SECONDS??86400);
  if(!Number.isSafeInteger(answerTtl)||answerTtl<0||answerTtl>604800) throw Error('ASSISTANT_ANSWER_CACHE_TTL_SECONDS must be an integer between 0 and 604800');
  const answerCache=new AnswerCache({client:redis,ttlSeconds:answerTtl,fingerprint:`${provider.answerFingerprint}${simulated?':simulated':''}`});
  // ^ simulated and real answers never share cache entries, even on the same model, prompt and release.
  // A3/B5: token budget for prior turns (conversation/memory.js). Older turns become a short summary note.
  const historyTokenBudget=Number(env.ASSISTANT_HISTORY_TOKEN_BUDGET??800);
  if(!Number.isSafeInteger(historyTokenBudget)||historyTokenBudget<0||historyTokenBudget>4000) throw Error('ASSISTANT_HISTORY_TOKEN_BUDGET must be an integer between 0 and 4000');
  const answer=createGroundedAnswerer({corpus,store,retrieve,provider,budget,scope,historyStore,answerCache,historyTokenBudget,
    threadHistory:threads?({userId,threadId})=>threads.recentTurns(userId,threadId):null});

  // ── Registry-driven planner (LLM function calling) ────────────────────────
  // Fires only when the regex router returns outside_scope. Tool declarations
  // come from the tool registry (incl. plugins) and the docs function lists
  // the packaged article titles, so new tools/knowledge need no routing code.
  // Budget-accounted like every provider call; 4 s timeout.
  const planner=createToolPlanner({provider,articles:corpus.articles,timeoutMs:Number(env.ASSISTANT_PLANNER_TIMEOUT_MS||4000),
    onError:event=>logger.warn('assistant.planner.failure',event)});

  // provider is exported so index.js can wire synthesizeToolResult into handler.js
  // without handler.js knowing about Gemini internals; scope gives the handler
  // the same HMAC actor hash the budget requires.
  // retrieve is shared with other surfaces (MCP search_knowledge_base) through knowledge/sharedSearch.js (A4).
  return {conversation,answer,planner,scope,historyStore,provider,corpus,retrieve,close:()=>pool.end()};
}

/** Wraps a KnowledgeStore so active() is cached for ttlMs (single-flight). */
export function cachedActiveRelease(store,ttlMs=5000) {
  if(!Number.isFinite(ttlMs)||ttlMs<0||ttlMs>60000) throw Error('Invalid ASSISTANT_RELEASE_CACHE_MS');
  let value=null,expiresAt=0,inflight=null;
  const wrapper=Object.create(store);
  wrapper.active=async()=>{
    if(ttlMs&&Date.now()<expiresAt) return value;
    inflight??=store.active().then(result=>{value=result;expiresAt=Date.now()+ttlMs;return result;}).finally(()=>{inflight=null;});
    return inflight;
  };
  return wrapper;
}
