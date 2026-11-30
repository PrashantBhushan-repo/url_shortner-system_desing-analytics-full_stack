import { z } from 'zod';
import { AssistantGatewayError } from '../gateway/errors.js';
import { routingResponse } from '../responses/composeRoutingResponse.js';
import { createConversationMemory, DEFAULT_HISTORY_TOKEN_BUDGET } from '../conversation/memory.js';
import { createStreamRedactor, filterOutput } from './outputFilter.js';
import { containsPrivateInput, PRIVATE_INPUT_MESSAGE } from '../routing/privateInput.js';
import { createLexicalSearch } from '../knowledge/approvedSearch.js';
import { timed } from '../telemetry/stages.js';
import { logger } from '../../telemetry/logger.js';

/**
 * Knowledge engine — grounded answers over the approved, versioned corpus.
 *
 * Pipeline (one LLM generation call on the fast path):
 *
 *   privacy preflight ─► active release (cached) ─┬─► retrieve (embed + hybrid search)
 *                                                  └─► load owner-scoped history   (parallel)
 *   ─► assemble evidence (primary sections + mandatory limits/boundaries/eligibility)
 *   ─► provider.streamGroundedAnswer   numbered evidence → answer with [n] citations
 *        • deltas forwarded to `onDelta` as they arrive (SSE streaming)
 *        • "INSUFFICIENT_EVIDENCE" sentinel → honest abstention, never streamed
 *   ─► citations parsed from [n] markers → sources (only real evidence IDs)
 *
 * Providers without streamGroundedAnswer (older adapters, test doubles) use the
 * legacy two-step path: selectEvidence (LLM) → synthesizeAnswer (LLM).
 */

const selection=z.object({insufficientEvidence:z.boolean(),evidenceIds:z.array(z.string().max(100)).max(4)}).strict();
// Credentials / personal e-mail: one shared definition (routing/privateInput.js), also applied by the router first.

export const INSUFFICIENT_SENTINEL='INSUFFICIENT_EVIDENCE';
const COMPANIONS=['limits','boundaries','eligibility'];
const FAST_EVIDENCE_MAX_ITEMS=8;
const FAST_EVIDENCE_MAX_CHARS=7000;
const ANSWER_MAX_CHARS=5000;

