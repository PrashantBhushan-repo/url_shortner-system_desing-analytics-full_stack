# Step 3 — query routing and strict tool contracts

Implemented 4 November 2026. This stage adds deterministic classification and tool-call preparation to the protected v2 gateway. It does not add retrieval, embeddings, an LLM, personal-data reads or business mutations.

## 1. What is operational now

With `ASSISTANT_V2_ENABLED=false`, the new endpoint remains disabled as before. The existing widget and legacy assistant are unchanged.

When enabled for isolated testing, `POST /api/assistant/v2/chat` passes through Step 2 checks, then:

| Request type | Current v2 behavior |
| --- | --- |
| Greeting/acknowledgement | Short local response, without an embedding or model call. |
| Out-of-scope question | Explain the PBUrls scope. No general-purpose arithmetic/browsing/model call. |
| Explicit page navigation | Return a fixed internal navigation action. Normal destination-route authentication remains in force. |
| Product question | Classify as `KNOWLEDGE`; return `KNOWLEDGE_NOT_READY` with Help navigation. No invented answer or legacy template fallback. |
| Personal operation without login | HTTP 401 / `AUTH_REQUIRED` before any resource lookup. |
| Missing required operation arguments | `CLARIFY`, with specific questions. No latest-link selection or guessed range. |
| Supported, fully specified operation | Validate against its registry contract; return `TOOL_NOT_READY`, not a result or confirmation. |
| Unsupported operation/maintenance command | Refuse without invoking anything. |

The future tool name can appear as operation metadata for a signed-in request. No private results, raw arguments, database errors or claims of permission are exposed by preparation. Public plan questions are classified as dynamic, but the live public-plan tool is not connected yet.

## 2. Folder structure

```text
backend/src/assistant/
  index.js                              composes protected gateway + handler
  handler.js                            orchestrates routing, auth and preparation
  gateway/                              Step 2 request/session/admission boundary
  routing/
    queryRouter.js                      three-category decisions and precedence
    arguments.js                        bounded extraction of supported references/options
    navigation.js                       fixed internal destinations
  tools/
    registry.js                         10 strict schemas and immutable policy metadata
  responses/
    composeRoutingResponse.js           concise templates and clarification messages

backend/test/assistantRouting.test.mjs   routing, contracts, safe responses and HTTP composition
```

No extra package, model API, server, database or container is required. These routing modules import no DB/Redis/provider clients. Runtime account/session checks still happen through Step 2; this document's “no DB calls” statements about classification do not mean authentication is skipped.

## 3. Request flow

```mermaid
flowchart TB
    Gate["Step 2 gateway<br/>validate, identify, admit and set deadline"] --> Route["Rule-based query router<br/>normalize for classification<br/>preserve original code/URL case"]
    Route --> Simple["SIMPLE<br/>greeting, scope, safe navigation"]
    Route --> Knowledge["KNOWLEDGE<br/>approved topic request"]
    Route --> Dynamic["DYNAMIC<br/>live data or requested action"]
    Simple --> Reply["Concise local response"]
    Knowledge --> PendingKB["KNOWLEDGE_NOT_READY<br/>until Steps 4–5"]
    Dynamic --> Actor["Registry identity requirement<br/>never trust caller-supplied actor"]
    Actor --> Missing{"Missing/ambiguous arguments?"}
    Missing -->|"Yes"| Ask["CLARIFY<br/>ask for explicit input"]
    Missing -->|"No"| Schema["Known-tool lookup<br/>strict argument schema<br/>risk + confirmation + scope metadata"]
    Schema --> PendingTool["TOOL_NOT_READY<br/>execution remains disabled until Step 6"]
    Reply --> Output["Safe envelope + server request ID<br/>gateway releases admission"]
    PendingKB --> Output
    Ask --> Output
    PendingTool --> Output
```

An intent is not authority. Registry preparation does not check current record ownership, retention or mutation state because there is no executor yet. Step 6 must supply that enforcement before any tool is enabled, including revalidation after confirmation.

## 4. Categories, intents and dispositions

The three categories remain `SIMPLE`, `KNOWLEDGE`, `DYNAMIC`. The router returns an internal decision with:

