# Step 5 — pgvector ingestion and hybrid retrieval

Implemented and tested against an isolated PostgreSQL 15 database on **5 November 2026**. Gemini is the selected provider; `gemini-embedding-001` at 768 dimensions is the initial candidate, not a measured winner. No Gemini calls or production database changes were made in this implementation.

**Local rollout update:** the actual local `pburls_db` has now been logically
migrated to the pinned pgvector image, with all original application tables and
sequences verified. See the [local migration record](LOCAL_PGVECTOR_MIGRATION.md).
The disposable service below remains for tests. The actual local 70-section
release is now [validated and active](LOCAL_KNOWLEDGE_VALIDATION.md); production
remains unchanged.

## What now exists

| Component | Implementation |
| --- | --- |
| Explicit database preparation | `knowledge/migrate.js` and `knowledge/sql/001-initial.sql`; checks PostgreSQL 15 and extension availability, applies transactionally and records a checksum. |
| Storage | Separate `assistant_knowledge` schema with releases, chunks, active pointer, embedding cache and migration history. No application tables changed. |
| Embeddings | Bounded Gemini REST batches, retrieval-document/query task modes, 768-dimensional default, normalized finite vectors and provider/profile compatibility checks. |
| Ingestion | Source-reviewed corpus, section chunks, unchanged-input reuse, bounded new-text allowance, resumable embedding cache and complete transactional staging. |
| Publication | Separate activation with expected-current-version comparison; advisory lock serializes activation, staging and purge. |
| Retrieval | Exact cosine search plus PostgreSQL full-text search, title/heading weights, reciprocal-rank fusion, deduplication and per-article diversity. |
| Freshness | Every lookup checks the chosen release. Active-version changes discard outdated results. Deleted articles disappear when the new release is activated. |
| Evaluation | Candidate release can be searched before activation; 48-question Recall@5, MRR and latency report command. |
| CI | Existing assistant test command includes provider mocks and real pgvector integration tests in a disposable PostgreSQL 15 service. |

The website chat and v2 HTTP handler are **not connected to external embeddings yet**. The existing `KNOWLEDGE_NOT_READY` response remains intentional until runtime budget controls, generation and UI release steps are integrated. No public ingestion, activation or database administration endpoint is exposed. The operator commands below are the current entry point.

## Architecture

```mermaid
flowchart TB
    Files[Approved public articles] --> Validate[Schema, content and source-review checks]
    Validate --> Sections[Title + heading + complete section]
    Sections --> Cache{Matching embedding profile and input hash?}
    Cache -->|Yes| Reuse[Reuse stored vector]
    Cache -->|No| Gemini[Explicit opt-in Gemini embedding batch]
    Gemini --> Check[Validate dimensions, finite values and magnitude]
    Check --> Reuse
    Reuse --> Stage[Stage complete immutable release in one transaction]
    Stage --> Evaluate[Evaluate the candidate without publishing it]
    Evaluate --> Approve[Operator reviews results and approves activation]
    Approve --> Active[(Atomic active-release pointer)]

    Query[Product question] --> Embed[Query embedding with matching profile]
    Embed --> Vector[Exact cosine search]
    Query --> Keywords[PostgreSQL full-text search]
    Active --> Vector
    Active --> Keywords
    Vector --> RRF[Reciprocal-rank fusion]
    Keywords --> RRF
    RRF --> Evidence[Bounded cited evidence or insufficient-evidence result]
```

## Chunk and search decisions

The 70 reviewed sections are semantic units in the editorial sense: each explains one concept. We preserve section boundaries instead of generating another LLM-driven chunking pass. Embedding input is article title, readable section heading and section text. Input hashes include the embedding text; embedding profile hashes include provider, model, dimension, revision and input format. Text unchanged by an article-version bump can reuse its embedding. A changed embedding profile requires new vectors.

The schema stores vectors without an ANN index. For 70 sections, exact search is simple and avoids approximate-index misses. HNSW is deferred until measured database latency justifies it. Exact vector matching is not guaranteed semantic relevance.

Both search branches read the same selected release in one SQL statement. Keyword search uses `websearch_to_tsquery('english', ...)` with parameterized input; semantic search orders by cosine distance. Each branch supplies at most 20 candidates. RRF uses `1 / (60 + rank)`, adds contributions for matching section IDs and selects up to four sections, with at most two from one article. Candidate evaluation uses five results. These are initial tunable settings.

The initial vector-only similarity floor is 0.55. A lexical match can admit a section independently. These rules reduce weak results but are **not calibrated confidence or proof that the evidence is sufficient**. Low-quality lexical hits remain possible. Real Gemini evaluation, unseen questions, Hinglish/typos and no-answer cases must guide thresholds and any reranker. No semantic accuracy, production p95 or percentage improvement has been claimed.

