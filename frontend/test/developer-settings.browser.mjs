import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
const require = createRequire(import.meta.url);
const { chromium } = require('../../.artifacts/observability/location-qa/node_modules/playwright');
const vite = await createServer({ configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)), server: { host: '127.0.0.1', port: 0, strictPort: false } });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
const output = new URL('../../.artifacts/developer-settings/', import.meta.url);
await fs.mkdir(output, { recursive: true });
let browser;
const errors = [], checks = [];
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, reducedMotion: 'reduce' });
  await context.addInitScript(() => {
    localStorage.setItem('pburls_access_token', 'fixture-token');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.fixtureClipboard = text; } } });
  });
  let keys = [{ id: 'key-1', label: 'Reporting service', created_at: '2026-10-20', last_used_at: '2026-11-03' }];
  let hooks = [{ id: 'hook-1', target_url: 'https://api.example.invalid/events/pburls', event: 'click.created', secret: 'fixture-existing-secret', created_at: '2026-10-20' }];
  let failList = false, generated = 0;
  const posted = [];
  await context.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname.replace('/api', ''), method = request.method();
    const data = request.postDataJSON() || {};
    let result = {}, extra = {}, status = 200;
    if (path === '/auth/profile') result = { id: 'fixture', name: 'Developer Fixture', email: 'developer@example.invalid', role: 'USER' };
    else if (path === '/api-keys' && method === 'GET') { result = keys; if (failList) { status = 503;extra.message = 'Unable to load API keys'; } }
    else if (path === '/api-keys' && method === 'POST') {
      posted.push({ path, data });generated++;
      result = { id: `new-${generated}`, label: data.label, createdAt: '2026-11-04' };keys.unshift(result);
      extra.apiKey = 'snap_fixture_only_not_a_real_key';
    }
    else if (path.startsWith('/api-keys/') && method === 'DELETE') keys = keys.filter(key => key.id !== path.split('/').at(-1));
    else if (path === '/webhooks' && method === 'GET') result = hooks;
    else if (path === '/webhooks' && method === 'POST') {
      posted.push({ path, data });result = { id: 'hook-new', target_url: data.targetUrl, event: data.event, secret: data.secret, created_at: '2026-11-04' };hooks.unshift(result);
    }
    else if (path.startsWith('/webhooks/') && method === 'DELETE') hooks = hooks.filter(hook => hook.id !== path.split('/').at(-1));
    else if (path === '/v1/mcp/info') return route.fulfill({ json: { tools: [{ name: 'create_short_link', description: 'Create a shortened URL.' }, { name: 'get_link_analytics', description: 'Read analytics for a link.' }] } });
    else if (path.includes('/urls')) result = [];
    else if (path === '/subscription') result = { limits: {} };
    await route.fulfill({ status, json: { success: status === 200, data: result, ...extra } });
  });
  const page = await context.newPage();page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));page.on('dialog', dialog => dialog.accept());
  await page.goto(base + '/settings/api-keys');await page.getByText('Reporting service', { exact: true }).waitFor();
  await page.locator('#api-key-label').fill('Campaign service');await page.getByRole('button', { name: 'Generate key', exact: true }).click();
  await page.getByRole('heading', { name: 'Save your new API key' }).waitFor();assert.equal(await page.getByText('Invalid Date').count(), 0);
  await page.getByRole('button', { name: 'Copy new API key', exact: true }).click();assert.equal(await page.evaluate(() => window.fixtureClipboard), 'snap_fixture_only_not_a_real_key');
  await page.getByRole('button', { name: 'Hide new API key', exact: true }).click();await page.getByLabel('new API key hidden', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Revoke Campaign service', exact: true }).click();await page.getByRole('heading', { name: 'Save your new API key' }).waitFor({ state: 'detached' });
  checks.push('API key creation, normalized date, copy/hide and revocation clear the one-time secret');
  failList = true;await page.reload();await page.getByRole('alert').waitFor();failList = false;
  await page.getByRole('button', { name: 'Try again', exact: true }).click();await page.getByText('Reporting service', { exact: true }).waitFor();
  checks.push('Failed API key loading has a working retry');
  await page.goto(base + '/settings/webhooks');await page.getByText(hooks[0].target_url, { exact: true }).waitFor();
  assert.equal(await page.locator('#webhook-secret').getAttribute('type'), 'password');
  const secret = await page.locator('#webhook-secret').inputValue();assert.match(secret, /^[a-f0-9]{48}$/);
  await page.getByRole('button', { name: 'Generate a new signing secret' }).click();assert.notEqual(await page.locator('#webhook-secret').inputValue(), secret);
  await page.getByRole('button', { name: 'Show signing secret', exact: true }).click();assert.equal(await page.locator('#webhook-secret').getAttribute('type'), 'text');
  await page.locator('#webhook-target').fill('https://example.invalid/new-events');
  await page.getByRole('button', { name: 'Register webhook', exact: true }).click();await page.getByText('https://example.invalid/new-events', { exact: true }).waitFor();
  assert.equal(posted.find(row => row.path === '/webhooks').data.event, 'click.created');
  await page.getByRole('button', { name: 'Copy secret for https://example.invalid/new-events', exact: true }).click();assert.match(await page.evaluate(() => window.fixtureClipboard), /^[a-f0-9]{48}$/);
  await page.getByRole('button', { name: 'Delete webhook https://example.invalid/new-events', exact: true }).click();await page.getByText('https://example.invalid/new-events', { exact: true }).waitFor({ state: 'detached' });
  checks.push('Webhook secret generation/reveal, registration, copy and deletion preserve API contracts');
  await page.goto(base + '/settings/integrations');await page.getByRole('button', { name: 'Copy configuration', exact: true }).click();await page.getByRole('alert').filter({ hasText: 'full local bridge path' }).waitFor();
  const bridge = 'C:\\Users\\Developer Name\\pburls\\backend\\bin\\pburls-mcp.js';
  await page.locator('#mcp-bridge-path').fill(bridge);await page.locator('#mcp-api-key').fill('snap_fixture_client_key');
  await page.getByRole('button', { name: 'Copy configuration', exact: true }).click();
  let config = JSON.parse(await page.evaluate(() => window.fixtureClipboard));assert.equal(config.mcpServers.pburls.args[0], bridge);assert.equal(config.mcpServers.pburls.env.PBURLS_API_KEY, 'snap_fixture_client_key');
  assert.equal(await page.locator('.dev-code pre').textContent().then(text => text.includes('snap_fixture_client_key')), false);
  await page.getByRole('tab', { name: /Cursor/ }).click();await page.getByRole('button', { name: 'Copy configuration', exact: true }).click();config = JSON.parse(await page.evaluate(() => window.fixtureClipboard));assert.equal(config.mcpServers.pburls.command, 'node');
  await page.getByRole('tab', { name: /Remote agent/ }).click();await page.getByRole('button', { name: 'Copy configuration', exact: true }).click();config = JSON.parse(await page.evaluate(() => window.fixtureClipboard));assert.equal(config.url, base + '/api/v1/mcp/sse');assert.equal(config.headers['x-api-key'], 'snap_fixture_client_key');
  await page.getByRole('button', { name: 'Generate MCP key', exact: true }).click();await page.getByRole('status').filter({ hasText: 'MCP key generated' }).waitFor();
  assert.equal(posted.at(-1).data.label, 'MCP · Remote agent');
  await page.getByRole('button', { name: 'Copy prompt: Understand your traffic' }).click();assert.match(await page.evaluate(() => window.fixtureClipboard), /summer-sale/);
  await page.getByText('Explore available tools (2)', { exact: true }).click();await page.getByText('create_short_link', { exact: true }).waitFor();
  checks.push('MCP local/remote client JSON, path validation, masked preview, key creation, prompt copy and real catalog');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { localStorage.setItem('theme', value);document.documentElement.setAttribute('data-theme', value);document.documentElement.classList.toggle('dark', value === 'dark'); }, theme);
    for (const section of ['api-keys', 'webhooks', 'integrations']) {
      await page.goto(base + '/settings/' + section);await page.locator('.dev-hero').waitFor();await page.waitForTimeout(150);
      for (const width of [1440, 1024, 768, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${section} ${theme} ${width}px overflow`);
        if (width === 1440 || width === 390) await page.screenshot({ path: fileURLToPath(new URL(`${section}-${theme}-${width}.png`, output)), fullPage: true });
      }
    }
  }
  checks.push('Three pages fit desktop, tablet and mobile in both themes');
  assert.deepEqual(errors, []);console.log(JSON.stringify({ passed: checks.length, checks }));
} finally { await browser?.close();await vite.close(); }
