import pool from '../config/db.js';
import { checkUrlLimit } from './planLimitService.js';

// The assistant uses this same advisory lock in its Prisma transaction. All normal
// single/bulk/MCP URL creation reaches createUrl, so quota checks serialize there too.
export async function withCreationQuota(userId, insert) {
  if (!userId) return insert(pool);
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '4s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[userId]);
    await checkUrlLimit(userId, {cache:false});
    const result=await insert(client); await client.query('COMMIT'); return result;
  } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error;} finally {client.release();}
}
