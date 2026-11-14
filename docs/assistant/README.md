# PBUrls assistant rebuild — Step 1: audit and scope

Status: **Steps 1–8 implemented: protection gateway, routing, approved knowledge, pgvector retrieval, authorized tools, source-backed answers, bounded context, durable accounting and the replacement chat UI. Real Gemini quality evaluation, production database rollout and enabling the new UI remain pending. All replacement-assistant flags default off.**

Reviewed: 5 November 2026. This describes the current checkout, not a verified production deployment.

The [actual local PostgreSQL/pgvector migration](LOCAL_PGVECTOR_MIGRATION.md) is
complete with a verified logical restore and retained original volume. The
[70-section local knowledge release](LOCAL_KNOWLEDGE_VALIDATION.md) has also been
validated with real Gemini retrieval calls and activated. Production database
rollout and real runtime generation acceptance remain pending.

[Local Stage 1 database readiness](LOCAL_STAGE_1_DATABASE.md) is complete: the two
assistant application migrations were backed up, restore-rehearsed and applied;
existing data, active knowledge, constraints and generated Prisma models passed
verification. Runtime configuration/enablement remains separate.

[Local Stage 2 runtime configuration](LOCAL_STAGE_2_RUNTIME.md) is complete with
approved daily allowances, a separate assistant secret, reviewed provider rates
and one real budget-accounted knowledge response. The website v2 switch remains
off; local browser acceptance and production rollout remain separate.

The assistant will answer product questions and perform permitted application operations. It will not become a general-purpose chatbot, a database console, or an administrator operating through natural language.

## Read in this order

1. [Current implementation audit](CURRENT_AUDIT.md): what exists, verified source findings, what to retain and retire.
2. [Target specification](SPECIFICATION.md): architecture, routing, identity, tools, knowledge lifecycle, response contracts and operating limits.
3. [Evaluation scenarios](../../backend/test/fixtures/assistant-v2-scenarios.json): reviewable examples for future automated routing, retrieval, security and tool tests.
4. [Step 2 gateway implementation and operation](STEP_2_GATEWAY.md): file structure, request/session checks, Redis limits, deadlines, budget reservations and test instructions.
5. [Step 3 routing and tool contracts](STEP_3_ROUTER.md): intent routing, argument handling, clarification, strict policies, current responses and evaluation boundaries.
6. [Step 4 approved product knowledge](STEP_4_KNOWLEDGE.md): 24 articles, 70 sections, coverage, source reviews, safe update process and future retrieval evaluations.
7. [Step 5 ingestion and retrieval](STEP_5_RETRIEVAL.md): pgvector preparation, versioned ingestion, Gemini provider, hybrid search, candidate evaluation, activation, rollback and production rollout boundaries.
8. [Step 6 authorized tools](STEP_6_TOOLS.md): current-account reads, live policy enforcement, idempotent creation, exact-action confirmation, shared quota locking and cache recovery.
9. [Step 7 grounded answers and conversation](STEP_7_GENERATION.md): approved evidence selection, bounded owner-scoped context, runtime token/cost reservations, failure behavior and rollout instructions.
10. [Step 8 replacement chat UI](STEP_8_CHAT_UI.md): runtime selection, citations, exact-action previews, cancellation, safe retries, identity boundaries and local testing.

The scenarios define expected future behavior. They have not been passed by the current assistant and are not a production security assessment.

The fixture contains **57 scenarios**: 10 simple/scope cases, 14 knowledge cases,
31 dynamic-data/action cases, and 2 requests rejected at the gate before routing.
Security and failure scenarios are distributed across those categories.

## Decisions established in Step 1

