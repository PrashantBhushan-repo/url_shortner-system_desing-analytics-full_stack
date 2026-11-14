import { sha256, validateArticles, compileCorpus } from './corpus.js';
import { embeddingInput, embeddingProfile, validVector } from './embeddings.js';

export async function ingestKnowledge({ store, corpus, embedder, maxNewTexts=500, signal }) {
  // Recompile rather than accepting caller-supplied hashes/chunks as authoritative.
  corpus=compileCorpus(validateArticles(corpus.articles));
  const profile=embeddingProfile(embedder.profile);
  const id=sha256(JSON.stringify([corpus.corpusHash,profile.hash]));
  if(await store.release(id)) return {id,created:false,newEmbeddings:0};
  const inputs=corpus.chunks.map(chunk=>embeddingInput(chunk));
  const hashes=inputs.map(sha256), cache=await store.cached(profile.hash,hashes);
  const missing=[...new Map(hashes.map((hash,i)=>[hash,inputs[i]])).entries()].filter(([hash])=>!cache.has(hash));
  if(!Number.isInteger(maxNewTexts) || maxNewTexts<0 || maxNewTexts>1000 || missing.length>maxNewTexts) throw Error('New embedding count exceeds explicit ingestion allowance');
  for(let i=0;i<missing.length;i+=16) {
    signal?.throwIfAborted(); const batch=missing.slice(i,i+16);
    const vectors=await embedder.embed(batch.map(([,text])=>text),{purpose:'document',signal});
    if(!Array.isArray(vectors)||vectors.length!==batch.length) throw Error('Incomplete embedding batch');
    const entries=batch.map(([hash],j)=>[hash,validVector(vectors[j],profile.dimensions)]);
    await store.cache(profile,entries); entries.forEach(([hash,vector])=>cache.set(hash,vector));
  }
  signal?.throwIfAborted();
  const chunks=corpus.chunks.map((chunk,i)=>({...chunk,embedding:validVector(cache.get(hashes[i]),profile.dimensions)}));
  return {...await store.stage({id,corpus,profile,chunks}),newEmbeddings:missing.length};
}
