import { readFile } from 'node:fs/promises';
import { sha256 } from './corpus.js';

export async function migrateKnowledge(pool) {
  const client=await pool.connect();
  try {
    const version=Number((await client.query('SHOW server_version_num')).rows[0].server_version_num);
    if(version<150000||version>=160000) throw Error('Knowledge rollout currently requires PostgreSQL 15; do not reuse an existing data directory with another major version');
    const available=(await client.query("SELECT 1 FROM pg_available_extensions WHERE name='vector'")).rowCount;
    if(!available) throw Error('pgvector extension files are missing from this server image; follow the backup/restore rollout guide');
    const sql=await readFile(new URL('./sql/001-initial.sql',import.meta.url),'utf8');
    const hash=sha256(sql.replace(/\r\n/g,'\n'));
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '15s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('pburls-knowledge-release'))");
    await client.query('CREATE SCHEMA IF NOT EXISTS assistant_knowledge');
    await client.query('CREATE TABLE IF NOT EXISTS assistant_knowledge.migrations(id text PRIMARY KEY, checksum text NOT NULL)');
    const old=(await client.query('SELECT checksum FROM assistant_knowledge.migrations WHERE id=$1',['001'])).rows[0];
    if(old && old.checksum!==hash) throw Error('Applied knowledge migration checksum changed; create a new migration');
    if(!old) {
      await client.query(sql);
      await client.query('INSERT INTO assistant_knowledge.migrations VALUES($1,$2)',['001',hash]);
    }
    await client.query('COMMIT'); return {version:'001',changed:!old};
  } catch(error) { await client.query('ROLLBACK').catch(()=>{}); throw error; } finally {client.release();}
}
