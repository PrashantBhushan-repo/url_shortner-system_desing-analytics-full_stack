# Step 2 — request protection and admission gateway

Implemented 4 November 2026. The protection foundation is implemented and tested; the query router, tools, retrieval and model are still future steps.

Update after Step 3: the protected gateway now has a deterministic handler. See
[Step 3](STEP_3_ROUTER.md) for current simple responses, clarification and safe
not-ready states. The rest of this document records the Step 2 protection contract;
its no-handler/not-ready description applies when no handler is installed.

## 1. Endpoint and rollout behavior

New endpoint: `POST /api/assistant/v2/chat`.

- `ASSISTANT_V2_ENABLED=false` by default: returns 503 `ASSISTANT_DISABLED` without connecting to Redis, reading account data or executing work.
- If enabled, valid admitted requests return 503 `ASSISTANT_NOT_READY` until Step 3 supplies an actual handler. This is deliberate: a successful protection check is not a completed chatbot answer.
- The old `POST /api/assistant/chat` and current widget remain unchanged. Step 1 findings on that legacy path are not fixed by the v2 gateway. This stage does not claim that all existing chatbot traffic is now protected.
- No model provider, pgvector migration, embedding generation, database schema change or external paid call is enabled here.

Use the feature flag only for isolated development/integration at this stage. Do not point the public widget at v2 or enable production until the later acceptance gates pass.

## 2. Folder structure and responsibilities

```text
backend/src/assistant/
  index.js                     runtime composition, bounded Redis client, shutdown
  gateway/
    settings.js                strict environment parsing and safe defaults
    request.js                 strict Zod request/context schema
    identity.js                verified claims + current account/session checks
    lifecycle.js               deadline, abort signal and cleanup ownership
    redisAdmission.js          atomic sliding-window/daily/lease admission
    usageBudget.js             atomic model usage reservation and reconciliation
    errors.js                  safe HTTP failures and retry guidance
    router.js                  HTTP middleware order and future handler boundary

backend/test/
  assistantGateway.test.mjs     request/auth/HTTP/deadline/disconnect tests
  assistantRedis.test.mjs       real Redis races, leases, daily budgets and spend accounting
```

Application integration: `src/app.js` mounts this router **before** the general JSON parser, so its smaller body cap is effective. `server.js` closes its dedicated Redis connection during graceful shutdown. Existing HTTP metrics/OTel middleware already precedes the route; assistant-specific dashboards and detailed layer spans belong to Step 9.

## 3. Exact request flow

```mermaid
flowchart TB
    HTTP["POST /api/assistant/v2/chat"] --> Life["Server request ID<br/>No-store + hard deadline + abort signal"]
    Life --> Enabled{"Feature enabled?"}
    Enabled -->|"No"| Disabled["503 ASSISTANT_DISABLED"]
    Enabled -->|"Yes"| Parse["Require JSON<br/>16 KiB body cap<br/>Reject compressed bodies"]
    Parse --> Schema["Strict message/context schema<br/>No identity or tool injection fields"]
    Schema --> Edge["Redis edge admission<br/>IP rate + IP/global concurrency"]
    Edge --> Identity["No credentials: guest<br/>Supplied credentials: verify JWT<br/>then current user and session"]
    Identity --> Actor["Redis actor admission<br/>Minute/day budgets<br/>Account and conversation leases"]
    Actor --> Handler{"Replacement handler installed?"}
    Handler -->|"Not yet"| NotReady["503 ASSISTANT_NOT_READY"]
    Handler -->|"Future"| Next["Query router/tools<br/>must honor abort signal and deadline"]
    Disabled --> Cleanup["Finish/close/deadline cleanup"]
    NotReady --> Cleanup
    Next --> Cleanup
    Life -.->|"Timeout or disconnect"| Abort["Abort pending work<br/>Discard late answers"]
    Abort --> Cleanup
```

Malformed inputs are rejected before Redis or authentication queries. Edge admission precedes database identity reads. Invalid authentication does not turn into a guest. Current plan/ownership/tool permission checks remain mandatory at Step 6: authentication alone does not authorize a resource.

## 4. Request contract

```json
{
  "message": "Show analytics for my selected link",
  "conversationId": "12345678-1234-4234-8234-123456789abc",
  "tone": "concise",
  "pageContext": "/settings/profile",
  "context": {
    "selectedLinkId": "101",
    "messages": [
      { "role": "user", "content": "I am looking at my campaign link." }
    ]
  }
}
```

Only `message` is required. The conversation UUID is not proof of ownership; the actor remains server-derived.

