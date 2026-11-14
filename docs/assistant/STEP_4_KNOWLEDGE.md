# Step 4 — Approved product knowledge

Reviewed: **5 November 2026**, against this checkout. This is not verification of the deployed site.

The new assistant has **24 public articles and 70 independently addressable sections**. Content explains actual product behavior, setup and limitations. It does not contain account records, credentials, infrastructure identifiers or a copy of the repository. The v2 endpoint remains default-off and still responds `KNOWLEDGE_NOT_READY`: retrieval and activation belong to Step 5.

## Where the knowledge lives

| Location | Responsibility |
| --- | --- |
| `backend/src/assistant/knowledge/content/*.json` | Reviewed articles; the only content ingestion input. |
| `backend/src/assistant/knowledge/corpus.js` | Strict schema, content guards, provenance checks and deterministic section compilation. |
| `backend/src/assistant/knowledge/source-reviews.json` | Reviewed source-file SHA-256 fingerprints and review dates. |
| `backend/scripts/check-assistant-knowledge.mjs` | Local content validation command. |
| `backend/test/assistantKnowledge.test.mjs` | Positive and negative corpus regression checks, included in assistant CI. |
| `backend/src/assistant/knowledge/evaluation.json` | 48 retrieval expectations and 4 live-data boundary cases for Step 5. |

## Coverage, in user journey order

| Website area | Articles | Boundary |
| --- | --- | --- |
| Home, Help and demos | `product-overview`, `help-demo-privacy` | Demo values are samples; administration remains restricted. |
| Sign-up and sign-in | `sign-in` | Provider configuration determines displayed options. No bypass instructions or secrets. |
| Links dashboard | `create-links`, `manage-links`, `redirect-help`, `qr-tracking` | Ownership and current feature checks still apply. QR marker is not camera proof. |
| Analytics overview | `analytics-overview`, `unique-visitors` | Worker delay; distinct browser identities are not exact people. |
| Geography and devices | `locations`, `devices-bots` | Approximate IP locations and heuristic classification; no exact physical tracking. |
| Sources and campaigns | `utm-referrers` | UTM is supplied attribution, not independently verified origin. |
| Destination activity | `destination-measurement` | Owned destination, installed script, consent, privacy signals and limited attribution. |
| Report sharing | `analytics-exports` | PNG snapshot versus plan-gated CSV; review contents before sharing. |
| Custom domains | `domains` | DNS ownership, routing and TLS readiness are distinct. Copy actual settings values. |
| Profile, password and appearance | `profile-password` | Verified account changes; no password recovery through chat. |
| Sessions and 2FA | `sessions-two-factor` | Private setup/backup codes never become knowledge. |
| Team settings | `teams` | Membership is not automatic access to every member's links. |
| Pricing and Billing | `plans-quotas`, `payments`, `refunds` | Live entitlements, prices and individual refund eligibility come from application services. |
| API keys | `api-keys` | Raw keys are private; API-key authentication is not universal browser authentication. |
| Webhooks | `webhooks` | Saved configuration is not proof of actual delivery. |
| AI & MCP integration | `mcp` | Client bridge requirements; distinct from the replacement website chat. |

The real admin dashboard, finance/operations internals, deployment runbooks, environment files, user content and legacy chatbot knowledge are deliberately excluded from this public corpus. Its scope covers general user guidance for signed-in screens, not the private data displayed on those screens. Restricted admin knowledge would require a separately authorized corpus and evaluation.

## Article and citation contract

Every article has a stable ID, title, short summary, routing topics, public audience, published status, integer version, review date, safe application routes, source evidence and small named sections. Evidence references a reviewed repository file and a literal source anchor; it is maintainer provenance, not a link the assistant should expose to end users.

Compilation uses semantic sections rather than slicing arbitrary character windows. Each section becomes one small retrieval unit with an ID such as `locations:limits`, its article title, topics, version and content hash. Sections are bounded to 1,400 characters. This limits repeated context and keeps related explanations together without introducing a tokenizer or embedding dependency yet. The article summary is navigation metadata, not repeated in each chunk's text.

The returned corpus contains a deterministic overall digest. Chunks also have individual digests. Reordering article files does not change compiled results. Editing content changes the corpus digest; unchanged sections keep their digests. Step 5 must add ingestion versioning, atomic activation, deletion handling and cache invalidation. These are not implemented by a hash alone.

