# Account settings verification

The Profile, Password, Sessions & security and Two-factor authentication pages
are tested separately in Chrome and against real local PostgreSQL queries.

| Page | Verified behaviour |
| --- | --- |
| Profile | Display-name save, resized avatar upload, avatar removal, verified email change, failed email delivery and invalid-code handling |
| Password | Incorrect-current-password feedback, exact password preservation including spaces, password update and sign-out |
| Sessions & security | Current-device identification, browser/OS metadata after token rotation, individual/other/all-session revocation, login history and notification preference |
| Two-factor authentication | Stable QR setup, authenticator verification, encrypted secret storage, displayed/copy/download backup codes, one-use backup codes, disable and fresh setup |

## Authentication behaviour

- New access tokens reference the refresh-session record. Revoking that session
  blocks its subsequent authenticated API requests. Existing tokens from before
  this update expire according to their configured access-token lifetime; sign
  out and back in after deployment to use the new session linkage.
  Live analytics sockets validate the same session when connecting/joining a room
  and recheck authorization every 30 seconds while connected.
- Password changes and confirmed email changes atomically update the user and
  revoke their previous refresh tokens. A confirmed new email is verified.
- A wrong password confirmation displays its validation error without triggering
  token refresh or unexpectedly signing out the user.
- Authenticator and backup-code sign-in require a short-lived challenge produced
  after the password step. Social sign-in also completes the configured PBUrls
  second factor before the server issues a session. Challenges are one-use.
- Pending QR setup is shared across retries instead of changing its secret while
  an earlier QR code is on screen. Setup expires after ten minutes.
- Backup codes are shown after enabling 2FA and can be copied/downloaded. They
  are not stored in browser storage. Their hashes and the encrypted authenticator
  secret are excluded from profile responses. Concurrent use of the same backup
  code can produce only one successful consumption.
- Administrators always receive new-device login notifications, matching the
  existing backend policy. The security page explains that exception.

## Account deletion

Normal accounts can delete their owned links and analytics, free subscriptions,
domains, API keys, webhooks and memberships without foreign-key failures. The
operation is transactional. Cached short-link entries are removed afterward.
Transfer ownership of shared teams before deleting an account. Accounts with
billing or administrative audit history require support-assisted closure rather
than deleting those records through the self-service form.

## Tests and practical limits

- `node --experimental-test-module-mocks --test test/accountSettingsPostgres.test.mjs`
  from `backend`: requires a local `DATABASE_URL`. Creates temporary accounts
  inside a PostgreSQL transaction and rolls back all changes, including deletion
  fixtures. Email delivery and provider responses are mocked; no real messages
  are sent and no external OAuth account is changed. CI runs this against its
  disposable PostgreSQL service.
- `node frontend/test/account-settings.browser.mjs` from the repository root:
  isolated API fixtures; verifies forms, uploaded avatar behaviour, backup-code
  download, sign-out, social MFA continuation and mobile layouts. It uses the
  optional Playwright installation under `.artifacts/observability/location-qa`
  and local Chrome. Screenshots under `.artifacts/account-settings` contain
  fixture data only.
- Existing `npm --prefix frontend run test:workspace` includes a regression
  preventing password-confirmation errors from refreshing the session.
- Production verification emails and security notifications still require working
  SMTP credentials. The tests validate app behaviour around mail success/failure,
  not delivery through the configured production mail account.

Frontend and backend changes should deploy together. These fixes introduce no
new database migration or production secret.