| Field | Rule |
| --- | --- |
| Body | JSON object; at most 16 KiB encoded body; no compressed request bodies. |
| Message | String, nonempty after trimming, at most 2,000 JavaScript string code units. |
| Conversation ID | Optional UUID; missing ID uses one default conversation per actor/network bucket. |
| Tone | `concise`, `technical`, `friendly`; default `concise`. |
| Page context | Bounded same-site pathname only, without query strings, fragments or external origins. Not an authorization input. |
| Selected link | Optional bounded numeric ID string; full ID/resource/access validation is still required by future tools. |
| History | At most six user/assistant messages, each bounded; at most 8,000 combined code units. System/tool-role messages and unknown nested fields reject. |
| Extra fields | Reject, including `userId`, arbitrary `tool`, provider credentials and unsupported arguments. |

No server-side transcript is stored by this stage. Input is not automatically trusted just because it passed schema validation; future router/tool checks and output grounding still apply.

## 5. Identity and session policy

- No Authorization header means guest. Empty, malformed, invalid, expired or revoked credentials return 401.
- Only signed HS256 access JWTs with a user ID and expiration are supported here; scoped tokens (including MFA challenges) are rejected.
- Read current user status and token version from PostgreSQL; no five-minute status-cache shortcut is used by this new boundary.
- When `sessionId` is present, require a current, unrevoked, unexpired refresh-session record belonging to that user.
- Existing short-lived unscoped access tokens without `sessionId` retain their existing JWT-expiry compatibility. Removing that compatibility would be a separate session-migration decision.
- User role comes from the current record, not a JWT role claim or request body.
- Return a minimal actor object: kind, user ID, role and session reference. No password hashes, complete profiles or credentials are placed into assistant context.
- DB identity failures are unavailable-service errors, not permission to continue as a guest. Pending reads are bounded by the request deadline; future dependency adapters must implement their own DB timeout/cancellation as appropriate.

## 6. Distributed limits and leases

Redis Lua scripts check bounded rule sets atomically before admitting work. Minute limits use sliding-window sorted sets. Daily counters reset by the Redis server's UTC day. Keys expire automatically.

| Setting | Default | Meaning |
| --- | --- | --- |
| `ASSISTANT_IP_PER_MINUTE` | 60 | Edge admission per normalized client-IP bucket, including signed-in traffic. |
| `ASSISTANT_GUEST_PER_MINUTE` | 10 | Admitted guest requests per minute per network bucket. |
| `ASSISTANT_USER_PER_MINUTE` | 20 | Admitted requests per signed-in account, across conversations/IPs. |
| `ASSISTANT_GUEST_PER_DAY` | 50 | Guest request budget per UTC day/network bucket. |
| `ASSISTANT_USER_PER_DAY` | 300 | Signed-in request budget per UTC day/account. |
| `ASSISTANT_GLOBAL_PER_DAY` | 2000 | Deployment-wide admitted request budget. |
| `ASSISTANT_GLOBAL_CONCURRENCY` | 10 | Requests admitted across backend processes. |
| `ASSISTANT_IP_CONCURRENCY` | 4 | Requests from one network bucket before identity resolution. |
| `ASSISTANT_USER_CONCURRENCY` | 2 | Requests per account; guests have a one-request actor cap. |
| Conversation concurrency | 1 | Same account/network plus conversation ID cannot execute concurrently. |
| `ASSISTANT_DEADLINE_MS` | 30000 | Total request deadline, including parsing/auth/admission. |
| `ASSISTANT_REDIS_TIMEOUT_MS` | 1000 | Dedicated Redis connection/command timeout. |

All are starting safety limits, not benchmarked capacity. Shared networks can encounter IP limits even for different accounts. Use the deployment's verified Express/Nginx proxy configuration; do not parse an arbitrary forwarded header as a trusted IP. IPv6 buckets use the existing rate-limit library's default subnet normalization. Redis keys contain hashes of these identifiers, not raw IP/user values; hashing is not a guarantee of anonymity.

Concurrency uses expiring leases keyed by a server-generated request UUID. Finish, error, disconnect and deadline all schedule release. If admission completes after the client has left, its late-result path also releases leases. If Redis is unavailable during cleanup or a process crashes, lease expiry bounds retention to the request deadline plus a small Redis timeout margin. Rate/daily counters are not refunded on normal response failure: an admitted attempt consumed work.

The client is distinct from the shared BullMQ/cache client: no offline command queue, no per-command retry loop, bounded connect/command waits. If unavailable, expensive requests fail with 503 rather than falling back to process memory or bypassing limits. Redis recovery can occur on later requests/reconnection.

Cleanup and the abort signal do not magically stop arbitrary uncooperative work. Later tool/provider adapters must honor cancellation/deadlines and preserve mutation idempotency if a write has already committed. The Node process/event loop, network ingress and Nginx body/time limits remain part of protection; this stage is not a complete bot classifier or a DDoS defense.

## 7. Future model budget primitive

`UsageBudget` is an internal service, not a chat operation or public endpoint. No model caller uses it yet.

