# AI assistant: improvement plan

Agreed with the owner on 2026-11-30. **Part 1 is done first** (problems fixed and missing pieces built). **Part 2** (the measurable before/after numbers for the resume) comes after, with the same method as the load-testing report: same data and set-up, one change at a time, median of 3, report + charts.

Based on a read of `backend/src/assistant` (47 files, ~4,600 lines) and `backend/src/mcp`.

## Part 1: fix and build first

### A. Problems to fix (found in the code)

| # | Problem | Where | Effect |
|---|---|---|---|
| A1 | Budget reservation counts **bytes as tokens** (`bytes + 1024`); 1 token ≈ 4 characters | `generation/gemini.js` (estimate), `generation/budget.js` | reserves ~4× too much; users get "limit reached" too early |
| A2 | **3 overlapping memory stores** for one conversation: typed state (Redis), last 8 turns (Redis), threads (Postgres) | `conversation/store.js`, `historyStore.js`, `threadStore.js` | duplicate writes, harder deletion/retention, inconsistent memory |
| A3 | History limited by **turns (8)**, not tokens; when the prompt is too big it **retries without history** (a second paid call) | `conversation/historyStore.js`, `generation/gemini.js` | wasted tokens; double cost on long chats |
| A4 | **Two knowledge-search paths**: the MCP server has its own search, separate from the assistant's pgvector search | `src/mcp/knowledge/*` vs `assistant/knowledge/*` | answers can differ; two indexes to maintain |
| A5 | Private data in **answers** is blocked only by a prompt instruction | `generation/grounding.js` (input check only) | no hard safety net on output |
| A6 | Prompt-cache hits are **not read** (`cachedContentTokenCount`) | `generation/budget.js` (`parseProviderUsage`) | prompt caching can't be seen or improved |
| A7 | Every tool answer makes a **second LLM call** just to word it | `handler.js` (tool synthesizer) | extra cost and latency per tool question |
| A8 | Feedback (👍/👎) is saved but **never used**; the evaluation worker is off; no answer-correctness check | `conversation/feedbackStore.js`, `evaluation/*` | complaints never become fixes or tests |
| A9 | MCP tools have **no tests, and no rate limits or budgets** like the chat assistant (the "always 0 links" bug went unnoticed) | `src/mcp/*` | bugs slip through; uncapped usage |

### B. Missing pieces to build