| Area | Decision |
| --- | --- |
| Deployment | Modules in the existing Express backend; reuse PostgreSQL, Redis, existing CI and Grafana. |
| Router | Three top-level categories: `SIMPLE`, `KNOWLEDGE`, `DYNAMIC`. Clarification, authentication and refusal are outcomes, not extra categories. |
| Reads | Subscription, permitted link details/listing/analytics and QR generation through explicit tools. |
| Writes | Explicit short-link creation first; updates and deactivation later with exact-action confirmation. |
| Authorization | Enforced by backend code at each tool call, using verified identity and current ownership/feature rules. |
| Product knowledge | Approved public documentation only for the initial release. Restricted document retrieval is deferred. |
| Data freshness | Current prices, subscriptions, quotas, link state and analytics are application data, not embedded facts. |
| Retrieval | PostgreSQL full-text search; optional pgvector semantic retrieval is evaluated in Step 5. No separate Chroma service is required. |
| Generation | Greetings use templates. Exact data can use deterministic formatting. A model may explain approved evidence; provider/model selection belongs to Step 7. |
| Migration | Build a replacement behind a reversible switch; retain working services and UI. Remove legacy controller/content only after replacement acceptance. |
| Performance | Establish measured baselines; do not publish invented latency, capacity or accuracy promises. |

## The remaining implementation sequence

| Step | Deliverable | Exit evidence |
| --- | --- | --- |
| 2 | Input/session checks, Redis rate limits, concurrency and budgets | Boundary, abuse and timeout tests; no model calls on rejected requests. |
| 3 | Query router and strict tool registry contracts | Labeled routing cases, missing-argument clarification, unknown-tool denial. |
| 4 | Approved product documentation | Content checked against actual services, routes and policies; no secrets or unmeasured claims. |
| 5 | Safe database preparation and versioned ingestion/retrieval | Backup/restore rehearsal, retrieval evaluations, atomic activation, deletion and cache-invalidation tests. |
| 6 | Permission-checked reads and short-link creation | Cross-account denial, correct business validation, idempotent creation and live-state checks. |
| 7 | Grounded generation and bounded conversation | Model comparison, source-backed answers, context isolation and usage/cost accounting. |
| 8 | Chat UX integration | Concise output, safe sources/actions, cancellation, accessible/mobile behavior and account-switch isolation. |
| 9 | Metrics, traces, evaluation dashboards and optimization | Reproducible latency/load/quality/cost reports with before/after comparisons. |
| 10 | CI gates, release switch and rollback | Failed evaluations block release; approved knowledge updates and rollback rehearsed. |

## What Step 1 changed

Only documentation and a future evaluation fixture. It does not delete the current assistant, change authentication, pull database images, generate embeddings, make model calls, migrate databases, deploy, or change provider spending.

Steps 2–8 add the isolated backend and replacement UI described in their implementation guides. The legacy chatbot remains selected while v2 is disabled. Optional branches remain behind independent default-off switches and explicitly report unavailability when not configured. Step 8 connects the replacement UI to its backend contract; production enablement and real provider acceptance remain pending.

## Decisions to settle at their implementation step

- Model and embedding provider, privacy settings and spending ceiling: before external calls.
- pgvector image/extension version and migration method: after inspecting actual database/storage compatibility, before any database change.
- Retained conversation lifetime and optional server-side history: before persistence is introduced.
- Measured latency objectives and load profile: after baseline measurements.

No credential values belong in these documents or evaluation fixtures.

## Local acceptance progress — 5 November 2026

1. [Database readiness](LOCAL_STAGE_1_DATABASE.md): migrations and restore rehearsal complete.
2. [Runtime configuration](LOCAL_STAGE_2_RUNTIME.md): approved local budgets and real provider smoke complete.
3. [Browser acceptance](LOCAL_STAGE_3_BROWSER.md): local v2 enabled; 13 real API/browser checks pass.

Production enablement remains separate. Local mutation/failure acceptance,
dedicated assistant observability and release/rollback gates remain pending.

[Local feature-guide update](LOCAL_FEATURE_GUIDES.md): expanded public knowledge
to 27 articles / 101 sections, with numbered feature instructions; embedded,
evaluated and activated in the local pgvector database.
