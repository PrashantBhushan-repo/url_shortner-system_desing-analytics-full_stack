# Weekly production location database updates

## One-time setup

1. In your MaxMind account, note the **Account ID** and generate a license key
   with permission to download GeoLite2 databases. Accept any required GeoLite2
   terms. Do not send the license key in chat or commit it.
2. Open **AWS Systems Manager → Parameter Store** in **Asia Pacific (Sydney),
   `ap-southeast-2`**, in the account running your PBUrls EC2 instance.
3. Create the parameter below (or edit it if it already exists):

   | Field | Value |
   | --- | --- |
   | Name | `/pburls/production/maxmind-credentials` |
   | Tier | Standard |
   | Type | SecureString |
   | KMS key | `alias/aws/ssm` |

   Paste JSON into **Value**, replacing both placeholders:

   ```json
   {"accountId":"YOUR_MAXMIND_ACCOUNT_ID","licenseKey":"YOUR_MAXMIND_LICENSE_KEY"}
   ```

   This is a separate parameter. Do not overwrite `runtime-env`,
   `observability-env`, or `ghcr-token`. Nothing is needed in GitHub secrets.
4. Deploy the code containing the GeoIP updater through the normal production
   pipeline. The deployment creates the directory, installs the systemd service
   and enables its weekly timer. An older deployed release cannot run this yet.
5. After successful deployment, open **EC2 → your instance → Connect → Session
   Manager**. Run the following **on EC2**, not in CloudShell:

   ```bash
   sudo systemctl start pburls-geoip-update.service
   sudo systemctl status pburls-geoip-update.service --no-pager
   sudo journalctl -u pburls-geoip-update.service -n 40 --no-pager
   sudo systemctl list-timers --all pburls-geoip-update.timer
   ```

   Successful oneshot services normally show **inactive (dead)** after finishing;
   check for `status=0/SUCCESS` and the success message in the journal.
   The timer should show its next run. A failed update does not disable the timer.

## What runs each week

```mermaid
flowchart TD
    Timer[EC2 systemd timer<br/>Monday 03:15 UTC + up to 30 minutes]
    Lock[Acquire deployment lock<br/>Wait for any deployment to finish]
    SSM[AWS Parameter Store<br/>Read MaxMind credentials using EC2 IAM role]
    Download[Download over HTTPS<br/>Temporary directory on persistent data disk]
    Validate[Temporary worker-image container<br/>Parse City database + test lookups]
    Same{Same database bytes?}
    Replace[Atomic file replacement<br/>Keep previous copy until worker is healthy]
    Restart[Recreate only worker<br/>Wait for health check]
    Restore[Restore previous database<br/>Retry worker and report failure]
    Done[Record successful installation<br/>Delete temporary files]
    Keep[Keep existing database<br/>Report failure in systemd journal]
    Timer --> Lock --> SSM --> Download --> Validate --> Same
    Download -->|Download fails| Keep
    Validate -->|Invalid file| Keep
    Same -->|Yes| Noop[No restart needed]
    Same -->|No| Replace --> Restart
    Restart -->|Healthy| Done
    Restart -->|Failed| Restore
```

The timer is persistent: if EC2 is stopped during a scheduled run, systemd can
run the missed update when the timer becomes active again. The updater is not a
permanently running container. It uses the already-deployed worker image for a
short validation task; the backend, Redis, PostgreSQL and Nginx stay running.
The worker may briefly stop processing queued clicks during recreation; jobs
already in Redis remain queued. No image rebuild or application migration runs
for subsequent database updates.

The existing CloudFormation EC2 role allows `ssm:GetParameter` under the project
parameter prefix. If you replaced that role or use a custom KMS key, check its
GetParameter/decryption permissions. The timer saves the deployment's region and
parameter prefix in `/etc/pburls/geoip-update.env`; this file contains no license.

## Verify and maintain

- Current file: `/srv/pburls-data/geoip/GeoLite2-City.mmdb` on EC2.
- Last changed-file installation: `/srv/pburls-data/geoip/last-successful-update`.
- Logs: `sudo journalctl -u pburls-geoip-update.service -n 40 --no-pager`.
- Manual update after rotating the key: `sudo systemctl start pburls-geoip-update.service`.
- Failed download: check the parameter JSON, GeoLite2 access and outbound HTTPS.
  MaxMind redirects downloads to its HTTPS storage host; allow that destination.
- Failure details are intentionally generic so credentials and signed URLs do not
  enter the logs. The service exits nonzero on failure. No email/Grafana alert for
  this timer is configured by this change.

Locations already stored in click records are unchanged. A database update only
affects newly processed clicks; it cannot geolocate localhost/private IPs or
guarantee an exact city. Local development still uses the manual
`npm run geodb:download` command followed by a worker restart.

MaxMind documents both its dedicated updater and direct-download automation:
[Updating GeoIP and GeoLite databases](https://dev.maxmind.com/geoip/updating-databases/).
This integration uses direct downloads so the EC2 host needs no additional
installed updater binary or permanently running container.
