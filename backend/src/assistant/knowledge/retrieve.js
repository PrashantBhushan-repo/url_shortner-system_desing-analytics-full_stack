import { countEmbeddingLookup } from './queryEmbeddingCache.js';
import { validVector, embeddingProfile } from './embeddings.js';
import { sha256 } from './corpus.js';
import { timed } from '../telemetry/stages.js';

export function fuseCandidates(rows,{topK=4,minSimilarity=0.55}={}) {
  const combined=new Map();
  for(const row of rows) {
    if(!['semantic','lexical'].includes(row.kind)) throw Error('Invalid search result');
    const item=combined.get(row.id)||{...row,score:0,similarity:null,lexical:false};
    item.score+=1/(60+Number(row.rank));
    if(row.kind==='lexical') item.lexical=true; else item.similarity=Number(row.similarity);
    combined.set(row.id,item);
  }
  const perArticle=new Map(), selected=[];
  for(const item of [...combined.values()].sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id))) {
    if(!item.lexical && item.similarity<minSimilarity) continue;
    if((perArticle.get(item.article_id)||0)>=2) continue;
    selected.push({id:item.id,articleId:item.article_id,title:item.title,heading:item.heading,text:item.body,routes:item.routes,
      scores:{rrf:item.score,cosine:item.similarity,keywordMatch:item.lexical}});
    perArticle.set(item.article_id,(perArticle.get(item.article_id)||0)+1);
    if(selected.length===topK) break;
  }
  return selected;
}
// sharedCache (B4, optional): RedisQueryEmbeddingCache, a second layer shared by all instances behind the in-process map.
export function createKnowledgeRetriever({store,embedder,topK=4,minSimilarity=0.55,releaseId=null,sharedCache=null}) {
  if(!Number.isInteger(topK)||topK<1||topK>8||!Number.isFinite(minSimilarity)||minSimilarity<0||minSimilarity>1) throw Error('Invalid retrieval settings');
  if(releaseId!==null&&!/^[a-f0-9]{64}$/.test(releaseId)) throw Error('Invalid candidate release');
  const profile=embeddingProfile(embedder.profile), queryCache=new Map();
  return async function retrieve(query,{signal,requestId,actorHash}={}) {
    if(typeof query!=='string'||!query.trim()||query.length>2000) throw Error('Invalid knowledge query');
    signal?.throwIfAborted();
    const active=releaseId?await store.release(releaseId):await store.active(); if(!active) return {status:'not_ready',releaseId:null,sections:[]};
    if(active.profile_hash!==profile.hash) throw Error('Active embedding profile does not match query provider');
    const key=sha256(JSON.stringify([profile.hash,query])), cached=queryCache.get(key);
    let vector=cached?.expiresAt>Date.now()?cached.vector:null;
    if(vector) countEmbeddingLookup('memory','hit');
    if(!vector&&sharedCache?.enabled) {
      const shared=await timed('knowledge.embed_cache',()=>sharedCache.get(profile.hash,query,profile.dimensions));
      if(shared) { try { vector=validVector(shared,profile.dimensions); } catch { vector=null; } }
    }
    if(!vector) {
      countEmbeddingLookup('none','miss');
      const result=await timed('knowledge.embed',()=>embedder.embed([query],{purpose:'query',signal,context:{signal,requestId,actorHash}}));
      if(!Array.isArray(result)||result.length!==1) throw Error('Incomplete query embedding');
      vector=validVector(result[0],profile.dimensions);
      if(sharedCache?.enabled) await sharedCache.set(profile.hash,query,vector);
    }
    if(!cached||cached.vector!==vector) {
      queryCache.delete(key); queryCache.set(key,{vector,expiresAt:Date.now()+300000});
      if(queryCache.size>128) queryCache.delete(queryCache.keys().next().value);
    }
    signal?.throwIfAborted();
    const rows=await timed('knowledge.search',()=>store.candidates({releaseId:active.id,vector,query,limit:20,staged:Boolean(releaseId)}));
    // No search-result cache: every request rechecks the current release and database. (The grounded-answer cache
    // in generation/answerCache.js is keyed by the release id and evidence returned here.)
    const current=releaseId?await store.release(releaseId):await store.active();
    if(current?.id!==active.id) return {status:'version_changed',releaseId:current?.id||null,sections:[]};
    const sections=fuseCandidates(rows,{topK,minSimilarity});
    return {status:sections.length?'evidence':'insufficient_evidence',releaseId:active.id,sections};
  };
}
