# Environment configuration — three files to manage

```text
url_shortner/
├── .env.example       # Public template, committed to Git
├── .env.development   # Private local values, ignored by Git
└── .env.production    # Private production upload source, ignored by Git
```

Edit existing files; do not overwrite credentials with examples. Sections cover
database, Redis, login, email, OAuth, payments, admin, assistant, observability,
MaxMind and deployment. Empty optional values mean an integration is unconfigured.

## Automatic selection

| Command / process | Configuration |
| --- | --- |
| `npm --prefix backend run dev` | Root `.env.development`; backend + worker |
| `npm --prefix frontend run dev` | Root `.env.development`, public allowlist only |
| `node infrastructure/scripts/local.mjs up` | Root `.env.development`; four infrastructure containers |
| `node infrastructure/scripts/local.mjs --full-stack up` | Same file; container connections use `DOCKER_*` |
| `npm --prefix backend run knowledge -- plan` | Selected root environment; no provider call |
| `npm --prefix backend run start:prod` | Root `.env.production`, or injected production variables |
| `npm --prefix frontend run build` | Public production values or build arguments |
| CI / tests with `NODE_ENV=test` | Injected disposable values only; no private files |
| EC2 deployment | SSM parameters fetched into generated `/etc/pburls/` files |

The backend defaults to development; production commands explicitly select
production. Shell/injected variables win. Paths are relative to the repository,
not the terminal directory. There is no fallback to generic `.env`, `.env.local`,
backend-local files or another environment. Duplicate names fail validation.

For a fresh checkout, copy only if absent:

```powershell
if (!(Test-Path .env.development)) { Copy-Item .env.example .env.development }
if (!(Test-Path .env.production)) { Copy-Item .env.example .env.production }
```

For production set `NODE_ENV=production`, canonical HTTPS URLs, deployment values
and production credentials. The example has development defaults, not ready-made
production credentials.

## Development

```powershell
node infrastructure/scripts/local.mjs up
npm --prefix backend run dev
# In another terminal:
npm --prefix frontend run dev
```

Native processes use `DATABASE_URL` with the published host port (normally
`127.0.0.1:5435`) and `REDIS_URL` with the host Redis port. Full-stack Compose uses
`DOCKER_DATABASE_URL` with `db:5432` and `DOCKER_REDIS_URL` with `redis:6379`.
Keep the database credentials consistent with `DB_*`; URL-encode URL passwords.
Changing the file does not change an existing PostgreSQL volume's password.

Backend/worker derive separate names and metrics ports from
`BACKEND_METRICS_PORT` / `WORKER_METRICS_PORT`. Other selected telemetry values
are respected. Restart backend/worker and Vite after editing environment values.
Run `dev:setup` deliberately for migrations/seeds, not for routine reloads.

## Assistant and knowledge ingestion

Local keys, budgets and `ASSISTANT_KNOWLEDGE_DATABASE_URL` all live in
`.env.development`. A permitted Gemini key can serve both generation and
embedding. The write-capable operator connection remains separate from the
optional runtime read-only credential.

```powershell
npm --prefix backend run knowledge -- plan
npm --prefix backend run knowledge -- status
# Explicit provider-consuming operation:
npm --prefix backend run knowledge -- stage --allow-provider --max-new-texts 40
```

The historical Stage 2 runtime checker expects rollout flags off. For ordinary
current development validation use `npm --prefix backend run dev:check`.

## Production upload

`.env.production` is prepared locally, not downloaded from AWS. Blank local values
do not mean their AWS counterparts are blank. Development secrets are not copied
automatically into production.

```powershell
# Local validation, names and sizes only. No AWS calls.
node infrastructure/scripts/upload-production-env.mjs --dry-run
# Only when ready to update SSM:
node infrastructure/scripts/upload-production-env.mjs --apply
```

For CloudShell, upload `.env.production`, `upload-production-env.mjs` and
`production-config.mjs` into the same directory. Requires Node.js 18+ and an
authenticated AWS CLI:

```bash
node upload-production-env.mjs --file .env.production --dry-run
# Review before explicitly uploading:
node upload-production-env.mjs --file .env.production --apply
```

`AWS_REGION` / `PARAMETER_PREFIX` select the actual deployment, with optional
`--region` / `--prefix` overrides. Verify against your existing AWS resources.

| Production file values | Existing SSM parameter |
| --- | --- |
| Application settings | `/pburls/production/runtime-env` |
| `OTLP_ENDPOINT`, `OTLP_USERNAME`, `OTLP_PASSWORD`, `OBS_POSTGRES_PASSWORD` | `/pburls/production/observability-env` |
| `GHCR_PULL_TOKEN` | `/pburls/production/ghcr-token` |
| `MAXMIND_ACCOUNT_ID`, `MAXMIND_LICENSE_KEY` | `/pburls/production/maxmind-credentials`, JSON |

Monitoring, registry and MaxMind secrets are excluded from application runtime.
Empty optional groups are not uploaded/deleted; partial groups fail validation.
On `--apply`, existing runtime keys absent from the local file are retained.
Nonempty local values override the same live keys; review the local file first.
The dry run does not contact AWS, so its sizes exclude any live-only keys.
If monitoring is enabled but all four monitoring values are absent locally,
`--apply` first confirms that the existing AWS parameter exists and preserves it.
It does not download or print those secrets.

Standard SSM parameters have a 4 KB limit. Oversized payloads fail before writes;
Advanced requires explicit `--tier Advanced` and may incur charges. An upload
does not restart containers: apply values through normal deployment/configuration
refresh. EC2's generated runtime/observability/timer files are deployment outputs,
not additional files you maintain. This consolidation did not update AWS.

## Frontend and Git safety

Only `VITE_API_URL` and the Vite server's `DEV_API_PROXY_TARGET` are read for the
frontend. Other `VITE_*` variables and backend secrets are not exposed. Private
files are excluded from Docker builds. Only root `.env.example` is committed.
The uploader uses a private temporary JSON file rather than secret command-line
arguments and removes it afterward. Use single-line values; quote `#` and spaces,
and prefer single quotes for a literal `$` when using Compose.

## Preservation record

Original bytes for all 17 files, with SHA-256 hashes, are retained in gitignored
`.artifacts/environment-backups/original-files.json`. `manifest.json` records
source names and key counts. Both new private files preserve their source keys;
native connection hostnames and obsolete file paths were adapted. Do not share
the private backup. Original values remain recoverable there.

The original root file's stored login secret was previously ignored by the native
launcher. The unified setup now uses that stored secret consistently. A local
session signed with the old fallback may need to sign in again; database records
and account passwords were not changed.
