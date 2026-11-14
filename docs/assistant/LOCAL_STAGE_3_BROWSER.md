# Local Stage 3 — assistant browser acceptance

Completed on **5 November 2026**. The native local backend now enables v2, tools,
grounded generation and bounded conversation. Production configuration is unchanged.

Open **http://127.0.0.1:5173/help** and select **Ask PBUrls**. Try “Hello”,
“How does QR tracking work?” or, after signing in, “Show my subscription status”.

## Verified behavior

The real Chrome browser runner passed **13 checks**, without mocking assistant API
responses:

- Guest greeting, scope refusal, pricing navigation and live public plan prices.
- One real Gemini-backed QR explanation with approved citations and limitations.
- A guest's private subscription request receives a visible sign-in response.
- Signed-in current subscription and a server-context follow-up about limits.
- Owned link listing and current link details.
- Analytics matching four seeded clicks: two unique human visitors, one bot and
  one QR click (one visitor clicked twice).
- Tracked QR output and PNG download link.
- An unsupported “today” request asks for a supported period instead of guessing.

Desktop and 390px mobile screenshots were inspected. The test account, refresh
session, temporary subscription, link, click fixtures and captured conversation
keys are removed afterward. Provider accounting remains intact. No assistant
write operation was issued.

Signed-in tests use a short-lived seeded session verified by the actual backend.
They do **not** test password, email OTP, OAuth or purchase flows. QR tests verify
the tracked target, rendered PNG and download link, not a physical camera scan.

## Fixes discovered during acceptance

The shared frontend 401 handler previously tried to refresh a nonexistent guest
session and swallowed the assistant's typed sign-in reply. It now preserves
`AUTH_REQUIRED` only for anonymous assistant requests; signed-in refresh behavior
and account boundaries remain in place. A regression test covers this behavior.

Provider failures now record bounded status/reason fields without raw bodies,
credentials or prompts. An earlier live attempt failed safely; its precise cause
was not established and its uncertain charge was retained. Subsequent live
grounded requests passed. This does not guarantee provider availability.

Future generation reservations now count the configured 512-token combined
thinking/output allowance once, following Google's
[thinking documentation](https://ai.google.dev/gemini-api/docs/thinking).
Input reservations remain conservative estimates, not formal tokenizer bounds.
Actual usage includes thinking; uncertain historical reservations are retained.
Approved daily allowances remain USD 0.50 global / USD 0.25 per actor and
1,000,000 / 250,000 tokens. These estimates are not provider billing caps.

Only the public knowledge request used Gemini; simple routes and private tool
reads had no provider ledger entries. Query embeddings can reuse the short-lived
cache, so a knowledge request makes one or two provider calls.

## Repeat acceptance

With PostgreSQL, Redis, the backend and frontend running, from `frontend/`:

```powershell
node test/assistant.live.browser.mjs --allow-provider
```

This is an explicit provider-consuming operator test, not a startup/default CI
task. It requires local Chrome and the existing local Playwright installation.
It refuses a database outside localhost:5435/url_shortener. Reports and screenshots
are gitignored under `.artifacts/assistant-stage3/`.

Validation: **27** backend generation/routing tests and **10** frontend session
tests passed. Frontend lint passed. A single browser acceptance run is not a
p95/p99, load-capacity or overall answer-accuracy benchmark.

The backend and frontend were used for acceptance; no additional permanent
containers or worker were started. The worker is required for ordinary queued
click processing; seeded analytics here tested reads directly.

## Next stage

Stage 4 remains: controlled disposable-link mutations, confirmations, replay,
cancellation and failure testing. Dedicated assistant observability/benchmarks
and CI/rollback acceptance follow afterward.
