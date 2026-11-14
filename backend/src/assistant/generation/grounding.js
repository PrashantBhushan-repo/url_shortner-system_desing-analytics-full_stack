import { z } from 'zod';
import { AssistantGatewayError } from '../gateway/errors.js';
import { routingResponse } from '../responses/composeRoutingResponse.js';
import { historyKey } from '../conversation/historyStore.js';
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
const restricted=/\b(?:password|secret|token|api[_ -]?key|otp)\s*[:=]\s*\S+|\b(?:ghp_|github_pat_|glc_|glsa_|GOCSPX-)[A-Za-z0-9_-]{8,}|\bBearer\s+\S+|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i;

export const INSUFFICIENT_SENTINEL='INSUFFICIENT_EVIDENCE';
const COMPANIONS=['limits','boundaries','eligibility'];
const FAST_EVIDENCE_MAX_ITEMS=8;
const FAST_EVIDENCE_MAX_CHARS=7000;
const ANSWER_MAX_CHARS=5000;

export function providerQuestion(message) {
  if(restricted.test(message)) throw new AssistantGatewayError('REMOVE_PRIVATE_INPUT',400,'Remove credentials, tokens and personal email addresses before asking a product question.');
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
async function prepare({corpus,chunks,store,retrieve,scope,historyStore,threadHistory,input,route,requestId,actor,networkKey,signal}) {
  const question=providerQuestion(input.message);
  const actorHash=scope(actor,networkKey);
  const context={requestId,actorHash,signal};
  const active=await timed('knowledge.release',()=>store.active());
  if(!active||active.corpus_hash!==corpus.corpusHash) return {early:routingResponse(route,{code:'KNOWLEDGE_NOT_READY',message:'The approved knowledge version is not ready. Please use Help for now.'})};

  // Saved threads (signed-in users) are the durable memory: they survive the
  // short-lived Redis context, so a conversation can be continued days later.
  // The handler appends each exchange to the thread, so Redis is not written.
  const fromThread=Boolean(threadHistory&&actor?.kind==='user'&&input.threadId);
  const conversationId=input.conversationId??null;
  const key=!fromThread&&historyStore&&conversationId?historyKey(actorHash,conversationId):null;
  const [result,history]=await Promise.all([
    timed('knowledge.retrieve',()=>retrieve(question,context)),
    fromThread?timed('history.load',()=>threadHistory({userId:actor.userId,threadId:input.threadId}))
      :key?timed('history.load',()=>historyStore.load(key)):Promise.resolve([]),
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
  return {question,actorHash,context,active,evidence,history:Array.isArray(history)?history:[],historyKey:key};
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

export function createGroundedAnswerer({corpus,store,retrieve,provider,budget,scope,historyStore=null,threadHistory=null}) {
  const chunks=new Map(corpus.chunks.map(chunk=>[chunk.id,chunk]));

  /**
   * answer(request) → response envelope.
   * request.onDelta(text) — optional; receives answer text as it streams.
   */
  return async function answer({input,route,requestId,actor,networkKey,signal,onDelta}) {
    const prep=await prepare({corpus,chunks,store,retrieve,scope,historyStore,threadHistory,input,route,requestId,actor,networkKey,signal});
    if(prep.early) return prep.early;
    const {question,actorHash,context,active,history}=prep;
    const tone=input.tone||'concise';
    let emitted='';
    const emit=text=>{if(!text)return;emitted+=text;try{onDelta?.(text);}catch{/* A slow/broken client never breaks the answer. */}};

    let message,answerMode,sources;

    if(typeof provider.streamGroundedAnswer==='function') {
      // ── Fast path: one generation call, inline citations ────────────────
      const evidence=boundedEvidence(prep.evidence);
      const numbered=evidence.map((chunk,index)=>({n:index+1,id:chunk.id,title:chunk.title,text:chunk.text}));
      let text='';
      const gate=sentinelGate(chunk=>{emit(chunk);});
      try {
        await timed('llm.answer_stream',async()=>{
          for await (const chunk of provider.streamGroundedAnswer({question,evidence:numbered,tone,history,pageContext:input.pageContext},context)) {
            if(typeof chunk!=='string'||!chunk) continue;
            text+=chunk;gate.push(chunk);
            if(gate.abstained) break;
          }
        });
        const {abstained}=gate.finish();
        if(abstained) return insufficient(route,'The available documentation does not establish an answer. Please narrow your question.');
        message=text.trim();
        if(!message) throw new AssistantGatewayError('UNSUPPORTED_PROVIDER_ANSWER',503,'The provider returned an empty answer.');
        const cited=citedEvidence(message,evidence);
        sources=(cited.length?cited:evidence.slice(0,1).map((item,index)=>({ref:index+1,item}))).map(({ref,item})=>sourceOf(item,ref));
        answerMode=history.length?'grounded-single-call-with-memory':'grounded-single-call';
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
      const synthesisArgs={question,evidence:evidenceForSynthesis,tone,history};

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

    if(message.length>ANSWER_MAX_CHARS) throw new AssistantGatewayError('ANSWER_TOO_BROAD',400,'Please narrow the question so the complete answer and its limitations fit.');
    signal?.throwIfAborted();
    const [current,usage]=await Promise.all([store.active(),budget.summary(requestId,actorHash)]);
    if(current?.id!==active.id) throw new AssistantGatewayError('KNOWLEDGE_VERSION_CHANGED',409,'The documentation changed while answering. Please ask again.');
    if(prep.historyKey&&!/fallback/.test(answerMode)) {
      void historyStore.append(prep.historyKey,[
        {role:'user', content:question},
        {role:'model',content:message.slice(0,500)},
      ]);
    }
    return routingResponse(route,{success:true,outcome:'ANSWER',code:'GROUNDED_ANSWER',message,sources,usage,
      data:{knowledgeRelease:active.id,answerMode}});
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