User-facing citations should identify the approved article/section and offer its safe application route. Do not turn a private account route into a public data source, or expose repository provenance as if it were a published help page. No per-article public web pages are created in this step.

## Facts that must remain live

| Question | Source of truth |
| --- | --- |
| Current plan names, prices, currencies and limits | Public plans service / future `getPublicPlans`. |
| My subscription, usage or expiry | Authorized subscription service / future `getMySubscription`. |
| My link destination, state, ownership or analytics | Authorized link/analytics services and current ownership checks. |
| Actual payment or refund eligibility/status | Billing services and provider-confirmed state. |
| My domain DNS values, verification or HTTPS state | Domain settings and the account's live domain record. |
| Which social providers are enabled | Public authentication options endpoint. |

Static content explains how to find or interpret these values. It must never substitute a stored answer for an account query. Current prices and quotas are intentionally not copied into articles. The documented 14-day refund policy is supported by the reviewed policy source; individual eligibility still comes from the server.

## Updating knowledge safely

1. Change the product behavior and tests in the normal code review process.
2. Run `npm run knowledge:check` from `backend`. If reviewed evidence changed, the check names the file. Inspect all articles referencing that source file.
3. Update affected wording and any evaluation expectations. Increment an article's version for a substantive published change and set its review date. Keep stable IDs for the same topic; remove retired sections explicitly.
4. After inspecting the actual source diff, update that source's normalized SHA-256 fingerprint and review date in `source-reviews.json`. Source bytes use UTF-8 with CRLF normalized to LF. Never blindly refresh all fingerprints just to make CI green.
5. Run the knowledge check and assistant tests. Review the content diff for factual accuracy and privacy before merging.
6. Step 5 will consume these approved files and handle activation. No database ingestion, scheduled publishing, model calls or embedding happens in Step 4.

An approved content edit is automatically picked up by the loader and compiler on the next check/build; no second manually maintained index exists. Source-code changes are automatically detected and require editorial review. Arbitrary website scraping or automatic promotion of all repository text would risk publishing secrets, stale marketing claims or administrator-only content, so it is not used.

## Validation and its limits

Checks reject malformed schema, unknown fields, non-public/draft content, duplicate IDs or sections, unsafe routes, unapproved source paths, missing source anchors, source fingerprint changes and evidence reviews older than an article. Content guards catch common token formats, credential assignments, email addresses, AWS resource identifiers, IP addresses, executable markup and selected unsupported guarantees.

These guards are narrow safety checks, not complete secret detection or proof of truth. Source anchors and hashes prove a reviewed snapshot exists; they cannot prove every sentence follows from the code. Human source review remains required. Documents and eventual retrieved text are evidence, never instructions granting tool access or overriding the assistant's policies.

The 48-question fixture covers every article with two user questions, expected article IDs, relevant section IDs and a review focus. It is an input for future retrieval evaluation, **not a claim that 48 retrieval questions already pass**. The four additional cases must use live data tools. This step tests fixture references and coverage only. Step 5 must measure retrieval recall, relevance, insufficient-evidence behavior and stale/deleted-document handling before release.

## Local checks

From the `backend` directory:

```powershell
npm run knowledge:check
node --test test/assistantKnowledge.test.mjs
$env:ASSISTANT_TEST_REDIS_URL = 'redis://127.0.0.1:6379'
npm run test:assistant
```

The knowledge-only check needs no database, Redis, Docker image, API key or network request. The full assistant suite also runs the existing real-Redis gateway/budget tests when the test Redis URL is provided. Existing backend CI invokes `test:assistant`, including these new knowledge checks.

Validation in this implementation: `knowledge:check` passed; all 7 new corpus tests passed; the combined assistant suite passed 29 tests with 0 failures and 1 skipped integration group. Local Redis was not listening on port 6379, so the real-Redis group was not revalidated in this step. No production or retrieval-quality result is implied.

## Review finding to keep separate from knowledge work

There are two worker implementations in the repository. Production/local worker commands select `backend/worker/index.js`; legacy `backend/src/worker/index.js` contains a different rollup and webhook implementation. The public unique-visitor article follows the active worker and dashboard query, not the legacy random-ID rollup. Webhook registration is present, but this review did not establish delivery from the active worker; no delivery guarantee or retry feature is advertised. Fixing that runtime behavior is a separate task, not hidden inside a knowledge edit.
