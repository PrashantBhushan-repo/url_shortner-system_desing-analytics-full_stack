import pg from 'pg';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { loadApprovedCorpus, sha256 } from '../src/assistant/knowledge/corpus.js';
import { embeddingProfile, createGeminiEmbedder } from '../src/assistant/knowledge/embeddings.js';
import { migrateKnowledge } from '../src/assistant/knowledge/migrate.js';
import { KnowledgeStore } from '../src/assistant/knowledge/store.js';
import { ingestKnowledge } from '../src/assistant/knowledge/ingest.js';
import { createKnowledgeRetriever } from '../src/assistant/knowledge/retrieve.js';
import { evaluateRetrieval } from '../src/assistant/knowledge/evaluate.js';
import { loadEnvironment } from '../src/config/environment.js';

loadEnvironment();

const {values,positionals}=parseArgs({allowPositionals:true,options:{
  'allow-provider':{type:'boolean',default:false}, apply:{type:'boolean',default:false},
  'backup-verified':{type:'boolean',default:false}, approve:{type:'boolean',default:false},
  release:{type:'string'}, 'expected-active':{type:'string'}, query:{type:'string'},
  'max-new-texts':{type:'string',default:'500'},
}});
let pool;
try {
  const command=positionals[0];
  if(positionals.length!==1 || !['plan','migrate','stage','status','activate','purge','search','evaluate'].includes(command)) throw Error('Use plan, migrate, stage, status, activate, purge, search or evaluate');
  const profile=embeddingProfile({dimensions:Number(process.env.ASSISTANT_EMBEDDING_DIMENSIONS||768),model:process.env.ASSISTANT_EMBEDDING_MODEL||'gemini-embedding-001',revision:process.env.ASSISTANT_EMBEDDING_REVISION||'1'});
  const corpus=await loadApprovedCorpus();
  if(command==='plan') {
    console.log(JSON.stringify({corpusHash:corpus.corpusHash,releaseId:sha256(JSON.stringify([corpus.corpusHash,profile.hash])),profile,articles:corpus.articles.length,sections:corpus.chunks.length,externalCalls:0},null,2));
  } else {
    const database=process.env.ASSISTANT_KNOWLEDGE_DATABASE_URL;
    if(!database) throw Error('Set ASSISTANT_KNOWLEDGE_DATABASE_URL in the selected root environment or inject it explicitly');
    pool=new pg.Pool({connectionString:database,max:2,connectionTimeoutMillis:3000,idleTimeoutMillis:1000,statement_timeout:15000,query_timeout:18000});
    pool.on('error',()=>{});
    const store=new KnowledgeStore(pool);
    const id=values.release;
    if(['activate','purge'].includes(command)&&!/^[a-f0-9]{64}$/.test(id||'')) throw Error('Supply an exact release SHA-256');
    if(command==='migrate') {
      if(!values.apply||!values['backup-verified']) throw Error('Migration requires --apply --backup-verified after the backup/restore rehearsal');
      console.log(JSON.stringify(await migrateKnowledge(pool)));
    }
    if(command==='status') {
      const active=await store.active(); console.log(JSON.stringify({active:active&&{id:active.id,corpusHash:active.corpus_hash,profile:active.profile,sections:active.chunk_count}},null,2));
    }
    if(command==='stage'||command==='search'||command==='evaluate') {
      // Explicit flag is required even if a key happens to exist in the environment.
      const embedder=createGeminiEmbedder({apiKey:process.env.GEMINI_EMBEDDING_API_KEY,profile,allowExternal:values['allow-provider']});
      const signal=AbortSignal.timeout(command==='evaluate'?600000:command==='stage'?120000:20000);
      if(command==='stage') console.log(JSON.stringify(await ingestKnowledge({store,corpus,embedder,signal,maxNewTexts:Number(values['max-new-texts'])})));
      else if(command==='search') console.log(JSON.stringify(await createKnowledgeRetriever({store,embedder,releaseId:id||null})(values.query,{signal}),null,2));
      else {
        const fixture=JSON.parse(await readFile(new URL('../src/assistant/knowledge/evaluation.json',import.meta.url),'utf8'));
        console.log(JSON.stringify(await evaluateRetrieval({retrieve:createKnowledgeRetriever({store,embedder,topK:5,releaseId:id||null}),fixture,signal}),null,2));
      }
    }
    if(command==='activate') {
      if(!values.approve || !values['expected-active']) throw Error('Activation requires --approve and --expected-active SHA256-or-none; review evaluation first');
      console.log(JSON.stringify(await store.activate(id,values['expected-active']==='none'?null:values['expected-active'])));
    }
    if(command==='purge') {
      if(!values.approve) throw Error('Purging a historical release requires --approve');
      await store.purge(id); console.log('Historical release purged; active release protected.');
    }
  }
} catch {
  // Never print pg/fetch errors: they can include database URLs, keys, query text or input.
  console.error('Knowledge command failed. Check explicit settings, backup/approval flags, schema, provider access and release state. No secret values displayed.');
  process.exitCode=1;
} finally { await pool?.end(); }
