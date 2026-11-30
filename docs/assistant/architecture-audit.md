# Assistant architecture audit

Verified against the repository on 2026-11-16. "Verified" means read in code or run; "Proposed" means not built.

## Verified: what exists

| Area | Where | Notes |
|---|---|---|
| Request pipeline | `backend/src/assistant/{gateway,routing,tools,generation,knowledge}` | Rule-based router/planner, tool registry with plugins, single grounded Gemini answer, SSE `/stream`. |
| Stage timing | `telemetry/stages.js` | Histogram `pburls_assistant_stage_duration_seconds{stage,outcome}`, `Server-Timing` header, `assistant.request.timing` log. |
| Provider usage metrics | `telemetry/usage.js` (added 2026-11-16) | `pburls_assistant_tokens_total`, `..._estimated_cost_micros_total`, `..._provider_calls_total`. Emitted after the settlement transaction commits. |
| Budget | `generation/budget.js` | Reserve before the call, settle from `usageMetadata`; global and per-actor daily ceilings in Postgres (`AssistantUsageDay`, `AssistantUsageCall`). Cost is a configured-rate **estimate**, not an invoice. |
| Resilience | `generation/gemini.js`, `circuitBreaker.js` | One retry on 429/503, per-kind circuit breaker. |
| Retrieval | `knowledge/retrieve.js`, pgvector | Per-process 5-minute LRU for embeddings. Retrieval-only eval in `knowledge/evaluate.js` (recall, MRR, p50/p95/p99). |
| Knowledge pinning | `knowledge/source-reviews.json` | SHA-256 per cited source; tests fail when a cited file changes until re-reviewed. |
| History | `conversation/threadStore.js` | `AssistantThread`/`AssistantMessage`, signed-in users only, sliding expiry. |
| Answer feedback (added 2026-11-16) | `conversation/feedbackStore.js`, `POST /v2/feedback`, migration `20261116000000_assistant_feedback` | Thumbs + optional reason/comment on saved assistant answers. Ownership enforced in SQL, one vote per user per answer (upsert), hourly cap, text-free snapshot, survives thread purge (`message_id` SET NULL). Metric `pburls_assistant_feedback_total{rating,reason}`. |
| Dashboard + alerts (added 2026-11-16) | `infrastructure/observability/` (`pburls-assistant` dashboard, 5 `assistant-*` alert rules) | Latency by stage, tokens, estimated cost, unknown usage, feedback, evaluation results. Query syntax verified against local Prometheus; thresholds are initial budgets, not measured SLOs. |
| Offline evaluation (added 2026-11-16, off by default) | `evaluation/{deterministic,store,scan,queue,report}.js`, migration `20261116010000_assistant_evaluation` | BullMQ repeatable scan in the existing worker process. Deterministic checks only (citations resolve, knowledge answers cited, no secrets, tool outcome); idempotent per (answer, evaluator version); stores scores/tags, never text. `npm --prefix backend run assistant:eval-report`. |
| Queue infra (not used by assistant) | `backend/src/worker/index.js` | BullMQ + Redis already run click analytics. Reusable for assistant jobs. |
| Observability stack | `infrastructure/observability/` | OpenTelemetry, Alloy, Grafana (local `:3001`, production Grafana Cloud). |

## Verified: gaps

- Answer evaluation is rule-based only. There is no check of factual correctness or helpfulness yet (needs the LLM judge and a human-reviewed calibration set).
- Feedback exists only for signed-in users with saved history (guests have no stable answer id). Votes are not yet aggregated or acted on.
- No assistant background jobs, no outbox; nothing runs after the response.
- Interactive and background AI spend share one budget (background spend does not exist yet).
- No long-term user memory (only per-thread history).

## Decisions so far

- **Queue:** reuse BullMQ + Redis (already deployed and instrumented). pg-boss would add a second mechanism. Redis outage must not block answers.
- **Remain unchanged:** budget reserve/settle design, circuit breaker, rule-based routing, pgvector retrieval, source-review pinning.

## Proposed next steps (in order)

1. ~~Feedback capture~~ — done 2026-11-16 (see table above). Aggregation of feedback is part of step 3.
2. Transactional outbox + BullMQ publisher with idempotent consumers.
3. ~~Deterministic evaluation worker~~ — done 2026-11-16. Remaining: sampled LLM-as-judge under a separate background budget (needs budget ceilings from the owner).
4. ~~Grafana dashboard and alerts~~ — done 2026-11-16 (provision with `node infrastructure/observability/provision.mjs`; local Grafana also auto-loads the dashboard file).
5. Knowledge-gap aggregation producing drafts that need human approval (never auto-published).
6. Tool proposals and memory only if measured need appears.
