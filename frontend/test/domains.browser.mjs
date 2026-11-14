import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || '../../.artifacts/observability/location-qa/node_modules/playwright');
const vite = await createServer({ configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)), server: { host: '127.0.0.1', port: 0, strictPort: false } });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : { channel: 'chrome' }) });
  const context = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
  await context.addInitScript(() => localStorage.setItem('pburls_access_token', 'domain-test-fixture'));
  await context.route('**/socket.io/**', route => route.abort());
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  let domains = [], proofFound = false, linked = true;
  const domain = { id: '5', domain: 'go.brand.com', verified: false, ready: false, message: 'Add the TXT record, then verify ownership.', dns: { cnameName: 'go.brand.com', cnameTarget: 'pburls.online', txtName: '_pburls-challenge.go.brand.com', txtValue: 'pburls-verification=fixture-only' } };
  await context.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname, method = route.request().method();
    if (path.endsWith('/auth/profile')) return route.fulfill({ json: { success: true, data: { id: 'qa-owner', name: 'Domain QA', role: 'USER', email: 'qa@example.invalid' } } });
    if (path.endsWith('/domains') && method === 'GET') return route.fulfill({ json: { success: true, gateway: { hostname: 'pburls.online', production: true }, data: domains } });
    if (path.endsWith('/domains') && method === 'POST') {
      assert.equal(route.request().postDataJSON().domain, 'go.brand.com'); domains = [{ ...domain }];
      return route.fulfill({ status: 201, json: { success: true, data: domains[0] } });
    }
    if (path.endsWith('/domains/5/verify')) {
      if (!proofFound) return route.fulfill({ status: 409, json: { message: 'The required TXT verification token was not found.' } });
      domains[0] = { ...domain, verified: true, message: 'Ownership verified. HTTPS provisioning runs automatically on production.' };
      return route.fulfill({ json: { success: true, message: domains[0].message, data: domains[0] } });
    }
    if (path.endsWith('/domains/5') && method === 'DELETE') {
      if (linked) return route.fulfill({ status: 409, json: { message: 'Switch this domain’s links to the default domain before removing it.' } });
      domains = []; return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ json: { success: true, data: [] } });
  });
  await page.goto(`${base}/settings/domains`);
  await page.getByText('No custom hostnames added.', { exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Domain or subdomain' }).fill('go.brand.com');
  await page.getByRole('button', { name: 'Add hostname', exact: true }).click();
  await page.getByText('_pburls-challenge.go.brand.com', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Verify DNS ownership' }).click();
  await page.getByRole('alert').filter({ hasText: 'TXT verification token was not found' }).waitFor();
  await page.getByText('DNS verification required', { exact: true }).waitFor();
  proofFound = true;
  await page.getByRole('button', { name: 'Verify DNS ownership' }).click();
  await page.getByText('Ownership verified · HTTPS pending', { exact: true }).waitFor();
  domains[0] = { ...domains[0], ready: true, message: 'HTTPS is ready.' };
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await page.getByText('Active · HTTPS ready', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Verify DNS ownership' }).count(), 0);
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: 'Switch this domain’s links' }).waitFor();
  const folder = new URL('../../.artifacts/observability/domain-qa/', import.meta.url);
  await fs.mkdir(folder, { recursive: true });
  await page.screenshot({ path: fileURLToPath(new URL('active-desktop.png', folder)), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Mobile settings must not overflow horizontally');
  await page.screenshot({ path: fileURLToPath(new URL('active-mobile.png', folder)), fullPage: true });
  linked = false; await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByText('No custom hostnames added.', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS: registration, rejected DNS proof, ownership pending, HTTPS readiness, deletion guard, removal and mobile layout.');
} finally { await browser?.close(); await vite.close(); }
