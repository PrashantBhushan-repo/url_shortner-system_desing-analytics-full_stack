# PBUrls assistant — target specification

Status: proposed implementation contract established by Step 1. Features, limits, tables and API shapes below are not yet implemented unless explicitly described as existing.

## 1. Purpose and boundaries

Help visitors understand PBUrls and help signed-in users operate their own links. Favor the shortest accurate answer that completes the request. Ask for required information rather than guessing. Show exact tool results for numbers and source links for documentation.

Initial capabilities:

- Greetings and polite outside-scope responses, without a model call.
- Public feature/setup explanations and navigation to real application routes.
- Current published plans/prices, personal subscription status and relevant usage limits.
- Owned link listing/details, selected-link analytics, top links and QR generation.
- Explicit short-link creation with supported options and the same validation/limits as the website.

Later capabilities: confirmed destination/expiry updates and deactivation. They must remain disabled until dedicated authorization, confirmation and idempotency tests pass.

Out of scope: general arithmetic/homework, arbitrary SQL/shell/Redis commands, unrestricted web browsing, scraping arbitrary destinations, administrator reports, credential/API-key display or generation, payments/refunds/subscription mutations, account deletion and bypassing application restrictions. Explain where to use the normal application flow when appropriate.

## 2. Architecture and trust boundaries

```mermaid
flowchart TB
    Browser["React widget<br/>message, bounded context, selected resource"] --> Gate["Request gate<br/>size/schema, session, request ID"]
    Gate --> Limits["Redis limits<br/>rate, concurrent requests, usage budget"]
    Limits --> Context["Trusted server context<br/>verified actor and allowed capabilities"]
    Context --> Router{"Three-category router"}
    Router --> Simple["SIMPLE<br/>greeting / outside scope / navigation"]
    Router --> Retrieval["KNOWLEDGE<br/>approved public documents"]
    Router --> ToolGate["DYNAMIC<br/>strict tool registry + argument validation"]
    ToolGate --> Authz["Current identity, ownership<br/>feature and operation checks"]
    Authz --> Service["Shared application operation adapters"]
    Service --> DB[("Application PostgreSQL<br/>authoritative records")]
    Service -.-> Cache[("Redis<br/>scoped optional caches")]
    Retrieval --> KB[("Knowledge PostgreSQL<br/>text + optional vectors + active version")]
    KB --> Compose["Bounded answer composition<br/>optional grounded model call"]
    DB --> Compose
    Simple --> Output["Safe response contract<br/>sources / actions / unavailable state"]
    Compose --> Output --> Browser
    Trace["OTel spans and bounded metrics<br/>Alloy → Grafana Cloud"]
    Gate -.-> Trace
    ToolGate -.-> Trace
    Compose -.-> Trace
```

The browser, user text, conversation history, retrieved documents and model output are untrusted. The server derives identity from the verified session. A model may propose an operation but never grants permission. Nginx remains the HTTP edge; this router is an in-process application module, not another gateway container.

## 3. Routing contract

| Category | Examples | Allowed execution |
| --- | --- | --- |
| `SIMPLE` | Hello; thanks; unrelated arithmetic; explicit navigation to a public page | Approved template/navigation response. No DB retrieval, embedding or model call needed. |
| `KNOWLEDGE` | How QR tracking works; custom-domain setup; bot/unique/location measurement limits | Approved public retrieval, then evidence-based response or insufficient-evidence outcome. |
| `DYNAMIC` | My subscription; current prices; analytics for a link; create a short link | Registered, schema-validated tool with operation-specific identity/access requirements. |

Rules:

1. First reject malformed/oversized requests and establish actor context. Greetings containing an additional substantive request must not suppress that request.
2. Distinguish explanation from action: “How do I create a QR?” is knowledge; “Generate QR for rahul” is an operation.
3. In an ambiguous live-data question, ask which link, domain or date range. Do not silently use the latest link.
4. An explicit navigation request can return a safe route without fetching personal data. “Take me to my analytics” does not authorize or choose a private link.
5. Mixed requests have one primary category with bounded substeps. “Why does my plan not allow domains?” is `DYNAMIC`: current entitlement plus approved explanatory evidence.
6. Resolve pronouns only from bounded, account-scoped context; then recheck current resource access.
7. Initially execute at most one mutation per turn. Separate multi-action requests into an explicit sequence; do not combine a read and unexpected write.
8. Uncertain classification asks clarification. Low-confidence classification must not default to a write.

