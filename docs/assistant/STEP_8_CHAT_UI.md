# Step 8 — Replacement chat interface

Implemented on **5 November 2026**. The replacement UI is wired to the v2
backend contract, but production and local private configuration have not been
changed. No live provider call, deployment or Git push was performed.

## 1. How the interface is selected

```mermaid
flowchart TB
    Page["Public page or signed-in workspace"] --> Discovery["GET /api/assistant/v2/capabilities<br/>Public switches only; Cache-Control: no-store"]
    Discovery -->|enabled false| Legacy["Existing legacy widget<br/>Original public pages only"]
    Discovery -->|enabled true| UI["New PBUrls chat<br/>Lazy-loaded; history in memory"]
    Discovery -->|failure| Offline["Unavailable message + Retry connection<br/>No execution fallback"]
    UI --> Request["POST /api/assistant/v2/chat<br/>Message + conversation UUID<br/>Stable operation UUID + path only"]
    Request --> Gateway["Existing identity, admission,<br/>router, knowledge and tool checks"]
    Gateway --> Answer["Plain-text answer<br/>Approved source links + structured results"]
    Gateway --> Preview["Update/deactivation preview<br/>Current link + exact patch + expiry"]
    Preview -->|explicit Confirm change| Confirm["Same original message and operation UUID<br/>Add the server confirmation token"]
    Confirm --> Gateway
    Request -->|disconnect or uncertain failure| Retry["Retry same request<br/>Reuse original operation UUID"]
    Retry --> Gateway
```

Discovery reads no database, Redis, account identity or provider. `enabled` follows
`ASSISTANT_V2_ENABLED`; `tools`, `knowledge` and `conversation` describe their
independent switches. These fields describe configuration, **not service health
or authorization**. Every chat request still passes all server checks.

The backend switch selects the already-built UI. It does not require a Vite
build-time flag. Refresh an open page after changing switches and restarting the
backend. Discovery errors show a retry option; they do not silently send a v2
operation to the legacy API.

## 2. What users can see and do

| Area | Delivered behavior |
| --- | --- |
| Availability | Public home, pricing and help; v2 also appears on dashboard, analytics, settings and billing. No widget on authentication, redirect or admin pages. |
| Layout | Theme-aware nonmodal dialog; independently scrolling conversation; mobile sizing down to 320 px. |
| Questions | Maximum 2,000 characters. Enter sends; Shift+Enter inserts a newline; IME composition does not submit. |
| Answers | Plain text with preserved paragraphs; no model-provided HTML, Markdown execution or automatic navigation. |
| Sources | Validated internal links with article/section labels. Users choose whether to open them. |
| Tools | Link status/destination cards; copy/open short link; bounded read-only result details for plans, subscriptions and analytics. |
| QR | Only a PNG data URL can render or download; SVG and arbitrary data URLs are rejected. |
| Writes | Explicit creation requests use the existing server policy. Updates and deactivation require the dedicated preview and confirmation button. |
| Cancellation | Stop or close cancels the client request. The UI warns that an already-submitted action might have committed. |
| Retry | Explicit retries preserve the exact request, conversation and idempotency UUID. No UI retry loop. |
| Rate limits | Honor numeric Retry-After, with a visible countdown; otherwise use a short default for 429. New conversation does not clear that countdown. |
| Context failures | Tell users when context was not saved, so the next question can name its link or topic explicitly. |
| Diagnostics | Show the safe server request ID, not Axios internals or request headers. |

The dialog is nonmodal: keyboard users can move between it and the page. Opening
focuses the question field; Escape closes it and restores focus to the launcher.
The conversation uses a live log; working/error states use status/alert semantics.
Automated browser checks cover these basics, but do not replace a full assistive
technology audit.

The read-only details view is bounded and excludes token, secret, password and
QR-byte fields. This is a presentation safeguard, not a substitute for the
backend's field allowlists. Safe HTTP(S) links open only after a user click, in a
new tab with `noopener noreferrer`.

## 3. Confirmation and uncertain outcomes

1. User explicitly asks to update or deactivate a named link.
2. The server prepares its exact action under current ownership and policies.
3. UI shows the current destination, requested patch and server expiry. Input is
   temporarily disabled while this preview is pending.
4. **Confirm change** resends the original message and operation UUID with the
   server-issued token. A plain “yes” never dispatches that confirmation.
5. Backend revalidates the action, current target, session, expiry and token.
6. Repeated clicks cannot issue parallel UI requests. The durable server operation
   still provides the real duplicate-execution protection.

Dismissal discards the preview in memory; it does not claim to cancel a server
transaction. Prepared server operations expire under their existing policy.

