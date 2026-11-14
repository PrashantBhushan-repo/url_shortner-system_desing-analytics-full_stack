# Step 6 — Authorized live-data and link tools

Implemented and tested on **5 November 2026**. Ten operations now have executable adapters behind two default-off flags. They call application services and database models directly inside the backend. No LLM, embedding provider or MCP network round-trip is needed for these operations. The existing website chat is still the legacy UI; Step 8 will connect the replacement.

## Available operations

| Tool | Current behavior | Permissions and boundaries |
| --- | --- | --- |
| `getPublicPlans` | Current active plans, integer prices in currency minor units, cycles and allowed feature fields. | Public; no account records or provider secrets. |
| `getMySubscription` | Effective current plan, status, expiry, cancellation flag, active-link usage and limits. | Current verified account; managed administrator access is explicitly marked and does not invent a paid subscription expiry. |
| `listMyLinks` | Search, state filtering and stable paginated results. | Owner-only, maximum 20 rows per page; no password hashes. |
| `getLinkDetails` | Current destination, short URL, state, expiry and password-protected boolean. | Exact ID or case-preserved code; another account's link and a missing link return the same unavailable result. |
| `getLinkAnalytics` | Overview, timeseries, geography, device/browser and referrer reports. | Owner-only; current plan gates apply to requested breakdowns, retention is clamped and worker lag is stated. |
| `getMyTopLinks` | Bounded account ranking from raw click counts. | Up to 10 owned active links; 30-day requested window clamped to current retention. |
| `generateLinkQr` | Tracked destination and a bounded PNG data URL. | Current QR entitlement and active/unexpired owned link; destination includes `src=qr`. |
| `createShortLink` | Real creation with optional alias, expiry and ready custom domain. | Explicit request, current session, live quota/features, valid HTTP(S) URL and durable idempotency. |
| `updateLink` | Change the destination and/or supported expiry field. | Exact-action confirmation, current ownership and unchanged target snapshot. Password, alias and domain changes are not exposed through this tool. |
| `deactivateLink` | Mark the link inactive. | Exact-action confirmation; no hard-delete or account-wide batch operation. |

Registry preparation and catalog metadata remain conservative: preparing a tool is never permission to execute it. The executor independently validates the schema and checks current state. Calling an arbitrary tool name is denied, even for an administrator. Administrators using these personal tools cannot read or mutate other users' links.

## Request flow

```mermaid
flowchart TB
    Request[POST /api/assistant/v2/chat] --> Gateway[Body validation, JWT/session checks<br/>Redis rate and concurrency admission]
    Gateway --> Router[Deterministic query router]
    Router --> Contract[Strict named-tool schema]
    Contract --> Account[Recheck current account, token version,<br/>session and JWT expiry]
    Account --> Risk{Operation type}

    Risk -->|Read| Owner[Owner-scoped database query<br/>Current subscription and feature checks]
    Owner --> Services[Existing analytics and plan services<br/>Safe result projections]
    Services --> Check[Recheck account and plan<br/>Recheck a selected link's owner and state]
    Check --> Result[Structured current result<br/>No model-generated facts]

    Risk -->|Create| Key[Client idempotency key<br/>Bound to session, conversation and arguments]
    Key --> Transaction[PostgreSQL transaction<br/>Shared account lock + live quota]
    Transaction --> Insert[Insert one unique code<br/>Record committed operation atomically]
    Insert --> Result

    Risk -->|Update / deactivate| Preview[Save exact-action preparation<br/>Return preview + confirmation token]
    Preview --> Confirm[Explicit confirmation request<br/>Same context, key and arguments]
    Confirm --> Recheck[Verify token, expiry and target snapshot<br/>Lock and recheck the link]
    Recheck --> Fence[Redis mutation fence<br/>Suppress stale cache fills]
    Fence --> Commit[Commit link change + operation outcome<br/>in one PostgreSQL transaction]
    Commit --> Recover[Compare-and-clear cache guard<br/>Durable recovery if acknowledgement fails]
    Recover --> Result
```

Simple greetings/navigation and static knowledge keep their separate routing branches. Step 5 retrieval remains isolated; Step 7 will connect grounded generation. This step does not give the LLM SQL, Redis commands, database credentials or unrestricted MCP access.

## Identity, ownership and live-state checks

The gateway now passes server-derived JWT expiry, current token version and a write-eligibility marker to the executor. Request bodies cannot set actor identity, roles, feature permissions or a tool name.

Private tools recheck the database account and session rather than trusting chat history. Session revocation, token-version changes, account suspension and expired access tokens deny execution. Legacy short-lived access tokens may still use their existing compatible read behavior; assistant writes require a current session-bound token containing the verified token version. Signing in again obtains the normal current token.

