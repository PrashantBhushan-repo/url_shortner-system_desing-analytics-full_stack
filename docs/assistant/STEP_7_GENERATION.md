# Step 7 — Source-backed answers, conversation context and provider accounting

Implemented and checked on **5 November 2026**. This describes the local checkout,
not an enabled production release. All replacement-assistant switches remain off
in the example configurations. The existing chat UI has not been replaced.

## 1. What happens to a question

```mermaid
flowchart TB
    Request["POST to the v2 assistant endpoint"] --> Gateway["Existing gateway<br/>Validate input, identity, rate limits and deadline"]
    Gateway --> Context["Optional Redis context<br/>Owner-bound references only; no transcript"]
    Context --> Router["Deterministic three-category router"]
    Router -->|SIMPLE| Simple["Template response<br/>No Gemini call"]
    Router -->|DYNAMIC| Tools["Existing authorized tools<br/>Fresh account data; explicit confirmed writes"]
    Tools --> Format["Backend formats the result<br/>Private tool data never sent to Gemini"]
    Router -->|KNOWLEDGE| Version["Check active knowledge version<br/>Must match packaged approved corpus"]
    Version --> Retrieval["Hybrid retrieval<br/>Cached query vector or Gemini embedding<br/>PostgreSQL full text + vector search"]
    Retrieval --> Evidence["Reconstruct approved passages<br/>Include required limitations"]
    Evidence --> Selection["Gemini selects passage IDs<br/>Strict JSON; no tools or free-form answer"]
    Selection --> Verify["Validate IDs and current knowledge version<br/>Backend renders approved text and citations"]
    Retrieval -.-> Budget["PostgreSQL usage ledger<br/>Reserve before each provider call<br/>Settle actual usage or retain unknown reservation"]
    Selection -.-> Budget
    Simple --> Response["Structured response"]
    Format --> Response
    Verify --> Response
    Response --> Save["Best-effort context save<br/>Revision check prevents stale overwrite"]
```

The first knowledge-answer mode is **approved evidence selection**. Gemini picks
relevant passages; the backend returns their original approved wording. It does
not accept model-written factual claims. This trades fluent paraphrasing for a
small, inspectable factual surface. Selection can still be irrelevant or incomplete:
real retrieval and answer-quality evaluation remains required.

The candidate generation model is `gemini-3.5-flash-lite`, using minimal thinking
and structured JSON. Query embeddings use `gemini-embedding-001` with the same
profile as the active ingestion release. These are initial candidates, not a claim
of optimal latency, quality or price. A different generation model requires a
reviewed adapter/profile, rather than an unchecked environment-variable swap.

## 2. Answer boundaries and failures

| Situation | Behavior |
| --- | --- |
| Greeting or out-of-scope question | Existing deterministic routing; no provider call. |
| Subscription, link or analytics request | Current authorized tool output formatted by the backend. No account result sent to Gemini. |
| Product-help question | Approved public knowledge only; no browsing, SQL generation or model tool execution. |
| Obvious credentials or personal email in product question | Ask the user to remove them before sending to the provider. This pattern check is not complete personal-data detection. |
| URL in product question | Replace it with `[link]` before embedding or generation. |
| Active corpus differs from packaged corpus | Knowledge unavailable; do not answer from stale text. |
| Retrieved text/title differs from approved packaged passage | Reject the result. Database prose is never trusted as an instruction. |
| No sufficient evidence | Explicit insufficient-evidence response. |
| Unknown citation, extra JSON fields, function call, blocked or truncated output | Reject the provider answer. |
| Too many passages or answer over 5,000 characters | Ask for a narrower question instead of silently dropping limitations. |
| Knowledge activated during generation | Return a version-change error; do not mix releases. |
| Provider timeout, HTTP error or malformed response | Safe failure; no automatic provider retry. |
| Budget/accounting unavailable | No new provider dispatch without a durable reservation. |