## Storage, activation and deletion

- A release ID binds the whole approved corpus digest and embedding profile. Repeated staging of the same release is idempotent.
- External embedding work runs outside the publication transaction. Successfully completed public-document embedding batches may remain cached after a failure, allowing a retry to reuse them.
- A failed provider call or staging transaction never changes the active pointer. A partial batch is rejected.
- `activate` requires an exact expected current release ID, or `none` for first activation. A competing activation fails rather than silently overwriting another operator's choice.
- Historical releases are retained for deliberate rollback. Activating a previous release can restore previously removed documentation, so do not roll back content removed for privacy/security reasons; purge that historical release instead.
- Purge refuses the active release, removes the selected historical release and its chunks, and clears the public embedding cache. Cache clearing does not alter the active vectors. It can increase future ingestion work.
- Retrieval caches only query vectors, keyed by query hash and embedding profile, for five minutes with a maximum of 128 entries. It does not cache retrieved passages or answers. Each request reads the selected release and current database state again.
- Staged-release selection is an operator/evaluation option, not a user-controlled HTTP parameter. Normal active retrieval cannot search historical releases.

## Local commands

Run the compose command from the repository root:

```powershell
docker compose -f infrastructure/compose.knowledge-test.yml up -d --wait
```

This temporarily adds one disposable test database to your usual four local infrastructure containers. It uses a separate name and port **55435**, mounts no application volume and uses temporary storage. Stopping/removing this test service loses its data. Your existing PostgreSQL container remains unchanged.

From `backend`, inspect the zero-network plan:

```powershell
npm run knowledge -- plan
```

After editing help articles, publish them with one command from `backend` (needs `ASSISTANT_KNOWLEDGE_DATABASE_URL` and the provider key in `.env.development`):

```powershell
npm run knowledge:release
```

It embeds only changed sections, runs the retrieval quality gate and activates the new release. It prints `current` (nothing to do, exit 0), `activated` (live, exit 0) or `rejected` (gate failed, exit 2, previous release stays active); any unexpected error exits 1. `ASSISTANT_KNOWLEDGE_AUTO_SYNC="true"` (development only) runs the same flow at server start.

Copy `.env.example` to **`.env.development`**, which is ignored by Git. Fill `GEMINI_EMBEDDING_API_KEY` privately when you are ready to make provider calls. Do not paste it in chat. The file is dedicated operator configuration, not automatically loaded by the application.

Prepare the disposable schema after the backup rehearsal:

```powershell
node --env-file=../.env.development scripts/assistant-knowledge.mjs migrate --apply --backup-verified
```

`--backup-verified` is an operator attestation, not an automated proof that a useful backup exists. The test service is disposable; a real database requires the production checks below.

Stage documents using real Gemini embeddings only when ready:

```powershell
node --env-file=../.env.development scripts/assistant-knowledge.mjs stage --allow-provider --max-new-texts 70
```

The command prints the staged release ID. No active knowledge is changed. The allowance limits newly embedded texts, not monetary cost. A failed run can retain cached batches; the next run only embeds missing inputs. Calls use batches of at most 16 texts, a ten-second timeout per request, no automatic provider retries, and a two-minute ingestion deadline.

Before publishing, evaluate the staged release by replacing `RELEASE_SHA256`:

```powershell
node --env-file=../.env.development scripts/assistant-knowledge.mjs search --release RELEASE_SHA256 --query "Why does my click show another city?" --allow-provider
node --env-file=../.env.development scripts/assistant-knowledge.mjs evaluate --release RELEASE_SHA256 --allow-provider
```

Evaluation runs the 48 fixed knowledge questions and may make up to 48 query-embedding calls. It reports recall at five, mean reciprocal rank and p50/p95/p99 retrieval latency. No answer-generation LLM is called. Compare repeat runs under equivalent conditions, review actual passages, and add unseen and no-answer tests before treating this as a quality gate. `liveDataCases` remain tool-boundary expectations, not static retrieval targets.

After review, explicitly activate the candidate:

```powershell
node --env-file=../.env.development scripts/assistant-knowledge.mjs activate --release RELEASE_SHA256 --expected-active none --approve
node --env-file=../.env.development scripts/assistant-knowledge.mjs status
```

For an update or rollback, replace `none` with the exact currently active release ID. Without `--release`, `search` and `evaluate` use the active release. `purge --release OLD_SHA256 --approve` removes only a non-active historical release.

