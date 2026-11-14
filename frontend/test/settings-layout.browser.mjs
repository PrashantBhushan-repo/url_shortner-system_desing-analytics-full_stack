import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
const { chromium } = createRequire(import.meta.url)('../../.artifacts/observability/location-qa/node_modules/playwright');
const vite = await createServer({ configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)), server: { host: '127.0.0.1', port: 0 } });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
const output = new URL('../../.artifacts/settings-layout/', import.meta.url);
await fs.mkdir(output, { recursive: true });
const sections = { profile: 'Profile', password: 'Password', security: 'Sessions & security', 'two-factor': 'Two-factor authentication', appearance: 'Appearance', domains: 'Custom domains', team: 'Team members', 'api-keys': 'API keys', webhooks: 'Webhooks', integrations: 'AI & MCP integration' };
const errors = [];
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  await context.addInitScript(() => localStorage.setItem('pburls_access_token', 'layout-fixture'));
  await context.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname.replace('/api', '');
    let data = [];
    if (path === '/auth/profile') data = { id: 'layout-fixture', name: 'Alexandra Workspace Owner With A Long Name', email: 'a-long-account-address@example.invalid', role: 'USER', emailVerified: true, twoFactorEnabled: false };
    if (path === '/auth/2fa/setup') data = { qrCodeDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6pAAAAABJRU5ErkJggg==', manualEntryKey: 'JBSWY3DPEHPK3PXP' };
    if (path === '/subscription') data = { limits: {} };
    if (path === '/v1/mcp/info') return route.fulfill({ json: { tools: [] } });
    return route.fulfill({ json: { success: true, data } });
  });
  const page = await context.newPage();page.setDefaultTimeout(10000);page.on('pageerror', error => errors.push(error.message));
  for (const theme of process.env.SETTINGS_SCROLL_ONLY ? [] : ['light', 'dark']) {
    await page.goto(base + '/settings/profile');
    await page.evaluate(value => localStorage.setItem('theme', value), theme);
    for (const [slug, label] of Object.entries(sections)) {
      await page.goto(base + '/settings/' + slug);await page.locator('#settings-section-title').waitFor();
      await page.waitForTimeout(120);
      assert.equal(await page.title(), label + ' | PBUrls');
      assert.equal(await page.locator('meta[name=robots]').getAttribute('content'), 'noindex, nofollow');
      assert.equal(await page.locator('main h1').count(), 1);
      assert.equal(await page.locator('#settings-section-title').textContent(), label);
      assert.equal(await page.locator('.settings-navigation-links a[aria-current=page]').textContent(), label);
      for (const width of [1440, 1024, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${slug} ${theme} ${width}px overflow`);
        if (width <= 390) {
          assert.equal(await page.locator('#settings-navigation-links').isVisible(), false);
          await page.getByRole('button', { name: new RegExp('Settings section ' + label.replace(/[&]/g, '&')) }).click();
          assert.equal(await page.locator('#settings-navigation-links').isVisible(), true);
          await page.getByRole('searchbox', { name: 'Find a setting' }).fill('not-a-real-setting');
          await page.getByText('No matching settings.', { exact: false }).waitFor();
          await page.getByRole('searchbox', { name: 'Find a setting' }).press('Escape');
          assert.equal(await page.locator('#settings-navigation-links').isVisible(), false);
        }
      }
      if (['profile', 'password', 'appearance', 'team'].includes(slug)) await page.screenshot({ path: fileURLToPath(new URL(`${slug}-${theme}-mobile.png`, output)), fullPage: true });
    }
  }
  await page.setViewportSize({ width: 390, height: 900 });await page.goto(base + '/settings/profile');
  await page.getByRole('button', { name: 'Settings section Profile' }).click();
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Password', exact: true }).click();
  await page.waitForURL('**/settings/password');assert.equal(await page.locator('#settings-navigation-links').isVisible(), false);
  await page.setViewportSize({ width: 1440, height: 620 });
  assert.equal(await page.locator('#settings-navigation-links').isVisible(), true);
  const bounded = await page.locator('.profile-sidebar').evaluate(element => ({ height: element.clientHeight, viewport: innerHeight, scroll: getComputedStyle(element).overflowY }));
  assert.ok(bounded.height < bounded.viewport - 90);assert.equal(bounded.scroll, 'auto');
  // Real wheel input must move the reading pane without moving the navigation or document.
  for (const [width, height] of [[1440, 900], [1024, 620], [768, 500]]) {
    await page.setViewportSize({ width, height });await page.goto(base + '/settings/profile');
    await page.getByRole('heading', { name: 'Personal information', exact: true }).waitFor();
    const sidebar = page.locator('.profile-sidebar'), panel = page.locator('#settings-content');
    const before = await sidebar.boundingBox();
    await panel.hover();await page.mouse.wheel(0, 550);await page.waitForTimeout(500);
    assert.ok(await panel.evaluate(element => element.scrollTop) > 100, `${width}px: wheel scrolls the reading pane`);
    assert.equal(await page.evaluate(() => window.scrollY), 0, 'Document must remain still');
    assert.equal((await sidebar.boundingBox()).y, before.y, 'Sidebar must remain still');
    const panelScroll = await panel.evaluate(element => element.scrollTop);
    await sidebar.hover();await page.mouse.wheel(0, 450);await page.waitForTimeout(180);
    assert.equal(await panel.evaluate(element => element.scrollTop), panelScroll, 'Sidebar wheel must not scroll the reading pane');
    await sidebar.evaluate(element => { element.scrollTop = element.scrollHeight; });
    const sidebarScroll = await sidebar.evaluate(element => element.scrollTop);
    await sidebar.evaluate(element => { window.fixtureSidebar = element; });
    await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'AI & MCP integration', exact: true }).click();
    await page.waitForURL('**/settings/integrations');await page.locator('.dev-code').waitFor();
    assert.equal(await panel.evaluate(element => element.scrollTop), 0, 'New section starts at the top');
    assert.equal(await sidebar.evaluate(element => element === window.fixtureSidebar), true, 'The navigation frame stays mounted');
    assert.ok(Math.abs((await sidebar.evaluate(element => element.scrollTop)) - sidebarScroll) < 2, `Section switch preserves navigation scroll: ${sidebarScroll} -> ${await sidebar.evaluate(element => element.scrollTop)}`);
    assert.equal((await sidebar.boundingBox()).y, before.y, 'Section switch preserves navigation position');
    await panel.hover();await page.mouse.wheel(0, 10000);await page.waitForTimeout(180);
    const end = await panel.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop);
    assert.ok(end < 3, 'The end of the content remains reachable');
    assert.equal(await page.evaluate(() => window.scrollY), 0);
  }
  await page.setViewportSize({ width: 1440, height: 620 });
  await page.screenshot({ path: fileURLToPath(new URL('settings-independent-scroll.png', output)), fullPage: true });
  await page.getByRole('link', { name: 'Skip to settings', exact: true }).focus();await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'settings-content');
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Back to workspace' }).click();await page.waitForURL('**/dashboard');
  await page.locator('meta[name=robots]').waitFor({ state: 'detached' });
  assert.equal(await page.locator('meta[name=robots]').count(), 0);
  assert.match(await page.locator('meta[name=description]').getAttribute('content'), /Create branded short links/);
  assert.deepEqual(errors, []);
  console.log(process.env.SETTINGS_SCROLL_ONLY ? 'PASS: independent wheel scrolling, mounted navigation, section changes, mobile navigation and metadata cleanup.' : 'PASS: all 10 settings sections, 5 widths, both themes, metadata cleanup, mobile navigation, skip link and independent wheel scrolling/section changes at 3 desktop sizes.');
} finally { await browser?.close();await vite.close(); }
