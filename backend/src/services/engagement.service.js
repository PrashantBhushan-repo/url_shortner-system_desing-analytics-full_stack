import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import pool from '../config/db.js';
import { config } from '../config/config.js';
import { AppError } from '../utils/AppError.js';
import { analyticsWindow } from '../utils/analyticsWindow.js';
import { siteForLink, trackingStatus } from './trackingSite.service.js';

const secret = () => config.jwt.secret || (config.nodeEnv !== 'production' ? 'dev-secret' : undefined);
export function destinationOrigin(value) {
  const url = new URL(value);
  if (url.username || url.password || !(url.protocol === 'https:' || (config.nodeEnv !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) throw new AppError('Destination tracking requires HTTPS (localhost HTTP is allowed for development)', 400);
  return url.origin;
}
// Many sites redirect example.com <-> www.example.com. Both are the same site
// owner, so attribution must survive that hop instead of silently failing.
export function siteOrigins(origin) {
  const url = new URL(origin);
  if (url.hostname === 'localhost' || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(':')) return [url.origin];
  const twin = new URL(url.origin);
  twin.hostname = url.hostname.startsWith('www.') ? url.hostname.slice(4) : `www.${url.hostname}`;
  return twin.hostname.includes('.') ? [url.origin, twin.origin] : [url.origin];
}
export function issueEngagementToken(id, destination) {
  return jwt.sign({ scope: 'destination-engagement', urlId: String(id) }, secret(), { algorithm: 'HS256', audience: siteOrigins(destinationOrigin(destination)), issuer: 'pburls-engagement', jwtid: crypto.randomUUID(), expiresIn: '30m' });
}
export function verifyEngagementToken(token, origin) {
  try {
    const data = jwt.verify(token, secret(), { algorithms: ['HS256'], audience: origin, issuer: 'pburls-engagement' });
    if (data.scope !== 'destination-engagement' || !/^[1-9]\d*$/.test(data.urlId) || !data.jti) throw new Error('scope');
    return data;
  } catch { throw new AppError('Invalid or expired destination tracking token', 401); }
}

export const ISSUE_TYPES = ['js_error', 'broken_resource', 'rage_click', 'dead_click'];
// Error messages and element labels come from third-party pages. Scrub anything
// that can identify a person (emails, URLs with queries, long numbers, tokens).
export function issueLabel(value) {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[^\s@'"`]+@[^\s@'"`]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi, '[url]')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[id]')
    .replace(/\d{4,}/g, '[n]')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
  return clean || null;
}
function issueList(input) {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > 12) throw new AppError('Send at most 12 page issues', 400);
  const merged = new Map();
  for (const issue of input) {
    const target = issueLabel(issue?.target);
    if (!ISSUE_TYPES.includes(issue?.type) || !target || !Number.isInteger(issue.count) || issue.count < 1 || issue.count > 1000) throw new AppError('Invalid page issue', 400);
    const key = `${issue.type}\u0000${target}`, previous = merged.get(key);
    merged.set(key, { type: issue.type, target, count: Math.min(1000, (previous?.count || 0) + issue.count) });
  }
  return [...merged.values()];
}
export function engagementPayload(input, claim, now = Date.now()) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!input || !uuid.test(input.viewId || '') || !Number.isInteger(input.sequence) || input.sequence < 1 || input.sequence > 10000) throw new AppError('Invalid page-view identity or sequence', 400);
  if (typeof input.page !== 'string' || !input.page.startsWith('/') || input.page.startsWith('//') || input.page.length > 256 || /[?#\x00-\x1f]/.test(input.page)) throw new AppError('Send a page path without query strings or fragments', 400);
  const age = Math.max(0, now - claim.iat * 1000 + 5000);
  if (!Number.isInteger(input.activeMs) || input.activeMs < 0 || input.activeMs > Math.min(1800000, age) || !Number.isInteger(input.scrollDepth) || input.scrollDepth < 0 || input.scrollDepth > 100) throw new AppError('Invalid engagement measurement', 400);
  if (input.loadMs != null && (!Number.isInteger(input.loadMs) || input.loadMs < 0 || input.loadMs > 120000)) throw new AppError('Invalid page load time', 400);
  const labels = (values, maximum) => {
    if (!Array.isArray(values) || values.length > maximum || values.some(value => typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value))) throw new AppError('Use bounded, non-personal section and goal labels', 400);
    return [...new Set(values)];
  };
  const sections = labels(input.sections || [], 20), sectionTimes = input.sectionTimes || {};
  if (typeof sectionTimes !== 'object' || Array.isArray(sectionTimes) || Object.keys(sectionTimes).length > 20 || Object.entries(sectionTimes).some(([label, value]) => !sections.includes(label) || !Number.isInteger(value) || value < 0 || value > input.activeMs)) throw new AppError('Invalid section active time', 400);
  const issues = issueList(input.issues), total = (...types) => issues.filter(issue => types.includes(issue.type)).reduce((sum, issue) => sum + issue.count, 0);
  return { ...input, sections, sectionTimes, goals: labels(input.goals || [], 10), loadMs: input.loadMs ?? null, issues,
    errorCount: total('js_error', 'broken_resource'), rageClicks: total('rage_click'), deadClicks: total('dead_click') };
}
export async function storeEngagement(body, origin) {
  const claim = verifyEngagementToken(body?.token, origin), value = engagementPayload(body, claim);
  const link = (await pool.query('SELECT long_url, engagement_enabled, tracking_disabled, is_active, expires_at FROM "Url" WHERE id=$1', [claim.urlId])).rows[0];
  if (!link?.engagement_enabled || link.is_active === false || (link.expires_at && new Date(link.expires_at) <= new Date()) || !siteOrigins(destinationOrigin(link.long_url)).includes(origin)) throw new AppError('Destination tracking is disabled or no longer applicable', 403);
  // Only a website the link owner has proven they control may receive measurements.
  const site = await siteForLink(claim.urlId, link.long_url);
  if (link.tracking_disabled || !trackingStatus({ advanced: true, site }).trackingAllowed) throw new AppError('This website is not connected to the link owner’s account', 403);
  const count = Number((await pool.query('SELECT COUNT(*) FROM "EngagementView" WHERE session_id=$1', [claim.jti])).rows[0].count);
  if (count >= 100 && !(await pool.query('SELECT id FROM "EngagementView" WHERE id=$1 AND session_id=$2', [value.viewId, claim.jti])).rowCount) throw new AppError('Tracking session page limit reached', 429);
  await pool.query(`INSERT INTO "EngagementView" (id,url_id,session_id,origin,page,sequence,active_ms,scroll_depth,sections,goals,section_times,load_ms,error_count,rage_clicks,dead_clicks,issues,site_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12,$13,$14,$15,$16::jsonb,$17)
    ON CONFLICT (id) DO UPDATE SET sequence=EXCLUDED.sequence,
      active_ms=GREATEST("EngagementView".active_ms,EXCLUDED.active_ms), scroll_depth=GREATEST("EngagementView".scroll_depth,EXCLUDED.scroll_depth),
      sections=EXCLUDED.sections, goals=EXCLUDED.goals, section_times=EXCLUDED.section_times,
      load_ms=COALESCE(EXCLUDED.load_ms,"EngagementView".load_ms), error_count=GREATEST("EngagementView".error_count,EXCLUDED.error_count),
      rage_clicks=GREATEST("EngagementView".rage_clicks,EXCLUDED.rage_clicks), dead_clicks=GREATEST("EngagementView".dead_clicks,EXCLUDED.dead_clicks),
      issues=EXCLUDED.issues, updated_at=CURRENT_TIMESTAMP
    WHERE "EngagementView".session_id=EXCLUDED.session_id AND "EngagementView".url_id=EXCLUDED.url_id
      AND "EngagementView".page=EXCLUDED.page AND "EngagementView".origin=EXCLUDED.origin AND "EngagementView".sequence<EXCLUDED.sequence`,
  [value.viewId,claim.urlId,claim.jti,origin,value.page,value.sequence,value.activeMs,value.scrollDepth,JSON.stringify(value.sections),JSON.stringify(value.goals),JSON.stringify(value.sectionTimes),value.loadMs,value.errorCount,value.rageClicks,value.deadClicks,JSON.stringify(value.issues),site?.id ?? null]);
  if (site?.verified) await pool.query('UPDATE "ConnectedSite" SET last_seen_at=CURRENT_TIMESTAMP WHERE id=$1', [site.id]);
}

// Plain-language findings for the link owner. Rates need a small sample so one
// visitor cannot produce an alarming percentage.
const MIN_PAGE_VIEWS = 3;
export function frictionInsights(pages, issues) {
  const insights = [], seconds = ms => (ms / 1000).toFixed(1);
  for (const row of pages) {
    if (row.views >= MIN_PAGE_VIEWS && row.quick_exits / row.views >= 0.4) {
      const rate = Math.round(row.quick_exits / row.views * 100);
      insights.push({ kind: 'quick_exit', severity: rate >= 60 ? 'high' : 'medium', page: row.page, sessions: row.quick_exits,
        message: `${rate}% of visits to ${row.page} left within 10 seconds without opening another page.`, hint: 'Check that the page matches what the shared link promised and that the main content is visible without scrolling.' });
    }
    if (row.average_load_ms != null && row.load_samples >= 1 && row.average_load_ms >= 3000) {
      insights.push({ kind: 'slow_page', severity: row.average_load_ms >= 5000 ? 'high' : 'medium', page: row.page, sessions: row.load_samples,
        message: `${row.page} takes ${seconds(row.average_load_ms)}s on average to show its main content.`, hint: 'Compress large images, defer non-essential scripts, and check hosting latency.' });
    }
    if (row.views >= MIN_PAGE_VIEWS && row.average_scroll_depth < 25 && row.average_active_ms >= 15000) {
      insights.push({ kind: 'low_scroll', severity: 'low', page: row.page, sessions: row.views,
        message: `Visitors stay on ${row.page} for ${seconds(row.average_active_ms)}s but rarely scroll past the first quarter.`, hint: 'Important content lower on the page may be missed; consider moving it up.' });
    }
  }
  const text = {
    rage_click: issue => [`Visitors clicked "${issue.target}" on ${issue.page} repeatedly in frustration.`, 'It may look clickable but respond slowly or not at all.'],
    dead_click: issue => [`Clicks on "${issue.target}" on ${issue.page} did nothing visible.`, 'Check that the button or link works and gives feedback.'],
    js_error: issue => [`A JavaScript error occurred on ${issue.page}: ${issue.target}`, 'Errors can break buttons, forms and checkout flows.'],
    broken_resource: issue => [`"${issue.target}" failed to load on ${issue.page}.`, 'A missing image, script or stylesheet can break the page layout or features.'],
  };
  for (const issue of issues) {
    const [message, hint] = text[issue.type](issue);
    insights.push({ kind: issue.type, severity: issue.sessions >= 3 || issue.type === 'js_error' ? 'high' : 'medium', page: issue.page, sessions: issue.sessions, message, hint });
  }
  const rank = { high: 0, medium: 1, low: 2 };
  return insights.sort((a, b) => rank[a.severity] - rank[b.severity] || b.sessions - a.sessions).slice(0, 10);
}

export async function engagementReport(urlId, range, cutoff) {
  const { start, end } = analyticsWindow(range, cutoff);
  const args = [urlId, start, end];
  const [summary, pages, sections, goals, campaigns, issues] = await Promise.all([
    pool.query(`WITH sessions AS (SELECT session_id,COUNT(*) AS views,SUM(active_ms) AS active,BOOL_OR(jsonb_array_length(goals)>0) AS converted,
        BOOL_OR(jsonb_array_length(issues)>0) AS troubled FROM "EngagementView" WHERE url_id=$1 AND created_at BETWEEN $2 AND $3 GROUP BY session_id)
      SELECT COUNT(*)::int AS sessions,COALESCE(SUM(views),0)::int AS page_views,COALESCE(SUM(active),0)::bigint AS active_ms,
        COUNT(*) FILTER (WHERE active>=10000 OR views>=2 OR converted)::int AS engaged_sessions,
        COUNT(*) FILTER (WHERE converted)::int AS converted_sessions,
        COUNT(*) FILTER (WHERE views=1 AND active<10000 AND NOT converted)::int AS quick_exit_sessions,
        COUNT(*) FILTER (WHERE troubled)::int AS troubled_sessions,
        (SELECT ROUND(AVG(load_ms))::int FROM "EngagementView" WHERE url_id=$1 AND created_at BETWEEN $2 AND $3 AND load_ms IS NOT NULL) AS average_load_ms
      FROM sessions`, args),
    pool.query(`WITH v AS (SELECT *,ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY created_at DESC,id) AS from_end,COUNT(*) OVER (PARTITION BY session_id) AS session_views
        FROM "EngagementView" WHERE url_id=$1 AND created_at BETWEEN $2 AND $3)
      SELECT page,COUNT(*)::int AS views,ROUND(AVG(active_ms))::int AS average_active_ms,ROUND(AVG(scroll_depth))::int AS average_scroll_depth,
        COUNT(*) FILTER (WHERE from_end=1)::int AS exits,
        COUNT(*) FILTER (WHERE session_views=1 AND active_ms<10000 AND jsonb_array_length(goals)=0)::int AS quick_exits,
        ROUND(AVG(load_ms))::int AS average_load_ms,COUNT(load_ms)::int AS load_samples,
        SUM(error_count)::int AS errors,SUM(rage_clicks)::int AS rage_clicks,SUM(dead_clicks)::int AS dead_clicks
      FROM v GROUP BY page ORDER BY views DESC LIMIT 30`, args),
    pool.query('SELECT label,COUNT(*)::int AS views,ROUND(AVG(COALESCE((section_times ->> label)::int,0)))::int AS average_active_ms FROM "EngagementView",jsonb_array_elements_text(sections) AS label WHERE url_id=$1 AND created_at BETWEEN $2 AND $3 GROUP BY label ORDER BY views DESC LIMIT 20', args),
    pool.query('SELECT label,COUNT(*)::int AS page_views FROM "EngagementView",jsonb_array_elements_text(goals) AS label WHERE url_id=$1 AND created_at BETWEEN $2 AND $3 GROUP BY label ORDER BY page_views DESC LIMIT 20', args),
    pool.query('SELECT utm_source AS source,utm_medium AS medium,utm_campaign AS campaign,COUNT(*)::int AS clicks FROM "Click" WHERE url_id=$1 AND clicked_at BETWEEN $2 AND $3 AND (utm_source IS NOT NULL OR utm_medium IS NOT NULL OR utm_campaign IS NOT NULL) GROUP BY utm_source,utm_medium,utm_campaign ORDER BY clicks DESC LIMIT 30', args),
    pool.query(`SELECT issue->>'type' AS type,page,issue->>'target' AS target,SUM((issue->>'count')::int)::int AS occurrences,COUNT(DISTINCT session_id)::int AS sessions
      FROM "EngagementView",jsonb_array_elements(issues) AS issue WHERE url_id=$1 AND created_at BETWEEN $2 AND $3
      GROUP BY 1,2,3 ORDER BY sessions DESC,occurrences DESC LIMIT 25`, args),
  ]);
  const row=summary.rows[0], sessions=Number(row.sessions), views=Number(row.page_views), active=Number(row.active_ms);
  const rate = count => sessions ? Number(count) / sessions * 100 : null;
  return { sessions, pageViews: views, averageActiveSeconds: sessions ? active / sessions / 1000 : null, pagesPerSession: sessions ? views / sessions : null,
    engagementRate: rate(row.engaged_sessions), conversionRate: rate(row.converted_sessions),
    quickExitRate: rate(row.quick_exit_sessions), problemSessionRate: rate(row.troubled_sessions), averageLoadMs: row.average_load_ms,
    pages: pages.rows, sections: sections.rows, goals: goals.rows, campaigns: campaigns.rows, issues: issues.rows,
    insights: frictionInsights(pages.rows, issues.rows) };
}
