# Local PostgreSQL + pgvector — migration completed

Completed on **5 November 2026**. This record applies to the local Docker Desktop
database only. No AWS instance, production database, provider key or assistant
feature switch was changed.

## Current layout

| Item | Verified value |
| --- | --- |
| Database container | `pburls_db` — same container name as before |
| Image | `pgvector/pgvector:0.8.7-pg15-bookworm`, pinned by digest in `docker-compose.yml` |
| PostgreSQL | 15.19; source was PostgreSQL 15.18 on Alpine |
| Extension | `vector`, version `0.8.7`, enabled in `url_shortener` |
| Host connection | Existing `127.0.0.1:5435`; credentials unchanged |
| Application tables | All 27 original tables verified after restore |
| Sequences | All 5 original sequences verified, including current value/called state |
| Knowledge schema | `assistant_knowledge`, migration `001`, five tables |
| Active data volume | `docker-url-shortner_postgres_vector_data` |
| Retained original volume | `docker-url-shortner_postgres_data` |
| Running local containers | PostgreSQL/pgvector, Redis, Alloy and LGTM — still four |

There is no additional standalone pgvector process or container. Docker Desktop
shows `pburls_db` using a pgvector-enabled PostgreSQL image.

## What was verified

1. Inspected the original PostgreSQL version, roles, extensions, locale and volume.
2. Temporarily paused application database writes and disconnected old sessions
   so the dump represented a consistent final application state.
3. Saved a custom-format application dump, role definitions and a private manifest.
4. Initialized a **new volume** with the pinned Debian pgvector image, isolated
   from the network during restore. The Alpine data directory was not attached
   to the Debian server.
5. Restored with `pg_restore --exit-on-error --single-transaction`.
6. Compared each original table's row count and sorted row fingerprints, plus
   every sequence's value/called state. Locale and encoding also matched. Logical
   restore rebuilt indexes under the destination engine; it is not a promise that
   different libc versions have identical ordering for every possible string.
7. Enabled pgvector and applied the checksum-tracked knowledge migration.
8. Tested cosine distance, and tested writes inside rolled-back transactions.
9. Switched only the database service, rechecked application fingerprints before
   unpausing writes, and retained the original volume.
10. Verified authenticated TCP access from the laptop through port 5435 and that
    re-running the migration is a no-op. The maintenance `postgres` database in
    the retained original cluster was separately checked: no application tables
    or large objects were left behind.

The temporary restore/audit containers were removed. Redis, Alloy and LGTM were
left running. Existing database connections may see one disconnection during
cutover; their pools should reconnect. Restart the native backend/worker dev
command if an already-running process does not recover.

## Private backup and recovery boundary

Backup directory for this run:

```text
.artifacts/database-backups/2026-11-05T07-55-48-112Z/
  application.dump
  globals.sql
  manifest.json
  rollback.compose.json
```

The manifest records dump SHA-256, original table fingerprints and migration
checkpoints. These files are ignored by Git. They contain private application
data/role information and must not be shared or committed.

The old volume is a **pre-cutover snapshot**, not a live mirror. Rolling back to
it after new writes would omit those new writes. Before any later rollback, take
a new backup and plan how to preserve/reconcile post-cutover changes. Do not run
`docker compose down -v`, delete either volume, or mount the old Alpine data
directory into the new image.

`rollback.compose.json` selects the retained original volume and its exact original
image ID. It is a recovery override, not a routine startup file. After selecting
it with the same project and base Compose files, the restored original database's
`default_transaction_read_only` setting must be reset and old connections
disconnected. The normal Compose file must then remain consistent with the chosen
database; do not alternate between old and new volumes accidentally. Inspect the
manifest and actual database state before performing that operation.

The helper automatically restores the original service on a caught failure before
successful write resumption. It is not an unattended disaster-recovery system:
host failure or an interrupted process can require inspection of the last
checkpoint and both volumes.

## Commands from the repository root

Normal development startup remains:

```powershell
node infrastructure/scripts/local.mjs up
```

Inspect and verify the actual local database without printing credentials:

```powershell
node backend/scripts/local-pgvector.mjs plan
node backend/scripts/local-pgvector.mjs verify
```

`verify` checks host TCP login, enabled writes, vector insert/search in a rolled-back
temporary table, knowledge migration checksum and release counts. It does not call
Gemini or add fake embeddings.

For an **unmigrated original local installation only**, while its original
`pburls_db` is running:

```powershell
node backend/scripts/local-pgvector.mjs plan
node backend/scripts/local-pgvector.mjs migrate --apply
```

Do not start the newly configured database against a blank volume as a shortcut
for migrating an existing installation. The normal local launcher refuses an
existing non-pgvector database image. The migration helper requires the reviewed
single-database PostgreSQL 15 Alpine layout, matches Compose credentials, refuses
an existing destination volume, preserves roles and refuses unreviewed extra
databases/settings/extensions. Broader setups require a separate migration plan.
Keep the migration process running until completion; on interruption, inspect its
manifest before restarting services or retrying.

## Knowledge ingestion status

**Later update on 5 November 2026:** the matching 24-article/70-section release
has been validated with real Gemini query embeddings and activated locally. See
the [knowledge validation report](LOCAL_KNOWLEDGE_VALIDATION.md). The empty counts
below describe the checkpoint immediately after database migration, not the
current knowledge state.

The database now supports pgvector, but currently contains **zero knowledge
releases, zero chunks and no active knowledge pointer**. No provider call was made.

Next, prepare private operator settings for the actual local database. The
root `.env.example` now documents the actual local host port, 5435;
set the matching database credentials privately in root `.env.development`.
Add the Gemini embedding key
privately, then follow Step 5's explicit stage, evaluate and activate commands.
Do not publish synthetic test vectors as a real knowledge release.

Runtime generation additionally requires Step 7's keys, reviewed rates/budgets,
application migrations for enabled assistant features and independent switches.
Database migration alone does not enable model calls or replace the legacy chat.
Production database migration remains a separate, backed-up operation.
