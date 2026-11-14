import crypto from 'node:crypto';
import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { analyticsWindow } from '../utils/analyticsWindow.js';
import { domainName, verifyDnsOwnership } from './customDomain.service.js';

export const INSTALL_METHODS = ['snippet', 'wordpress', 'gtm'];
export const MAX_SITES = 25;
// Links that enabled destination tracking before websites had to be connected keep
// working until this date, then need a verified site like every other link.
export const LEGACY_GRACE_UNTIL = new Date('2026-12-14T00:00:00Z');
const SEEN_WINDOW_MS = 7 * 86400000;

// example.com and www.example.com are one site. Other subdomains are separate sites.
export function siteDomainFor(value) {
  const host = domainName(String(value ?? '').trim().replace(/^www\./i, ''));
  return host;
}
export function destinationSiteDomain(longUrl) {
  try { return new URL(longUrl).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, ''); } catch { return null; }
}
export const proofHost = domain => domain;

/** Pure: the single status a link shows. Never claims destination measurement without a verified site. */
export function trackingStatus({ disabled = false, advanced = false, site = null, now = new Date() } = {}) {
  if (disabled) return { status: 'tracking_disabled', reason: null, trackingAllowed: false };
  if (!advanced) return { status: 'basic_active', reason: null, trackingAllowed: false };
  if (!site) {
    const legacy = now < LEGACY_GRACE_UNTIL;
    return { status: 'connection_required', reason: legacy ? 'legacy_grace' : 'connect_website', trackingAllowed: legacy };
  }
  if (!site.verified) return { status: 'connection_required', reason: 'verify_domain', trackingAllowed: false };
  const seen = site.last_seen_at && now.getTime() - new Date(site.last_seen_at).getTime() <= SEEN_WINDOW_MS;
  return seen ? { status: 'advanced_active', reason: null, trackingAllowed: true } : { status: 'connection_required', reason: 'install_script', trackingAllowed: true };
}

export function siteResponse(site, scriptBase) {
  const domain = site.domain;
  return {
    id: String(site.id), domain, verified: site.verified === true, installMethod: site.install_method,
    lastSeenAt: site.last_seen_at ? new Date(site.last_seen_at).toISOString() : null,
    installed: Boolean(site.last_seen_at && Date.now() - new Date(site.last_seen_at).getTime() <= SEEN_WINDOW_MS),
    dns: { txtName: `_pburls-challenge.${proofHost(domain)}`, txtValue: site.verification_token },
    scriptUrl: `${scriptBase}/api/tracking/script.js`, siteKey: site.site_key,
  };
}

export async function createSite(userId, input, method = 'snippet') {
  const domain = siteDomainFor(input);
  if (!INSTALL_METHODS.includes(method)) throw new AppError('Unsupported install method', 400);
  const count = Number((await pool.query('SELECT COUNT(*) FROM "ConnectedSite" WHERE user_id=$1', [userId])).rows[0].count);
  if (count >= MAX_SITES) throw new AppError(`An account can connect up to ${MAX_SITES} websites`, 409);
  const token = `pburls-site-verification=${crypto.randomBytes(16).toString('hex')}`, key = crypto.randomBytes(12).toString('hex');
  const created = await pool.query(`INSERT INTO "ConnectedSite" (user_id,domain,site_key,verification_token,install_method) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (user_id,domain) DO NOTHING RETURNING *`, [userId, domain, key, token, method]);
  if (created.rows[0]) return created.rows[0];
  return (await pool.query('SELECT * FROM "ConnectedSite" WHERE user_id=$1 AND domain=$2', [userId, domain])).rows[0];
}
export async function ownedSite(userId, id) {
  if (!/^[1-9]\d{0,17}$/.test(String(id))) throw new AppError('Website not found', 404);
  const site = (await pool.query('SELECT * FROM "ConnectedSite" WHERE id=$1 AND user_id=$2', [id, userId])).rows[0];
  if (!site) throw new AppError('Website not found', 404);
  return site;
}
export async function listSites(userId) {
  return (await pool.query('SELECT * FROM "ConnectedSite" WHERE user_id=$1 ORDER BY created_at DESC', [userId])).rows;
}
export async function verifySite(userId, id, dns) {
  const site = await ownedSite(userId, id);
  if (!site.verified) {
    await verifyDnsOwnership(proofHost(site.domain), site.verification_token, dns);
    await pool.query('UPDATE "ConnectedSite" SET verified=true, verified_at=CURRENT_TIMESTAMP WHERE id=$1', [site.id]);
  }
  return ownedSite(userId, id);
}
export async function setInstallMethod(userId, id, method) {
  if (!INSTALL_METHODS.includes(method)) throw new AppError('Unsupported install method', 400);
  await ownedSite(userId, id);
  await pool.query('UPDATE "ConnectedSite" SET install_method=$1 WHERE id=$2', [method, id]);
  return ownedSite(userId, id);
}
export async function deleteSite(userId, id) {
  await ownedSite(userId, id);
  await pool.query('DELETE FROM "ConnectedSite" WHERE id=$1', [id]);
}

