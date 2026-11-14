# Campaign attribution and destination engagement

UTM labels describe the campaign selected by the person sharing a link. They do
not authenticate the referring website. A browser's `Referer` header is a separate
observed signal and can be missing. Neither source is perfectly reliable.

This feature uses your existing Node.js, PostgreSQL and Redis services. There is
no new analytics provider or permanent container. Compute, traffic and storage
still use your hosting resources.

## What works without installing anything on the destination

Share a short link such as:

```text
https://pburls.online/r/YOUR_CODE?utm_source=linkedin&utm_medium=social&utm_campaign=launch
```

The backend bounds and reads these three labels, includes them in the click job,
and forwards them to the destination while preserving other destination query
parameters and fragments. Explicit short-link tags override the same tags on the
saved destination URL. The worker stores the labels in the existing Click table.
Analytics shows source, medium and campaign combinations separately from referrers.
Old clicks without stored campaign values cannot be reconstructed automatically.

## Enable optional destination measurement

### Try the complete flow locally first

No extra provider, API key, download or Docker container is required. Start the existing local infrastructure, backend/worker and frontend as usual. In a separate terminal at the repository root, run:

```powershell
node infrastructure/scripts/destination-demo.mjs
```

This serves a local-only example destination with Home, Features and Pricing pages at `http://localhost:8080/`. It is a test website, not a production hosting service. For a different backend port, use `--platform http://localhost:5001`; for a different demo port, use `--port 8081`.

1. In the local PBUrls UI, create a short link with destination **`http://localhost:8080/`**.
2. Open that link's Analytics → Campaigns and destination engagement → Set up destination measurement. Confirm you control this local demo and enable tracking.
3. Open the generated short link, optionally with `?utm_source=local-demo&utm_medium=test&utm_campaign=engagement`.
4. On the destination, select **Allow analytics**. Before this choice the demo loads no tracker and sends no destination measurements. Choosing **Continue without analytics** remains supported.
5. Interact and scroll for 15–20 seconds on Home, then visit Features and Pricing. On Pricing, **Try demo signup** reports a harmless `demo_signup` goal; it creates no account or payment.
6. Return to PBUrls Analytics and refresh. Look for one tracked session, separate page paths, estimated active time, section activity and the reported goal.
7. **Stop analytics** stops further measurements and clears the tracking session. Previously received events remain. Reopen the short link to test a new attributed session.

The demo remembers the visitor's explicit choice for the current tab and honors the tracker's privacy opt-outs. Without a valid attribution token, it explains why direct visits are not tracked. Keep the same hostname throughout: `localhost` and `127.0.0.1` are different origins. Do not put this localhost destination into production; deploy the integration on an HTTPS website you actually control.

For production integration, use the destination website's existing consent manager and shared page layout rather than introducing a second analytics collector or a compulsory installation for visitors. The following steps apply to that website.

1. Deploy this release through the existing workflow. Its database migrations add
   an opt-in link flag and the EngagementView table; existing links remain disabled.
2. Open a link's Analytics page → **Campaigns and destination engagement**.
3. Expand **Set up destination measurement**.
4. Confirm you control the destination website, then enable tracking.
5. Copy its integration example to the destination site. The public script URL is
   `/api/tracking/script.js` on your platform hostname. Production destinations must
   use HTTPS. HTTP localhost/127.0.0.1 destinations are supported in development.
6. Load/start the tracker only after the visitor grants analytics consent according
   to your site's consent controls. Do not declare consent on behalf of a visitor.
7. Open the SHORT LINK again to create a new attributed visit. Opening the destination
   directly without a tracking token does not create an attributed session.

Example when your consent manager renders the script after permission:

```html
<!-- Render this only after analytics consent. -->
<script defer src="https://pburls.online/api/tracking/script.js"
        data-consent="granted"></script>
```

Alternatively, load the script without `data-consent`, then call
`window.PBUrlsTracking.start()` from your consent callback AFTER the script loads.
Call `window.PBUrlsTracking.stop()` to stop collection and remove its sessionStorage
entry when permission is withdrawn. The tracker honors Do Not Track and Global
Privacy Control. Strict content-security policies must permit the platform origin
for `script-src` and `connect-src`.

## Named sections and goals

```html
<section data-pb-section="pricing">...</section>
<section data-pb-section="features">...</section>
```

At least 25% of the section must be visible. Its active time additionally requires
a visible, focused document and recent user activity. Overlapping section times
must NOT be summed to calculate total page time.