Required `limits`, `boundaries` and `eligibility` sibling sections are included for
selected articles. Citation links and versions come from the approved package,
not model-generated URLs. Client-provided history cannot establish authorization
or become provider history.

## 3. What conversation context stores

Redis stores at most these references: `lastTool`, `lastLinkId`, `lastRange` and
`lastArticleId`. It stores no conversation transcript, private tool result,
destination URL, credential or confirmation token. The state is limited to 1 KB,
20 turns and a 20-minute sliding lifetime.

- Signed-in ownership binds user, current session and token version with an HMAC.
- Guest ownership binds the trusted gateway network key. Shared networks can
  share guest limits; changing networks can create a different guest identity.
- Follow-ups re-fetch authorized current data; they do not replay cached account results.
- An explicit new link target takes priority over the previous link reference.
- Writes never recover their target or arguments from conversation history.
  A plain “yes” never authorizes a mutation.
- Compare-and-save revisions prevent an older concurrent response overwriting
  newer context. A lost context save is reported as `contextSaved: false`.
- Explicit writes run independently of history availability. A context outage or
  exhausted context turn limit must not hide a committed write or prevent its
  idempotent retry. Tool authorization and confirmation checks still apply.

## 4. Tokens, cost estimates and durable limits

Two additive Prisma tables provide runtime provider accounting:

| Table | Purpose |
| --- | --- |
| `AssistantUsageDay` | Global and per-actor UTC-day token/cost counters. |
| `AssistantUsageCall` | Reservation, model, frozen rate profile, dispatch/settlement status and numeric usage. |

Before a provider call, one transaction reserves capacity against **both** daily
limits. Concurrent reservations are serialized for the UTC day. The actor budget
uses a stable HMAC of the user ID, so a new conversation or session does not reset
the signed-in user's allowance. Raw user IDs and IP addresses are not stored in
the provider ledger.

The input reservation uses serialized UTF-8 bytes plus a protocol allowance. It
is a conservative application estimate, **not a formal tokenizer upper bound**.
Generation reserves the configured `maxOutputTokens` once, covering both thinking
and visible output. Google's [thinking documentation](https://ai.google.dev/gemini-api/docs/thinking)
defines that combined bound. This policy was corrected during local Stage 3 on
5 November 2026; previously retained uncertain reservations are not refunded.

After a response, prompt, output and thinking tokens are settled from validated
provider metadata. Actual overruns are recorded honestly, not clamped to the cap.
Calls already in flight can exceed estimates; these settings are not a guarantee
that the provider's invoice cannot exceed a chosen amount.

If usage is missing, inconsistent or the dispatched request times out, retain the
whole reservation as `UNKNOWN`. A process crash leaves a charged `RESERVED` row.
No timer automatically refunds an uncertain call. An operator must reconcile it
against provider evidence before any future repair. A cancellation definitely
before dispatch settles zero. The Step 5 operator ingestion CLI remains a separate
explicitly authorized workflow; it does not use these runtime daily counters.

Successful grounded responses include a request-and-actor-scoped summary:

| Field | Meaning |
| --- | --- |
| `providerAttempts` | Calls whose dispatch was recorded; can be lower than reality after a crash. |
| `reservations` | Durable rows created for this request. |
| `unresolvedReservations` | Rows still `RESERVED`. |
| `knownTokens` | Settled usage only; excludes unknown usage. |
| `estimatedCostMicros` | Settled configured-rate estimates plus retained uncertain reservations. |
| `uncertainCalls` | All rows not fully settled. |
| `costBasis` | Explicitly marks this as an estimate, not a provider invoice. |

Failure and insufficient-evidence responses may not contain a usage summary;
their provider attempts still remain in the durable ledger. No raw prompts,
answers, API keys or email addresses are written to these tables. Retention and
operator reconciliation tooling should be added before a long-running rollout.

## 5. Configuration and rollout order

