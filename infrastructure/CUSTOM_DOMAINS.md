# Custom domains: DNS, branded links and automatic HTTPS

Use a hostname you control, such as `go.rahulstore.com`, to create links like
`https://go.rahulstore.com/r/sale42`. PBUrls does not buy a domain for you.
Your account must have a plan with custom-domain access.

```mermaid
flowchart LR
    A[Settings: add owned hostname] --> B[GoDaddy or Cloudflare: add CNAME/A and TXT]
    B --> C[Backend: check exact TXT proof]
    C --> D[EC2 timer: recheck ownership, routing and plan]
    D --> E[Certbot: issue or renew certificate]
    E --> F[Nginx: validate and reload HTTPS routing]
    F --> G[Database: mark HTTPS ready]
    G --> H[Link form and QR codes use branded hostname]
```

## 1. Deploy the implementation

Deploy the new release through the existing GitHub workflow. Deployment applies
the database migration and installs the `pburls-domains.timer` on EC2. The timer
uses the running backend image to verify DNS, then Nginx and Certbot to configure
HTTPS. No extra permanent container or new AWS secret is needed.

Previously simulated verification is not accepted. Existing entries must pass
the real TXT check before becoming active.

## 2. Register your hostname

Open **Settings → Custom domains**, enter `go.rahulstore.com`, and select
**Add hostname**. Enter only the hostname, without `https://` or a path.
Use a separate hostname from your existing website so its DNS remains usable.

## 3. Add DNS records

Edit records where the domain's authoritative nameservers are managed:
GoDaddy DNS for GoDaddy nameservers, or Cloudflare DNS for Cloudflare nameservers.
For the example `go.rahulstore.com`, inside the `rahulstore.com` DNS zone:

| Type | Name | Value |
| --- | --- | --- |
| CNAME | `go` | Your deployed platform hostname, currently `pburls.online` |
| TXT | `_pburls-challenge.go` | The exact unique token displayed in Settings |

The token above is generated for each registration; do not invent or reuse it.
Providers that require full names should receive the full TXT name shown in the UI.
For an apex such as `rahulstore.com`, use an A record at `@` pointing to the same
public IPv4 as the platform instead of an ordinary apex CNAME. Remove conflicting
addresses. Do not add AAAA unless the gateway actually serves that IPv6 address.
With Cloudflare, use **DNS only** for the custom hostname during this setup.

Keep the TXT proof after verification. Public HTTP port 80 must reach EC2 for
Let's Encrypt challenges, and port 443 must be reachable for HTTPS. Restrictive
CAA records must permit Let's Encrypt. None of these records belong in an `.env` file.

## 4. Verify and wait for HTTPS

Select **Verify DNS ownership**. A real public DNS lookup must find the exact TXT
token. DNS propagation can delay this. The states mean:

| State | Meaning |
| --- | --- |
| DNS verification required | Ownership has not passed the TXT check |
| Ownership verified · HTTPS pending | TXT passed; routing and certificate setup still need to complete |
| Active · HTTPS ready | Nginx accepted the HTTPS configuration and the hostname can be selected |

The EC2 timer runs every five minutes. Certificate failures have a one-hour retry
delay, with at most five new certificate attempts in a cycle. A failed renewal
keeps an existing unexpired certificate in service during that retry delay. Refresh the status
after fixing DNS. Ownership, routing and account access are rechecked periodically;
removing proof or changing routing disables the hostname on reconciliation.

## 5. Create and use branded links

Select the active hostname in the link creation form. Link responses and generated
QR codes use that HTTPS hostname. Short codes remain globally unique across the
platform. A custom host only redirects links assigned to that host; another
account's code cannot be served there. Its home page redirects to the platform,
and dashboard/API routes are not exposed on customer hosts.

Before deleting a hostname, edit its links to use the default domain. The app
blocks deletion while links remain assigned. Removal is reflected in Nginx on
the next timer cycle. Existing certificates remain on the persistent data volume;
they are not renewed once their domain is removed.

## Local development and production checks

Local development supports the settings UI, DNS proof checks and automated tests.
Public DNS must point to production, never localhost. Automatic public HTTPS
requires the production EC2 timer and reachable ports; a local registration alone
does not issue a certificate.

On EC2 through Systems Manager, inspect the automation with:

```bash
sudo systemctl status pburls-domains.timer
sudo journalctl -u pburls-domains.service -n 100 --no-pager
sudo systemctl start pburls-domains.service
```

Use the last command after correcting DNS if you want a reconciliation before
the next timer. It still respects certificate retry delays and the deployment lock.
The service checks `nginx -t` before reloading and restores the previous managed
configuration if validation or reload fails.

Run repository checks from the project root:

```bash
npm --prefix backend run test:workspace
npm --prefix frontend run lint
npm --prefix frontend run build
python3 -m unittest discover -s infrastructure/tests -p 'test_*.py'
```

The browser fixture test is `node frontend/test/domains.browser.mjs`; it uses the
same optional Playwright module/Chrome overrides as `location.browser.mjs` and
does not contact customer DNS or request real certificates.
