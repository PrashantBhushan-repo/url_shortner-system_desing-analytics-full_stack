import pool from '../config/db.js';
import { checkUrlLimit, getActiveSubscription } from './planLimitService.js';

// The assistant uses this same advisory lock in its Prisma transaction. All normal
// single/bulk/MCP URL creation reaches createUrl, so quota checks serialize there too.
export async function withCreationQuota(userId, insert) {
  if (!userId) return insert(pool);
  // Plans without a link limit (max_urls = null: Pro, Business) have nothing to enforce, so they skip the lock and the
  // transaction: one INSERT on a pooled connection. Before, every create held one of the pool's 10 connections for
  // BEGIN + lock + plan check (via Prisma, while the pg connection sat idle) + INSERT + COMMIT, which capped creates
  // at ~100/s (performance report: T4, C15). The plan is read fresh, as the locked check below does.
  const subscription = await getActiveSubscription(userId, { cache: false }).catch(() => null);
  if (subscription?.plan?.limit && subscription.plan.limit.max_urls === null) return insert(pool);
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '4s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[userId]);
    await checkUrlLimit(userId, {cache:false});
    const result=await insert(client); await client.query('COMMIT'); return result;
  } catch(error) {await client.query('ROLLBACK').catch(()=>{});throw error;} finally {client.release();}
}
