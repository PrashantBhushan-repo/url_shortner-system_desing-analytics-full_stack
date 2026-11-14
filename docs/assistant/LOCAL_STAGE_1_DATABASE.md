# Local Stage 1 — assistant application database readiness

Completed on **5 November 2026**. Only the local PostgreSQL database on port 5435
was changed. No runtime flag, Gemini configuration, production service or API
budget was enabled or modified.

## Changes applied

Exactly two migrations were pending; there were no failed/unresolved migrations
and no unrelated pending migrations:

| Migration | New objects |
| --- | --- |
| `20261105000000_assistant_operations` | `AssistantOperation`: operation identity, ownership, confirmation state and cache-recovery tracking. |
| `20261105001000_assistant_usage` | `AssistantUsageDay` and `AssistantUsageCall`: durable token/cost reservations and provider-call settlement. |

Both were applied with the existing Prisma `migrate deploy` CLI. Applied
migration checksums were checked against the local files (including normalized
line endings). No historical migration file or existing application row was
rewritten to make deployment succeed.

## Backup and restore rehearsal

A PostgreSQL repeatable-read exported snapshot was shared by the custom-format
dump and its table/sequence fingerprints. This provides a consistent backup
without stopping the database container. The backup was restored into a temporary
PostgreSQL/pgvector container, using temporary storage and a loopback-only random
port. Its restored data matched the snapshot before any migration ran.

The two migrations were first applied and verified on that restored copy. Only
after the rehearsal passed were they applied to the actual local database.

Private backup directory:

```text
.artifacts/database-backups/assistant-stage1-2026-11-05T13-15-38-319Z/
  application.dump
  manifest.json
```

This directory is ignored by Git and contains private application data. The
manifest records the backup SHA-256, original fingerprints and verification
checkpoints. It is not a public benchmark artifact.

## Verification results

- **31 existing data tables** matched before/after: 26 application data tables and
  five knowledge-schema tables. The Prisma migration journal is excluded from
  row-fingerprint comparison because it intentionally gains migration records.
- **Five sequences** retained their exact values and called state.
- The approved **70-section active knowledge release** remained unchanged.
- All three new assistant tables exist and are empty after testing.
- **Eight constraint checks** passed on both the restored copy and actual local
  database: nonnegative usage counters, usage kind/status, operation status,
  per-user idempotency uniqueness and user/link foreign keys.
- Recovery and request-lookup indexes exist.
- Verification inserts and updates were contained in transactions and rolled
  back; no test operation or usage record was left behind.
- Prisma schema validation, client regeneration and migration status passed.
- The generated Prisma client successfully queried all three new models.
- A second readiness run reported `already-ready` and did not reapply migrations.
- Approved knowledge/source checks passed.
- The temporary rehearsal container was removed; the original four containers
  remained running. **Zero provider calls** were made.

The data comparisons describe this run's observations. On a future run,
concurrent application writes could legitimately change fingerprints; the helper
stops with an inspection checkpoint rather than automatically restoring an old
backup and discarding those writes.

## Repeatable checks

From `backend/`:

```powershell
node --env-file=../.env.development scripts/assistant-db-readiness.mjs plan
node --env-file=../.env.development scripts/assistant-db-readiness.mjs apply
```

With no pending migrations, `apply` only repeats rolled-back table/constraint
checks. If migrations are pending, it allows only these two assistant migrations,
creates a fresh backup, verifies a restore and rehearses before deployment. It
refuses a remote database, another port/database, unresolved history, checksum
drift or unrelated pending migrations. The helper never calls a model provider.

No automatic migration rollback is attempted on failure: a backup is evidence and
a recovery option, not permission to discard new application writes. Inspect the
manifest and actual migration state first.

**Later update:** [Stage 2 runtime configuration](LOCAL_STAGE_2_RUNTIME.md) completed
its approved local rates, budgets, separate secret and bounded smoke test. The
website switch remains off. Stage 3 controls local chat enablement and acceptance.