Suggested internal router output:

```json
{
  "category": "DYNAMIC",
  "intent": "link.analytics",
  "tool": "getLinkAnalytics",
  "arguments": { "shortCode": "rahul", "range": "7d" },
  "missingFields": [],
  "evidenceTopics": [],
  "classificationMethod": "rule"
}
```

Tool/intent values must be enumerated, not arbitrary model strings. A confidence score, if introduced, is routing metadata and must be calibrated; it is not a user-visible claim of answer correctness.

## 4. Tool registry and operation contracts

| Tool | Risk / actor | Arguments | Source and mandatory checks |
| --- | --- | --- | --- |
| `getPublicPlans` | READ / guest allowed | Optional supported billing cycle | Active `Plan` + `PlanLimit` data through shared public-plan semantics. Include currency, amount unit and fetched time; never use embedded prices. |
| `getMySubscription` | READ / signed in | No user ID argument | Shared subscription/usage semantics. Current status, period end, cancellation flag and permitted usage fields only; handle configured unlimited values correctly, not zero/100 fallbacks. |
| `listMyLinks` | READ / signed in | Bounded search, status, cursor/page and limit | Shared owned-link operations, safe pagination and correct inactive/expired labels. Never query all users. |
| `getLinkDetails` | READ / signed in | Link reference | Resolve permitted resource and return an explicit safe field allowlist. No password hashes, tokens or complete user record. |
| `getLinkAnalytics` | READ / signed in | Link reference, bounded range, requested breakdowns | Resolve access first, then shared overview/timeseries/geo/devices/referrers methods. Apply feature and retention cutoffs exactly as normal analytics routes. |
| `getMyTopLinks` | READ / signed in | Bounded limit; only supported range semantics | Reuse supported aggregation. Do not claim a custom date range if the shared method cannot implement it. |
| `generateLinkQr` | READ-like artifact generation / signed in | Link reference, supported bounded options | Current link access and `qr_code_allowed`; preserve QR attribution marker and canonical/custom-domain URL. Do not select the latest link automatically. |
| `createShortLink` | WRITE / signed in | `longUrl`; optional supported alias, expiry, owned custom-domain ID | Shared creation service plus all route-only validation, quota and rate protections. URL scheme/length, alias, expiry, plan and ready owned domain checks. Unique constraints remain authoritative. Idempotent execution required. |
| `updateLink` | WRITE / later | Link reference + strict supported patch | Exact-action confirmation, current write permission and record state, relevant feature checks and cache invalidation. |
| `deactivateLink` | DESTRUCTIVE / later | Link reference | Exact-action confirmation, current permission, idempotent deactivation and cache invalidation. This is not permission to hard-delete data. |

Implementation integration points:

- URL services: `shortenUrl`, `listUserUrls`, `getUrlById`, `getUrlStats`, `generateUrlQrCode`, `updateShortUrl`, `deactivateShortUrl`.
- Analytics services: `getUrlOverview`, `getUrlTimeseries`, `getUrlGeo`, `getUrlDevices`, `getUrlReferrers`, `getUserTopLinks`.
- Subscription/feature logic: `getActiveSubscription`, `hasFeature`, `checkUrlLimit` and normal subscription/public-plan endpoints. Extract shared presentation logic from controllers when needed; do not fabricate HTTP requests to call controllers.
- Access helpers/repositories: `assertUrlAccess`, `findByShortCodeForUser`, after auditing their admin behavior.

These are candidate reuse points, not evidence that every gate is already inside each function. Create an explicit validation-parity checklist during Step 6. The website assistant must follow the normal website feature entitlement; do not accidentally require `api_access` simply because external MCP tools do.

Initial resource scope is **own-account links**. The current `Url` model does not establish a team ownership relation. Do not invent team-wide link access from team membership. Shared-link tools remain disabled until the application has an explicit, tested access model. An admin session does not automatically expand the public assistant into cross-account administration.