`--allow-provider` is required even if a key already exists. It authorizes operator calls and their provider charges; it is not a distributed production spending limit. Before wiring this provider into HTTP traffic, Step 7 must use durable usage/budget enforcement and provider-side limits. No embedding key belongs in the frontend or public GitHub variables.

## Production preparation — separate controlled rollout

The current production release manifest resolves **`postgres:15-alpine`**. This step does not silently replace it or attach its live data directory to a different image. The tested image is PostgreSQL 15 with pgvector 0.8.7 on Debian Bookworm, pinned by digest in the isolated test compose and CI. A future server image change must be explicit; the normal deploy script deliberately does not recreate an existing database container.

1. Inspect the real server's PostgreSQL major/minor version, extension support, locale/collation, architecture, data ownership, available disk and maintenance window. The migration currently accepts only major 15.
2. Take a PostgreSQL custom-format dump and preserve role/grant definitions securely. Keep the original volume intact. Rehearse a logical restore to a new, separate PostgreSQL 15 pgvector instance with matching required roles. Moving from Alpine to Debian can change locale/collation behavior; do not mount the old data directory as a shortcut.
3. Verify application row counts, constraints, critical login/link/billing queries, sequences, indexes and ownership on the restored copy. The synthetic rehearsal in this step is not a substitute for restoring your real production backup.
4. During planned cutover, stop writes and workers, take the final dump, restore and validate the final copy. Keep the previous database protected and account for writes made after cutover before any rollback. Never use `docker compose down -v` on the application stack to perform this change.
5. Select and pin the reviewed pgvector-capable image in the deployment release process. Switch the application to the validated database/storage explicitly. No automatic image switch or production cutover is included here.
6. Apply the additive knowledge migration using a dedicated owner/migration credential. Give ingestion only its needed knowledge-schema access and runtime retrieval only `USAGE` on the schema plus `SELECT` on releases, active and chunks. Do not give the chat runtime an owner credential. `PUBLIC` access to the knowledge schema/tables is revoked.
7. Stage real embeddings, review candidate evaluation and activate. Keep the v2 chat switch off until remaining tool/generation/UI/budget release checks pass.

The knowledge migration has its own checksum history outside Prisma so it cannot break the existing deployment merely because pgvector is not installed yet. Future changes should add a new numbered migration and extend the runner; never edit an applied migration. Prisma's application schema and migrations are untouched.

## Verification performed

To repeat the complete assistant suite locally, start the disposable compose service and your existing Redis, then run from `backend`:

```powershell
$env:ASSISTANT_KNOWLEDGE_TEST_DATABASE_URL = 'postgresql://knowledge_test:disposable_knowledge_test@127.0.0.1:55435/knowledge_test'
$env:ASSISTANT_TEST_REDIS_URL = 'redis://127.0.0.1:6379'
npm run test:assistant
```

The PostgreSQL integration test creates and drops only a randomly named database on this explicitly disposable local test server. Its test URL guard refuses normal application database names. Redis tests use their existing isolated key namespaces.

- **47 assistant tests passed, 0 failed, 0 skipped**, including real Redis and real PostgreSQL 15/pgvector tests.
- Provider HTTP tests use mocked responses, not a paid key. They check explicit opt-in, task modes, dimensions, bounded requests, safe failures and no silent retry.
- Real pgvector tests use synthetic vectors. They verify additive/idempotent migration, all 70 sections, staged evaluation, exact+keyword search, parameterized input, embedding reuse, publication races, deleted-article exclusion, rollback, active-release purge denial, transaction failure isolation and an untouched synthetic application record.
- A separate `pg_dump -Fc` / `pg_restore --exit-on-error` rehearsal restored pgvector **0.8.7**, **70 sections**, **one active pointer** and the synthetic application sentinel into a fresh database.
- No real Gemini retrieval evaluation, production migration, production backup or production load benchmark has been executed. Those remain explicit operator steps, not hidden success claims.

After tests, remove only the disposable service:

```powershell
docker compose -f infrastructure/compose.knowledge-test.yml down
```

## Next step

Step 6 implements permission-checked live-data reads and short-link creation through application services. Step 7 adds grounded answer generation, bounded conversation and runtime provider accounting. Step 8 connects the replacement UI. This step prepares evidence retrieval; it does not release a complete new chat assistant.

## Primary implementation references

- [pgvector: cosine search, exact search and Docker installation](https://github.com/pgvector/pgvector).
- [Gemini embeddings: models, task modes and dimensions](https://aistudio.google.com/docs/embeddings).
- [Gemini embeddings REST API](https://aistudio.google.com/api-reference/embeddings).