After a meaningful completed action on your site:

```javascript
window.PBUrlsTracking?.goal('signup');
```

Use fixed names such as `signup` or `contact_sent`; never names, email addresses,
form values or arbitrary user input. Repeated reports of one goal in the same
page view count once. These are client-reported events, not verified payments or
proof of business revenue. Implement server-verified business events separately
before using them for financial decisions.

## What the numbers mean

| Measurement | Definition |
| --- | --- |
| Tracked sessions | Distinct received short-link attribution session IDs |
| Page views | Distinct accepted page-view IDs; includes same-origin pathname changes |
| Average active seconds/session | Received active milliseconds across views divided by tracked sessions |
| Pages/session | Received page views divided by tracked sessions |
| Engagement rate | Sessions with ≥10 active seconds, ≥2 views, or a reported goal / tracked sessions |
| Goal session rate | Sessions containing a client-reported goal / tracked sessions |
| Page active time | Average received active time for that pathname |
| Scroll depth | Average per-view maximum scroll percentage |
| Section active time | Average received active time for a named section across views where it was seen |

The client checks activity every second, sends cumulative updates every 15 seconds,
and flushes on visibility/focus/page lifecycle changes. Inactivity stops adding
time after 30 seconds. Active time is an estimate, not proof the person read the
page. The tracker handles pushState, replaceState, popstate and browser page restore;
hash-only changes are not separate page views. Same-origin multipage navigation
uses sessionStorage, subject to browser storage restrictions.
The report assigns a view to the period in which it was first received; its
cumulative active time belongs to that view. It is not a second-by-second allocation
of activity across reporting-window boundaries.

## Security, privacy and interpretation

- Signed attribution tokens have a 30-minute fixed expiry and are bound to the exact
  destination origin. Redirects add `_pbv`; the snippet removes it from the address
  bar on load. Install it early and avoid copying URLs containing the temporary token.
- The collector validates scope, signature, expiry, request Origin, current link
  destination and enabled state. Request/payload limits and bounded page counts
  reduce ingestion abuse. Disabling tracking immediately rejects new beacons.
- Cumulative view updates and increasing sequence numbers prevent duplicate and
  out-of-order requests from inflating totals. Client signals can still be forged;
  these measurements are not an authentication or billing mechanism.
- Beacon payloads contain page paths, not query strings, fragments, IP addresses,
  form values or DOM text. Section/goal labels must be fixed identifiers. Paths
  themselves can contain personal data: do not install this tracker on sensitive
  routes, or change your routing to use non-personal paths before enabling it.
- Browsers can block scripts, refuse storage or lose final events. Campaign clicks
  and tracked sessions will therefore differ; the dashboard must not claim all
  visitors were measured. Session expiry stops further attribution until another
  short-link visit. Different-origin destinations/internal links need a separate
  explicit integration; tokens are not forwarded to other origins.
- Report windows honor existing plan retention visibility. Physical retention of
  EngagementView records currently follows your database management policy; there
  is no new automatic deletion job. Set a deletion schedule before large-scale use.

## Verification

1. Create a dedicated HTTPS destination page you control and install the script
   through its consent flow. In development, use a separate localhost port.
2. Enable tracking for a test short link and add UTM labels when opening it.
3. Confirm `_pbv` disappears from the destination address bar.
4. Before granting consent, verify no POST `/api/tracking/events` requests appear.
5. Grant consent. Read/scroll for 15–30 seconds and inspect the text/plain beacons
   in browser Network tools. No query strings should be present in `page`.
6. Switch tabs or leave the page idle; active time should stop increasing.
7. Navigate to another same-origin page or SPA pathname; page views should increase.
8. Trigger one named goal twice; that page view should count the goal once.
9. Refresh Analytics; check campaign rows, pages, section times and goal-session rate.
10. Disable tracking and revisit the short link; it should redirect without creating
    a new attribution token. Previously issued tokens should receive 403 on ingestion.

Automated tests:

```bash
npm --prefix backend run test:workspace
npm --prefix frontend run lint
npm --prefix frontend run build
```

`backend/test/engagement.test.mjs` includes rollback-only PostgreSQL integration
when DATABASE_URL explicitly identifies a local database. The browser integration
test uses a real local cross-origin collector and rollback-only PostgreSQL:

```bash
cd backend
node --experimental-test-module-mocks test/engagement.browser.mjs
```

It requires a local DATABASE_URL and Playwright (the optional
PLAYWRIGHT_MODULE_PATH override is supported), plus installed Chrome.
