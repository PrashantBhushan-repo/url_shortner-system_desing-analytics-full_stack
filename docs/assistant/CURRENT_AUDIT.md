# Current assistant audit

Review method: source inspection of the current checkout. No live user queries, writes, model calls, production tests or load tests were performed for this audit. A source finding identifies a reachable code path; it is not a claim that an incident occurred.

## 1. Existing request path

```mermaid
flowchart TB
    UI["React AiAssistantWidget"] --> HTTP["Axios POST /api/assistant/chat<br/>message, tone, pageContext"]
    HTTP --> Auth["optionalAuthMiddleware"]
    Auth --> Controller["assistant.controller.js<br/>ordered substring and regex checks"]
    Controller --> Simple["Greeting templates"]
    Controller --> Actions["Direct services and Prisma queries"]
    Controller --> Nav["Navigation and feature templates"]
    Controller --> Search["In-memory weighted keyword search"]
    Static["docsRegistry.js"] --> Search
    Dynamic["dynamicRegistry.js<br/>startup/manual sync"] --> Search
    Search --> Format["Predefined topic response<br/>or selected document paragraphs"]
    Format --> JSON["JSON response"]
    Simple --> JSON
    Actions --> JSON
    Nav --> JSON
    JSON --> UI
    UI --> History["Browser localStorage history"]
```

- The chat controller has no external LLM call, embedding model or vector retrieval.
- The UI sends the latest message, tone and page path, not its conversation history.
- The UI currently mounts the floating assistant on `/`, `/pricing` and `/help` through `FloatingTools` in `AppRoutes.jsx`.
- Website chat and MCP are distinct entry points. MCP shares knowledge/services, but website messages are not automatically MCP tool invocations.
- `latencyMs` is returned for many branches; this alone is not a histogram, percentile dashboard, model-token counter or capacity benchmark.

## 2. Source inventory

| Source | Current responsibility | Rebuild treatment |
| --- | --- | --- |
| `frontend/src/components/ai/AiAssistantWidget.jsx` | Chat UI, browser history, latest-message HTTP request and action rendering | Reuse presentation where appropriate; update API contract, cancellation and history isolation later. |
| `backend/src/routes/assistant.routes.js` | Chat uses optional auth; separate sync route uses authenticated middleware | Replace entry policy with explicit limits and operation-specific authorization. |
| `backend/src/controllers/assistant.controller.js` | Greetings, intent matching, direct queries/actions, navigation and answer templates | Retire after replacement has passed its release gates. |
| `backend/src/mcp/knowledge/docsRegistry.js` | Large hand-written product corpus | Review/rewrite approved facts; do not ingest blindly. |
| `backend/src/mcp/knowledge/dynamicRegistry.js` | Attempts startup/manual snapshots from DB plus user snippets | Replace stale/global snapshots with bounded application tools. |
| `backend/src/mcp/knowledge/searchEngine.js` | Stop words, synonyms, weighted substring scores | Useful baseline ideas, not calibrated semantic confidence. |
| `backend/src/services/url.service.js` | Existing URL operations, access and feature-related logic | Reuse through validated adapters. Audit route-only validation separately. |
| `backend/src/services/analytics.service.js` | Analytics queries and aggregates | Reuse bounded methods after resolving the permitted resource. |
| `backend/src/services/planLimitService.js` | Plan/feature handling and subscription cache | Reuse business semantics; verify cache freshness at the new boundary. |
| `backend/src/mcp/server/permissions.js` | MCP tool risk/feature metadata | Reuse concepts; audit policies before sharing implementation. |

## 3. Verified findings and required treatment