A stopped request, lost response, unsupported response or retryable service error
can leave an unknown write outcome. **Retry same request** checks with the same
operation identity. Do not rewrite the same creation request as a new message to
resolve uncertainty: that creates a new operation. Starting a new conversation
also starts a new operation scope; check the normal Links page first if abandoning
an uncertain action. Browser refresh loses the in-memory retry payload, so use
the normal Links page to check the result before trying again.

The existing shared Axios client may refresh an expired access token once on a
401 and replay its request. That replay preserves the same payload and operation
UUID. An actual session/version/account boundary discards the old assistant state;
the backend remains responsible for all authorization.

## 4. Conversation privacy and account boundaries

- New UI stores at most 60 displayed messages in memory. Nothing is saved to
  localStorage or sessionStorage by v2, and no legacy history is imported.
- Refreshing or unmounting loses the display history. No cross-device history is
  promised. The old legacy widget and its existing storage are retained separately
  while v2 is disabled; this step does not delete users' legacy chats.
- The client sends no transcript, account ID, role or private tool result with the
  next question. It sends the pathname only, excluding query strings and hashes.
- UUID conversation references are not authorization. The server's Step 7 context
  remains owner-bound, bounded and reference-only.
- Explicit login/logout increments the existing API session epoch. UI subscribes
  to it, unmounts old chat state and aborts pending requests. Token session/version
  changes also reset the widget; ordinary refresh of the same session does not.
- Late responses are checked against the current epoch/token boundary and cannot
  populate a new account's conversation. The JWT payload is used only to compute
  a conservative display reset key, never to authorize a tool.

No voice capture, persistent transcript, chat export or free-form Markdown is
added to v2. Those legacy conveniences need separate privacy and acceptance
decisions before being reintroduced.

## 5. Files and local checks

| File | Responsibility |
| --- | --- |
| `frontend/src/components/ai/AiAssistantWidget.jsx` | Capability discovery, lazy selection and identity-keyed error boundary. |
| `frontend/src/components/ai/LegacyAiAssistantWidget.jsx` | Preserved legacy widget. |
| `frontend/src/components/ai/AssistantV2.jsx` | Accessible conversation, previews, sources and result rendering. |
| `frontend/src/components/ai/assistant.css` | Scoped theme/mobile styles. |
| `frontend/src/services/assistantClient.js` | Request adapter, response normalization, safe navigation and detail filtering. |
| `frontend/src/services/assistantSession.js` | In-memory state, cancellation, stable retries and confirmation flow. |
| `frontend/src/services/urlApi.js` | Existing auth epoch plus a small subscription interface. |
| `backend/src/assistant/gateway/router.js` | Public no-store capability discovery alongside the protected chat endpoint. |

Run in `frontend/`:

```powershell
npm run test:assistant
npm run lint -- --max-warnings 0
npm run build
npm run test:assistant:browser
```

The browser QA command uses the same existing local Playwright/Chrome installation
as the settings browser tests under `.artifacts/observability/location-qa`. It is
a developer QA fixture, not a portable CI browser installation. The seven new
client unit tests are included automatically by CI's existing service-test glob.
Browser-test dependency provisioning and broader release gates belong to Step 10.

Browser QA uses intercepted API responses, including prepared and confirmed
actions; it does not mutate a real user's links or call Gemini. It checks sources,
duplicate clicks, exact retry keys, cancellation, expiry, executable-content
rejection, 320–1440 px layouts, keyboard behavior, cooldown and identity resets.
Backend regressions separately exercise the real gateway, tools, Redis and
disposable PostgreSQL. A live end-to-end provider acceptance run remains pending.

Verification for this step: **81 backend assistant tests and 47 frontend regression
tests passed, zero skipped**, plus the Chrome browser QA above. Frontend lint
passed with zero errors/warnings, the production build passed, and approved
knowledge/source validation passed. The disposable database container was removed;
the original four local containers were left running.

## 6. How to try it without enabling provider spending

1. Keep the existing local PostgreSQL and Redis running.
2. In the private backend development configuration, set
   `ASSISTANT_V2_ENABLED=true`. Keep generation false to test greetings/navigation
   with no Gemini calls. Keep tools false until its migrations and local test
   account are prepared.
3. Restart `npm run dev` in `backend/`. Run `npm run dev` in `frontend/`.
4. Open `/help`, choose **Ask PBUrls**, and send “Hello” or “Open pricing”.
5. Enable tools only after the Step 6 setup, sign in and use a disposable link for
   mutation tests. Generation requires the Step 5/7 database, key, rate and budget
   preparation. The UI cannot bypass those requirements.
6. For production, use the existing secure runtime parameter and normal deployment
   workflow. No private file was edited, no switch enabled and no deployment made
   by this implementation. Set v2 false and restart/refresh to select legacy again.

Next: **Step 9 — assistant metrics, traces, quality evaluation and measured
optimization**. No performance or quality improvement percentage is claimed here.