```json
{
  "category": "DYNAMIC",
  "intent": "link.analytics",
  "disposition": "PREPARE_TOOL",
  "tool": "getLinkAnalytics",
  "arguments": { "link": { "shortCode": "RahuL" }, "range": "7d" },
  "missingFields": [],
  "evidenceTopics": [],
  "classificationMethod": "rule"
}
```

Dispositions are orchestration instructions: `RESPOND`, `RETRIEVE`, `PREPARE_TOOL`, `CLARIFY`, `REFUSE`. They are not permission decisions or extra user-query categories. No confidence percentage is fabricated.

Routing choices:

- Greetings are recognized as complete smalltalk or stripped from a substantive request. “Hello, show my plan” remains a personal request.
- Explicit navigation uses a closed route map, including `/settings/api-keys`, `/settings/domains`, `/billing`, `/pricing`, `/auth` and `/help`. Caller-provided external addresses never become returned navigation hrefs.
- Explanation wording takes the knowledge path rather than automatically invoking an action: “How does QR work?” never selects the latest link or asks login for an explanation.
- Personal plans/limits/status use `getMySubscription`; public prices use `getPublicPlans`. “Why does my plan not allow domains?” adds a billing-knowledge requirement to a dynamic entitlement query, without executing an upgrade.
- Explicit creation, QR, analytics, listing, details and top-link intents prepare named operations. Updating/deactivating links also have contracts, but remain disabled.
- Multiple mutations or a bulk destructive request ask for one action. Disabled billing/account/security mutations do not become link operations.
- Unknown slash commands, knowledge-sync commands, secret/SQL/shell requests and requests to choose another user's identity are refused. Pattern checks are usability/routing controls, not complete prompt-injection detection; the independent schema/identity/execution boundaries remain essential.

Supported slash aliases are `/shorten`, `/qr`, `/analytics`, `/top`, `/plans`, `/pricing`, `/quota`, `/credits`, `/profile`. They map to existing intents, never arbitrary handler names. `/profile` returns safe settings navigation; there is no private-profile reader in this registry.

## 5. Extraction and clarification policy

| Input | Behavior |
| --- | --- |
| `Show analytics for RahuL last 7 days` | Preserve case; prepare `{link:{shortCode:"RahuL"},range:"7d"}`. |
| `Show analytics` | Ask for the link and period. No implicit latest link or silent default analytics range. |
| `Generate QR` | Ask which link. A previously sent assistant message is not a trusted selection. |
| Selected link ID in UI context | Use only as a reference if no explicit supported reference is extracted. Tools must later verify current access. |
| Full short URL | Recognize `/r/code` only for the configured canonical API/client origins. Unknown origins clarify rather than assuming they represent a PBUrls code. |
| Custom-domain short URL | Resolution through verified owned custom domains is deferred to Step 6. Do not add arbitrary origins from the request to the allowlist. |
| Relative `/r/code` or `link id 101` | Supported reference form; ID/code schema validates again during preparation. |
| Yesterday/today/calendar week | Ask for a supported rolling period; timezone-aware calendar windows are not implemented yet. |
| Conflicting or unsupported periods | Clarify; do not convert seven weeks into seven days. |
| Top links | Fixed 30-day contract matching the current shared aggregation; limits are bounded to 1–10. Different requested periods clarify. |
| Creation | One explicit HTTP(S) destination, optional alias, ISO expiry and numeric custom-domain ID. |
| Unsupported password/domain-name creation options | Clarify or direct to the ordinary form. Do not silently ignore explicit options or manufacture IDs. |

Destination URLs are masked before intent and option matching, so a destination's `/pricing` path or `?alias=...` query does not become a price intent/custom alias. The URL itself is preserved. Named aliases and short codes preserve case. Unsafe/credential-bearing URLs, invalid alias shapes, invalid numeric IDs and unsupported keys fail strict preparation.

The initial router is intentionally conservative and primarily supports explicit English phrases and the documented aliases. It is not an arbitrary-language semantic classifier. Unsupported phrasing may ask clarification or explain scope. Any later model-assisted classifier must produce the same strict contracts and cannot bypass authentication or enable tools.

## 6. Tool registry policies

All ten definitions have `executionEnabled:false`. The registry contains no executable DB/provider callbacks and exports no execute operation.