1. Reserve a conservative positive upper bound of total tokens and cost before a provider call.
2. Redis atomically checks the deployment's daily caps and records the reservation under a unique ID.
3. A repeated reservation ID fails rather than buying another call with the same reservation.
4. Once final usage is known, reconcile actual totals exactly once. Input/output/cached rates must be calculated by the future provider adapter using versioned pricing.
5. Unknown/interrupted usage retains the reservation. Do not reconcile an unknown charge as zero.
6. Confirmed zero usage (for example, a call never dispatched) can be reconciled as zero by trusted internal code only.
7. Report actual usage even if unexpectedly above the reservation; subsequent calls are blocked by the resulting cap. Never clamp accounting to hide an overrun.

| Setting | Default | Unit |
| --- | --- | --- |
| `ASSISTANT_DAILY_TOKEN_BUDGET` | 0 | Deployment-wide tokens reserved/used per UTC day. |
| `ASSISTANT_DAILY_COST_MICROS` | 0 | Deployment-wide millionths of USD per UTC day: 1,000,000 = USD 1. |

Both must be positive to reserve paid-model work. This is a protective accounting foundation, not a provider-billing guarantee. Records expire after 72 hours. Reservation day uses the application UTC clock; application hosts must have synchronized clocks. A restart must not be used to reset spending.

Production Redis currently uses AOF and `noeviction`; preserve those properties for admission/budget state. Redis data loss/rollback or eviction can reset counters, and AOF every-second persistence can lose recent operations on a crash. Before enabling paid calls, Step 7 must add durable usage/reconciliation and an independent provider spending ceiling where supported. Do not promise an exact hard financial cap based only on volatile admission data. No provider keys or billable requests are introduced by Step 2.

## 8. Response and failure semantics

Every gateway response carries a server-generated `requestId`, matching `X-Request-Id`, and `Cache-Control: no-store`. Client-supplied request IDs are not used as admission/lease identities.

| Status | Examples |
| --- | --- |
| 400 | Invalid JSON/schema or unsupported fields. |
| 401 | Invalid/expired/scoped/revoked supplied authentication. |
| 403 | Current account cannot use the assistant. |
| 413 | Body exceeds the gateway parser cap. |
| 415 | Non-JSON or compressed body. |
| 429 | Rate, daily, concurrency or model budget denial; `Retry-After` is provided. |
| 503 | Disabled/not ready, Redis/DB unavailable or model budget unconfigured. |
| 504 | Total request deadline reached. |

Raw exception messages, connection URLs, JWTs and user content are not included in generic error responses. Detailed gateway telemetry/redacted failure logs are part of Step 9; existing HTTP telemetry observes the endpoint now.

## 9. Configuration and operation

Defaults are implemented centrally in `gateway/settings.js`. Non-integer, out-of-range and malformed flag values fail with the setting name, not its secret value. Example env files document the feature flag and production controls. No private `.env` or AWS parameter was changed.

For an isolated local gate check after starting Redis/backend, set `ASSISTANT_V2_ENABLED=true` in the appropriate private local environment and restart the backend. Send JSON to `/api/assistant/v2/chat`; expect `ASSISTANT_NOT_READY` after admission. Keep it false in production. Setting the flag does not install the router, connect the frontend, or enable a model.

In PowerShell, run the real integration tests against your local Redis:

```powershell
cd backend
$env:ASSISTANT_TEST_REDIS_URL = 'redis://127.0.0.1:6379'
npm run test:assistant
```

The tests accept only an explicitly local Redis endpoint, create unique random namespaces, and remove only those namespaces. They never call `FLUSHDB` or manipulate application keys. With no integration URL, local Redis tests skip explicitly; CI requires the URL and fails if it is absent. CI already has its disposable Redis service and now runs this suite.

## 10. Verification and remaining scope

Verified in local tests:

- Strict environment/input/context validation and JSON/body/encoding handling.
- Current identity/session checks, token-version changes, absent/foreign/revoked sessions, restricted account status and legacy-token compatibility.
- Rejection before handler execution; safe failures, retry guidance, IDs and no-store.
- Deadline and client-disconnect cancellation with cleanup.
- Real Redis admission races across two clients, minute/daily/concurrency boundaries, conversation-ID rotation, lease pruning and late cleanup.
- Atomic token/cost reservations, duplicate reservation rejection, unknown-usage retention, idempotent settlement and honest overruns.

Still pending: query routing, ownership/plan/tool authorization, documentation publishing, embeddings, actual providers/streaming, new chat UI integration, full assistant metrics/evaluations and production rollout. The 57 Step 1 scenarios are future end-to-end acceptance cases and are not marked as passed by these infrastructure tests.

References used for implementation behavior: [Express JSON parser](https://expressjs.com/en/5x/api.html#express.json), [ioredis connection behavior](https://github.com/redis/ioredis), [Redis atomic Lua execution](https://redis.io/docs/latest/develop/programmability/eval-intro/).
