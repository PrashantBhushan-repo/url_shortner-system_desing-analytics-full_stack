import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
const require = createRequire(import.meta.url);
const { chromium } = require('../../.artifacts/observability/location-qa/node_modules/playwright');
const vite = await createServer({ configFile: fileURLToPath(new URL('../vite.config.js', import.meta.url)), server: { host: '127.0.0.1', port: 0, strictPort: false } });
await vite.listen();const base = `http://127.0.0.1:${vite.httpServer.address().port}`;
const output = new URL('../../.artifacts/account-settings/', import.meta.url);await fs.mkdir(output, { recursive: true });
const errors = [], contexts = [], checks = [];
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  async function fixture(signedIn = true) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true, reducedMotion: 'reduce' });contexts.push(context);
    const state = { user: { id: 'aabbccdd-1234-4234-8234-123456789abc', name: 'Settings Fixture', email: 'settings@example.invalid', role: 'USER', emailVerified: true, profileImage: null, twoFactorEnabled: false, securityEmailAlerts: true }, requests: [], sessions: [{ id: 'current', isCurrent: true, browser: 'Chrome', os: 'Windows', ip: '127.0.0.1', location: 'Local Network', createdAt: new Date().toISOString() }, { id: 'other', isCurrent: false, browser: 'Firefox', os: 'Linux', ip: '192.168.1.2', createdAt: new Date().toISOString() }], failPassword: false };
    await context.addInitScript(signed => { if (signed) localStorage.setItem('pburls_access_token', 'settings-fixture-token');Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.fixtureClipboard = text; } }, configurable: true }); }, signedIn);
    await context.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname.replace('/api', ''), method = request.method(), data = request.postDataJSON() || {};
      state.requests.push({ path, method, data });let result = {}, status = 200, code;
      if (path === '/auth/profile') { if (method === 'PUT') Object.assign(state.user, data);result = state.user; }
      else if (path === '/auth/options') result = { providers: [] };
      else if (path === '/auth/refresh') { status = 401; }
      else if (path === '/auth/change-password' && state.failPassword) { status = 401;code = 'CURRENT_PASSWORD_INVALID'; }
      else if (path === '/security/sessions') result = state.sessions;
      else if (path === '/security/login-history') result = [{ id: 'event', success: true, device: 'Chrome on Windows', ip: '127.0.0.1', riskLevel: 'low', createdAt: new Date().toISOString() }];
      else if (path === '/security/sessions/other' && method === 'DELETE') state.sessions = state.sessions.filter(row => row.id !== 'other');
      else if (path === '/security/sessions/revoke-all') state.sessions = state.sessions.filter(row => row.isCurrent);
      else if (path === '/auth/2fa/setup') result = { qrCodeDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6pAAAAABJRU5ErkJggg==', manualEntryKey: 'JBSWY3DPEHPK3PXP' };
      else if (path === '/auth/2fa/enable') { state.user.twoFactorEnabled = true;result = { twoFactorEnabled: true, backupCodes: Array.from({ length: 8 }, (_, i) => `abcdef-12345${i}`) }; }
      else if (path === '/auth/2fa/disable') state.user.twoFactorEnabled = false;
      else if (path === '/auth/change-email/confirm') state.user.email = data.newEmail;
      else if (path === '/auth/login') result = { twoFactorRequired: true, userId: state.user.id, loginChallenge: 'fixture-password-proof' };
      else if (path === '/auth/verify-login-otp') result = { accessToken: 'post-mfa-fixture-token' };
      else if (path.includes('/urls')) result = [];
      else if (path === '/subscription') result = { limits: {} };
      return route.fulfill({ status, json: { success: status === 200, data: result, ...(code ? { code, message: 'Current password is incorrect' } : {}) } });
    });
    const page = await context.newPage();page.setDefaultTimeout(12000);page.on('pageerror', error => errors.push(error.message));
    return { page, state };
  }
  const { page, state } = await fixture();
  await page.goto(base + '/settings/profile');await page.waitForFunction(() => document.querySelector('#profile-name')?.value === 'Settings Fixture');await page.getByLabel('Display Name', { exact: true }).fill('Updated Fixture');
  const png = await page.evaluate(() => { const canvas = document.createElement('canvas');canvas.width = canvas.height = 12;canvas.getContext('2d').fillRect(0, 0, 12, 12);return canvas.toDataURL('image/png').split(',')[1]; });
  await page.locator('input[type=file]').setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByAltText('Profile Avatar', { exact: true }).waitFor();await page.getByRole('button', { name: 'Save profile changes' }).click();
  await page.getByRole('status').filter({ hasText: 'Profile updated successfully' }).waitFor();assert.equal(state.user.name, 'Updated Fixture');assert.match(state.user.profileImage, /^data:image\/jpeg/);
  const navbarPhoto = page.getByRole('button', { name: 'Open user menu', exact: true }).locator('img');
  await navbarPhoto.waitFor();assert.equal(await navbarPhoto.getAttribute('src'), state.user.profileImage);
  assert.equal(await navbarPhoto.evaluate(image => image.complete && image.naturalWidth > 0), true);
  await page.reload();await navbarPhoto.waitFor();await page.waitForFunction(() => document.querySelector('#profile-name')?.value === 'Updated Fixture');assert.equal(await navbarPhoto.getAttribute('src'), state.user.profileImage);
  await page.getByRole('button', { name: 'Remove avatar' }).click();assert.equal(await page.getByAltText('Profile Avatar', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Save profile changes' }).click();await page.waitForTimeout(100);assert.equal(state.user.profileImage, null);
  await navbarPhoto.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('button', { name: 'Open user menu', exact: true }).textContent(), 'U');
  await page.screenshot({ path: fileURLToPath(new URL('profile.png', output)) });checks.push('Profile name, image upload, persisted save and avatar removal');
  await page.getByRole('button', { name: 'Change email', exact: true }).click();await page.getByLabel('New Email Address').fill('changed@example.invalid');await page.getByLabel('Confirm Current Password').fill(' Fixture!123 ');
  await page.getByRole('button', { name: 'Send verification code' }).click();await page.getByLabel('Enter 6-Digit OTP Code').waitFor();
  assert.equal(state.requests.find(row => row.path === '/auth/change-email/request').data.currentPassword, ' Fixture!123 ');
  await page.getByRole('button', { name: 'Back', exact: true }).click();await page.getByRole('button', { name: 'Cancel change' }).click();checks.push('Email-change form preserves the entered password and advances to verification');
  await page.goto(base + '/settings/security');await page.getByText('Current Session', { exact: true }).waitFor();
  const notifications = page.getByRole('switch', { name: 'Security email notifications' });await notifications.click();await page.waitForTimeout(100);assert.equal(state.user.securityEmailAlerts, false);
  await page.getByRole('button', { name: /Other Connected Devices/ }).click();await page.getByRole('button', { name: 'Revoke Firefox session' }).click();await page.waitForTimeout(100);assert.equal(state.sessions.length, 1);
  await page.getByRole('button', { name: 'Login History & Audit Trail' }).click();await page.getByText('Chrome on Windows', { exact: true }).waitFor();
  await page.screenshot({ path: fileURLToPath(new URL('security.png', output)) });checks.push('Current/other sessions, revocation, email-alert switch and login history');
  await page.goto(base + '/settings/two-factor');await page.getByAltText('Authenticator QR Code').waitFor();await page.getByLabel('Authenticator Code', { exact: true }).fill('123456');
  await page.getByRole('button', { name: 'Verify and Enable 2FA' }).click();await page.getByRole('heading', { name: 'Emergency Backup Codes' }).waitFor();
  await page.getByRole('button', { name: 'Copy Codes' }).click();assert.equal((await page.evaluate(() => window.fixtureClipboard)).split('\n').length, 8);
  const downloaded = page.waitForEvent('download');await page.getByRole('button', { name: 'Download (.txt)' }).click();const file = await downloaded;await file.saveAs(fileURLToPath(new URL('fixture-backup-codes.txt', output)));
  assert.equal((await fs.readFile(fileURLToPath(new URL('fixture-backup-codes.txt', output)), 'utf8')).match(/abcdef-/g).length, 8);
  await page.screenshot({ path: fileURLToPath(new URL('two-factor.png', output)) });
  await page.getByLabel('Disable Two-Factor Auth', { exact: true }).fill('123456');await page.getByRole('button', { name: 'Disable 2FA', exact: true }).click();await page.getByAltText('Authenticator QR Code').waitFor();assert.equal(await page.getByRole('heading', { name: 'Emergency Backup Codes' }).count(), 0);
  checks.push('2FA QR setup, enable, displayed/copy/download backup codes, disable and fresh setup');
  for (const path of ['profile', 'password', 'security', 'two-factor']) {
    await page.goto(base + '/settings/' + path);await page.setViewportSize({ width: 390, height: 900 });await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, path + ' mobile overflow');
  }
  checks.push('Four settings pages fit mobile width');
  await page.goto(base + '/settings/password');await page.getByLabel('Current password', { exact: true }).fill(' Fixture!123 ');await page.getByLabel('New password', { exact: true }).fill(' New-password!456 ');await page.getByLabel('Confirm new password', { exact: true }).fill(' New-password!456 ');
  state.failPassword = true;await page.getByRole('button', { name: 'Update password', exact: true }).click();await page.getByRole('alert').filter({ hasText: 'Current password is incorrect' }).waitFor();assert.equal(state.requests.some(row => row.path === '/auth/refresh'), false, 'Wrong password must not refresh/sign out the account');
  state.failPassword = false;await page.getByRole('button', { name: 'Update password', exact: true }).click();await page.waitForURL(/\/auth/);
  const change = state.requests.find(row => row.path === '/auth/change-password');assert.equal(change.data.newPassword, ' New-password!456 ');assert.equal(change.data.currentPassword, ' Fixture!123 ');checks.push('Wrong-password feedback, whitespace preservation, successful change and sign-out');
  const signedOut = await fixture(false);await signedOut.page.goto(base + '/auth?mode=login');await signedOut.page.locator('#auth-email').fill('settings@example.invalid');await signedOut.page.locator('#auth-password').fill('Fixture!123');await signedOut.page.getByRole('button', { name: 'Sign in', exact: true }).click();await signedOut.page.locator('#auth-otp').fill('123456');await signedOut.page.getByRole('button', { name: 'Verify and continue' }).click();
  await signedOut.page.waitForTimeout(100);assert.equal(signedOut.state.requests.find(row => row.path === '/auth/verify-login-otp').data.loginChallenge, 'fixture-password-proof');checks.push('2FA login forwards password-step proof');
  const oauth = await fixture(true); // A prior account must not bypass the new MFA challenge.
  await oauth.page.goto(base + '/oauth/callback#userId=fixture-user&loginChallenge=oauth-fixture-proof');
  await oauth.page.locator('#auth-otp').waitFor();assert.equal(new URL(oauth.page.url()).hash, '');
  await oauth.page.getByRole('button', { name: 'Back to sign in' }).click();await oauth.page.locator('#auth-email').waitFor();
  await oauth.page.goto(base + '/oauth/callback#userId=fixture-user&loginChallenge=oauth-fixture-proof');
  await oauth.page.locator('#auth-otp').fill('123456');await oauth.page.getByRole('button', { name: 'Verify and continue' }).click();await oauth.page.waitForTimeout(100);
  assert.equal(oauth.state.requests.find(row => row.path === '/auth/verify-login-otp').data.loginChallenge, 'oauth-fixture-proof');checks.push('Social sign-in completes 2FA and removes its challenge from the address bar');
  const email = await fixture();await email.page.goto(base + '/settings/profile');await email.page.getByRole('button', { name: 'Change email', exact: true }).click();
  await email.page.getByLabel('New Email Address').fill('changed@example.invalid');await email.page.getByLabel('Confirm Current Password').fill('Fixture!123');await email.page.getByRole('button', { name: 'Send verification code' }).click();
  await email.page.getByLabel('Enter 6-Digit OTP Code').fill('123456');await email.page.getByRole('button', { name: 'Confirm & Update Email' }).click();await email.page.waitForURL(/\/auth/);assert.equal(email.state.user.email, 'changed@example.invalid');checks.push('Email confirmation completes and signs out');
  const all = await fixture();await all.page.goto(base + '/settings/security');await all.page.getByText('Current Session', { exact: true }).waitFor();await all.page.getByRole('button', { name: 'Revoke Others', exact: true }).click();await all.page.waitForTimeout(100);assert.equal(all.state.sessions.length, 1);
  await all.page.getByRole('button', { name: 'Logout Everywhere', exact: true }).click();await all.page.waitForURL(/\/auth/);checks.push('Revoke all other sessions and logout everywhere complete');
  assert.deepEqual(errors, []);console.log(JSON.stringify({ passed: checks.length, checks }));
} finally { await Promise.all(contexts.map(context => context.close()));await browser?.close();await vite.close(); }
