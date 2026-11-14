import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

// Use the same local browser QA installation as the existing settings tests.
const { chromium } = createRequire(import.meta.url)('../../.artifacts/observability/location-qa/node_modules/playwright');
const vite = await createServer({ configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)), server: { host: '127.0.0.1', port: 0 } });
await vite.listen();
const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
const output = new URL('../../.artifacts/assistant-ui/', import.meta.url);
await fs.mkdir(output, { recursive: true });
let browser;
const errors = [];
const payloads = [];
let mode = 'answer', hold, expired = false;
const reply = patch => ({ success: true, message: 'QR visits are marked with src=qr. Location is approximate.', code: 'GROUNDED_ANSWER', outcome: 'ANSWER', requestId: 'fixture-request', sources: [{ title: 'QR tracking', sectionId: 'Limitations', href: '/help#qr', version: '1' }], actions: [], data: null, ...patch });
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' });
  await context.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/refresh') return route.fulfill({ status: 401, json: { success: false } });
    if (path === '/api/assistant/v2/capabilities') {
      if (mode === 'discovery-fail') return route.abort('failed');
      return route.fulfill({ json: { uiVersion: 2, enabled: mode !== 'legacy', tools: true, knowledge: true, conversation: true } });
    }
    if (path === '/api/assistant/v2/chat') {
      const payload = route.request().postDataJSON(); payloads.push(payload);
      if (mode === 'hold') { await new Promise(resolve => { hold = resolve; }); try { return await route.fulfill({ json: reply({ message: 'Late cancelled answer' }) }); } catch { return; } }
      if (mode === 'confirm' && !payload.execution.confirmationToken) return route.fulfill({ json: reply({ message: 'Review this change.', outcome: 'CONFIRM', code: 'CONFIRMATION_REQUIRED', data: { status: 'confirmation_required', action: 'updateLink', confirmationToken: 'b'.repeat(64), expiresAt: new Date(Date.now() + (expired ? -1000 : 300000)).toISOString(), link: { id: '7', shortCode: 'rahul', longUrl: 'https://old.example.invalid', shortUrl: 'https://pburls.online/r/rahul' }, patch: { longUrl: 'https://new.example.invalid' } } }) });
      if (mode === 'limited') return route.fulfill({ status: 429, headers: { 'Retry-After': '2' }, json: reply({ success: false, code: 'RATE_LIMITED', message: 'Too many requests.' }) });
      if (mode === 'transport') return route.abort('failed');
      if (mode === 'qr') return route.fulfill({ json: reply({ code: 'TOOL_RESULT', sources: [], data: { qrDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6pAAAAABJRU5ErkJggg==', link: { shortCode: 'rahul', shortUrl: 'https://pburls.online/r/rahul', longUrl: 'https://example.invalid' } } }) });
      if (mode === 'malicious') return route.fulfill({ json: reply({ message: '<img src=x onerror=alert(1)>', sources: [{ title: 'Bad source', href: 'https://evil.invalid' }], actions: [{ type: 'navigate', label: 'Bad action', href: 'javascript:alert(1)' }], data: { qrDataUrl: 'data:image/svg+xml,<svg onload=alert(1) />', secret: 'never-display-this' } }) });
      return route.fulfill({ json: reply(payload.execution.confirmationToken ? { message: 'rahul was updated.', code: 'TOOL_RESULT', sources: [], data: { status: 'completed', link: { shortCode: 'rahul', longUrl: 'https://new.example.invalid', shortUrl: 'https://pburls.online/r/rahul', status: 'active' } } } : {}) });
    }
    return route.fulfill({ json: { success: true, data: [] } });
  });
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/help');
  await page.getByRole('button', { name: 'Ask PBUrls', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'PBUrls assistant' });
  const question = page.getByRole('textbox', { name: 'Your PBUrls question' });
  await question.fill('How does QR tracking work?'); await question.press('Enter');
  await page.getByRole('navigation', { name: 'Answer sources' }).waitFor();
  assert.equal(await question.getAttribute('maxlength'), '2000');
  assert.equal(payloads[0].context, undefined);
  await page.screenshot({ path: fileURLToPath(new URL('desktop.png', output)) });

  mode = 'confirm';
  await question.fill('Update link rahul destination to https://new.example.invalid'); await question.press('Enter');
  await page.getByRole('button', { name: 'Confirm change', exact: true }).waitFor();
  assert.equal(await question.isDisabled(), true);
  assert.ok((await dialog.textContent()).includes('Current destination: https://old.example.invalid'));
  assert.ok((await dialog.textContent()).includes('New destination: https://new.example.invalid'));
  assert.equal((await dialog.textContent()).includes('b'.repeat(64)), false);
  const prepared = payloads.at(-1);
  await page.getByRole('button', { name: 'Confirm change', exact: true }).dblclick();
  await page.getByText('rahul was updated.', { exact: true }).waitFor();
  const confirmed = payloads.at(-1);
  assert.equal(confirmed.execution.idempotencyKey, prepared.execution.idempotencyKey);
  assert.equal(confirmed.message, prepared.message);
  assert.equal(payloads.filter(item => item.execution.confirmationToken).length, 1);

  expired = true;
  await question.fill('Update link rahul destination to https://new.example.invalid'); await question.press('Enter');
  await page.getByText('Preview expired. Dismiss it and ask again.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Confirm change', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click(); expired = false;

  mode = 'transport'; await question.fill('Create link https://example.invalid'); await question.press('Enter');
  await page.getByRole('button', { name: 'Retry same request' }).waitFor(); const failed = payloads.at(-1);
  mode = 'answer'; await page.getByRole('button', { name: 'Retry same request' }).click();
  await page.getByRole('button', { name: 'Retry same request' }).waitFor({ state: 'hidden' });
  assert.deepEqual(payloads.at(-1), failed);

  mode = 'hold'; await question.fill('Show my links'); await question.press('Enter');
  await page.getByRole('button', { name: 'Stop', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.getByText(/Stopped waiting/).waitFor(); hold(); mode = 'answer';
  await page.getByRole('button', { name: 'New conversation' }).click();
  assert.equal(await page.getByText('Late cancelled answer', { exact: true }).count(), 0);

  mode = 'malicious'; await question.fill('How do sources work?'); await question.press('Enter');
  await page.getByText('<img src=x onerror=alert(1)>', { exact: true }).waitFor();
  assert.equal(await dialog.locator('img, a[href^="javascript:"], a[href^="https://evil"]').count(), 0);
  assert.equal((await dialog.textContent()).includes('never-display-this'), false);

  mode = 'qr'; await question.fill('QR for link rahul'); await question.press('Enter');
  await page.getByRole('img', { name: 'Tracked QR code for your short link' }).waitFor();
  assert.equal(await page.getByRole('link', { name: 'Download QR image' }).getAttribute('download'), 'pburls-qr.png');

  mode = 'answer'; await page.getByRole('button', { name: 'New conversation' }).click();
  await question.fill('How does QR tracking work?'); await question.press('Enter');
  await page.getByRole('navigation', { name: 'Answer sources' }).waitFor();

  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 850 });
    const box = await dialog.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width + 1, `${width}px dialog fits`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }
  await page.screenshot({ path: fileURLToPath(new URL('mobile.png', output)) });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.screenshot({ path: fileURLToPath(new URL('mobile-light.png', output)) });
  await question.press('Escape'); await page.getByRole('button', { name: 'Ask PBUrls', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Ask PBUrls');

  await page.getByRole('button', { name: 'Ask PBUrls', exact: true }).click();
  await page.getByRole('button', { name: 'New conversation' }).click();
  mode = 'limited'; await question.fill('hello'); await question.press('Enter');
  await page.getByText(/Please wait 2 seconds/).waitFor();
  await question.fill('again'); assert.equal(await page.getByRole('button', { name: 'Send', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Send', exact: true }).waitFor();
  await page.waitForFunction(() => ![...document.querySelectorAll('button')].find(button => button.textContent === 'Send')?.disabled);

  // Explicit auth epoch changes immediately remove the old in-memory conversation.
  await page.evaluate(async () => { const module = await import('/src/services/urlApi.js'); module.resetAuthSession(null); });
  await page.getByRole('button', { name: 'Ask PBUrls', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Ask PBUrls', exact: true }).click();
  assert.equal(await page.getByText('Too many requests.', { exact: true }).count(), 0);
  const storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
  assert.equal(JSON.stringify(storage).includes('QR tracking'), false);
  mode = 'discovery-fail'; await page.reload();
  await page.getByRole('button', { name: 'Retry connection', exact: true }).waitFor();
  assert.equal(await page.getByRole('button').filter({ hasText: 'Live' }).count(), 0, 'discovery failure never silently selects legacy');
  mode = 'answer'; await page.getByRole('button', { name: 'Retry connection', exact: true }).click();
  await page.getByRole('button', { name: 'Ask PBUrls', exact: true }).waitFor();
  mode = 'legacy'; await page.reload();
  await page.getByRole('button').filter({ hasText: 'Live' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Ask PBUrls', exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  console.log('Assistant browser QA passed: sources, confirmations, exact retries, cancellation, expiry, escaping, mobile, keyboard, cooldown and identity reset.');
} finally { await browser?.close(); await vite.close(); }
