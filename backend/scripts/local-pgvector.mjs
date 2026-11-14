// Local-only PostgreSQL 15 logical migration. Never connects to AWS or a remote DB.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import pg from 'pg';
import { migrateKnowledge } from '../src/assistant/knowledge/migrate.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const image = 'pgvector/pgvector:0.8.7-pg15-bookworm@sha256:88164492558c9773a1e17a8305abaca7863e05b3d8bbcdb792774890a2047e06';
const source = 'pburls_db';
const mode = process.argv[2] || 'plan';
const docker = (args, input, env = {}) => execFileSync('docker', args, { cwd: root, input, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
const inspect = name => JSON.parse(docker(['inspect', name]))[0];
const qi = value => '"' + value.replaceAll('"', '""') + '"';
const literal = value => "'" + value.replaceAll("'", "''") + "'";
const psql = (container, user, database, sql) => docker(['exec', '-i', container, 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', user, '-d', database, '-qAt'], sql);
const json = (container, user, database, sql) => JSON.parse(psql(container, user, database, sql));
const digest = value => createHash('sha256').update(value).digest('hex');
let manifest, manifestPath, recovery;

function fingerprints(container, user, database) {
  const tables = json(container, user, database, `SELECT coalesce(json_agg(json_build_object('schema',schemaname,'table',tablename) ORDER BY schemaname,tablename),'[]') FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema') AND schemaname NOT LIKE 'pg_toast%' AND schemaname NOT LIKE 'pg_temp%';`);
  const result = [];
  for (const item of tables) {
    const row = json(container, user, database, `SET TIME ZONE 'UTC'; SELECT json_build_object('count',count(*)::text,'hash',md5(coalesce(string_agg(h,'' ORDER BY h COLLATE "C"),''))) FROM (SELECT md5(row_to_json(t)::text) h FROM ${qi(item.schema)}.${qi(item.table)} t) s;`);
    result.push({ ...item, ...row });
  }
  const sequences = json(container, user, database, `SELECT coalesce(json_agg(json_build_object('schema',schemaname,'sequence',sequencename) ORDER BY schemaname,sequencename),'[]') FROM pg_sequences WHERE schemaname NOT IN ('pg_catalog','information_schema');`);
  for (const item of sequences) Object.assign(item, json(container, user, database, `SELECT row_to_json(s) FROM (SELECT last_value::text,is_called FROM ${qi(item.schema)}.${qi(item.sequence)}) s;`));
  return { tables: result, sequences };
}
function sameData(before, after, allowKnowledge = false) {
  const tables = allowKnowledge ? after.tables.filter(item => item.schema !== 'assistant_knowledge') : after.tables;
  if (JSON.stringify(before) !== JSON.stringify({ tables, sequences: after.sequences })) throw Error('Restored table/sequence fingerprints differ');
}
async function ready(container, user, database) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try { psql(container, user, database, 'SELECT 1;'); return; } catch { await pause(1000); }
  }
  throw Error('Local PostgreSQL did not become ready');
}
function writeManifest(status) {
  manifest.status = status;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
}
function unfreeze(container, user, database) {
  psql(container, user, 'postgres', `ALTER DATABASE ${qi(database)} RESET default_transaction_read_only; SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${literal(database)} AND pid<>pg_backend_pid();`);
}

function inventory(container, user, database) {
  return json(container, user, database, `SELECT json_build_object(
    'version',current_setting('server_version_num')::int,
    'database',current_database(),
    'databases',(SELECT json_agg(datname ORDER BY datname) FROM pg_database WHERE NOT datistemplate),
    'roles',(SELECT json_agg(rolname ORDER BY rolname) FROM pg_roles WHERE rolname NOT LIKE 'pg_%'),
    'schemas',(SELECT json_agg(nspname ORDER BY nspname) FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema') AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp%'),
    'locale',(SELECT json_build_object('encoding',pg_encoding_to_char(encoding),'collate',datcollate,'ctype',datctype) FROM pg_database WHERE datname=current_database()),
    'sizeBytes',pg_database_size(current_database()),
    'extensions',(SELECT json_agg(extname ORDER BY extname) FROM pg_extension));`);
}

try {
  const info = inspect(source);
  const env = Object.fromEntries(info.Config.Env.map(item => { const at = item.indexOf('='); return [item.slice(0, at), item.slice(at + 1)]; }));
  const user = env.POSTGRES_USER || 'postgres', database = env.POSTGRES_DB || user;
  const mount = info.Mounts.find(item => item.Destination === '/var/lib/postgresql/data');
  const project = info.Config.Labels['com.docker.compose.project'];
  if (!mount || mount.Type !== 'volume' || !/^[a-z0-9][a-z0-9_-]*$/.test(project || '') || !env.POSTGRES_PASSWORD) throw Error('Unsupported local container configuration');
  const details = inventory(source, user, database);
  if (mode === 'plan') {
    console.log(JSON.stringify({ container: source, project, sourceImage: info.Config.Image, sourceVolume: mount.Name,
      targetImage: image, targetVolume: `${project}_postgres_vector_data`, ...details, externalProviderCalls: 0 }, null, 2));
  } else if (mode === 'verify') {
    const binding = info.NetworkSettings.Ports['5432/tcp']?.find(item => item.HostIp === '127.0.0.1');
    if (!binding || info.Config.Image !== image) throw Error('Expected a loopback-only pgvector database');
    const pool = new pg.Pool({ host: '127.0.0.1', port: Number(binding.HostPort), user, password: env.POSTGRES_PASSWORD, database, max: 1, connectionTimeoutMillis: 3000, statement_timeout: 10000 });
    pool.on('error', () => {});
    try {
      const migration = await migrateKnowledge(pool);
      if (migration.changed) throw Error('Expected an already-applied knowledge migration');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('CREATE TEMP TABLE pburls_vector_write_probe(embedding vector(3))');
        await client.query("INSERT INTO pburls_vector_write_probe VALUES('[1,0,0]')");
        const result = (await client.query("SELECT current_setting('default_transaction_read_only') AS read_only, embedding <=> '[1,0,0]'::vector AS distance FROM pburls_vector_write_probe")).rows[0];
        if (result.read_only !== 'off' || result.distance !== 0) throw Error('Host vector write/read check failed');
        await client.query('ROLLBACK');
      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; } finally { client.release(); }
      const knowledge = (await pool.query('SELECT (SELECT count(*) FROM assistant_knowledge.releases)::int AS releases,(SELECT count(*) FROM assistant_knowledge.chunks)::int AS chunks,(SELECT count(*) FROM assistant_knowledge.active)::int AS active')).rows[0];
      console.log(JSON.stringify({ status: 'verified', hostAccess: 'loopback', port: Number(binding.HostPort), writesEnabled: true, knowledgeMigration: migration.version, ...knowledge, providerCalls: 0 }, null, 2));
    } finally { await pool.end(); }
  } else if (mode === 'migrate' && process.argv.includes('--apply')) {
    const targetVolume = `${project}_postgres_vector_data`;
    if (info.Config.Image === image && mount.Name === targetVolume) {
      const result = json(source, user, database, "SELECT json_build_object('vectorVersion',(SELECT extversion FROM pg_extension WHERE extname='vector'),'knowledgeMigration',(SELECT checksum FROM assistant_knowledge.migrations WHERE id='001')); ");
      if (result.vectorVersion !== '0.8.7' || !result.knowledgeMigration) throw Error('Existing vector database is incomplete');
      console.log('Local pgvector migration is already active; no data changed.');
    } else {
      if (info.Config.Image !== 'postgres:15-alpine' || details.version < 150000 || details.version >= 160000 ||
        user !== 'postgres' || JSON.stringify(details.roles) !== '["postgres"]' || JSON.stringify(details.schemas) !== '["public"]' ||
        details.databases.some(name => ![database, 'postgres'].includes(name)) || details.extensions.some(name => name !== 'plpgsql')) throw Error('This migration requires a reviewed single-database PostgreSQL 15 Alpine installation');
      // Do not silently drop role/database customizations or reuse an existing target.
      if (Number(psql(source, user, database, 'SELECT count(*) FROM pg_db_role_setting;').trim()) !== 0 || Number(psql(source, user, database, 'SELECT count(*) FROM pg_largeobject_metadata;').trim()) !== 0) throw Error('Custom settings/large objects need a separate migration review');
      if (database === 'postgres' || Number(psql(source, user, 'postgres', "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema');").trim()) !== 0 ||
        Number(psql(source, user, 'postgres', 'SELECT count(*) FROM pg_largeobject_metadata;').trim()) !== 0) throw Error('The maintenance database must not contain application records');
      let exists = false; try { docker(['volume', 'inspect', targetVolume]); exists = true; } catch { /* New destination expected. */ }
      if (exists) throw Error('Target volume already exists; never overwrite it');
      docker(['image', 'inspect', image]);
      const configFiles = info.Config.Labels['com.docker.compose.project.config_files'].split(',');
      if (configFiles.some(file => !path.resolve(file).startsWith(root) || !existsSync(file))) throw Error('Compose files must be inside this checkout');
      const compose = ['compose', '--project-directory', root, '--project-name', project, ...configFiles.flatMap(file => ['-f', file])];
      const configured = JSON.parse(docker([...compose, 'config', '--format', 'json']));
      const db = configured.services.db;
      if (db.image !== image || configured.volumes.postgres_vector_data.name !== targetVolume ||
        db.environment.POSTGRES_PASSWORD !== env.POSTGRES_PASSWORD || db.environment.POSTGRES_USER !== user || db.environment.POSTGRES_DB !== database ||
        !db.volumes.some(volume => volume.source === 'postgres_vector_data' && volume.target === '/var/lib/postgresql/data')) throw Error('Compose settings must exactly match the reviewed source credentials and new destination');

      const run = new Date().toISOString().replace(/[:.]/g, '-');
      const directory = path.join(root, '.artifacts', 'database-backups', run);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      manifestPath = path.join(directory, 'manifest.json');
      const restoreContainer = `pburls_pgvector_restore_${Date.now()}`;
      const rollbackFile = path.join(directory, 'rollback.compose.json');
      writeFileSync(rollbackFile, JSON.stringify({ services: { db: { image: info.Image, volumes: [{ type: 'volume', source: 'postgres_rollback_data', target: '/var/lib/postgresql/data' }] } }, volumes: { postgres_rollback_data: { external: true, name: mount.Name } } }, null, 2));
      manifest = { version: 1, sourceContainer: source, sourceImage: info.Config.Image, sourceImageId: info.Image, sourceVolume: mount.Name,
        targetImage: image, targetVolume, database, user, project, directory, rollbackFile, restoreContainer, configFiles,
        warning: 'Private database backup; do not commit or share. Old volume is retained. Never use compose down -v.' };
      writeManifest('PREPARED');
      console.log('Preflight passed. Briefly pausing database writes for a consistent final backup.');
      recovery = { compose, rollbackFile, user, database, restoreContainer, cutover: false };
      psql(source, user, 'postgres', `ALTER DATABASE ${qi(database)} SET default_transaction_read_only=on; SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=${literal(database)} AND pid<>pg_backend_pid();`);
      writeManifest('SOURCE_READ_ONLY');
      const baseline = fingerprints(source, user, database);
      manifest.baseline = baseline;
      const dumpInContainer = `/tmp/pburls-pgvector-${run}.dump`;
      docker(['exec', source, 'pg_dump', '-U', user, '-d', database, '--format=custom', '--file', dumpInContainer]);
      const dumpFile = path.join(directory, 'application.dump');
      docker(['cp', `${source}:${dumpInContainer}`, dumpFile]);
      const globals = docker(['exec', source, 'pg_dumpall', '-U', user, '--globals-only', '--no-tablespaces']);
      writeFileSync(path.join(directory, 'globals.sql'), globals, { mode: 0o600 });
      manifest.dumpSha256 = digest(readFileSync(dumpFile)); writeManifest('BACKED_UP');
      console.log(`Backup saved privately. Checking restore of ${baseline.tables.length} tables and ${baseline.sequences.length} sequences.`);

      docker(['volume', 'create', targetVolume]);
      docker(['run', '-d', '--name', restoreContainer, '--network', 'none', '--label', 'pburls.local-pgvector-migration=true',
        '--mount', `type=volume,source=${targetVolume},target=/var/lib/postgresql/data`,
        '--env', 'POSTGRES_USER', '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_DB', image], undefined,
      { POSTGRES_USER: user, POSTGRES_PASSWORD: env.POSTGRES_PASSWORD, POSTGRES_DB: database });
      await ready(restoreContainer, user, database);
      // The bootstrap role exists already. Restore its exact original attributes/password.
      const roleSql = globals.split('\n').filter(line => !['CREATE ROLE postgres;', 'CREATE ROLE "postgres";'].includes(line.trim())).join('\n');
      psql(restoreContainer, user, 'postgres', roleSql);
      docker(['cp', dumpFile, `${restoreContainer}:/tmp/application.dump`]);
      docker(['exec', restoreContainer, 'pg_restore', '-U', user, '-d', database, '--exit-on-error', '--single-transaction', '/tmp/application.dump']);
      sameData(baseline, fingerprints(restoreContainer, user, database));
      const restored = inventory(restoreContainer, user, database);
      if (JSON.stringify(restored.locale) !== JSON.stringify(details.locale)) throw Error('Restored database locale/encoding changed');
      const sql = readFileSync(new URL('../src/assistant/knowledge/sql/001-initial.sql', import.meta.url), 'utf8');
      const checksum = digest(sql.replace(/\r\n/g, '\n'));
      psql(restoreContainer, user, database, `BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='15s'; SELECT pg_advisory_xact_lock(hashtext('pburls-knowledge-release')); ${sql}
        CREATE TABLE assistant_knowledge.migrations(id text PRIMARY KEY, checksum text NOT NULL); INSERT INTO assistant_knowledge.migrations VALUES('001',${literal(checksum)}); COMMIT;`);
      const probe = json(restoreContainer, user, database, "SELECT json_build_object('vectorVersion',(SELECT extversion FROM pg_extension WHERE extname='vector'),'cosineDistance','[1,0,0]'::vector <=> '[1,0,0]'::vector,'knowledgeTables',(SELECT count(*) FROM pg_tables WHERE schemaname='assistant_knowledge')); ");
      if (probe.vectorVersion !== '0.8.7' || probe.cosineDistance !== 0 || probe.knowledgeTables !== 5) throw Error('pgvector/schema verification failed');
      psql(restoreContainer, user, database, 'BEGIN; CREATE TABLE public.pburls_migration_write_probe(id integer); INSERT INTO public.pburls_migration_write_probe VALUES(1); ROLLBACK;');
      psql(restoreContainer, user, 'postgres', `ALTER DATABASE ${qi(database)} SET default_transaction_read_only=on;`);
      manifest.probe = probe; writeManifest('RESTORE_VERIFIED');
      console.log('Restore fingerprints, locale, sequences and vector search verified. Switching only the database container.');
      docker(['stop', restoreContainer]);
      docker(['rm', restoreContainer]);
      recovery.cutover = true;
      docker([...compose, 'up', '-d', '--no-deps', '--pull', 'never', 'db']);
      await ready(source, user, database);
      const selected = inspect(source);
      if (selected.Config.Image !== image || selected.Mounts.find(item => item.Destination === '/var/lib/postgresql/data')?.Name !== targetVolume) throw Error('Cutover selected the wrong image/volume');
      sameData(baseline, fingerprints(source, user, database), true);
      manifest.knowledgeChecksum = checksum; writeManifest('CUTOVER_VERIFIED_READ_ONLY');
      unfreeze(source, user, database);
      recovery = null;
      if (psql(source, user, database, 'SHOW default_transaction_read_only;').trim() !== 'off') throw Error('New database writes did not resume');
      writeManifest('COMPLETE');
      console.log(JSON.stringify({ status: 'complete', container: source, image, originalTablesVerified: baseline.tables.length,
        originalSequencesVerified: baseline.sequences.length, vectorVersion: probe.vectorVersion, knowledgeTables: probe.knowledgeTables,
        backupDirectory: directory, retainedOriginalVolume: mount.Name, activeVolume: targetVolume, providerCalls: 0, knowledgeReleaseActivated: false }, null, 2));
    }
  } else {
    throw Error('Use plan, verify or migrate --apply');
  }
} catch {
  if (recovery) {
    try {
      if (recovery.cutover) docker([...recovery.compose, '-f', recovery.rollbackFile, 'up', '-d', '--no-deps', '--pull', 'never', 'db']);
      await ready(source, recovery.user, recovery.database);
      unfreeze(source, recovery.user, recovery.database);
      writeManifest('FAILED_ORIGINAL_RESTORED');
      console.error('Migration failed; original database restored and writes resumed. New volume/backup retained for inspection.');
    } catch { console.error('Recovery needs inspection. Both database volumes and the private backup were retained. See the backup manifest.'); }
    try { const temporary = inspect(recovery.restoreContainer); if (temporary.Config.Labels?.['pburls.local-pgvector-migration'] === 'true') docker(['rm', '-f', recovery.restoreContainer]); } catch { /* No temporary container exists. */ }
  }
  console.error('Local pgvector operation failed. No credentials or database records displayed.'); process.exitCode = 1;
}
