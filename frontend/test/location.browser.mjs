import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

// Fixture-only browser verification. No production account or recorded clicks.
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || '../../.artifacts/observability/location-qa/node_modules/playwright');
const vite = await createServer({ configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)), server: { host: '127.0.0.1', port: 0, strictPort: false } });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : { channel: 'chrome' }) });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
await context.addInitScript(() => localStorage.setItem('pburls_access_token', 'location-test-fixture'));
await context.route('**/socket.io/**', route => route.abort());
await context.route('https://*.basemaps.cartocdn.com/**', route => route.abort());
let mode = 'normal';
let trackingEnabled = false;
const page = await context.newPage(); page.setDefaultTimeout(15000);
const errors = [], checks = [];
page.on('pageerror', error => errors.push(error.message));
const now = new Date().toISOString();
const period = { start: new Date(Date.now() - 604800000).toISOString(), end: now };
const place = { country: 'US', state: 'IL', city: 'Springfield', clicks: 26, uniqueVisitors: 3, lastClick: now };
await context.route('**/api/**', async route => {
  const url = new URL(route.request().url()), path = url.pathname;
  let data;
  if (path.endsWith('/auth/profile')) data = { id: 'qa-owner', name: 'Location QA', role: 'USER', email: 'qa@example.invalid' };
  else if (path.includes('/urls/id/')) data = { id: '42', shortUrl: `${base}/r/QAshort`, longUrl: 'https://example.com/test', shortCode: 'QAshort' };
  else if (path.endsWith('/overview')) data = { totalClicks: 60, uniqueClicks: 40, botClicks: 5, qrScans: 12, repeatVisitors: 8, liveClicks: 2, recentClicks: [], period, growth: { total: -25, unique: 10 } };
  else if (path.endsWith('/timeseries')) data = [{ label: '10-30', clicks: 35, unique: 20 }, { label: '10-31', clicks: 25, unique: 20 }];
  else if (path.endsWith('/geo')) data = { countries: [{ country: 'IN', count: 32 }, { country: 'US', count: 27 }, { country: 'Unknown', count: 1 }], cities: [] };
  else if (path.endsWith('/devices')) data = { devices: [], browsers: [], platforms: [] };
  else if (path.endsWith('/referrers')) data = { referrers: [], sources: [] };
  else if (path.endsWith('/subscription')) data = { limits: { csv_export: true } };
  else if (path.endsWith('/engagement')) data = { enabled:trackingEnabled,scriptUrl:`${base}/api/tracking/script.js`,sessions:0,pageViews:0,averageActiveSeconds:null,pagesPerSession:null,engagementRate:null,conversionRate:null,pages:[],sections:[],goals:[],campaigns:[{source:'linkedin',medium:'social',campaign:'launch',clicks:12}] };
  else if (path.endsWith('/tracking') && route.request().method()==='PUT') { const body=route.request().postDataJSON(); assert.equal(body.ownsDestination,true); trackingEnabled=body.enabled; data={enabled:trackingEnabled}; }
  else if (path.endsWith('/locations/detail')) data = { rows: [{ id: '99', clickedAt: now, country: 'US', state: 'IL', city: 'Springfield', timezone: 'America/Chicago', device: 'desktop', browser: 'Chrome', os: 'Windows', referrer: 'Direct', isBot: false, isQrScan: true }], page: 1, pageSize: 25, totalRows: 1, totalClicks: 1, uniqueVisitors: 1, qrScans: 1, botClicks: 0 };
  else if (path.endsWith('/locations')) {
    if (mode === 'error') return route.fulfill({ status: 503, json: { message: 'Location service temporarily unavailable' } });
    const pageNumber = Number(url.searchParams.get('page') || 1);
    const filtered = url.searchParams.get('country') === 'IN' || url.searchParams.get('search') === 'India';
    data = {
      page: pageNumber, pageSize: 25, totalRows: filtered ? 1 : 34,
      totalClicks: filtered ? 32 : 60, countryLocatedClicks: filtered ? 32 : 59, locatedClicks: filtered ? 32 : 59,
      countries: filtered ? [{ country: 'IN', clicks: 32 }] : [{ country: 'US', clicks: 27 }, { country: 'IN', clicks: 32 }, { country: 'Unknown', clicks: 1 }],
      rows: filtered ? [{ ...place, country: 'IN', state: 'MH', city: 'Pune', clicks: 32 }] : pageNumber === 1 ? [place] : [{ ...place, country: 'IN', state: 'MH', city: 'Pune', clicks: 2 }],
    };
  } else return route.fulfill({ status: 404, json: { message: 'Unknown fixture API' } });
  return route.fulfill({ status: 200, json: { success: true, data } });
});
const output = new URL('../../.artifacts/observability/location-qa/', import.meta.url);
await fs.mkdir(output, { recursive: true });
const shot = name => page.screenshot({ path: fileURLToPath(new URL(`${name}.png`, output)), fullPage: true });
try {
  await page.goto(`${base}/analytics/42`);
  await page.getByRole('heading', { name: 'Link performance', exact: true }).waitFor();
  await page.getByText('Likely human clicks', { exact: true }).waitFor();
  assert.equal(await page.locator('.an-stat').count(), 8);
  assert.equal(await page.getByRole('navigation', { name: 'Analytics reports' }).count(), 0);
  await page.getByText('QR click share', { exact: true }).waitFor();
  await page.getByText('20.0%', { exact: true }).first().waitFor();
  assert.equal(await page.locator('.an-stat-trend.is-negative').innerText(), '-25%');
  assert.equal(await page.locator('.an-stat svg').count(), 0);
  checks.push('Original single-page layout retained with four new cards and signed growth');
  await page.getByRole('heading',{name:'Campaigns and destination engagement'}).waitFor();
  await page.getByText('Set up destination measurement',{exact:true}).click();
  assert.equal(await page.getByRole('button',{name:'Enable destination tracking'}).isEnabled(),false);
  await page.getByRole('checkbox',{name:'I control the destination website and can install its analytics integration.'}).check();
  await page.getByRole('button',{name:'Enable destination tracking'}).click();
  await page.getByRole('button',{name:'Disable destination tracking'}).waitFor();
  assert.match(await page.locator('.an-tracking-code').innerText(),/data-consent="granted"/);
  await page.locator('.an-engagement').screenshot({path:fileURLToPath(new URL('engagement-desktop.png',output))});
  checks.push('Campaign attribution and opt-in destination setup render on the same page with explicit ownership confirmation');
  await page.screenshot({ path: fileURLToPath(new URL('overview-desktop.png', output)), fullPage: false });
  const india = page.getByRole('button', { name: 'India: 32 clicks', exact: true });
  await india.scrollIntoViewIfNeeded(); await india.hover();
  await page.locator('.loc-map-tooltip').getByText('32 clicks', { exact: true }).waitFor();
  assert.match(await page.locator('.loc-map-tooltip').innerText(), /53.3% of matching clicks/);
  await shot('map-desktop'); checks.push('Map includes country totals absent from current city page, with correct denominator');
  await page.locator('.ws-location-explorer').screenshot({ path: fileURLToPath(new URL('map-panel.png', output)) });
  await india.focus(); await page.keyboard.press('Enter');
  await page.getByRole('tab', { name: 'Location Table' }).waitFor();
  await page.getByRole('button', { name: 'Pune', exact: false }).first().waitFor();
  checks.push('Country map supports keyboard selection and opens filtered table');
  await page.getByRole('button', { name: 'All locations', exact: true }).click();
  await page.getByRole('button', { name: 'Next location page', exact: true }).click();
  await page.getByRole('tab', { name: 'World Map', exact: true }).click();
  await page.getByRole('button', { name: 'India: 32 clicks', exact: true }).waitFor();
  checks.push('Changing city pages does not change country map totals');
  await page.getByLabel('Search country, state or city', { exact: true }).fill('India');
  await page.getByRole('button', { name: 'India: 32 clicks', exact: true }).waitFor();
  await page.getByRole('button', { name: 'All locations', exact: true }).click();
  assert.equal(await page.getByLabel('Search country, state or city').inputValue(), '');
  await page.getByRole('tab', { name: 'Location Table', exact: true }).click();
  await page.getByRole('button', { name: 'Springfield', exact: false }).first().click();
  await page.getByRole('dialog').waitFor();
  await page.getByRole('dialog').getByText('Chrome · Windows', { exact: true }).waitFor();
  await page.keyboard.press('Escape'); assert.equal(await page.getByRole('dialog').count(), 0);
  checks.push('Search reset and exact city drill-down with dialog dismissal');
  await page.getByRole('tab', { name: 'World Map', exact: true }).click();
  mode = 'error'; await page.getByRole('button', { name: 'Refresh location analytics', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: 'Location service temporarily unavailable' }).waitFor();
  assert.equal(await page.locator('.loc-map-outer').count(), 0);
  mode = 'normal'; await page.getByRole('button', { name: 'Retry locations', exact: true }).click();
  await page.getByRole('button', { name: 'India: 32 clicks', exact: true }).waitFor();
  checks.push('Map API failure is visible rather than rendered as zero, and retry recovers');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await shot('map-mobile'); checks.push('Mobile page has no horizontal overflow');
  assert.deepEqual(errors, []);
  await fs.writeFile(new URL('results.json', output), JSON.stringify({ fixtureData: true, checks, errors }, null, 2));
  console.log(JSON.stringify({ passed: checks.length, checks }, null, 2));
} catch (error) { await shot('failure').catch(() => {}); console.error({ url: page.url(), checks, errors }); throw error; }
finally { await context.close(); await browser.close(); await vite.close(); }
