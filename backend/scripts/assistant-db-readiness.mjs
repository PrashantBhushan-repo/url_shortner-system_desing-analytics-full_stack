// Stage 1 only: explicitly target the local DB, rehearse, then apply additive migrations.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import pg from 'pg';
import { loadEnvironment } from '../src/config/environment.js';
loadEnvironment();

const backend = fileURLToPath(new URL('../', import.meta.url)), root = path.resolve(backend, '..');
const allowed = ['20261105000000_assistant_operations', '20261105001000_assistant_usage'];
const added = new Set(['AssistantOperation', 'AssistantUsageDay', 'AssistantUsageCall']);
const image = 'pgvector/pgvector:0.8.7-pg15-bookworm@sha256:88164492558c9773a1e17a8305abaca7863e05b3d8bbcdb792774890a2047e06';
const mode = process.argv[2] || 'plan';
const sha = value => createHash('sha256').update(value).digest('hex');
const ident = value => '"' + value.replaceAll('"', '""') + '"';
const docker = (args, env = {}) => execFileSync('docker', args, { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
const poolFor = url => { const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 3000, statement_timeout: 15000 }); pool.on('error', () => {}); return pool; };
let pool, temporaryPool, snapshot, temporary, directory, record;

function save(status) {
  record.status = status;
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
}
async function migrations(db) {
  const rows = (await db.query('SELECT id,migration_name,checksum,finished_at,rolled_back_at FROM public._prisma_migrations ORDER BY migration_name')).rows;
  if (rows.some(row => !row.finished_at && !row.rolled_back_at)) throw Error('Unresolved migration');
  const applied = new Set(rows.filter(row => row.finished_at && !row.rolled_back_at).map(row => row.migration_name));
  const local = fs.readdirSync(path.join(backend, 'prisma/migrations'), { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name).sort();
  for (const row of rows.filter(row => row.finished_at && !row.rolled_back_at)) {
    if (!local.includes(row.migration_name)) throw Error('Unknown applied migration');
    const sql = fs.readFileSync(path.join(backend, 'prisma/migrations', row.migration_name, 'migration.sql'), 'utf8');
    if (![sha(sql), sha(sql.replace(/\r\n/g, '\n'))].includes(row.checksum)) throw Error('Applied migration checksum drift');
  }
  return { rows, pending: local.filter(name => !applied.has(name)) };
}
async function fingerprint(db) {
  await db.query("SET TIME ZONE 'UTC'");
  const tables = (await db.query("SELECT schemaname,tablename FROM pg_tables WHERE schemaname IN ('public','assistant_knowledge') ORDER BY schemaname,tablename")).rows;
  const records = [];
  for (const table of tables) {
    const value = (await db.query(`SELECT count(*)::text AS count,md5(coalesce(string_agg(h,'' ORDER BY h COLLATE "C"),'')) AS hash FROM (SELECT md5(row_to_json(t)::text) AS h FROM ${ident(table.schemaname)}.${ident(table.tablename)} t) s`)).rows[0];
    records.push({ ...table, ...value });
  }
  const sequences = (await db.query("SELECT schemaname,sequencename FROM pg_sequences WHERE schemaname IN ('public','assistant_knowledge') ORDER BY schemaname,sequencename")).rows;
  for (const sequence of sequences) Object.assign(sequence, (await db.query(`SELECT last_value::text,is_called FROM ${ident(sequence.schemaname)}.${ident(sequence.sequencename)}`)).rows[0]);
  return { tables: records, sequences };
}
function equal(before, after, migrated = false) {
  const clean = value => ({ ...value, tables: value.tables.filter(table => !migrated || table.schemaname !== 'public' || table.tablename !== '_prisma_migrations' && !added.has(table.tablename)) });
  if (JSON.stringify(clean(before)) !== JSON.stringify(clean(after))) throw Error('Existing data/sequence verification changed; inspect before continuing');
}
function deploy(url) {
  // Capture output because raw CLI failures may include connection information.
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    cwd: backend, env: { ...process.env, DATABASE_URL: url, NODE_ENV: 'development' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000,
  });
}
async function verifyTables(db) {
  const tables = (await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'Assistant%' ORDER BY tablename")).rows.map(row => row.tablename);
  if (JSON.stringify(tables) !== JSON.stringify([...added].sort())) throw Error('Assistant tables missing or unexpected');
  const client = await db.connect();
  let checks = 0;
  try {
    await client.query('BEGIN');
    const expect = async (sql, args, code) => {
      await client.query('SAVEPOINT readiness_check'); let observed;
      try { await client.query(sql, args); } catch (error) { observed = error.code; }
      await client.query('ROLLBACK TO SAVEPOINT readiness_check');
      await client.query('RELEASE SAVEPOINT readiness_check');
      if (observed !== code) throw Error('Expected assistant constraint was not enforced'); checks++;
    };
    const bucket = `readiness:${randomUUID()}`, id = randomUUID();
    await client.query('INSERT INTO "AssistantUsageDay" (key) VALUES($1)', [bucket]);
    await client.query('UPDATE "AssistantUsageDay" SET tokens=10,cost_micros=1 WHERE key=$1', [bucket]);
    await expect('UPDATE "AssistantUsageDay" SET tokens=-1 WHERE key=$1', [bucket], '23514');
    await expect('UPDATE "AssistantUsageDay" SET cost_micros=-1 WHERE key=$1', [bucket], '23514');
    await client.query('INSERT INTO "AssistantUsageCall" (id,request_id,actor_hash,kind,model,pricing_hash,input_rate,output_rate,global_bucket,actor_bucket,reserved_tokens,reserved_cost,status) VALUES($1,$2,$3,$4,$5,$6,1,1,$7,$7,10,1,$8)', [id, randomUUID(), 'a'.repeat(64), 'embedding', 'readiness-only', 'b'.repeat(64), bucket, 'RESERVED']);
    await client.query('UPDATE "AssistantUsageCall" SET status=$1 WHERE id=$2', ['UNKNOWN', id]);
    await client.query('UPDATE "AssistantUsageCall" SET status=$1,actual_tokens=3,actual_cost=1 WHERE id=$2', ['SETTLED', id]);
    await expect('UPDATE "AssistantUsageCall" SET status=$1 WHERE id=$2', ['INVALID', id], '23514');
    await expect('UPDATE "AssistantUsageCall" SET kind=$1 WHERE id=$2', ['INVALID', id], '23514');
    const user = (await client.query('SELECT id FROM "User" ORDER BY id LIMIT 1')).rows[0];
    if (!user) throw Error('A local account is needed for the rollback-only operation check');
    const operation = randomUUID(), key = randomUUID();
    const insert = 'INSERT INTO "AssistantOperation" (id,user_id,operation_key,binding,tool,arguments_hash,status) VALUES($1,$2,$3,$4,$5,$6,$7)';
    const args = [operation, user.id, key, 'readiness-only', 'createShortLink', 'c'.repeat(64), 'PREPARED'];
    await client.query(insert, args);
    await client.query('UPDATE "AssistantOperation" SET status=$1,cache_cleared=true WHERE id=$2', ['COMPLETED', operation]);
    await expect(insert, [randomUUID(), ...args.slice(1)], '23505');
    await expect('UPDATE "AssistantOperation" SET status=$1 WHERE id=$2', ['INVALID', operation], '23514');
    await expect('UPDATE "AssistantOperation" SET user_id=$1 WHERE id=$2', [`missing-${randomUUID()}`, operation], '23503');
    await expect('UPDATE "AssistantOperation" SET target_id=9223372036854775807 WHERE id=$1', [operation], '23503');
    const indexes = (await client.query("SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname IN ('assistant_operation_recovery','assistant_usage_request')")).rows;
    if (indexes.length !== 2) throw Error('Recovery/request indexes missing');
    await client.query('ROLLBACK');
    return { tables, constraintChecks: checks, rolledBack: true, indexes: 2 };
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; } finally { client.release(); }
}

try {
  const url = new URL(process.env.ASSISTANT_KNOWLEDGE_DATABASE_URL || '');
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.port !== '5435' || url.pathname !== '/url_shortener') throw Error('Explicit migrated local database required');
  if (!['plan', 'apply'].includes(mode)) throw Error('Use plan or apply');
  pool = poolFor(url.toString());
  const state = await migrations(pool);
  if (state.pending.some(name => !allowed.includes(name))) throw Error('Non-assistant migrations require a separate review');
  if (mode === 'plan') console.log(JSON.stringify({ target: 'local port 5435', pending: state.pending, providerCalls: 0 }, null, 2));
  else if (!state.pending.length) console.log(JSON.stringify({ status: 'already-ready', verification: await verifyTables(pool), providerCalls: 0 }, null, 2));
  else {
    const info = JSON.parse(docker(['inspect', 'pburls_db']))[0];
    if (info.Config.Image !== image || !info.NetworkSettings.Ports['5432/tcp']?.some(binding => binding.HostIp === '127.0.0.1' && binding.HostPort === '5435')) throw Error('Unexpected local Docker database');
    const run = new Date().toISOString().replace(/[:.]/g, '-');
    directory = path.join(root, '.artifacts/database-backups', `assistant-stage1-${run}`);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    record = { version: 1, target: 'local PostgreSQL on port 5435', migrations: state.pending, providerCalls: 0 };
    save('STARTED');
    snapshot = await pool.connect();
    await snapshot.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshotId = (await snapshot.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
    record.before = await fingerprint(snapshot);
    const inside = `/tmp/assistant-stage1-${run}.dump`, dump = path.join(directory, 'application.dump');
    docker(['exec', 'pburls_db', 'pg_dump', '-U', decodeURIComponent(url.username), '-d', 'url_shortener', '--format=custom', '--snapshot', snapshotId, '--file', inside]);
    docker(['cp', `pburls_db:${inside}`, dump]);
    record.backupSha256 = sha(fs.readFileSync(dump));
    await snapshot.query('ROLLBACK'); snapshot.release(); snapshot = null;
    save('BACKED_UP');
    console.log('Consistent local backup saved. Rehearsing restore and migrations in an isolated temporary database.');
    temporary = `pburls_assistant_stage1_${Date.now()}`;
    docker(['run', '-d', '--name', temporary, '--label', 'pburls.assistant-stage1=true', '--tmpfs', '/var/lib/postgresql/data', '--publish', '127.0.0.1::5432', '--env', 'POSTGRES_USER', '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_DB', image], {
      POSTGRES_USER: decodeURIComponent(url.username), POSTGRES_PASSWORD: decodeURIComponent(url.password), POSTGRES_DB: 'url_shortener',
    });
    const temporaryInfo = JSON.parse(docker(['inspect', temporary]))[0];
    const copyUrl = new URL(url); copyUrl.port = temporaryInfo.NetworkSettings.Ports['5432/tcp'][0].HostPort;
    temporaryPool = poolFor(copyUrl.toString());
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) { try { await temporaryPool.query('SELECT 1'); ready = true; break; } catch { await pause(1000); } }
    if (!ready) throw Error('Temporary database did not become ready');
    docker(['cp', dump, `${temporary}:/tmp/application.dump`]);
    docker(['exec', temporary, 'pg_restore', '-U', decodeURIComponent(url.username), '-d', 'url_shortener', '--exit-on-error', '--single-transaction', '/tmp/application.dump']);
    equal(record.before, await fingerprint(temporaryPool));
    deploy(copyUrl.toString());
    if ((await migrations(temporaryPool)).pending.length) throw Error('Rehearsal migrations incomplete');
    record.rehearsal = await verifyTables(temporaryPool);
    equal(record.before, await fingerprint(temporaryPool), true);
    save('REHEARSAL_VERIFIED');
    console.log('Restore, migrations and rolled-back constraint checks passed. Applying the two additive migrations locally.');
    // Recheck immediately before touching the actual database; never deploy unrelated changes.
    if (JSON.stringify((await migrations(pool)).pending) !== JSON.stringify(state.pending)) throw Error('Migration state changed during rehearsal');
    deploy(url.toString()); save('MIGRATIONS_APPLIED');
    if ((await migrations(pool)).pending.length) throw Error('Actual migration history incomplete');
    record.verification = await verifyTables(pool);
    equal(record.before, await fingerprint(pool), true);
    record.knowledge = (await pool.query('SELECT r.id,r.chunk_count FROM assistant_knowledge.active a JOIN assistant_knowledge.releases r ON a.release_id=r.id')).rows[0];
    record.newTableRows = (await pool.query('SELECT (SELECT count(*) FROM "AssistantOperation")::int AS operations,(SELECT count(*) FROM "AssistantUsageDay")::int AS usage_days,(SELECT count(*) FROM "AssistantUsageCall")::int AS usage_calls')).rows[0];
    save('COMPLETE');
    console.log(JSON.stringify({ status: 'ready', migrationsApplied: state.pending, verifiedExistingTables: record.before.tables.length - 1,
      verifiedSequences: record.before.sequences.length, verification: record.verification, assistantRows: record.newTableRows,
      activeKnowledgeSections: record.knowledge?.chunk_count, backupDirectory: directory, providerCalls: 0 }, null, 2));
  }
} catch {
  if (record) { try { save('NEEDS_INSPECTION'); } catch { /* Preserve the existing checkpoint if disk writes fail. */ } }
  console.error('Assistant database readiness failed. Private backup/checkpoint retained if created; no credentials or records displayed. No automatic database rollback was attempted.');
  process.exitCode = 1;
} finally {
  if (snapshot) { await snapshot.query('ROLLBACK').catch(() => {}); snapshot.release(); }
  await temporaryPool?.end(); await pool?.end();
  if (temporary) { try { docker(['rm', '-f', temporary]); } catch { console.error('Temporary stage-1 database container needs cleanup.'); } }
}