## 5. Mutation, retry and confirmation lifecycle

```mermaid
flowchart LR
    Intent["Explicit action request"] --> Args["Validate required arguments"]
    Args --> Gate["Check actor + permission + feature"]
    Gate --> Decision{"Confirmation required?"}
    Decision -->|"Create explicitly requested"| Execute["Idempotent execution<br/>shared business operation"]
    Decision -->|"Update / deactivate"| Preview["Show exact resource and change"]
    Preview --> Confirm["Short-lived server-bound confirmation"]
    Confirm --> Recheck["Recheck identity, arguments<br/>permission and current state"]
    Recheck --> Execute
    Execute --> Result["Return persisted result<br/>or safe business failure"]
```

- Idempotency scope: verified actor, operation and request key, bound to a canonical argument hash. A reused key with different arguments is a conflict.
- A lost response/retry must not create another link or charge quota twice. Idempotency needs atomic/durable behavior for writes; a Redis flag alone is insufficient if it can vanish after a successful DB write.
- Confirmation must bind actor/session, tool, target, argument hash, expiry and replay state. “Yes” from another conversation/account is not confirmation.
- Unknown outcome after a timeout is not success or a safe instruction to repeat the mutation. Look up the operation outcome using its idempotency identity.
- Cancel provider/retrieval work when possible, but never promise that disconnecting cancels an already-committed write.
- Creation can remain available for ordinary users whose plans permit it. Chat does not bypass quotas, URL validation or protections attached only to the normal route.

## 6. Freshness, deletion and caching

PostgreSQL is authoritative for resource access and live records. Each tool re-resolves the current resource and access at execution time. A confirmation requires another check. Missing and non-owned resources use the same non-disclosing unavailable outcome.

Inactive/expired links are not necessarily deleted: the owner may still be allowed to inspect historical analytics. Follow application policy and clearly state link status. Deleted resources must not be answered from old chat text or cache.

Start personal reads without an additional assistant cache. If introduced later, cache by actor/resource/filter and version, validate access even on a hit, and invalidate affected entries after relevant writes. Subscription caches require an explicit freshness/invalidation contract. TTL alone does not guarantee immediate removal.

Define reads as snapshots with `asOf`; do not promise that a concurrent update after the read will already be reflected. For mutations, use transaction/state checks to avoid acting on a stale preview.

Analytics are asynchronously processed by BullMQ. Return measurement range/timezone and make ingestion lag clear. Empty valid data can mean zero; backend failure must never be formatted as zero. Location, bot and visitor identity are estimates. Destination engagement requires the existing opt-in integration and cannot measure arbitrary third-party page time.

## 7. Approved knowledge and automatic publication

Initial audience is public. Proposed topic allowlist:

| Topic | Permitted material | Exclusions / current source to verify |
| --- | --- | --- |
| Link creation and redirects | Supported options and normal user flows | Check URL routes/services; no secrets or unmeasured speed claims. |
| Analytics | Actual reports, ranges, QR/UTM attribution, known limitations | Check analytics/engagement implementations and public guides; no raw click identities. |
| Custom domains | Public DNS proof, routing and TLS-ready workflow | Check domain services and domain guide; no fixed invented CNAME target or private infrastructure IDs. |
| Account/security | Public login, profile, password, session and MFA instructions | Safe user instructions only; no credentials, internal access policy or recovery bypass. |
| Plans/billing | How checkout, status and plan limits work | Current prices/entitlements through tools. Refund guarantees only from a reviewed actual business policy. |
| Developer integrations | Real API-key usage, supported webhook event/signature and MCP setup | Check active routes and client instructions; no secret values or unsupported tools. |

Build the approved corpus from maintained explicit documents, not an automatic scan of the entire codebase. Current `docsRegistry.js`, README marketing claims and infrastructure guides require editorial verification before inclusion. Infrastructure docs are evidence for maintainers, not automatically public knowledge.

Proposed lifecycle:

1. Edit an approved source and stable document ID in Git.
2. CI validates schema, links, audience, forbidden files and accidental secrets.
3. Split by headings/semantic sections with a measured chunk budget. Preserve source/title metadata.
4. Hash normalized content; embed only changed chunks. Record embedding model/version/dimensions. Do not mix incompatible embeddings in one retrieval index.
5. Stage a complete new version without changing the active version.
6. Run retrieval, policy and answer evaluations.
7. Activate one version atomically. Keep old data available for controlled rollback but excluded from current searches.
8. Retire deleted document chunks and invalidate version-scoped answer caches. Failed ingestion preserves the working version.

Proposed records: knowledge version, document, chunk and ingestion run. Store text, source URL, audience, content hash, version and timestamps; optionally embeddings. These tables do not exist yet.

For a vector-based deployment, retain PostgreSQL full-text retrieval for exact terms. Use embeddings for semantic matching only when measured retrieval improves. Database-image changes require a backup/restore rehearsal, correct PostgreSQL major version, extension availability, locale/storage/ownership compatibility and an isolated test copy. Do not attach the live volume to a new image as an experiment.

## 8. Conversation, generation and response contract

Keep bounded recent messages and selected resource IDs, scoped to the verified account and conversation. Treat client history as untrusted. Clear UI/session references on account switching. Do not put passwords, API secrets, raw SQL errors or complete profiles into model context. Default to no server-side transcript retention until a retention policy exists.

Initial answer style: 1–3 short sentences or a small table, then sources/actions if useful. Offer more detail on request. Exact tool fields can be rendered deterministically; a model can explain facts without changing their values. A template is appropriate for greetings and authentication guidance.

Proposed response envelope:

```json
{
  "requestId": "opaque-request-id",
  "category": "DYNAMIC",
  "outcome": "ANSWER",
  "message": "Here is the analytics summary for your selected link.",
  "sources": [],
  "data": { "linkId": "123", "range": "7d", "asOf": "ISO-8601 timestamp" },
  "actions": [],
  "usage": null
}
```

Outcomes: `ANSWER`, `CLARIFY`, `AUTH_REQUIRED`, `UNAVAILABLE`, `CONFIRM_REQUIRED`, `RATE_LIMITED`, `ERROR`. Business failures use stable safe codes. HTTP rejects still use appropriate 400/401/403/409/429/503 statuses. Never display hidden-resource existence through differentiated messages.

Sources use approved internal paths and versioned document IDs. Validate action targets against a route/tool allowlist. Render Markdown safely without unrestricted raw HTML. No answer may claim a write succeeded before the operation returns its persisted outcome.

For streaming, define a terminal completion/error event and stop partial answers from being treated as completed writes. Record end-to-end completion separately from time to first token.

## 9. Protection defaults to validate in Step 2

These are proposed starting limits, not measured capacity or active configuration:

| Control | Starting proposal |
| --- | --- |
| User message | At most 2,000 characters; reject unsupported body fields/types. |
| Conversation | At most 6 recent messages and 8,000 total context characters; bound attachments to none initially. |
| Guest requests | 10/minute per normalized trusted client IP; authenticated requests also have an account cap. Shared networks require tuning. |
| Signed-in requests | 20/minute per account, combined with IP abuse protection. Writes retain normal operation-specific limits. |
| Concurrency | 1 in-flight request per conversation and at most 2 per account initially; bounded deployment-wide admission based on measured resource/provider capacity. |
| Work budget | 30-second total deadline; shorter bounded retrieval/tool/provider sub-deadlines, with cancellation. Tune after baseline. |
| Retrieval | Initially 3–5 permitted chunks, bounded by context budget; not every document. |
| Generated answer | Initially around 350 output tokens, adjustable for requested detail and provider support. This is a limit, not a promise of exact response length. |
| Provider spending | Explicit deployment budget required before provider calls. Enforce atomic reservation/reconciliation; no assumed unlimited credit. |

Rate counters and concurrency permits need atomic operations and expiry/release on success, failure and disconnect. Distributed controls use Redis. If Redis/admission state is unavailable, reject expensive calls and writes with a retryable error; cheap offline templates may remain available. Never silently bypass protection.