export function providerQuestion(message) {
  if(containsPrivateInput(message)) throw new AssistantGatewayError('REMOVE_PRIVATE_INPUT',400,PRIVATE_INPUT_MESSAGE);
  return message.replace(/https?:\/\/[^\s<>"`]+/gi,'[link]').slice(0,2000);
}

const insufficient=(route,message)=>routingResponse(route,{outcome:'INSUFFICIENT_EVIDENCE',code:'INSUFFICIENT_EVIDENCE',message});
const sourceOf=(chunk,ref)=>({...(ref?{ref}:{}),articleId:chunk.articleId,sectionId:chunk.heading,title:chunk.title,href:chunk.citation.routes[0],version:chunk.version});
function logFallback(requestId,answerMode,error,evidenceCount,historyLength) {
  logger.warn('assistant.synthesis.fallback',{
    requestId,request_id:requestId,answerMode,outcome:answerMode,
    reason:error instanceof Error?error.message:String(error),error_type:error?.code||'PROVIDER_ERROR',
    evidenceCount,hasHistory:historyLength>0,
  });
}

/** Parse [n] citation markers and map them to evidence items (1-based). */
export function citedEvidence(text,evidence) {
  const refs=new Set();
  for(const match of text.matchAll(/\[(\d{1,2})\]/g)) {
    const n=Number(match[1]);
    if(n>=1&&n<=evidence.length) refs.add(n);
  }
  return [...refs].sort((a,b)=>a-b).map(n=>({ref:n,item:evidence[n-1]}));
}

/**
 * Withholds the start of a stream until it is clear it is not the
 * insufficient-evidence sentinel, so abstentions are never shown as text.
 */
function sentinelGate(emit) {
  let pending='',decided=false,abstained=false;
  return {
    push(chunk) {
      if(abstained) return;
      if(decided) {emit(chunk);return;}
      pending+=chunk;
      const head=pending.trimStart();
      if(head.length>=INSUFFICIENT_SENTINEL.length||!INSUFFICIENT_SENTINEL.startsWith(head)) {
        decided=true;
        if(head.startsWith(INSUFFICIENT_SENTINEL)) {abstained=true;return;}
        emit(pending);
      }
    },
    finish() {
      if(!decided&&!abstained) {
        if(pending.trim()===INSUFFICIENT_SENTINEL||(pending.trim()&&INSUFFICIENT_SENTINEL.startsWith(pending.trim())&&pending.trim().length>=8)) abstained=true;
        else if(pending) emit(pending);
      }
      return {abstained};
    },
    get abstained() {return abstained;},
  };
}

/** Shared preparation: release check, retrieval and history (in parallel). */
async function prepare({corpus,chunks,store,retrieve,lexicalSearch,scope,memory,input,route,requestId,actor,networkKey,signal}) {
  const question=providerQuestion(input.message);
  const actorHash=scope(actor,networkKey);
  const context={requestId,actorHash,signal};
  const active=await timed('knowledge.release',()=>store.active());
  if(!active||active.corpus_hash!==corpus.corpusHash) return {early:routingResponse(route,{code:'KNOWLEDGE_NOT_READY',message:'The approved knowledge version is not ready. Please use Help for now.'})};

  // History source and size policy live in conversation/memory.js (saved thread for signed-in users, else the
  // owner-scoped Redis session list), fitted to a token budget with older questions condensed into a note.
  // B9: if the embedding provider is down (errors, timeouts, open circuit), search the SAME approved corpus by keyword
  // instead of failing. The corpus hash was checked against the active release above, so these are its sections.
  const [result,memo]=await Promise.all([
    timed('knowledge.retrieve',()=>retrieve(question,context).catch(error=>{
      if(!(error instanceof AssistantGatewayError&&error.code==='PROVIDER_UNAVAILABLE')||signal?.aborted) throw error;
      const sections=lexicalSearch(question,{limit:4});
      logger.warn('assistant.retrieval.fallback',{request_id:requestId,outcome:'lexical',evidenceCount:sections.length});
      return {status:sections.length?'evidence':'insufficient_evidence',releaseId:active.id,retrievalMode:'lexical-fallback',
        sections:sections.map(s=>({id:s.id,text:s.text,title:s.title,articleId:s.articleId}))};
    })),
    timed('history.load',()=>memory.load({actor,actorHash,input})),
  ]);
  if(result.status!=='evidence'||result.releaseId!==active.id) return {early:insufficient(route,'I could not find enough current approved documentation for that question. Please narrow it down or use Help.')};

  const evidence=[];
  for(const found of result.sections.filter(found=>!route.guideArticleId||found.articleId===route.guideArticleId)) {
    const chunk=chunks.get(found.id);
    if(!chunk||found.text!==chunk.text||found.title!==chunk.title) throw new AssistantGatewayError('KNOWLEDGE_VERSION_MISMATCH',503,'The retrieved documentation does not match this application version.');
    const guide=route.guideArticleId&&chunks.get(`${chunk.articleId}:walkthrough`);
    const primary=guide||chunk;
    if(!evidence.some(item=>item.id===primary.id)) evidence.push(primary);
    for(const suffix of COMPANIONS) {
      const companion=chunks.get(`${chunk.articleId}:${suffix}`);
      if(companion&&!evidence.some(item=>item.id===companion.id)) evidence.push(companion);
    }
  }
  if(!evidence.length) return {early:insufficient(route,'I could not find the current approved guide for that feature. Please use Help or name the feature more precisely.')};
  return {question,actorHash,context,active,evidence,history:memo.turns,historySummary:memo.summary,historyKey:memo.key,retrievalMode:result.retrievalMode??'hybrid'};
}

/** Fast path evidence: bounded by count and characters, retrieval order kept. */
function boundedEvidence(evidence) {
  const out=[];let chars=0;
  for(const chunk of evidence) {
    if(out.length>=FAST_EVIDENCE_MAX_ITEMS) break;
    if(out.length&&chars+chunk.text.length>FAST_EVIDENCE_MAX_CHARS) continue;
    out.push(chunk);chars+=chunk.text.length;
  }
  return out;
}

export function createGroundedAnswerer({corpus,store,retrieve,provider,budget,scope,historyStore=null,threadHistory=null,answerCache=null,historyTokenBudget=DEFAULT_HISTORY_TOKEN_BUDGET}) {
  const chunks=new Map(corpus.chunks.map(chunk=>[chunk.id,chunk]));
  const memory=createConversationMemory({historyStore,threadHistory,tokenBudget:historyTokenBudget});
  const lexicalSearch=createLexicalSearch(corpus);

  /**
   * answer(request) → response envelope.
   * request.onDelta(text) — optional; receives answer text as it streams.
   */
  return async function answer({input,route,requestId,actor,networkKey,signal,onDelta}) {
    const prep=await prepare({corpus,chunks,store,retrieve,lexicalSearch,scope,memory,input,route,requestId,actor,networkKey,signal});
    if(prep.early) return prep.early;
    const {question,actorHash,context,active,history,historySummary}=prep;
    const tone=input.tone||'concise';
    let emitted='';
    // A5: every streamed delta passes the output redactor; `emitted` keeps the raw text for the fallback decisions below.
    const redactor=createStreamRedactor('knowledge');
    const send=text=>{if(!text)return;try{onDelta?.(text);}catch{/* A slow/broken client never breaks the answer. */}};
    const emit=text=>{if(!text)return;emitted+=text;send(redactor.push(text));};

    let message,answerMode,sources;

    if(typeof provider.streamGroundedAnswer==='function') {
      // ── Fast path: one generation call, inline citations ────────────────
      const evidence=boundedEvidence(prep.evidence);
      const numbered=evidence.map((chunk,index)=>({n:index+1,id:chunk.id,title:chunk.title,text:chunk.text}));
      // B3 answer cache: only stateless turns (no history); keyed by release, evidence, prompt, question, tone, page.
      const cacheKey=answerCache?.enabled&&!history.length&&!historySummary
        ?answerCache.key({releaseId:active.id,question,tone,pageContext:input.pageContext,evidenceIds:evidence.map(chunk=>chunk.id)}):null;
      const cached=cacheKey?await timed('answer_cache.get',()=>answerCache.get(cacheKey)):null;
      if(cached?.abstained) return insufficient(route,'The available documentation does not establish an answer. Please narrow your question.');
      const cachedRefs=cached?.message?cached.cited.map(({ref,id})=>({ref,item:evidence.find(chunk=>chunk.id===id)})):null;
      if(cachedRefs&&cachedRefs.every(({ref,item})=>item&&numbered[ref-1]?.id===item.id)) {
        message=cached.message;emit(message);
        sources=(cachedRefs.length?cachedRefs:evidence.slice(0,1).map((item,index)=>({ref:index+1,item}))).map(({ref,item})=>sourceOf(item,ref));
        answerMode='grounded-cache-hit';
      }
      let text='';
      const gate=sentinelGate(chunk=>{emit(chunk);});
      if(!answerMode) try {
        await timed('llm.answer_stream',async()=>{
          for await (const chunk of provider.streamGroundedAnswer({question,evidence:numbered,tone,history,historySummary,pageContext:input.pageContext},context)) {
            if(typeof chunk!=='string'||!chunk) continue;
            text+=chunk;gate.push(chunk);
            if(gate.abstained) break;
          }
        });
        const {abstained}=gate.finish();
        if(abstained) {
          if(cacheKey) await answerCache.set(cacheKey,{abstained:true});
          return insufficient(route,'The available documentation does not establish an answer. Please narrow your question.');
        }
        message=filterOutput(text.trim(),'knowledge');
        if(!message) throw new AssistantGatewayError('UNSUPPORTED_PROVIDER_ANSWER',503,'The provider returned an empty answer.');
        const cited=citedEvidence(message,evidence);
        sources=(cited.length?cited:evidence.slice(0,1).map((item,index)=>({ref:index+1,item}))).map(({ref,item})=>sourceOf(item,ref));
        answerMode=history.length?'grounded-single-call-with-memory':'grounded-single-call';
        if(cacheKey&&message.length<=ANSWER_MAX_CHARS) await answerCache.set(cacheKey,{message,cited:cited.map(({ref,item})=>({ref,id:item.id}))});
      } catch(error) {
        signal?.throwIfAborted();
        if(error instanceof AssistantGatewayError&&!['PROVIDER_UNAVAILABLE','UNSUPPORTED_PROVIDER_ANSWER'].includes(error.code)) throw error;
        logFallback(requestId,'approved-evidence-fallback',error,evidence.length,history.length);
        // Approved text is always a safe answer. Never duplicate streamed text.
        const primary=evidence.filter(chunk=>!COMPANIONS.some(suffix=>chunk.id.endsWith(`:${suffix}`)));
        const fallback=(primary.length?primary:evidence).slice(0,2);
        message=emitted||fallback.map(chunk=>chunk.text).join('\n\n');
        if(!emitted) emit(message);
        sources=fallback.map((chunk,index)=>sourceOf(chunk,index+1));
        answerMode='approved-evidence-fallback';
      }
    } else {
      // ── Legacy path: LLM evidence selection, then synthesis ─────────────
      const evidence=prep.evidence;
      if(evidence.length>8) throw new AssistantGatewayError('EVIDENCE_TOO_BROAD',400,'Please ask about one product feature at a time.');
      const forSelection=evidence.map(chunk=>({id:chunk.id,title:chunk.title,text:chunk.text}));
      const chosen=selection.safeParse(await provider.selectEvidence({question,evidence:forSelection,tone},context));
      if(!chosen.success) throw new AssistantGatewayError('UNSUPPORTED_PROVIDER_ANSWER',503,'The provider did not return valid cited evidence.');
      const ids=[...new Set(chosen.data.evidenceIds)];
      if(chosen.data.insufficientEvidence||!ids.length) return insufficient(route,'The available documentation does not establish an answer. Please narrow your question.');
      if(ids.some(id=>!evidence.some(item=>item.id===id))) throw new AssistantGatewayError('UNSUPPORTED_CITATION',503,'The provider selected an unsupported citation.');
      const selected=ids.map(id=>chunks.get(id));
      for(const chunk of [...selected]) for(const suffix of COMPANIONS) {
        const companion=chunks.get(`${chunk.articleId}:${suffix}`);
        if(companion&&!selected.some(item=>item.id===companion.id)) selected.push(companion);
      }
      const evidenceForSynthesis=selected.map(chunk=>({id:chunk.id,title:chunk.title,text:chunk.text}));
      if(evidenceForSynthesis.reduce((sum,e)=>sum+e.text.length,0)>ANSWER_MAX_CHARS) throw new AssistantGatewayError('ANSWER_TOO_BROAD',400,'Please narrow the question so the complete answer fits.');
      signal?.throwIfAborted();
      const raw=()=>selected.map(chunk=>chunk.text).join('\n\n');
      const synthesisArgs={question,evidence:evidenceForSynthesis,tone,history,historySummary};

      if(onDelta&&typeof provider.streamSynthesizeAnswer==='function') {
        try {
          for await (const chunk of provider.streamSynthesizeAnswer(synthesisArgs,context)) if(typeof chunk==='string'&&chunk) emit(chunk);
          message=emitted;
          answerMode=history.length?'approved-evidence-streaming-with-memory':'approved-evidence-streaming';
        } catch(error) {
          signal?.throwIfAborted();
          logFallback(requestId,'approved-evidence-streaming-fallback',error,selected.length,history.length);
          if(!emitted) emit(raw());
          message=emitted;
          answerMode='approved-evidence-streaming-fallback';
        }
      } else if(typeof provider.synthesizeAnswer==='function') {
        try {
          message=await provider.synthesizeAnswer(synthesisArgs,context);
          answerMode=history.length?'approved-evidence-synthesis-with-memory':'approved-evidence-synthesis';
        } catch(error) {
          signal?.throwIfAborted();
          message=raw();answerMode='approved-evidence-fallback';
          logFallback(requestId,answerMode,error,selected.length,history.length);
        }
        emit(message);
      } else {
        message=raw();answerMode='approved-evidence-selection';emit(message);
      }
      sources=selected.map(chunk=>sourceOf(chunk));
    }

    send(redactor.finish());
    message=filterOutput(message,'knowledge');
    if(message.length>ANSWER_MAX_CHARS) throw new AssistantGatewayError('ANSWER_TOO_BROAD',400,'Please narrow the question so the complete answer and its limitations fit.');
    signal?.throwIfAborted();
    const [current,usage]=await Promise.all([store.active(),budget.summary(requestId,actorHash)]);
    if(current?.id!==active.id) throw new AssistantGatewayError('KNOWLEDGE_VERSION_CHANGED',409,'The documentation changed while answering. Please ask again.');
    if(!/fallback/.test(answerMode)) memory.remember(prep.historyKey,question,message);
    return routingResponse(route,{success:true,outcome:'ANSWER',code:'GROUNDED_ANSWER',message,sources,usage,
      data:{knowledgeRelease:active.id,answerMode,retrievalMode:prep.retrievalMode}});
  };
}

// ─── Streaming adapter ─────────────────────────────────────────────────────────
// Bridges answer({onDelta}) to an async generator of SSE JSON events:
//   { type:'delta', text }  …  { type:'done', ...envelope }  |  { type:'error', code, message, httpStatus }
// Kept for callers that consume knowledge streams directly. The v2 gateway
// streams through the handler instead, so every message is routed first.
export function createGroundedStreamer(options) {
  const answer=createGroundedAnswerer(options);
  return async function* stream(request) {
    const queue=[];let wake=null,finished=false,result,failure;
    const notify=()=>{const resolve=wake;wake=null;resolve?.();};
    answer({...request,onDelta:text=>{queue.push(text);notify();}})
      .then(value=>{result=value;},error=>{failure=error;})
      .finally(()=>{finished=true;notify();});
    for(;;) {
      while(queue.length) yield JSON.stringify({type:'delta',text:queue.shift()});
      if(finished) break;
      await new Promise(resolve=>{wake=resolve;});
    }
    if(failure) {
      const known=failure instanceof AssistantGatewayError;
      yield JSON.stringify({type:'error',code:known?failure.code:'PROVIDER_UNAVAILABLE',message:known?failure.message:'The assistant encountered an unexpected error.',httpStatus:known?failure.status:503});
      return;
    }
    const {httpStatus:_status,...payload}=result;
    yield JSON.stringify({type:'done',...payload,sources:payload.sources??[],answerMode:payload.data?.answerMode??'none',knowledgeRelease:payload.data?.knowledgeRelease});
  };
}