All personal link queries constrain `user_id` even if the account is an administrator. Single-link reads check the selected record again before returning it; changed/deleted/transferred records fail rather than returning a stale selected-link result. Private reads also compare the effective plan before and after loading the report. An entitlement change causes a retryable conflict instead of returning an older, broader report.

Results are point-in-time reads, not a promise that no database change can happen immediately afterward. Lists are queried with owner filters and explicit ordering/pagination. Backend query failures are not formatted as zero analytics or free subscriptions. Reports include their range, UTC interpretation, retention cutoff and asynchronous-ingestion note. These tools do not expose raw click IPs, visitor identifiers, authentication secrets or complete database rows.

## Creation: validation, quota and retries

Creation validates the strict tool schema, canonicalizes the HTTP(S) destination, disallows credential-bearing URLs, and calls the existing plan policy. Custom domain selection requires the current account's domain, TXT verification and active HTTPS. Expiry must be in the future; existing plan default/allowed expiry rules still apply.

The URL repository's normal creation path now acquires the **same PostgreSQL account advisory lock** as the assistant. It rechecks quota inside that serialized path. Website, bulk and existing MCP creation calls reaching `createUrl` therefore cannot race an assistant request past the active-link quota. The ordinary HTTP middleware remains in place. A test exercises website and assistant creation concurrently with exactly one quota slot remaining.

The assistant additionally counts the account's recent created URL rows against the configured creation limit/window. This rolling per-account safeguard includes website-created links. It is separate from the existing HTTP IP/request limiter, so their counting semantics are not identical. Replaying a committed request does not consume another creation slot.

An automatic code uses the existing cryptographic Base62 generator. Database uniqueness arbitrates collisions, with bounded retries. An explicit alias conflict returns a conflict; it is not silently replaced by another alias. `INSERT ... ON CONFLICT DO NOTHING` keeps collision retries usable inside the same transaction.

`AssistantOperation` stores a server operation UUID, account, client key, hashed request/session binding, tool, argument hash, target ID and status. It does not store a raw user message, destination, password, JWT or session token. A creation and its completed operation record commit together. A retry with the same client key returns the previously created link's current state. Parallel retries serialize to one creation. Reusing a key for different arguments, another conversation, another session or another tool returns a conflict.

If the target was physically deleted, its ledger target becomes null and a replay returns unavailable; it never recreates the deleted link. User deletion cascades operation records. Records are not automatically pruned in this step: erasing idempotency history can permit duplicate execution if an old key is later reused. A future retention policy must preserve the intended retry guarantee.

## Confirmation contract

**Two IDs have different jobs:**

- `execution.idempotencyKey`: client-generated UUID, kept unchanged for retries of the same intended action.
- `data.operationId`: server ledger UUID returned in the response, useful for tracing/recovery. Do not substitute it for the client key.

Updates and deactivation first return `CONFIRMATION_REQUIRED` with an exact preview, a five-minute expiry and a confirmation token. The HMAC uses the existing strong server JWT secret; no extra external API key is needed. The database stores only the token hash. The token binds the server operation, tool, normalized arguments, account/session/token version, conversation, target snapshot and expiry.

The next request must repeat the same message/arguments and client context and supply that token. A plain “yes” never executes a write. Another account, another session/conversation, altered arguments, an expired token or an edited target cannot reuse the confirmation. A completed request can return its result idempotently; it cannot apply the write again.

The token belongs to the frontend confirmation control, not the LLM prompt or model tool output. Step 8 must render a clear approve/cancel interaction. Step 7 must keep confirmation material out of provider context. A development JWT secret shorter than 32 characters cannot issue these confirmations; use a proper private secret and sign in again when changing it.

## Cache correctness and recovery

Ordinary cache invalidation can silently fail, and a redirect started before an update can refill an old destination afterward. The new shared Redis protocol addresses both races:

1. Cache reads retrieve the cached value and generation in one Lua call.
2. A cache fill succeeds only if its observed generation is still current and no mutation fence exists.
3. Before a confirmed write, the assistant atomically fences the short code, increments its generation and removes the cached value. A conflicting operation cannot take over that fence.
4. Redirects continue through PostgreSQL while fenced. Cache fills are suppressed.
5. After the transaction resolves, compare-and-clear increments the generation again, removes any cached value and releases only the matching operation's fence. A slow pre-commit lookup cannot refill the old destination afterward.
6. The normal website invalidation path also advances the generation, protecting it from stale in-flight fills.

Fences deliberately have **no expiry**: a crashed transaction must not revive a cached destination merely because a timer elapsed. If cache acknowledgement fails after commit, the database result remains committed and the fence keeps redirects on the database until recovery. This favors correctness over temporary per-link cache performance.

