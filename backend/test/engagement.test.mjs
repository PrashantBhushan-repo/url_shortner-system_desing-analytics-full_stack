import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock, test } from 'node:test';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { campaignTags, campaignDestination } from '../src/utils/campaign.js';

let client;
let pending=Promise.resolve();
const secret = 'engagement-only-disposable-test-secret';
mock.module('../src/config/config.js', { namedExports: { config: { jwt: { secret }, nodeEnv: 'test' } } });
mock.module('../src/config/db.js', { defaultExport: { query: (...args) => { const result=pending.then(()=>client.query(...args)); pending=result.catch(()=>{}); return result; } } });
const service = await import('../src/services/engagement.service.js');
const sites = await import('../src/services/trackingSite.service.js');
const { wordpressPlugin } = await import('../src/tracking/wordpressPlugin.js');

test('campaign labels are bounded, kept separate from referrer, and forwarded without losing destination parameters', () => {
  const tags = campaignTags({ utm_source: ' linkedin ', utm_medium: 'social', utm_campaign: 'launch', password: 'private', utm_other: 'ignored' });
  assert.deepEqual(tags, { utm_source: 'linkedin', utm_medium: 'social', utm_campaign: 'launch' });
  assert.deepEqual(campaignTags({ utm_source: ['a','b'], utm_medium: 'x'.repeat(121), utm_campaign: 'bad\nvalue' }), {});
  const url = new URL(campaignDestination('https://brand.com/page?product=42#details', tags));
  assert.equal(url.searchParams.get('product'), '42'); assert.equal(url.searchParams.get('utm_source'), 'linkedin'); assert.equal(url.hash, '#details');
});
test('tokens are signed, scoped, origin-bound and expiring; payloads cannot contain query strings or unbounded time', () => {
  const token = service.issueEngagementToken('42', 'https://brand.com/page');
  const claim = service.verifyEngagementToken(token, 'https://brand.com');
  assert.equal(claim.urlId, '42'); assert.equal(claim.exp-claim.iat, 1800);
  assert.throws(() => service.verifyEngagementToken(token, 'https://evil.com'));
  assert.throws(() => service.verifyEngagementToken(token+'tampered', 'https://brand.com'));
  const expired = jwt.sign({ scope: 'destination-engagement', urlId: '42' }, secret, { audience: 'https://brand.com', issuer: 'pburls-engagement', jwtid: randomUUID(), expiresIn: -1 });
  assert.throws(() => service.verifyEngagementToken(expired, 'https://brand.com'));
  assert.throws(() => service.destinationOrigin('http://public.example.com'));
  const value = { viewId: randomUUID(), sequence: 1, page: '/pricing', activeMs: 0, scrollDepth: 50, sections: ['pricing'], goals: [] };
  assert.equal(service.engagementPayload(value, claim).page, '/pricing');
  for (const invalid of [{page:'/account?email=private'}, {page:'//evil.com'}, {activeMs:1800001}, {activeMs:-1}, {scrollDepth:101}, {sections:['person@example.com']}, {sequence:0}]) assert.throws(() => service.engagementPayload({...value,...invalid},claim));
});
test('attribution survives an apex <-> www redirect but not other hosts', () => {
  assert.deepEqual(service.siteOrigins('https://brand.com'), ['https://brand.com','https://www.brand.com']);
  assert.deepEqual(service.siteOrigins('https://www.brand.com'), ['https://www.brand.com','https://brand.com']);
  assert.deepEqual(service.siteOrigins('http://localhost:5173'), ['http://localhost:5173']);
  assert.deepEqual(service.siteOrigins('http://127.0.0.1:8080'), ['http://127.0.0.1:8080']);
  const token = service.issueEngagementToken('7', 'https://brand.com/landing');
  assert.equal(service.verifyEngagementToken(token, 'https://www.brand.com').urlId, '7');
  assert.throws(() => service.verifyEngagementToken(token, 'https://shop.brand.com'));
});
test('visitor problems are bounded, merged and scrubbed of personal data', () => {
  assert.equal(service.issueLabel('Invalid user jane.doe@example.com'), 'Invalid user [email]');
  assert.equal(service.issueLabel('fetch https://api.brand.com/u?token=abc failed'), 'fetch [url] failed');
  assert.equal(service.issueLabel('order 1234567 not found'), 'order [n] not found');
  assert.equal(service.issueLabel('session eyJhbGciOiJIUzI1NiJ9abcdefghij'), 'session [id]');
  assert.equal(service.issueLabel('x'.repeat(500)).length <= 120, true);
  const claim = { iat: Math.floor(Date.now()/1000) - 60 };
  const base = { viewId: randomUUID(), sequence: 1, page: '/checkout', activeMs: 1000, scrollDepth: 10 };
  const value = service.engagementPayload({ ...base, loadMs: 2400, issues: [
    { type: 'rage_click', target: 'checkout > button#pay', count: 2 }, { type: 'rage_click', target: 'checkout > button#pay', count: 1 },
    { type: 'js_error', target: 'TypeError: x is undefined', count: 4 }, { type: 'broken_resource', target: 'img /hero.png', count: 1 }, { type: 'dead_click', target: 'a.nav', count: 1 },
  ] }, claim);
  assert.deepEqual([value.errorCount, value.rageClicks, value.deadClicks, value.loadMs, value.issues.length], [5, 3, 1, 2400, 4]);
  assert.equal(service.engagementPayload(base, claim).loadMs, null, 'older trackers without problem fields stay valid');
  for (const invalid of [{ loadMs: -1 }, { loadMs: 120001 }, { loadMs: 1.5 }, { issues: 'x' }, { issues: [{ type: 'keylog', target: 'a', count: 1 }] },
    { issues: [{ type: 'js_error', target: '', count: 1 }] }, { issues: [{ type: 'js_error', target: 'a', count: 0 }] }, { issues: Array.from({ length: 13 }, (_, i) => ({ type: 'js_error', target: `e${i}`, count: 1 })) }])
    assert.throws(() => service.engagementPayload({ ...base, ...invalid }, claim));
});
test('insights explain quick exits, slow pages and click problems, highest severity first', () => {
  const insights = service.frictionInsights([
    { page: '/pricing', views: 10, quick_exits: 7, average_load_ms: 6200, load_samples: 8, average_scroll_depth: 60, average_active_ms: 4000 },
    { page: '/docs', views: 2, quick_exits: 2, average_load_ms: 900, load_samples: 2, average_scroll_depth: 10, average_active_ms: 30000 },
    { page: '/about', views: 5, quick_exits: 0, average_load_ms: null, load_samples: 0, average_scroll_depth: 10, average_active_ms: 20000 },
  ], [{ type: 'dead_click', page: '/pricing', target: 'button#buy', sessions: 1, occurrences: 2 }, { type: 'rage_click', page: '/pricing', target: 'button#buy', sessions: 4, occurrences: 9 }]);
  assert.deepEqual(insights.map(item => `${item.kind}:${item.severity}`), ['slow_page:high', 'quick_exit:high', 'rage_click:high', 'dead_click:medium', 'low_scroll:low']);
  assert.match(insights[1].message, /70% of visits to \/pricing/);
  assert.ok(!insights.some(item => item.page === '/docs'), 'two views are too few for a rate');
});
test('one status per link; advanced analytics never claim measurement without a verified website', () => {
  const now = new Date('2026-12-20T00:00:00Z'), seen = new Date('2026-12-18T00:00:00Z'), stale = new Date('2026-12-01T00:00:00Z');
  const status = input => sites.trackingStatus({ now, ...input });
  assert.deepEqual(status({}), { status: 'basic_active', reason: null, trackingAllowed: false });
  assert.equal(status({ disabled: true, advanced: true, site: { verified: true, last_seen_at: seen } }).status, 'tracking_disabled');
  assert.deepEqual(status({ advanced: true }), { status: 'connection_required', reason: 'connect_website', trackingAllowed: false });
  assert.deepEqual(status({ advanced: true, site: { verified: false } }), { status: 'connection_required', reason: 'verify_domain', trackingAllowed: false });
  assert.deepEqual(status({ advanced: true, site: { verified: true, last_seen_at: null } }), { status: 'connection_required', reason: 'install_script', trackingAllowed: true });
  assert.equal(status({ advanced: true, site: { verified: true, last_seen_at: stale } }).reason, 'install_script');
  assert.deepEqual(status({ advanced: true, site: { verified: true, last_seen_at: seen } }), { status: 'advanced_active', reason: null, trackingAllowed: true });
  const early = { now: new Date('2026-11-20T00:00:00Z'), advanced: true };
  assert.deepEqual(sites.trackingStatus(early), { status: 'connection_required', reason: 'legacy_grace', trackingAllowed: true }, 'existing links keep working during the grace period');
});
test('websites match by registrable host and the WordPress plugin escapes its values', () => {
  assert.equal(sites.destinationSiteDomain('https://WWW.Brand.com/pricing?a=1'), 'brand.com');
  assert.equal(sites.destinationSiteDomain('https://shop.brand.com'), 'shop.brand.com');
  assert.equal(sites.destinationSiteDomain('not a url'), null);
  assert.equal(sites.siteDomainFor('www.brand.com'), 'brand.com');
  for (const bad of ['https://brand.com', 'brand.com/path', '127.0.0.1', 'localhost', 'a b.com']) assert.throws(() => sites.siteDomainFor(bad), bad);
  const php = wordpressPlugin({ scriptUrl: "https://pb.example/api/tracking/script.js", siteKey: "a'b\\c" });
  assert.match(php, /^<\?php/); assert.match(php, /data-site="%s"/); assert.ok(php.includes("esc_attr('a\\'b\\\\\\\\c')") || php.includes("a\\'b"), 'quotes in values are escaped');
  assert.ok(!/<script[^>]*>[^<]*\$_(GET|POST)/.test(php));
});
test('local PostgreSQL: cumulative beacons are idempotent, reports match page/session counts, disabled and wrong-origin events fail', async t => {
  if (!process.env.DATABASE_URL || !['localhost','127.0.0.1','::1'].includes(new URL(process.env.DATABASE_URL).hostname)) return t.skip('Explicit local DATABASE_URL required');
  client = new pg.Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis:3000 });
  await client.connect(); await client.query('BEGIN');
  try {
    const user = randomUUID(), suffix = user.slice(0,8);
    await client.query('INSERT INTO "User" (id,name,email) VALUES ($1,$2,$3)', [user,'Engagement QA',`engagement-${suffix}@example.invalid`]);
    const link = (await client.query('INSERT INTO "Url" (user_id,short_code,long_url,engagement_enabled) VALUES ($1,$2,$3,true) RETURNING id', [user,`EQ${suffix}`,'https://brand.com/landing'])).rows[0];
    // Measurements are only accepted for a website this customer has verified.
    const pendingSite = (await client.query('INSERT INTO "ConnectedSite" (user_id,domain,site_key,verification_token,verified) VALUES ($1,$2,$3,$4,false) RETURNING id', [user,'brand.com',`bb${suffix}`.padEnd(24,'0'),'y'])).rows[0];
    const unverified = service.issueEngagementToken(link.id, 'https://brand.com/landing');
    await assert.rejects(service.storeEngagement({ token: unverified, viewId: randomUUID(), sequence: 1, page: '/landing', activeMs: 0, scrollDepth: 0 }, 'https://brand.com'), error => error.statusCode === 403, 'an unverified website receives no measurements');
    assert.equal((await sites.linkTrackingState(link.id)).reason, 'verify_domain');
    const stranger = randomUUID();
    await client.query('INSERT INTO "User" (id,name,email) VALUES ($1,$2,$3)', [stranger,'Other QA',`other-${suffix}@example.invalid`]);
    await client.query('INSERT INTO "ConnectedSite" (user_id,domain,site_key,verification_token,verified) VALUES ($1,$2,$3,$4,true)', [stranger,'brand.com',`aa${suffix}`.padEnd(24,'0'),'x']);
    const matched = await sites.siteForLink(link.id, 'https://brand.com/landing');
    assert.equal(matched.user_id, user, "another customer's verified site never authorizes this link");
    assert.equal(matched.verified, false);
    const site = pendingSite;
    await client.query('UPDATE "ConnectedSite" SET verified=true WHERE id=$1', [site.id]);
    const token = service.issueEngagementToken(link.id, 'https://brand.com/landing');
    const event = { token,viewId:randomUUID(),sequence:2,page:'/landing',activeMs:1000,scrollDepth:40,sections:['hero'],goals:[] };
    await service.storeEngagement(event,'https://brand.com');
    await service.storeEngagement({...event,activeMs:2000},'https://brand.com');
    await service.storeEngagement({...event,sequence:1,activeMs:3000},'https://brand.com');
    assert.equal((await client.query('SELECT active_ms FROM "EngagementView" WHERE id=$1',[event.viewId])).rows[0].active_ms,1000);
    await service.storeEngagement({...event,sequence:3,activeMs:1200,scrollDepth:80,goals:['signup']},'https://brand.com');
    await service.storeEngagement({...event,viewId:randomUUID(),sequence:1,page:'/pricing',activeMs:500},'https://brand.com');
    await client.query('INSERT INTO "Click" (url_id,visitor_id,utm_source,utm_medium,utm_campaign) VALUES ($1,$2,$3,$4,$5)',[link.id,'qa','linkedin','social','launch']);
    const report = await service.engagementReport(String(link.id),'24h',null);
    assert.equal(report.sessions,1); assert.equal(report.pageViews,2); assert.equal(report.pagesPerSession,2); assert.equal(report.averageActiveSeconds,1.7);
    assert.equal(report.engagementRate,100); assert.equal(report.conversionRate,100); assert.equal(report.goals[0].label,'signup'); assert.equal(report.sections[0].views,2); assert.equal(report.campaigns[0].source,'linkedin');
    // Problems: a later beacon replaces the cumulative issue list; quick exits and exit pages derive from sessions.
    const checkout = { ...event, viewId: randomUUID(), sequence: 1, page: '/checkout', activeMs: 900, loadMs: 4100, issues: [{ type: 'rage_click', target: 'button#pay', count: 1 }] };
    await service.storeEngagement(checkout, 'https://www.brand.com');
    await service.storeEngagement({ ...checkout, sequence: 2, issues: [{ type: 'rage_click', target: 'button#pay', count: 1 }, { type: 'js_error', target: 'Payment failed for a@b.com', count: 2 }] }, 'https://www.brand.com');
    const bounceToken = service.issueEngagementToken(link.id, 'https://brand.com/landing');
    await service.storeEngagement({ token: bounceToken, viewId: randomUUID(), sequence: 1, page: '/landing', activeMs: 0, scrollDepth: 0 }, 'https://brand.com');
    // One transaction gives every row the same timestamp; real page views start at different times.
    await client.query("UPDATE \"EngagementView\" SET created_at=created_at+interval '1 second' WHERE url_id=$1 AND page='/checkout'",[link.id]);
    const problems = await service.engagementReport(String(link.id),'24h',null);
    assert.equal(problems.sessions, 2); assert.equal(problems.quickExitRate, 50); assert.equal(problems.problemSessionRate, 50); assert.equal(problems.averageLoadMs, 4100);
    const checkoutRow = problems.pages.find(row => row.page === '/checkout');
    assert.deepEqual([checkoutRow.exits, checkoutRow.errors, checkoutRow.rage_clicks, checkoutRow.average_load_ms], [1, 2, 1, 4100]);
    assert.deepEqual(problems.issues.map(row => `${row.type}:${row.target}:${row.occurrences}`).sort(), ['js_error:Payment failed for [email]:2', 'rage_click:button#pay:1']);
    assert.ok(problems.insights.some(item => item.kind === 'slow_page' && item.page === '/checkout'));
    const seenAt = (await client.query('SELECT last_seen_at FROM "ConnectedSite" WHERE id=$1',[site.id])).rows[0].last_seen_at;
    assert.ok(seenAt, 'accepted measurements mark the website as installed');
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM "EngagementView" WHERE url_id=$1 AND site_id=$2',[link.id,site.id])).rows[0].n, 4, 'rows record their connected website');
    assert.equal((await sites.linkTrackingState(link.id)).status, 'advanced_active');
    await client.query('INSERT INTO "Click" (url_id,visitor_id,redirect_status,redirect_ms) VALUES ($1,$2,302,12),($1,$3,302,40)',[link.id,'r1','r2']);
    const basic = await sites.basicSummary(String(link.id),'24h',null);
    assert.equal(basic.clicks, 3); assert.equal(basic.timedClicks, 2); assert.equal(basic.averageRedirectMs, 26); assert.deepEqual(basic.redirectStatuses, [{ status: 302, clicks: 2 }]);
    await client.query('UPDATE "Url" SET tracking_disabled=true WHERE id=$1',[link.id]);
    assert.equal((await sites.linkTrackingState(link.id)).status, 'tracking_disabled');
    await assert.rejects(service.storeEngagement({...event,sequence:9},'https://brand.com'),error=>error.statusCode===403);
    await client.query('UPDATE "Url" SET tracking_disabled=false WHERE id=$1',[link.id]);
    await assert.rejects(service.storeEngagement(event,'https://evil.com'),error=>error.statusCode===401);
    await client.query('UPDATE "Url" SET engagement_enabled=false WHERE id=$1',[link.id]);
    await assert.rejects(service.storeEngagement(event,'https://brand.com'),error=>error.statusCode===403);
  } finally { await client.query('ROLLBACK'); await client.end(); }
});