/** The customer's own connected site matching this link's destination, or null. Never another customer's. */
export async function siteForLink(urlId, longUrl) {
  const domain = destinationSiteDomain(longUrl);
  if (!domain) return null;
  return (await pool.query(`SELECT s.* FROM "Url" u JOIN "ConnectedSite" s ON s.user_id=u.user_id AND s.domain=$2 WHERE u.id=$1`, [urlId, domain])).rows[0] || null;
}
// Heartbeat from the tracker. Only cosmetic status: real measurements still need a signed link token.
export async function markSiteSeen(siteKey, origin) {
  if (typeof siteKey !== 'string' || !/^[a-f0-9]{24}$/.test(siteKey)) throw new AppError('Invalid site key', 400);
  const domain = destinationSiteDomain(origin);
  const result = await pool.query(`UPDATE "ConnectedSite" SET last_seen_at=CURRENT_TIMESTAMP WHERE site_key=$1 AND verified=true AND domain=$2 RETURNING id`, [siteKey, domain]);
  return result.rowCount > 0;
}

export async function linkTrackingState(urlId, now = new Date()) {
  const link = (await pool.query('SELECT long_url, engagement_enabled, tracking_disabled FROM "Url" WHERE id=$1', [urlId])).rows[0];
  if (!link) throw new AppError('URL not found', 404);
  const site = await siteForLink(urlId, link.long_url);
  return { link, site, domain: destinationSiteDomain(link.long_url), ...trackingStatus({ disabled: link.tracking_disabled === true, advanced: link.engagement_enabled === true, site, now }) };
}

/** Basic analytics straight from the redirect server; works for any destination. */
export async function basicSummary(urlId, range, cutoff) {
  const { start, end } = analyticsWindow(range, cutoff), args = [urlId, start, end];
  const [totals, statuses, top] = await Promise.all([
    pool.query(`SELECT COUNT(*)::int AS clicks, COUNT(*) FILTER (WHERE NOT is_bot)::int AS human_clicks, MAX(clicked_at) AS last_click,
        ROUND(AVG(redirect_ms))::int AS average_redirect_ms,
        (PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY redirect_ms))::int AS p95_redirect_ms, COUNT(redirect_ms)::int AS timed_clicks
      FROM "Click" WHERE url_id=$1 AND clicked_at BETWEEN $2 AND $3`, args),
    pool.query(`SELECT redirect_status AS status, COUNT(*)::int AS clicks FROM "Click" WHERE url_id=$1 AND clicked_at BETWEEN $2 AND $3 AND redirect_status IS NOT NULL GROUP BY 1 ORDER BY clicks DESC`, args),
    pool.query(`SELECT referer_host AS referrer, COUNT(*)::int AS clicks FROM "Click" WHERE url_id=$1 AND clicked_at BETWEEN $2 AND $3 GROUP BY 1 ORDER BY clicks DESC LIMIT 5`, args),
  ]);
  const row = totals.rows[0];
  return { clicks: row.clicks, humanClicks: row.human_clicks, lastClickAt: row.last_click ? new Date(row.last_click).toISOString() : null,
    averageRedirectMs: row.average_redirect_ms, p95RedirectMs: row.timed_clicks ? row.p95_redirect_ms : null, timedClicks: row.timed_clicks,
    redirectStatuses: statuses.rows, topReferrers: top.rows };
}