With both assistant flags enabled, the backend starts bounded recovery on startup and every 30 seconds. It retries completed operations and expires abandoned preparations after their deadline. An incremental Redis scan also finds fences whose ledger rows disappeared through account deletion; compare-and-clear cannot remove a replacement operation's fence. Recovery is internal maintenance and is not exposed as a chat tool. The local/prod Redis setup is standalone; this multi-key Lua protocol is not advertised as Redis Cluster compatible.

Redis unavailable before fencing prevents an update/deactivation from committing. Provider calls are not involved. An unknown database commit acknowledgement returns an uncertain failure; the caller retries the **same idempotency key** to resolve the ledger result. Cancellation or a tool deadline cannot guarantee that a commit already in flight is reversed. No timeout is reported as a successful mutation without a confirmed outcome.

## API examples for later local verification

Keep these default-off settings until the migration and local API verification are ready:

```ini
ASSISTANT_V2_ENABLED=false
ASSISTANT_TOOLS_ENABLED=false
```

To test the isolated v2 endpoint later, apply normal application migrations and generate the client against the intended local database, set both flags to `true` in its private development configuration, and restart the backend. This implementation does not edit private env files or enable production traffic. The additive operation-table migration does not depend on pgvector or change the separate knowledge-migration process.

Requests go to `POST /api/assistant/v2/chat` with `Content-Type: application/json`. Private operations require the normal bearer access token. Public plans can use:

```json
{"message":"show current plan prices"}
```

Creation uses a fresh UUID for each new intended operation. The UUID values below are synthetic examples; keep the same values only when retrying that same action:

```json
{
  "message":"shorten https://example.com/demo",
  "conversationId":"11111111-1111-4111-8111-111111111111",
  "execution":{"idempotencyKey":"22222222-2222-4222-8222-222222222222"}
}
```

For an update, replace `OWN_LINK_ID` with your link ID and use another new client key:

```json
{
  "message":"update link id OWN_LINK_ID to https://example.com/new",
  "conversationId":"11111111-1111-4111-8111-111111111111",
  "execution":{"idempotencyKey":"33333333-3333-4333-8333-333333333333"}
}
```

Read the returned preview. To confirm, repeat the exact request and add `confirmationToken` inside `execution` using the returned token. To cancel, do not submit confirmation; the preparation expires. Do not paste access or confirmation tokens into chat, logs, public files or screenshots. If a write's outcome is uncertain, inspect your links or retry its original key before starting another operation.

## Files and tests

| Area | Location |
| --- | --- |
| Executor and safe projections | `backend/src/assistant/tools/executor.js` |
| Confirmation binding | `backend/src/assistant/tools/confirmation.js` |
| Redis fence adapter | `backend/src/assistant/tools/cacheFence.js` |
| Runtime application adapters | `backend/src/assistant/tools/runtime.js` |
| Durable operation schema | `backend/prisma/migrations/20261105000000_assistant_operations/migration.sql` and Prisma model |
| Shared creation serialization | `backend/src/services/linkCreationQuota.js` and URL repository |
| Shared cache generation protocol | `backend/src/services/urlCacheProtocol.js`, cache service and URL resolution service |
| Actual policy reuse | Optional database-client/cache parameters in `planLimitService.js` |

Validation performed: **63 assistant tests**, **56 workspace regressions**, **41 billing regressions**, and **15 authentication/environment tests** passed, with no failures or skips. The assistant suite includes real PostgreSQL/Prisma transactions, real Redis Lua tests, live policy/analytics services and handler contract tests. Workflow actionlint also passed.

The tool integration tests create their own randomly named database on the disposable PostgreSQL server and apply all application migrations there. They do not migrate or modify your existing application database. They cover cross-account/admin denial, live prices, pagination, retention, feature changes during retrieval, parallel retries, quota races with website creation, alias/expiry/domain validation, confirmation tampering, session changes, stale targets, cache failure/cancellation, commit/replay recovery, physical deletion and account/session denial.

To repeat locally, start `infrastructure/compose.knowledge-test.yml` and the existing Redis, then run from `backend`:

```powershell
$env:ASSISTANT_TEST_REDIS_URL = 'redis://127.0.0.1:6379'
$env:ASSISTANT_KNOWLEDGE_TEST_DATABASE_URL = 'postgresql://knowledge_test:disposable_knowledge_test@127.0.0.1:55435/knowledge_test'
$env:ASSISTANT_TOOLS_TEST_DATABASE_URL = $env:ASSISTANT_KNOWLEDGE_TEST_DATABASE_URL
npm run test:assistant
```

No Gemini key is required for tool tests. Real embedding evaluation, model-generated answers, production load testing, natural-language quality evaluation and the replacement frontend remain later work. **Step 7 is grounded generation, bounded conversation and runtime provider usage accounting.**
