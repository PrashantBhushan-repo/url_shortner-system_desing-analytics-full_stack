import { validVector, vectorLiteral } from './embeddings.js';

export class KnowledgeStore {
  constructor(pool) { this.pool = pool; }
  async transaction(work) {
    const client = await this.pool.connect();
    try { await client.query('BEGIN'); await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('pburls-knowledge-release'))");
      const result=await work(client); await client.query('COMMIT'); return result;
    } catch(error) { await client.query('ROLLBACK').catch(()=>{}); throw error; } finally { client.release(); }
  }
  async active() {
    return (await this.pool.query('SELECT r.* FROM assistant_knowledge.active a JOIN assistant_knowledge.releases r ON r.id=a.release_id WHERE a.singleton=true')).rows[0] || null;
  }
  async release(id) { return (await this.pool.query('SELECT * FROM assistant_knowledge.releases WHERE id=$1',[id])).rows[0] || null; }
  async cached(profileHash, hashes) {
    if(!hashes.length) return new Map();
    const rows=(await this.pool.query('SELECT input_hash,embedding::text FROM assistant_knowledge.embedding_cache WHERE profile_hash=$1 AND input_hash=ANY($2::text[])',[profileHash,hashes])).rows;
    return new Map(rows.map(row=>[row.input_hash,JSON.parse(row.embedding)]));
  }
  async cache(profile, entries) {
    for(const [hash,values] of entries) await this.pool.query('INSERT INTO assistant_knowledge.embedding_cache(profile_hash,input_hash,dimensions,embedding) VALUES($1,$2,$3,$4::vector) ON CONFLICT DO NOTHING',
      [profile.hash,hash,profile.dimensions,vectorLiteral(validVector(values,profile.dimensions))]);
  }
  async stage({ id, corpus, profile, chunks }) {
    return this.transaction(async client => {
      const existing=(await client.query('SELECT id FROM assistant_knowledge.releases WHERE id=$1',[id])).rows[0];
      if(existing) return {id,created:false};
      await client.query('INSERT INTO assistant_knowledge.releases(id,corpus_hash,profile,profile_hash,chunk_count) VALUES($1,$2,$3,$4,$5)',[id,corpus.corpusHash,JSON.stringify(profile),profile.hash,chunks.length]);
      for(const chunk of chunks) await client.query(`INSERT INTO assistant_knowledge.chunks
        (release_id,id,article_id,title,heading,body,topics,routes,audience,content_hash,embedding_dimensions,embedding)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::vector)`,
      [id,chunk.id,chunk.articleId,chunk.title,chunk.heading,chunk.text,chunk.topics,JSON.stringify(chunk.citation.routes),chunk.audience,chunk.contentHash,profile.dimensions,vectorLiteral(validVector(chunk.embedding,profile.dimensions))]);
      return {id,created:true};
    });
  }
  async activate(id, expectedActive) {
    if(expectedActive !== null && !/^[a-f0-9]{64}$/.test(expectedActive)) throw Error('Expected active release ID is required');
    return this.transaction(async client => {
      const current=(await client.query('SELECT release_id FROM assistant_knowledge.active WHERE singleton=true FOR UPDATE')).rows[0]?.release_id || null;
      if(current!==expectedActive) throw Error('Active release changed; inspect before activation');
      const release=(await client.query('SELECT chunk_count FROM assistant_knowledge.releases WHERE id=$1',[id])).rows[0];
      const count=Number((await client.query('SELECT COUNT(*) FROM assistant_knowledge.chunks WHERE release_id=$1',[id])).rows[0].count);
      if(!release || count!==release.chunk_count) throw Error('Release is missing or incomplete');
      await client.query('INSERT INTO assistant_knowledge.active(singleton,release_id) VALUES(true,$1) ON CONFLICT(singleton) DO UPDATE SET release_id=$1,activated_at=now()',[id]);
      return {id,previous:current};
    });
  }
  async purge(id) {
    return this.transaction(async client => {
      if((await client.query('SELECT 1 FROM assistant_knowledge.active WHERE release_id=$1',[id])).rowCount) throw Error('Cannot purge active knowledge');
      await client.query('DELETE FROM assistant_knowledge.releases WHERE id=$1',[id]);
      // Cache is public corpus input only; clear unused embeddings during explicit purge.
      await client.query('DELETE FROM assistant_knowledge.embedding_cache');
    });
  }
  async candidates({releaseId, vector, query, limit=20, staged=false}) {
    // Both searches and active-pointer check use one statement snapshot. A concurrent
    // activation invalidates the earlier query-embedding profile instead of mixing versions.
    const result=await this.pool.query({name:'knowledge-hybrid-v2',text:`
      WITH current AS (SELECT id AS release_id FROM assistant_knowledge.releases WHERE id=$1
        AND ($5::boolean OR id=(SELECT release_id FROM assistant_knowledge.active WHERE singleton=true))),
      semantic AS (SELECT c.*,1-(embedding <=> $2::vector) AS similarity,
        row_number() OVER(ORDER BY embedding <=> $2::vector,id)::int AS rank
        FROM assistant_knowledge.chunks c JOIN current a ON c.release_id=a.release_id
        WHERE audience='public' ORDER BY embedding <=> $2::vector,id LIMIT $4),
      lexical AS (SELECT c.*,ts_rank_cd(search,websearch_to_tsquery('english',$3)) AS lexical_score,
        row_number() OVER(ORDER BY ts_rank_cd(search,websearch_to_tsquery('english',$3)) DESC,id)::int AS rank
        FROM assistant_knowledge.chunks c JOIN current a ON c.release_id=a.release_id
        WHERE audience='public' AND search @@ websearch_to_tsquery('english',$3)
        ORDER BY lexical_score DESC,id LIMIT $4)
      SELECT 'semantic' AS kind,id,article_id,title,heading,body,routes,similarity,rank FROM semantic
      UNION ALL SELECT 'lexical',id,article_id,title,heading,body,routes,NULL,rank FROM lexical`,
      values:[releaseId,vectorLiteral(vector),query,limit,staged], query_timeout:5000});
    return result.rows;
  }
}