| ID | Finding in source | Consequence / required treatment |
| --- | --- | --- |
| A01 | `/sync` and `sync knowledge base` are handled in the chat controller before a user check. | A guest can reach the sync branch. Remove sync from conversational capabilities; restrict publishing/sync to approved CI or an administrative operation. |
| A02 | Assistant routes do not attach an assistant-specific limiter. | No per-category model/retrieval budget or concurrency protection is defined there. Introduce it before expensive work. This does not assert there are no network-level protections. |
| A03 | Any message containing `qr` can enter the QR action branch; missing code can fall back to the latest owned link. | A question about how QR works can prompt authentication or choose an unintended resource. Separate explanation from execution; never silently select a resource for an action. |
| A04 | Broad navigation terms include `analytics`, `pricing`, `plans`, `domain` and `profile` before knowledge fallback. | Questions can receive navigation templates instead of requested facts. Use structured intent/disposition and explicit action-vs-explanation examples. |
| A05 | Topic responses embed fixed plan prices, quotas, refund assertions, a CNAME target and old routes. | Retrieved evidence can be superseded by stale templates. Remove independent fact copies and use sources/current services. Refund policy requires an approved business source. |
| A06 | Dynamic registry calls `prisma.subscriptionPlan`; the Prisma schema defines `Plan`. Its telemetry branch also uses `clicks_count` and `is_verified`, which do not match the current corresponding model fields. Inner failures are caught silently. | Claimed live knowledge may be absent while sync appears successful. Validate model contracts and expose partial failure/freshness honestly. |
| A07 | Search returns up to two documents for chat; controller uses the first. Scores are weighted matches with a threshold of 15 and an ID-prefix bonus for dynamic documents. | The score is neither an accuracy percentage nor a freshness measurement. Evaluate retrieval on labeled questions and use real version metadata. |
| A08 | User context and some actions query the DB directly within controller/registry code, duplicating business calculations. | Divergence from website semantics is possible. Use authorized adapters to existing services; extract shared logic where necessary. |
| A09 | Website creation routes attach validation, quota enforcement and rate limits; the chat branch calls `shortenUrl` directly. The service has some gates, but route middleware is not automatically executed by this call. | Do not assume reuse of a service guarantees parity. Inventory all required checks and enforce them at the shared operation boundary. |
| A10 | Knowledge mentions HLL unique counting, `pb_live_` keys and webhook events inconsistent with current implementations (`snap_` keys and `click.created`). | Replace unsupported technical/product claims before publishing knowledge. Measured identity estimates must not be presented as exact people. |
| A11 | Chat sends no prior messages, despite retaining browser history. | Follow-up pronouns do not have reliable backend conversation context. Introduce bounded, user-scoped context without treating history as authorization. |
| A12 | Dynamic registry syncs initially and through manual paths; it has no automatic versioned documentation publication/deletion lifecycle. | Changed content can remain stale. Build a versioned pipeline with failed-build isolation and cache invalidation. |
| A13 | MCP permission helper permits unknown tool names and includes an `analytics_export` feature key that differs from the current `csv_export` plan field. | Do not copy its policy map unchanged. New registry must deny unknown tools and use validated feature keys. MCP behavior changes are a separate implementation task. |
| A14 | Some templates publish fixed latency/SLA or conversion-improvement claims without measurements attached. | Remove these from knowledge; report only measured results and their conditions. |

## 4. Retain, replace, defer

**Retain:** authenticated user context, central application services, ownership repositories, URL validation logic, existing infrastructure, Grafana/OTel, reusable React rendering and navigation.

**Replace:** controller-level keyword maze, stale canned facts, unprivileged sync capability, unaudited dynamic snapshots, optimistic action success messages and duplicate authorization logic.

**Defer:** autonomous billing changes, refunds, account deletion, credentials/API-key generation in chat, arbitrary URLs as knowledge sources, unrestricted SQL, server administration and open-ended browsing.

## 5. Baseline limitations

- This audit does not establish real request latency, p95/p99, throughput, token usage, spending, retrieval accuracy or security-test pass rates.
- No production deletion, subscription change or user-data mutation was used as a test.
- Future scenarios are expected outcomes for the replacement, not passing tests for the existing implementation.
- The old assistant remains active until the replacement is explicitly integrated and released. Step 1 does not repair the findings above; it records implementation requirements.