Use [`.env.example`](../../.env.example) as a
reference. It is not loaded automatically. Merge reviewed values into the actual
backend development configuration, or production's SecureString
`/pburls/production/runtime-env`. Do not commit private values.

1. Keep the four assistant switches false while preparing infrastructure.
2. Apply the additive Prisma migration through the existing migration workflow.
   Locally, `npm run db:migrate` runs in `backend/`; production uses its migration
   container. The usage migration does not install pgvector.
3. Complete the separate Step 5 pgvector preparation, ingestion, evaluation and
   activation. Production PostgreSQL must support the reviewed extension first.
4. Configure a private `GEMINI_API_KEY`, or separate
   `GEMINI_EMBEDDING_API_KEY` and `GEMINI_GENERATION_API_KEY`. No key belongs in
   frontend `VITE_*` settings. Prefer separate provider quotas/keys where useful.
5. Verify the provider's current pricing for the account and fill all three
   reviewed rate variables. Units are **micro-USD per million tokens**:
   one USD is 1,000,000 micro-USD. The example conversion is not a quoted price.
6. Set positive global and actor daily token and micro-USD limits. Zero defaults
   disable spending. Include room for the conservative reservation above.
7. Optionally use `ASSISTANT_KNOWLEDGE_READ_DATABASE_URL` with a database role
   restricted to knowledge reads. The runtime read pool also starts read-only
   transactions, with a small connection pool and query deadlines. The main
   Prisma connection writes the usage ledger and executes authorized app tools.
8. In a test environment, enable `ASSISTANT_V2_ENABLED`, then generation and
   optionally conversation context. `ASSISTANT_TOOLS_ENABLED` is independent;
   enable it only when testing account tools. Restart the backend after edits.
9. Evaluate real provider relevance, refusal behavior, latency, usage and cost.
   Only then decide rollout limits. This step makes no production switch change.

Runtime validates the packaged corpus and active release hash. Full evidence-file
reviews run in CI/operator checks because the production backend image does not
contain every frontend and infrastructure source file referenced by the corpus.

## 6. Code map

| Directory/file | Responsibility |
| --- | --- |
| `backend/src/assistant/generation/settings.js` | Strict flags, reviewed model and required budgets/rates. |
| `generation/runtime.js` | Lazy provider, read pool, retriever and ledger wiring. |
| `generation/gemini.js` | Fixed provider endpoint, bounded JSON, deadlines, reservation and settlement. |
| `generation/grounding.js` | Input privacy guard, approved passages, citation and version validation. |
| `generation/budget.js` | Durable concurrent global/actor accounting and usage summaries. |
| `backend/src/assistant/conversation/` | Owner-scoped context, revision saves and bounded follow-ups. |
| `backend/src/assistant/responses/toolResult.js` | Deterministic private-tool formatting. |
| `backend/prisma/migrations/20261105001000_assistant_usage/` | Additive usage-ledger migration. |

## 7. Verified evidence and remaining work

`npm run test:assistant` passed **80 tests, zero skipped**, using real disposable
PostgreSQL/pgvector and local Redis, with provider HTTP simulated. New coverage
includes budget races, owner/session isolation, context revision conflicts,
thinking-token accounting, unknown outcomes, cancellation before dispatch,
provider failure/no retries, blocked/truncated/function-call responses, poisoned
evidence, citation validation and active-version changes.

No real Gemini requests or billable benchmarks were run. These tests establish
application behavior, not model relevance, provider availability or a penetration
test. Translation quality, free-form paraphrasing, streaming, real provider model
comparison, ledger retention/reconciliation UI and assistant-specific Grafana
panels are not delivered here. Step 8 connects the replacement chat UI; Step 9
adds measured observability and optimization reports.

Provider references: [model profile](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite),
[thinking configuration](https://aistudio.google.com/docs/thinking),
[structured output](https://aistudio.google.com/docs/structured-output),
[generation API and usage metadata](https://aistudio.google.com/api-reference/generate-content).