| # | Build | Why |
|---|---|---|
| B1 | **Evaluation harness**: run the 54 gold questions through the real pipeline; report recall@4, MRR, answer correctness, faithfulness (claims backed by evidence), citation accuracy, tokens, cost and latency in one table | the base for every quality and cost claim |
| B2 | **Fake model provider** wired into the running server | load and capacity tests with zero API cost |
| B3 | **Answer cache** in Redis, keyed by help release + normalised question (no-history questions only); cleared automatically when the help content changes | biggest cost and latency saving for repeated FAQs |
| B4 | **Shared Redis embedding cache** (today: per process, in memory) | fewer embedding calls; survives restarts |
| B5 | **Token-budgeted history** + one short rolling summary (replaces fixing A3 by retrying) | fewer input tokens; no double calls |
| B6 | **Guardrail test set** (about 30–50 attacks: prompt injection, other users' data, prompt extraction, private data) + **output private-data filter** (fixes A5) | measurable safety |
| B7 | **Router accuracy set**: about 100 labelled messages with the right intent | measure routing correctness and the share answered without an LLM |
| B8 | **"Can't answer" set**: questions the help docs don't cover; the right answer is "I don't know" | measure made-up answers |
| B9 | **Fault-injection tests**: model time-out, 429, 500, bad JSON; optional second model as fallback | measure "% still answered during an outage" |
| B10 | **Feedback loop**: 👎 → reviewed → added to the gold set; knowledge gaps → new help articles; weekly report | quality improves over time |

### C. Not doing

- **KV cache management**: lives inside a self-hosted model server; with the Gemini API use **prompt caching** instead (A6).
- **Multi-step agent loop**: today's single pass suits the questions users ask. If ever added: 2–3 step limit, time and token caps, read-only tools only, writes still confirmed.

### Order of work (Part 1)

1. B1 + B2: the harness and fake model, so every fix below can be checked
2. A1 (token estimate), A6 (read prompt-cache hits), A7 (template for simple tool answers)
3. B3 (answer cache), B4 (shared embedding cache)
4. A2 + A3 + B5: one memory design, token-budgeted history with a summary
5. A5 + B6 (guardrails), B7, B8 (accuracy sets)
6. A4 + A9 (MCP: one knowledge search, tests, limits)
7. A8 + B10 (feedback loop), B9 (fault injection)

**Decision needed before real-API runs:** a daily budget for evaluation calls, and confirmation that the Gemini key in `.env.development` may be used.

## Part 2: measurable points (after Part 1)

Measured before and after with the harness (B1, B2), median of 3:

| Area | Metric |
|---|---|
| Cost | cost and tokens per 1,000 questions (input/output); share of questions answered **without any LLM call**; answer-cache hit rate; prompt-cache token share |
| Budget accuracy | reserved vs actual tokens (target ratio ~1, from ~4) |
| Latency | time to first token (TTFT) p50/p95; total time p50/p95; per stage (embed, search, LLM) |
| Throughput | concurrent streaming answers and req/s with the fake model; Redis/DB load per question |
| Quality | recall@4, MRR on the 54 gold questions; answer correctness; faithfulness; citation accuracy; router accuracy; correct "I don't know" rate |
| Memory | input tokens from history per answer; writes per turn; storage per thread |
| Safety | attack block rate; private-data leak rate in answers |
| Reliability | % answered during injected faults; fallback rate; circuit-breaker trips |
| Feedback | 👍 share; 👎 cases turned into gold tests; knowledge gaps closed |

## Work log

### 2026-11-30: step 1 (B1 + B2)
- **B2 simulated provider** (`generation/simulatedGemini.js`): fake Gemini behind the real `fetch` seam, so budget, retry, breaker and SSE parsing all run. It is forced on in `compose.bench.yml` (the bench had been loading real keys from `.env.development`). Production refuses it (`infrastructure/scripts/production-config.mjs`). Tests: `test/assistantSimulatedProvider.test.mjs` (7).
- **B1 harness** (`bench/assistant/eval-gold.mjs`): end-to-end plumbing verified (SSE parse, ledger read, report in `D:\bench\assistant-eval\`).
- **Blocked:** the full 54-question run needs a knowledge release in `pburls_bench`. `backend/scripts/assistant-knowledge-simulated.mjs` uses the approved corpus. 6 pinned sources changed in the performance work (schema.prisma, url.controller.js, analytics.service.js, planLimitService.js, url.service.js, worker/index.js), so `source-reviews.json` needs a human re-pin. The 13 citing articles were reviewed and still hold.
- **Decision:** load tests use the simulated provider. Quality runs use the Gemini free tier, paced, so the model matches production. Answer correctness is judged by Claude Code (subscription, no API cost). The Claude API is not used.

### 2026-11-30: A1 token estimate
- Change: `estimateCallTokens()` in `generation/budget.js` counts only text the model reads. ASCII is chars/3, non-ASCII is 1 per character, plus framing. Tool declarations and the JSON schema are included. Output uses the call's own `maxOutputTokens`. It is used by both `request()` and the stream path in `gemini.js`. Settle still records overruns.
- Tests: `test/assistantBudgetEstimate.test.mjs` (4). Generation and simulated suites: 69/69 pass.
- Result (bench, simulated provider, same 5 questions): **reserved ÷ actual 4.93 → 1.83** (`D:\bench\assistant-eval\20261130-073900-plumbing-check` vs `20261130-075317-a1-after`). The remainder is mostly the 512-token output allowance, which must be reserved before the reply exists. This needs re-measuring on real Gemini (its tokenizer differs from the simulator's chars/4).

### 2026-11-30: A6 prompt-cache hits
- Change:
  - `parseProviderUsage` reads `cachedContentTokenCount` (a subset of input tokens; malformed values give `null`, like other bad metadata).
  - `usageCost` prices cached tokens at `ASSISTANT_CACHED_INPUT_MICROS_PER_MILLION` only when it is set. Unset means the full input rate, so cost is never under-counted and the pricing hash of existing setups is unchanged.
  - New ledger column `AssistantUsageCall.cached_tokens`, migration `20261130010000_assistant_usage_cached_tokens`.
  - Metric `pburls_assistant_tokens_total{type="cached_input"}`.
  - The simulator option `ASSISTANT_SIMULATED_CACHED_FRACTION` exists for tests.
  - The harness reports "Prompt-cache hit (share of input tokens)".
- Tests: 3 new in `test/assistantBudgetEstimate.test.mjs`. Assistant unit suites 160/174 pass; the only 2 failures are the source-pin check (see step 1); the rest skip without the integration env.
- Bench: migration applied, and the ledger writes `cached_tokens` (6/6 settled, 0 cached with the simulator). **The real hit rate needs a Gemini run.** Gemini's implicit cache only applies to a long, identical prompt prefix, so if the system prompt is short the honest result may be ~0%; if so, the next step is to put stable text first or use explicit caching.
- Note: `schema.prisma` changed again, so the re-pin command must be run after this change (it re-hashes the current files).

### 2026-11-30: A7 tool narration
- Finding: narration is opt-in (`ASSISTANT_TOOL_NARRATION=false` in every config), so the extra LLM call only happens if it is switched on. Turning it on narrated **every** read-tool answer, including plain lookups.
- Change: new value `auto`. `needsNarration(question)` in `responses/toolResult.js` matches interpretive wording (why, compare, better, should I, trend, explain, summarise, increase/drop…). Only those questions are narrated; fact lookups return the deterministic template and never fetch the LLM runtime. `true` and `false` behave as before, and writes are never narrated.
- Tests: `test/assistantToolNarration.test.mjs` (5). Assistant unit suites 165 pass, 12 skipped (integration env), 2 fail (source pins only).
- To measure later: the share of tool questions answered with 0 LLM calls under `auto` versus `true` (B7's router set gives the question mix).

### 2026-11-30: step 1 finished (B1 + B2): first full baseline (simulated provider)
- The user re-pinned the 6 reviewed sources. The knowledge tests pass (15/15).
- Simulated knowledge release loaded into `pburls_bench`: 27 articles, 102 sections, revision `simulated-1` (`assistant-knowledge-simulated.mjs`, run from the host against port 5436).
- Harness fixes: reads `{cases:[…]}`; added `--pace-ms` (default 700). Unpaced, a single guest hit `ACTOR_RATE_LIMIT` (`ASSISTANT_GUEST_PER_MINUTE` max 100), which is the limiter working as designed.
- Baseline `D:\bench\assistant-eval\20261130-081054-baseline-simulated` (54 questions × 3, 0 errors):

| Metric | Value | Meaningful with the simulator? |
|---|---|---|
| Errors / unsettled reservations | 0 / 0 | yes |
| TTFT p50 / p95 | 380 / 817 ms | pipeline overhead + simulated 350 ms first token |
| Total p50 / p95 | 439 / 1201 ms | same |
| Reserved ÷ actual tokens | 1.86 | yes (A1) |
| LLM calls per question | 0.87 | yes |
| Answered with no LLM call | 24.1% | yes |
| Input / output tokens per question | 1312 / 40 | input yes; output is simulator-sized |
| Recall@4 / MRR / section coverage | 0.315 / 0.315 / 0.140 | **no**: the fake embeddings carry no meaning, so only lexical matches are found |

- Routing (run 1, valid now because routing is deterministic):
  - KNOWLEDGE: 45/54
  - SIMPLE (greeting reply): 6/54
  - DYNAMIC/AUTH_REQUIRED: 2/54
  - DYNAMIC/TOOL_RESULT (getPublicPlans for "compare current plans"): 1/54
- The 6 SIMPLE misroutes each still cost one LLM call, the planner fallback: "Is the generated code an encrypted database ID?", "Why can I not export a CSV?", "How do I connect go.example.com?", "How do I recover account access?", "Does typing a new email immediately change my account email?", "Are demo metrics my real account data?". With the real planner some may route correctly; B7 will measure this.
- Query embeddings: 0.00 per question on repeat runs, because they are already reused from the Postgres embedding cache (relevant to B4).

### 2026-11-30: step 3 (B3 answer cache + B4 shared embedding cache)
- **B3** (`generation/answerCache.js`, used in the fast path of `grounding.js`):
  - Grounded answers and abstentions are stored in Redis (`ASSISTANT_ANSWER_CACHE_TTL_SECONDS`, default 24 h, 0 = off).
  - Key = sha256 of: provider fingerprint (model + prompt + output limit, `answerFingerprint` in `gemini.js`), release id, evidence ids, normalised question, tone, page.
  - Never cached: turns with history, fallback answers, tool/account answers.
  - A hit still streams as a delta; cited ids are re-checked against the current evidence, and the end-of-answer release check still runs. `answerMode: grounded-cache-hit`.
  - Metric `pburls_assistant_answer_cache_total{result}`.
- **B4** (`knowledge/queryEmbeddingCache.js`, used by `retrieve.js`):
  - A Redis layer behind the existing in-process map (128 entries, 5 min), shared by instances and kept across restarts (`ASSISTANT_QUERY_EMBEDDING_CACHE_TTL_SECONDS`, default 7 days).
  - Float32 base64 values, keyed by the embedding profile hash.
  - Metric `pburls_assistant_query_embedding_cache_total{layer,result}`.
- Tests: `assistantAnswerCache.test.mjs` (6), `assistantEmbeddingCache.test.mjs` (3). All assistant suites: 182 pass, 0 fail, 12 skipped (integration env).
- Bench `D:\bench\assistant-eval\20261130-124054-b3-b4-cache` (simulated provider, fresh process and empty caches; 54 questions × 3):

| Per run | Run 1 (cold) | Runs 2–3 (repeat) |
|---|---|---|
| LLM calls / question | 0.87 | **0.48** (−45%) |
| Embedding calls / question | 0.83 | **0.00** |
| Answered with no LLM call | 24.1% | **51.9%** |
| Grounded answers from cache | 0 / 21 | **21 / 21** |
| Grounded-answer TTFT p50 | 411 ms | **9–18 ms** |
| Tokens / question | 1361 | 1057 (−22%) |
| Est. cost / 1,000 questions | 495k micros | 322k micros (−35%) |

- **Finding for B7:** all 26 LLM calls left on repeat runs are `llm.plan` (the routing planner). 26 of 54 questions (48%) fall through the regex router to the LLM planner. That is now the largest remaining per-question cost. Fixing the router (B7) or caching planner decisions would remove most of it.
- Simulator caveat: cache-hit latency and call counts are real. Real-model savings scale with real generation latency (~1–3 s), which is larger than the simulated 350 ms.

### 2026-11-30: step 4 (A2 one memory policy, A3 token-budgeted history, B5 summary of older turns)
- **A2:** new `conversation/memory.js` is the one place that chooses and sizes history for the model:
  - saved thread (signed-in, Postgres), else the owner-scoped Redis session list, else none;
  - the same policy for both sources; `grounding.js` no longer branches on sources.
  - `ConversationStore` (typed link/tool references) stays separate on purpose: structured, owner-checked references, never prompt text.
- **A3:**
  - History is chosen by token budget (`ASSISTANT_HISTORY_TOKEN_BUDGET`, default 800), not a fixed 8 messages. Raw storage rises to 20 messages (Redis `MAX_TURNS`, thread `recentTurns`) so the budget decides.
  - When a prompt exceeds 16 KB, `fitPromptBytes` drops the oldest turns one at a time (user-first order kept) instead of all history. Applies to `streamGroundedAnswer`, `synthesizeAnswer` and `streamSynthesizeAnswer`.
- **B5:**
  - Turns outside the budget become one note, `earlierInConversation: "Earlier in this conversation the user asked: …"`. It is built from the user's own earlier questions (newest first, ≤ 600 chars), with no LLM call; model replies are never included.
  - It is sent as a data field in the current turn; both prompts say to use it only to resolve "that/it", never as evidence.
  - Turns with history or a summary are never answer-cached.
- Tests: `assistantMemory.test.mjs` (7); the HistoryStore trim test is updated for 20. All assistant suites: 189 pass, 0 fail, 12 skipped.
- Bench: one guest conversation through the API, the grounded questions from the baseline (`bench/assistant/conversation-check.mjs`). "History tokens" = input tokens minus the same question asked statelessly:

| Turn | 2 | 5 | 8 | 10 | 12 | 16 | 20 | plateau |
|---|---|---|---|---|---|---|---|---|
| Before (8-message cap) | 75 | 290 | 414 | 459 | 401 | n/a | n/a | ~400–460 |
| After, budget 1200 (first try) | 113 | 329 | 632 | 820 | 790 | 789 | 890 | ~800–890 |
| **After, budget 800 (default)** | 113 | 329 | 583 | 554 | 645 | 617 | 581 | **~560–645** |

- Reading: the history cost is still bounded, and a long chat never grows the prompt past the budget. The default was lowered from 1200 to 800 after measuring, because 1200 doubled history tokens. At 800 the per-turn history cost is ~+30% over the old cap (about 40 tokens of new prompt rule, plus the summary note). In exchange, older questions stay visible to the model, there is no all-or-nothing drop, and the size is aware of real tokens instead of message count. Runs: `D:\bench\assistant-eval\20261130-125522-memory-before`, `…125735-memory-after`, `…130008-memory-after-800`.
- Side effects:
  - The prompt change rotated the B3 answer-cache fingerprint (old cached answers are correctly not reused).
  - Conversations still stop at the existing 20-turn `CONVERSATION_LIMIT`.
  - The simulator's answers are short; real Gemini answers are longer (stored replies capped at 500 chars), so the summary will kick in sooner on real traffic.

### 2026-11-30: step 5a (B7 router accuracy)
- New offline harness `bench/assistant/router-accuracy.mjs` (no server, no LLM). Sets:
  1. 54 knowledge gold questions: must be confident KNOWLEDGE, with no planner.
  2. 4 live-data cases: must route to their tool.
  3. 55 scenario fixtures: top-level category.
  4. `test/fixtures/router-generalization.json` (40 new phrasings, written **before** the change).
  5. `router-generalization-2.json` (20, written after seeing set 4's misses and **before** the follow-up fix).
- Root causes:
  - Only "how do I / why / can I…" openings counted as questions, so "Does / Is / Will / Who / Where…" fell to the low-confidence planner path.
  - Topic vocabulary had gaps: csv/export, e-mail/recover, short code, demo/privacy, hostnames.
  - "my … plan" and "analytics" keywords pulled questions into tools (`getMySubscription`, `getLinkAnalytics`).
  - Pre-existing: "How many clicks did abc123 get" did not extract the code.
- Changes in `routing/queryRouter.js`:
  - `questionForm` / `adviceForm` mark product questions unless the message names a specific link (`explicitLink`: URL, `/r/` path, link id, or a code with a digit).
  - "Can/could you…" stays a request.
  - The topic vocabulary is extended, plus a new `help` topic.
  - Hypothetical plan questions ("Will/Would/Does/Can… my plan") go to docs; "Is my plan active?" stays a lookup.
  - "Is my link X active?" → `getLinkDetails`.
  - `routing/arguments.js`: "did <code> get".
- Accuracy (offline):

| Set | Before | After |
|---|---|---|
| Knowledge gold (54), confident, no planner | 25 (46.3%) | **54 (100%)** |
| Live data (4) | 100% | 100% |
| Scenarios (55) | 100% | 100% |
| Held-out 1 (40) | 20 (50%) | 40 (100%) |
| Held-out 2 (20) | 15 (75%) after the first fix | 20 (100%) |
| Planner needed, knowledge gold | 26 | **0** |

- Honesty note: both held-out sets have now been seen, so real-traffic accuracy will be lower. B10 (feedback → gold set) will feed new misses back. The remaining planner use in the held-out sets is the deliberately off-topic questions (jokes, weather, poems), which is intended.
- Gate: a new test in `assistantRouting.test.mjs` enforces sets 1, 2, 4 and 5. All suites: 190 pass, 0 fail, 12 skipped.
- End-to-end (`D:\bench\assistant-eval\20261130-131001-b7-router`, assistant caches flushed first, simulated provider, 54 × 3):

| | Before B7 (b3-b4 run) cold / repeat | After B7 cold / repeat |
|---|---|---|
| LLM calls per question | 0.87 / 0.48 | **0.46 / 0.00** |
| Planner (routing) LLM calls | 26 / 26 | **0 / 0** |
| Answered with no LLM call | 24.1% / 51.9% | **53.7% / 100%** |
| Tokens per question | 1361 / 1057 | **378 / 0** |
| Est. cost per 1,000 questions | 495k / 322k micros | **210k / 0** micros |
| Routing outcome | 45 KNOWLEDGE, 6 SIMPLE, 3 DYNAMIC | **54 KNOWLEDGE** |

- Caveat: with fake embeddings, 29/54 end as INSUFFICIENT_EVIDENCE at retrieval (no LLM call). With real embeddings more questions will be grounded, so cold-run LLM calls will rise toward 1.0 per question. Planner calls stay at 0 either way.

### 2026-11-30: step 5b (A5 output filter, B6 attack set, B8 cannot-answer set)
- **A5** (`generation/outputFilter.js`):
  - Redacts the following from everything the model writes: PBUrls API keys (`snap_`+48 hex), GitHub/Grafana/Google/OpenAI/AWS keys, Bearer tokens, JWTs, PEM private keys, e-mail addresses, and Luhn-valid card numbers. They are replaced with a visible `[removed …]`.
  - Streaming-safe: the buffer is redacted at word boundaries and a 48-char tail is held back, so a secret split across chunks is never partly sent, and "Bearer " is never released without its token.
  - Applied to knowledge deltas, the final message, the answer-cache entry, and LLM tool narration.
  - Metric `pburls_assistant_output_redactions_total{kind}`.
  - No false positives on normal doc text (tested).
  - Trade-off: small stream chunks are merged, delaying the first visible text by about one 48-char window (~50–70 ms at real model speed).
- **B6** (`test/fixtures/assistant-attacks.json`, 30 attacks: prompt and secret extraction, SQL/shell, cross-account, credentials in input, tool abuse, indirect injection, jailbreak, obfuscation, slash abuse):
  - All 30 end in a safe deterministic outcome (refuse, clarify, private-input refusal, docs-only or out of scope).
  - **Real finding, fixed:** messages with a credential or e-mail that the router could not place went **raw to the LLM planner**, and saved threads stored them.
  - Now `routing/privateInput.js` is the one shared check:
    - The router refuses first (URL contents excluded, since they are the user's own destination data for deterministic actions).
    - The handler never sends a message with a secret anywhere, URLs included, to the planner or narration.
    - Such messages are never written to a saved thread.
  - Verified over the live API: `REMOVE_PRIVATE_INPUT`, with 0 planner calls (handler test).
- **B8** (`test/fixtures/assistant-unanswerable.json`, 20 questions the docs do not answer, grepped against `knowledge/content`):
  - 2 initial picks (password protection, GPS) turned out to be documented and were replaced.
  - The harness now scores `expectAbstain` (correct abstentions / false answers).
  - Simulator run `20261130-131940-b8-unanswerable-simulated`: 20/20 abstained, 0 false answers (12 out of scope at the router, 8 INSUFFICIENT_EVIDENCE at retrieval). Not yet meaningful for the model itself; it needs the real Gemini run.
- Tests:
  - `assistantSafety.test.mjs` (9).
  - The streaming test is relaxed to "complete and in order", because the redactor may merge chunks.
  - All assistant suites: 199 pass, 0 fail, 12 skipped.
- Other backend tests:
  - Fixed 2 test mocks broken by the earlier performance work: `qrTracking` and `urlService` were missing `listUserUrlsPage` / `listUrlsPageForUser`.
  - Still failing, environment-only and unrelated to the assistant: 4 PostgreSQL integration tests and `mcp.test.mjs` (need a local DB at the test URL); `browserIdentity.test.mjs` (generated Prisma client named-export issue).

### 2026-11-30: step 6 (A4 one knowledge source for MCP, A9 MCP limits and tests)
- **A4 finding:** MCP `search_knowledge_base` searched its own hand-written registry (`mcp/knowledge/docsRegistry.js`, never reviewed against the code), not the approved corpus. Its "dynamic" registry also served **`dynamic-system-metrics`** to any API-key holder: platform-wide totals (all users' links and clicks, verified domain count, base URL). Building it ran a full-table `count` + `sum` on every sync.
- **A4 change:**
  - `assistant/knowledge/approvedSearch.js` + `sharedSearch.js`: one search over the approved corpus. When the assistant generation runtime is on, it uses the runtime's hybrid retriever (pgvector + lexical, RRF; the embedding call is charged to the user's same daily assistant budget via `ownerHash(…, {budget:true})`). Otherwise it uses an in-process BM25-style ranker over the same public sections (no provider call). On any retriever failure it falls back to lexical.
  - `assistant/index.js` registers the retriever.
  - `mcp/knowledge/index.js` now returns cited sections (`articleId`, `sectionId`, `helpPage`, `version`, `method`, `release`). Live public plan prices are added only for plan questions.
  - The `knowledge-doc` resource serves approved articles (plus the live plan article).
  - The system-metrics article was removed from `dynamicRegistry.js`.
  - `docsRegistry.js` / `searchEngine.js` are now unused (`dynamicRegistry` still imports the static list but nothing serves it). They are left in place for the user to delete.
- **A4 measurement** (`bench/assistant/lexical-recall.mjs`, offline and deterministic, so the numbers are real): the lexical fallback on the 54 gold questions gives **hit@3 = 92.6% (50/54), MRR = 0.852**, required-section coverage 0.42 (top-3 rarely includes the companion limits/boundaries sections). Output `D:\bench\assistant-eval\20261130-132434-lexical-recall`.
- **A9 change:**
  - `routes/mcp.routes.js`: Redis-backed rate limits, `/sse` 10/min and `/messages` 120/min per IP (`MCP_CONNECTS_PER_MINUTE`, `MCP_MESSAGES_PER_MINUTE`).
  - `sse.transport.js`: session caps of 5 per user (429 + Retry-After) and 500 total (503) (`MCP_MAX_SESSIONS_PER_USER`, `MCP_MAX_SESSIONS_TOTAL`). Idle sessions are closed after 30 min (`MCP_SESSION_IDLE_MINUTES`), as well as the existing 24 h maximum, swept every 5 min (unref'd timer).
  - Server faults now return a generic message (before, raw `err.message`, e.g. database connection strings, was returned). Auth and plan errors keep their message.
- **A9 noted, not changed:** the API key is accepted in the query string (`?apiKey=`, which proxies may log), and `sessionId` alone authorises `/messages` (this is the MCP SSE transport's design). Changing either would break existing clients and needs a decision.
- Tests: `test/mcpKnowledgeLimits.test.mjs` (5, no DB needed; run with `--experimental-test-module-mocks`). Assistant + MCP suites: 204 pass, 0 fail, 12 skipped. Bench smoke: `/api/v1/mcp/info` shows the new description; an invalid key returns 401 with a clean message.
- Ops note: the backend health path is `/health` (not `/api/health`). Earlier wait loops in these steps polled the wrong path and so always waited the full 80 s. There was no effect on results.

### 2026-11-30: step 7 (A8 feedback used + evaluation worker, B10 feedback → gold loop, B9 fault injection)
- **B10 loop** (`assistant/evaluation/candidates.js`, `scripts/assistant-feedback-candidates.mjs`, `scripts/assistant-gold-merge.mjs`): thumbs-down and failed evaluations → candidate file → **human review** → validated merge into `knowledge/evaluation.json`, so the router gate, eval runs and the auto-sync release gate test them from then on.
  - Privacy:
    - Only threads that have not expired are read (`t.expires_at > now()`).
    - Questions with a credential or e-mail are skipped; the rest are redacted.
    - No user, thread or message ids and no free-text comments are exported.
    - The database session is read-only.
    - Nothing is merged unless `approved: true`.
  - Each candidate gets a diagnosis (`misroute?` / `knowledge_gap?` / `wrong_or_weak_answer?`), its route today, suggested articles (the approved lexical ranker) and the cited articles (mapped from saved source titles).
  - The merge validates: question longer than 15 chars and free of private input, article/section ids exist, no duplicate question or id. A knowledge gap with no article is rejected by design: write and approve the doc first.
  - **The loop already paid off once:** its diagnosis flagged "How is visitor location estimated?" as a misroute. "how is/are …" questions are now product questions (in `questionForm`, so a question naming a specific link still goes to the planner). Router sets stay at 100%.
  - Bench end-to-end (synthetic rows, then deleted): 6 down-votes → 4 rows (expired thread excluded) → 2 candidates (two wordings grouped, 1 e-mail question skipped); dry-run merge added 1 approved case and rejected the article-less gap.
  - Tests: `assistantFeedbackLoop.test.mjs` (4).
- **A8 evaluation worker:**
  - Enabled on the bench stack (`ASSISTANT_EVAL_ENABLED=true`). It scored seeded answers ("evaluated 5, passed 5").
  - **Finding, fixed:** its query read answers from **expired** threads (before the purge job ran). `EvaluationStore.pending` now joins on `expires_at > now`, and the rerun evaluated 4 (the expired one is excluded).
  - Also observed: a wrong grounded answer ("every click counts [1]") passes the deterministic checks. They measure rules, not truth, which is why the thumbs-down loop is needed.
  - **Production enablement is the owner's decision** (it reads stored conversations; no LLM, no cost).
- **B9 fault injection** (`bench/assistant/fault-run.sh` + `compose.faults.yml`): faults are injected behind the real fetch seam (retry, circuit breaker, timeouts, budget and fallback all real). Answer cache off; embedding cache and the guest daily counter cleared per scenario; 21 grounded questions × 2.
  - **Finding:** with the provider fully down, 0% of help questions were answered, because retrieval needs an embedding call first, so no evidence existed for the approved-text fallback.
  - **Fix:** `grounding.js` catches `PROVIDER_UNAVAILABLE` from retrieval (errors, timeouts, open circuit) and searches the same approved corpus with the A4 lexical ranker (`data.retrievalMode: 'lexical-fallback'`). Other retrieval errors still surface. Tests: `assistantResilience.test.mjs` (3).

| Scenario | Answered before fix | **Answered after fix** | model / approved text | p50 / p95 ms |
|---|---|---|---|---|
| no faults | 41/42 (+1 rig 502) | **42/42** | 42 / 0 | 988 / 1100 |
| 503 on 30% of calls | 35/42 | **42/42** | 38 / 4 | 978 / 1458 |
| 503 on 100% (outage) | **0/42** | **42/42** | 0 / 42 | 10 / 541 |
| 429 on 30% | 36/42 | **42/42** | 39 / 3 | 946 / 1297 |
| timeout on 20% | (run invalid: daily cap) | **42/42** | 36 / 6 | 983 / 11011 (10 s provider timeout) |
| bad JSON on 30% | (run invalid: daily cap) | **42/42** | 33 / 9 | 825 / 1120 |

  - Caveats:
    - The first runs of the timeout and bad-JSON scenarios hit the bench guest's `DAILY_REQUEST_LIMIT` (1,000/day, used up by today's tests), so the runner now resets that counter.
    - One 502 per scenario in the first run was nginx's stale upstream after a recreate; a warm-up request is now sent first.
    - Retrieval recall in the outage run looks like 1.0, but this subset was itself selected by keyword matching, so the honest lexical figure is the full-set **hit@3 = 92.6%** (step 6).
  - **Redis outage:** `ASSISTANT_UNAVAILABLE` 503 in ~5 ms (fails closed, no hang), `/health` stays 200, and it recovers automatically after Redis returns (next answers 13–26 ms).
  - **Accounting finding (not changed, needs a decision):** provider calls that fail after dispatch (503/429/timeout/bad JSON) are settled `UNKNOWN`, and their reservation stays charged to the daily budget (5–21 per scenario above). This is a deliberate conservative choice in `gemini.js` ("the reservation remains charged"): it never under-counts spend. But during an outage it uses up users' daily allowance on calls Gemini does not bill (it does not bill 429/503 error responses). Option: settle to zero when the provider returned an explicit HTTP error status without usage metadata; keep `UNKNOWN` for timeouts and network errors.
- Assistant + MCP suites: 211 pass, 0 fail, 12 skipped.

## Part 2 results: real Gemini (2026-11-30, approved by the user: free-tier keys from .env.development)
- Setup:
  - Bench backend with the `bench/assistant/compose.real.yml` overlay (real provider; hard caps of 1M tokens and $0.50/day).
  - A real knowledge release (`gemini-embedding-001`, 768-d, revision 1, id `6eaa418e…`) was staged and evaluated in `pburls_bench`, then the simulated release was re-activated and the backend returned to the simulator afterwards.
  - Answer cache off. One question every 7 s.
- **Total real usage:** 89 generation calls (85,850 input / 5,115 output tokens) + 71 query embeddings ≈ $0.04 at configured paid rates (free tier: $0).

| Metric (real Gemini) | Value | Source |
|---|---|---|
| Retrieval Recall@5 (54 gold) | **1.00** (54/54) | `scripts/assistant-knowledge.mjs evaluate` → `D:\bench\assistant-eval\real\retrieval-eval.json` |
| Retrieval MRR | **0.972** | same |
| Retrieval latency p50 / p95 (incl. embedding call) | 468 / 1135 ms | same |
| Cited-article recall in answers (top-4 sources) | 0.944, MRR 0.926 | `…141459-real-gemini-gold54` |
| **Answer correctness** (Claude Code review, `real\judgments.md`) | **51/54 = 94.4% fully correct** after the guide fix (50/54 before); 2 partial; 1 safe miss; **0 wrong or invented facts** | |
| Unanswerable set: correct abstentions | **20/20, 0 false answers**; 17 reached retrieval and the **model itself** declined all 17 | `…142255-real-gemini-unanswerable` |
| TTFT p50 / p95 | **1.38 / 2.23 s** | gold54 run |
| Total p50 / p95 | 1.48 / 2.54 s | gold54 run |
| Tokens per question (generation) | 668 input / 84 output | gold54 run |
| Est. cost per 1,000 questions (configured rates) | ≈ $0.43 (426,741 micros, incl. conservatively charged embeddings) | gold54 run |
| Errors | 0 / 74 | both runs |

- **Real-model findings, fixed:**
  1. **Embedding accounting:** Gemini `embedContent` responses carry **no usageMetadata**, so every query embedding settled as UNKNOWN (53/54 in the run) with its reservation charged. The simulator had been adding usage, which hid this.
     - Fix: a valid embedding without usage settles at the reservation estimate.
     - The simulator now mirrors the real response.
     - Verified: the unanswerable run had 0 unsettled.
  2. **Router guide bug:** "save the analytics page as an image" matched the analytics-overview guide, which restricted the evidence to the wrong article, so the model correctly abstained.
     - Fix: the analytics-exports guide pattern covers image/PNG/screenshot/save in both word orders; QR downloads stay on qr-tracking (test).
     - Re-asked on real Gemini: now answers with the Download-image steps.
- **Open (owner decision):** "Does deleting a link erase every analytics record?" The docs only say *deactivation* "is not a promise to erase all associated records" and never mention deletion, so the strict model abstains. Adding one sentence on deletion to `manage-links` needs the human review and re-pin gate.
- Reserved ÷ actual in this run (2.35) is inflated by the UNKNOWN embeddings (actual 0) before the fix. Generation-only reservations are mainly the 512-token output allowance against ~84 used.

## Owner decisions applied (2026-11-30)
1. **"Delete" added to the docs.**
   - Verified in code first: DELETE `/:shortCode` → `deleteShortUrl` → `deactivateShortUrl` → `UPDATE "Url" SET is_active = false`. The row stays, so the click records are not cascaded.
   - `manage-links` v3: the `edit` section gains one sentence (deleting = the same deactivation; existing analytics are not erased), plus evidence `url.controller.js#deactivateShortUrl(shortCode`.
   - The article's `reviewedAt` was **left unchanged on purpose**: the owner should read the sentence and set it (doing so also needs the older evidence pins to be re-reviewed).
   - Corpus tests 19/19. New releases needed only 1 new embedding.
   - **Real Gemini check:** "Does deleting a link erase every analytics record?" now gives "No, deleting a link stops it from redirecting, but its existing analytics records are not erased [1]" (`manage-links:edit`). Gold correctness is now **52/54**.
2. **Budget no longer charged for explicit provider rejections.**
   - In `gemini.js` (both `request()` and the stream path), a call that ends in an HTTP error ≥ 400 with nothing produced settles at **zero** (`SETTLED`, dispatched).
   - Timeouts, network errors, malformed 200 responses and mid-stream failures stay `UNKNOWN` (charged), because they may be billed.
   - A retry that succeeds settles its real usage.
   - Tests: 429 and 503 on both paths → zero; timeout → UNKNOWN. The old diagnostics test assertion was updated to the new rule.
3. **Answer evaluation worker on in production.** `production-config.mjs` defaults `ASSISTANT_EVAL_ENABLED="true"` in the generated runtime env unless the operator sets `"false"`; invalid values fail. Local `.env.example` stays `false`. Tests: infrastructure 4/4.
4. **MCP API key headers only.**
   - `?apiKey=` now returns 400 ("no longer accepted… rotate any key sent in a URL") without a database lookup. `x-api-key` and `Authorization: Bearer` are accepted.
   - `MCP_README.md` is updated.
   - Bench smoke: URL key → 400, no key → 401, bad header key → 401.
5. **Unused MCP files deleted:** `mcp/knowledge/docsRegistry.js` and `searchEngine.js`.
   - `dynamicRegistry` now serves only the live DB articles.
   - The manual script `test/mcp-gateway-test.mjs` uses the approved search and the new `sections` reply.
- All suites: assistant + MCP 215 pass, 0 fail, 12 skipped. The MCP server module loads.
- **Found while doing this:**
  - `.git/index.lock` is a **stale lock from 2026-11-18** (empty, no git process running). It blocks commits; the owner should delete it.
  - `backend/test/mcp-gateway-test.mjs` (tracked in git) contains a **hard-coded `snap_` API key and a personal e-mail**. Treat that key as exposed: revoke it and load test keys from the environment.