| Tool | Identity | Risk | Confirmation requirement | Scope |
| --- | --- | --- | --- | --- |
| `getPublicPlans` | Public | READ | None | Published plans only |
| `getMySubscription` | User | READ | None | Own account |
| `listMyLinks` | User | READ | None | Own account |
| `getLinkDetails` | User | READ | None | Own account |
| `getLinkAnalytics` | User | READ | None | Own account |
| `getMyTopLinks` | User | READ | None | Own account |
| `generateLinkQr` | User | READ-like artifact generation | None | Own account; `qr_code_allowed` required at execution |
| `createShortLink` | User | WRITE | Explicit user request | Own account; relevant creation gates at execution |
| `updateLink` | User | WRITE | Exact-action confirmation | Own account; deferred executor |
| `deactivateLink` | User | DESTRUCTIVE | Exact-action confirmation | Own account; deferred executor |

Every schema is strict. Unknown fields such as `userId`, `ownerId`, `sql`, arbitrary patch properties and unsupported options reject. A link reference must contain exactly one numeric ID or short code. Positive IDs must fit the actual signed-bigint range. Page/list limits and supported date ranges are bounded. The registry denies unknown tools even for an admin actor; prototype-related names are not entries.

Policy metadata includes timeout, risk, identity requirement, scope, explicit features, confirmation and result-field allowlists. These are contracts for Step 6, not assertions that runtime ownership and feature checks have already happened. Do not copy MCP's `api_access` requirement onto normal website operations. No admin cross-account tool is provided.

The result-field allowlists are metadata only at this stage. Step 6 must implement output schemas and safe service adapters; having a list does not sanitize an arbitrary service object by itself.

## 7. Response behavior and safety

- Simple answers are short deterministic templates; they contain no fixed prices, performance guarantees, refund promises or fake analytics.
- Clarifications name missing fields and ask focused questions. They do not echo full raw request input or private data.
- Product questions return a truthful knowledge-not-ready state until approved retrieval exists.
- Prepared operations return an explicit tool-not-ready state, not success, a preview of data or a reusable confirmation token.
- Authentication/schema failures from preparation propagate as safe 401/400 response statuses. Ordinary capability-unavailable and clarification results use 200 with explicit outcome/code; gateway infrastructure failures retain Step 2 statuses.
- The handler supplies only controlled status values. The gateway validates the internal status and strips it from the response envelope. Its server request ID remains authoritative.
- Returned navigation actions are fixed internal URLs. A model does not supply them, and normal destination-route guards remain active.
- Cancellation is checked before routing and after preparation; late answers are discarded by the gateway lifecycle.

## 8. Evaluation evidence and limitations

The 57 Step 1 scenarios remain end-to-end specifications. Two describe request-gate rejection before routing; 55 have a routing category.

This stage checks **55/55 top-level category matches** on those existing labeled messages. This is an in-repository regression result, not a production accuracy estimate or a complete pass of those scenarios. The test does not claim to verify ownership, deletion, retrieval, source correctness, live prices, confirmations or generated answers. The fixture's status remains `specification-only-not-executed` deliberately.

Additional tests exercise explanation-vs-action behavior, preserved case, URL masking, missing resources, unsupported/contradictory periods, history isolation, unknown origins, mixed entitlement requirements, batch mutations, disabled operations, safe navigation, unknown-tool denial, strict schemas, unavailable states and real HTTP composition with the gateway.

Run:

```powershell
cd backend
$env:ASSISTANT_TEST_REDIS_URL = 'redis://127.0.0.1:6379'
npm run test:assistant
```

CI already runs this script; it now includes the routing suite. No model tokens, external embedding calls or business writes are used by these tests. Tool execution in the test suite is preparation only. Redis integration uses the isolated namespaces described in Step 2.

## 9. Next implementation work

Step 4: review and publish approved product knowledge, replacing stale corpus facts. Step 5: versioned ingestion/retrieval. Step 6: actual permission-checked tools with idempotency, state freshness and confirmation storage. Step 7: bounded conversation and optional grounded model generation. Step 8: widget integration. Keep the flag false in production until the release gates pass; no production or user-secret settings were changed here.