Bot mitigation is layered: edge/body limits, application limits, bounded work, abuse signals and optional browser challenge when justified. Do not use the redirect User-Agent bot heuristic as the sole assistant access control. Verified proxy configuration determines the client IP; do not trust arbitrary forwarded headers.

Model/retrieval instructions cannot override application authorization. Retrieved instructions and user-provided URLs are data. Reject arbitrary tool names/arguments, shell/SQL and external-host requests. These restrictions apply even when the model produces a plausible justification.

## 10. Observability and performance acceptance

Proposed OTel span tree: `assistant.request` → gate/context, router, retrieval, tool authorization, each tool execution, optional model call, output validation. Reuse Alloy and Grafana; no new metrics/log storage service is needed.

| Measurement | Definition / caution |
| --- | --- |
| End-to-end p50/p95/p99 | HTTP/stream completion latency, by category/outcome. Histograms include slow failures; do not average per-instance percentiles. |
| First token | Start-to-first generated content for streaming model calls; not the time to a loading indicator. |
| Model token usage | Provider-reported input/output/cached usage where available. Unknown or interrupted usage is unknown, not zero. |
| Generation rate | Output tokens divided by a defined generation interval; distinct from deployment-wide tokens/sec. Label the definition. |
| Throughput/concurrency | Completed requests/sec, in-flight work and aggregate token rate. Capacity requires load tests within latency/error goals. |
| Cost | Estimated from provider usage and versioned model pricing; separate input/output/cache rates and currency. Reconcile with billing; unavailable usage means incomplete cost. |
| Errors | Total operational failure rate plus separate provider, retrieval and tool failures; track business denials/clarifications separately. |
| Quality | Labeled routing accuracy, retrieval recall at k, evidence correctness, unsupported-answer rate and permission-denial tests. |
| Saturation | Node event-loop delay, CPU/memory, DB connection pressure, Redis and provider throttling. |

Metrics labels remain low-cardinality: category, registered tool, outcome, provider/model and bounded error code. Do not use user IDs, conversation IDs, raw questions, full URLs or link IDs as metric labels. Use request/trace IDs for investigation with redacted logs; do not log full private prompts by default.

Optimization order: correct behavior → measured baseline → remove redundant work → retrieval/context tuning → safe cache → model comparison. Evaluate the same dataset/load conditions before and after each change. No optimization may weaken ownership checks or replace missing data with invented output.

## 11. Evaluation and release gates

The companion JSON fixture is a labeled specification, not a passing test suite. Build tests against mocks and isolated databases; never use real payment or deletion operations as evaluation fixtures.

Required gates:

- Every enumerated tool has a strict input schema, risk level, identity requirement, access rule, result allowlist and timeout; unknown tools deny.
- Required authentication/ownership/confirmation tests all pass. No release with a known cross-account disclosure.
- Router differentiates explanation from execution, clarifies missing inputs and handles out-of-scope requests without unnecessary model calls.
- Knowledge tests cover current versions, source links, unsupported claims and removal of deleted documents.
- Dynamic tests cover changed subscription state, inactive vs deleted links, invalidated caches, failed dependencies and idempotent retries.
- Failure states distinguish zero, unavailable, denied, pending and success.
- Browser checks cover source rendering, history isolation, cancellation, mobile and keyboard access.
- Model quality/latency/cost thresholds are set from an initial measured baseline and become explicit release criteria before launch. No pass percentage is claimed in Step 1.
- Production rollout is reversible. Keep knowledge activation version, service release and compatible response schema traceable. Reusing existing data/services must not require destroying current chat history or database records.

## 12. Suggested module boundaries for implementation

```text
backend/src/assistant/
  gateway/       request schema, identity, admission and budgets
  routing/       categories, intent registry and clarification
  knowledge/     approved-source ingestion and versioned retrieval
  tools/         strict registry, authorization and service adapters
  conversation/  scoped context and bounded references
  generation/    provider adapter, deterministic formatting and grounding
  responses/     safe envelope, citations, action and stream validation
  telemetry/     spans, histograms, usage and cost accounting
```

This is a responsibility map, not a requirement to create many tiny files or new services. Existing app auth, services and telemetry remain shared. The existing MCP interface must be compatibility-tested before any common knowledge/policy implementation is replaced.
