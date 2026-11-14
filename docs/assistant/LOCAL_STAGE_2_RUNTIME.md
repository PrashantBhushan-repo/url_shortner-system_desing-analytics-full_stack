# Local Stage 2 — Gemini runtime configuration and spending controls

Completed on **5 November 2026** with the user's explicit approval of the limits
below and one bounded live runtime smoke test. Production and the website rollout
switch were not changed.

## Configuration prepared

Private runtime settings were merged into `.env.development`.
Embedding/generation-specific key variables were copied from the private operator
configuration; no generic legacy-chat key was added. Values were not printed or
committed. The ingestion-only `.env.development` remains separate.

| Setting | Configured value |
| --- | --- |
| Generation model | `gemini-3.5-flash-lite` |
| Embedding model | `gemini-embedding-001` |
| Embedding dimensions/revision | 768 / 1, matching the active release |
| Structured answer output allowance | 512 tokens |
| Provider timeout | 10 seconds per call |
| Global daily token allowance | 1,000,000 |
| Per-actor daily token allowance | 250,000 |
| Global daily estimated-cost allowance | USD 0.50 / 500,000 micro-USD |
| Per-actor daily estimated-cost allowance | USD 0.25 / 250,000 micro-USD |
| `ASSISTANT_GENERATION_ENABLED` | `true`: provider configuration is ready |
| `ASSISTANT_V2_ENABLED` | `false`: website v2 requests remain blocked |
| Tools / conversation switches | `false` |

Daily buckets use PostgreSQL's UTC date. An actor is a stable signed-in user
identity or the gateway's guest network scope. The isolated operator smoke test
uses its own hashed local-check actor and shares the same global budget authority.

Google's published **Standard paid-tier** rates were reviewed on this date:

- Generation input: USD **0.30 per million tokens** → `300000` micro-USD/million.
- Generation output, including thinking: USD **2.50 per million** → `2500000`.
- Embedding input: USD **0.15 per million** → `150000`.

Source: [Google Gemini Developer API pricing](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite),
[embedding pricing](https://aistudio.google.com/docs/pricing#gemini-embedding).
These settings are application estimates, not an inspection of the account's
actual billing tier or discounts. Free-tier calls can still be metered against
these conservative configured estimates. This is not a guaranteed provider invoice
cap and does not cover unrelated applications or operator ingestion commands.

Historical Stage 2 reservations included the model's full thinking capacity.
Stage 3 corrected future reservations to the configured combined thinking/output
bound after reviewing Google's documentation. Existing uncertain reservations
remain charged. See [Stage 3](LOCAL_STAGE_3_BROWSER.md) for current behavior.

## Separate assistant secret

The existing development login signing configuration/fallback did not meet the assistant's
32-character minimum. Instead of changing it and invalidating login sessions, a
separate random 32-byte `ASSISTANT_SERVER_SECRET` was configured privately.

`gateway/serverSecret.js` validates that secret for context/actor HMACs and
confirmation tokens. A strong existing login secret remains a compatibility
fallback where no separate secret is configured. A configured weak secret is
rejected; it does not silently fall back. Keep the assistant secret stable across
restarts. Rotating it invalidates pending confirmations/context and changes the
hashed actor scope, so do not use rotation to reset budgets. Global daily counters
remain shared.

## Checks performed

- Both model metadata endpoints returned HTTP 200 with the configured key; no
  inference was needed for availability discovery.
- Local PostgreSQL, Redis, the 70-section active corpus and Prisma accounting
  models were available.
- Missing provider keys were rejected by runtime validation.
- A deliberately tiny budget was tested against the real durable ledger. It
  rejected dispatch before the fetch function was called; its transaction rolled
  back. No artificial test charge was left behind.
- Twelve generation/security unit tests passed, including the new separate-secret
  checks and existing cancellation, malformed-output, privacy and grounding tests.

## Live runtime smoke result

One explicit public question was run through the actual runtime adapter:
**“How does QR tracking work?”**

The pipeline performed query embedding, hybrid retrieval, Gemini evidence
selection, backend citation/limitation validation and durable accounting. It
returned `GROUNDED_ANSWER` with the approved QR counting and limits sections.

| Observation | Result |
| --- | --- |
| Runtime pipeline latency | 2,689.71 ms |
| Provider attempts | 2: one embedding, one generation |
| Generation accounting | `SETTLED`, 504 known tokens including thinking |
| Embedding accounting | `UNKNOWN`: no usable usage metadata in this response; reservation retained |
| Unresolved `RESERVED` rows | 0 |
| Combined configured-rate estimate, including retained embedding reservation | 384 micro-USD / USD 0.000384 |

This is a **single operator request**, not browser end-to-end latency, p95/p99,
answer-quality accuracy or load capacity. No purchase or private-account data was
sent to Gemini. No automatic provider retry was made. Embedding token accounting
is deliberately reported as uncertain; the combined estimate is not an invoice.

Evidence: `.artifacts/knowledge-evaluations/local-runtime-stage2-2026-11-05.json`.
The report contains public evidence and numeric usage, never keys or the assistant
secret.

## Repeatable operator commands

From `backend/`:

```powershell
# Local configuration, services and fail-closed budget checks; no provider calls.
node scripts/assistant-runtime-check.mjs check

# Explicitly billable/quota-consuming: one public runtime request, no automatic retry.
node scripts/assistant-runtime-check.mjs probe --allow-provider
```

The checker loads the native development profile, refuses remote databases/cache,
and intentionally requires the Stage 2 website/tools/context switches to remain
off. Do not put `probe` into hot reload, startup or default CI. It creates real
accounting entries and consumes the configured daily allowance.

Already-running native dev processes may retain their old inherited environment;
restart the backend/worker dev command when Stage 3 begins. This step does not
start a second application process on the same ports.

**Next: Stage 3 — controlled local v2 enablement and real browser acceptance.**
Runtime provider readiness does not itself switch the visible widget away from
legacy or enable account mutations.

**Later update:** [Stage 3](LOCAL_STAGE_3_BROWSER.md) is complete and the local
v2/tools/conversation flags are now enabled. The Stage 2 checker intentionally
requires its historical disabled flags; use the Stage 3 runner for current UI acceptance.
