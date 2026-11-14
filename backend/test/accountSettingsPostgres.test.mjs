import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { generateSync } from 'otplib';
import { PrismaClient } from '../src/generated/prisma/client.js';

test('account settings: real PostgreSQL profile, password, sessions and authenticator lifecycle', async t => {
  const url = process.env.DATABASE_URL;
  if (!url || !['127.0.0.1', 'localhost', '::1'].includes(new URL(url).hostname)) {
    t.skip('Requires an explicitly local PostgreSQL URL'); return;
  }
  const prisma = new PrismaClient();
  const rollback = new Error('ROLL_BACK_SETTINGS_FIXTURES');
  let server;
  const values = new Map(), delivered = [];
  let failMail = false;
  let oauthIdentity;
  const redis = {
    get: async key => values.get(key) ?? null,
    set: async (key, value, ...options) => { if (options.includes('NX') && values.has(key)) return null; values.set(key, value); return 'OK'; },
    del: async (...keys) => keys.reduce((n, key) => n + Number(values.delete(key)), 0),
    incr: async key => { const n = Number(values.get(key) || 0) + 1; values.set(key, String(n)); return n; },
    expire: async () => 1,
  };
  mock.module('../src/config/redisClient.js', { namedExports: { getRedisClient: () => redis, isRedisReady: () => false } });
  mock.module('../src/utils/mailer.js', { namedExports: { sendEmail: async message => { if (failMail) throw Error('Fixture mail delivery failure'); delivered.push(message); }, isSmtpConfigured: true } });
  mock.module('../src/services/oauth.service.js', { namedExports: { generateAuthUrl: () => 'https://example.invalid', getOauthUser: async () => oauthIdentity } });
  const pass = (_req, _res, next) => next();
  mock.module('../src/middlewares/rateLimit.middleware.js', { namedExports: { authGeneralLimiter: pass, authLoginLimiter: pass, authOtpLimiter: pass, authSensitiveLimiter: pass } });
  try {
    await prisma.$transaction(async tx => {
      const db = new Proxy(tx, { get(target, name) { if (name === '$transaction') return action => action(db); const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value; } });
      mock.module('../src/config/prismaClient.js', { defaultExport: db });
      const { issueTokenPair, refreshAccessToken, verifyLoginOtp, loginUser } = await import('../src/services/auth.service.js');
      const { default: authRoutes } = await import('../src/routes/auth.routes.js');
      const { default: securityRoutes } = await import('../src/routes/security.routes.js');
      const { getJwtSecret } = await import('../src/utils/auth.utils.js');
      const app = express();app.use(express.json());app.use(cookieParser());app.use('/api/auth', authRoutes);app.use('/api/security', securityRoutes);
      app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ success: false, message: err.message }));
      server = app.listen(0, '127.0.0.1');await once(server, 'listening');
      const base = `http://127.0.0.1:${server.address().port}/api`;
      const id = randomUUID(), suffix = randomUUID();
      let password = ' Test-settings!123 ';
      let account = await db.user.create({ data: { id, name: 'Settings Fixture', email: `settings-${suffix}@example.invalid`, passwordHash: await bcrypt.hash(password, 4), emailVerified: true, securityEmailAlerts: false } });
      const foreign = await db.user.create({ data: { name: 'Other Fixture', email: `other-${suffix}@example.invalid`, emailVerified: true } });
      const reqMeta = { ip: '127.0.0.1', headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' } };
      let current = await issueTokenPair(account, reqMeta);
      const call = async (path, method = 'GET', data, session = current) => {
        const response = await fetch(base + path, { method, headers: { Authorization: `Bearer ${session.accessToken}`, Cookie: `refreshToken=${session.refreshToken}`, 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
        return { status: response.status, body: await response.json() };
      };
      await t.test('profile saves name/image, removes image, and never exposes password or MFA hashes', async () => {
        for (const profileImage of ['data:image/png;base64,aGVsbG8=', null]) {
          const result = await call('/auth/profile', 'PUT', { name: 'Updated Fixture', profileImage });
          assert.equal(result.status, 200);assert.equal(result.body.data.profileImage, profileImage);
          assert.equal((await db.user.findUnique({ where: { id } })).name, 'Updated Fixture');
        }
        const result = await call('/auth/profile');
        for (const key of ['passwordHash', 'twoFactorSecret', 'twoFactorBackupCodes']) assert.equal(key in result.body.data, false);
      });
      await t.test('email change handles mail failure and invalid code, verifies new address, and revokes old credentials', async () => {
        const newEmail = `changed-${suffix}@example.invalid`;
        failMail = true;assert.equal((await call('/auth/change-email/request', 'POST', { currentPassword: password, newEmail })).status, 503);
        assert.equal(values.has(`email_change:${id}`), false);failMail = false;
        assert.equal((await call('/auth/change-email/request', 'POST', { currentPassword: password, newEmail })).status, 200);
        const code = delivered.at(-1).text.match(/\b\d{6}\b/)[0];
        const wrong = code === '111111' ? '222222' : '111111';
        assert.equal((await call('/auth/change-email/confirm', 'POST', { otp: wrong, newEmail })).status, 400);
        assert.equal((await call('/auth/change-email/confirm', 'POST', { otp: code, newEmail })).status, 200);
        account = await db.user.findUnique({ where: { id } });assert.equal(account.email, newEmail);assert.equal(account.emailVerified, true);
        assert.equal((await call('/auth/profile')).status, 401);
        current = await issueTokenPair(account, reqMeta);
      });
      await t.test('2FA setup is stable across retries, produces usable backup codes and consumes each code once', async () => {
        const [a, b] = await Promise.all([call('/auth/2fa/setup', 'POST', {}), call('/auth/2fa/setup', 'POST', {})]);
        assert.equal(a.status, 200);assert.equal(a.body.data.manualEntryKey, b.body.data.manualEntryKey);
        const secret = a.body.data.manualEntryKey;
        assert.equal((await call('/auth/2fa/enable', 'POST', { otp: 'abcdef' })).status, 400);
        const enabled = await call('/auth/2fa/enable', 'POST', { otp: generateSync({ secret }) });
        assert.equal(enabled.status, 200);assert.equal(enabled.body.data.backupCodes.length, 8);
        const profile = (await call('/auth/profile')).body.data;assert.equal(profile.twoFactorEnabled, true);assert.equal('twoFactorBackupCodes' in profile, false);
        oauthIdentity = { email: account.email, name: account.name, oauthId: 'fixture-oauth-id', profileImage: null };
        const callback = await fetch(base + '/auth/oauth/google/callback?code=fixture&state=fixture', { redirect: 'manual', headers: { Cookie: 'oauth_state=fixture' } });
        assert.equal(callback.status, 302);
        const oauthProof = new URLSearchParams(new URL(callback.headers.get('Location')).hash.slice(1));
        assert.equal(oauthProof.get('userId'), id);assert.ok(oauthProof.get('loginChallenge'));
        assert.equal(callback.headers.get('set-cookie').includes('refreshToken='), false, 'OAuth must not issue a session before MFA');
        assert.ok((await verifyLoginOtp({ userId: id, otp: generateSync({ secret }), loginChallenge: oauthProof.get('loginChallenge') }, reqMeta)).accessToken);
        const login = await loginUser({ email: account.email, password }, reqMeta);assert.equal(login.twoFactorRequired, true);
        await assert.rejects(verifyLoginOtp({ userId: id, otp: generateSync({ secret }) }, reqMeta));
        assert.ok((await verifyLoginOtp({ userId: id, otp: generateSync({ secret }), loginChallenge: login.loginChallenge }, reqMeta)).accessToken);
        await assert.rejects(verifyLoginOtp({ userId: id, otp: generateSync({ secret }), loginChallenge: login.loginChallenge }, reqMeta));
        const backup = enabled.body.data.backupCodes[0];
        const proof = (await loginUser({ email: account.email, password }, reqMeta)).loginChallenge;
        const results = await Promise.allSettled([verifyLoginOtp({ userId: id, otp: backup, loginChallenge: proof }, reqMeta), verifyLoginOtp({ userId: id, otp: backup, loginChallenge: proof }, reqMeta)]);
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
        await assert.rejects(verifyLoginOtp({ userId: id, otp: backup, loginChallenge: (await loginUser({ email: account.email, password }, reqMeta)).loginChallenge }, reqMeta));
        assert.equal((await call('/auth/2fa/disable', 'POST', { otp: generateSync({ secret }) })).status, 200);
        const stored = await db.user.findUnique({ where: { id } });assert.equal(stored.twoFactorEnabled, false);assert.equal(stored.twoFactorSecret, null);assert.equal(stored.twoFactorBackupCodes, null);
      });
      await t.test('sessions show the current device, isolate owners, and revoke other access immediately', async () => {
        const other = await issueTokenPair(await db.user.findUnique({ where: { id } }), reqMeta);
        const otherId = jwt.decode(other.accessToken).sessionId;assert.ok(otherId);
        const foreignPair = await issueTokenPair(foreign, reqMeta);
        assert.equal((await call(`/security/sessions/${jwt.decode(foreignPair.accessToken).sessionId}`, 'DELETE')).status, 404);
        let sessions = await call('/security/sessions');assert.equal(sessions.status, 200);assert.equal(sessions.body.data.filter(session => session.isCurrent).length, 1);
        assert.equal(sessions.body.data.some(session => 'tokenHash' in session), false);
        assert.equal((await call(`/security/sessions/${otherId}`, 'DELETE')).status, 200);
        assert.equal((await call('/auth/profile', 'GET', undefined, other)).status, 401);
        assert.equal((await call('/auth/profile')).status, 200);
        const another = await issueTokenPair(await db.user.findUnique({ where: { id } }), reqMeta);
        assert.equal((await call('/security/sessions/revoke-all', 'POST', {})).status, 200);
        assert.equal((await call('/auth/profile', 'GET', undefined, another)).status, 401);assert.equal((await call('/auth/profile')).status, 200);
        assert.equal((await call('/security/login-history')).status, 200);
        const scoped = jwt.sign({ userId: id, scope: 'change_password' }, getJwtSecret(), { expiresIn: '1m' });
        assert.equal((await call('/auth/profile', 'GET', undefined, { ...current, accessToken: scoped })).status, 401);
        const previous = current;
        current = await refreshAccessToken({ refreshToken: previous.refreshToken }, reqMeta);
        const rotated = await db.refreshToken.findUnique({ where: { id: jwt.decode(current.accessToken).sessionId } });
        assert.match(rotated.browser, /^Chrome\b/);assert.match(rotated.os, /^Windows\b/);
        assert.equal((await call('/auth/profile', 'GET', undefined, previous)).status, 401);assert.equal((await call('/auth/profile')).status, 200);
      });
      await t.test('password changes preserve whitespace, reject the wrong password and revoke all previous sessions', async () => {
        assert.equal((await call('/auth/change-password', 'POST', { currentPassword: 'Incorrect!123', newPassword: ' New-setting!456 ' })).status, 401);
        const changed = await call('/auth/change-password', 'POST', { currentPassword: password, newPassword: ' New-setting!456 ' });assert.equal(changed.status, 200);
        account = await db.user.findUnique({ where: { id } });assert.equal(await bcrypt.compare(' New-setting!456 ', account.passwordHash), true);
        assert.equal(await bcrypt.compare('New-setting!456', account.passwordHash), false);assert.equal((await call('/auth/profile')).status, 401);
        current = await issueTokenPair(account, reqMeta);
        assert.equal((await call('/security/sessions/revoke-all-absolute', 'POST', {})).status, 200);assert.equal((await call('/auth/profile')).status, 401);
        const socialPair = await issueTokenPair(foreign, reqMeta);
        assert.equal((await call('/auth/change-password', 'POST', { currentPassword: 'Anything!123', newPassword: 'Other-pass!456' }, socialPair)).status, 400);
      });
      await t.test('account deletion handles normal linked records and protects shared-team ownership', async () => {
        const deletable = await db.user.create({ data: { name: 'Deletion Fixture', email: `delete-${suffix}@example.invalid`, passwordHash: await bcrypt.hash('Delete-fixture!123', 4), emailVerified: true, securityEmailAlerts: false } });
        const pair = await issueTokenPair(deletable, reqMeta);
        const plan = await db.plan.findUniqueOrThrow({ where: { key: 'free' } });
        await db.subscription.create({ data: { user_id: deletable.id, plan_id: plan.id } });
        await db.apiKey.create({ data: { user_id: deletable.id, key_hash: randomUUID() } });
        await db.webhook.create({ data: { user_id: deletable.id, target_url: 'https://example.invalid/hook', event: 'url.created', secret: 'fixture-only' } });
        const domain = await db.customDomain.create({ data: { user_id: deletable.id, domain: `fixture-${suffix}.example.invalid` } });
        const link = await db.url.create({ data: { user_id: deletable.id, short_code: 'delete-' + suffix, long_url: 'https://example.invalid', custom_domain_id: domain.id } });
        await db.click.create({ data: { url_id: link.id, visitor_id: 'fixture-click' } });
        values.set(`short:${link.short_code}`, 'fixture-cache');
        const team = await db.team.create({ data: { owner_id: deletable.id, name: 'Shared fixture' } });
        await db.teamMember.create({ data: { user_id: foreign.id, team_id: team.id, status: 'ACCEPTED' } });
        assert.equal((await call('/auth/delete-account', 'DELETE', { currentPassword: 'Delete-fixture!123' }, pair)).status, 409);
        assert.ok(await db.user.findUnique({ where: { id: deletable.id } }));
        await db.teamMember.deleteMany({ where: { team_id: team.id } });
        const billingRecord = await db.payment.create({ data: { user_id: deletable.id, plan_id: plan.id, billing_cycle: 'MONTHLY', amount: 0, gateway_order_id: 'settings-fixture-' + suffix } });
        assert.equal((await call('/auth/delete-account', 'DELETE', { currentPassword: 'Delete-fixture!123' }, pair)).status, 409);
        assert.ok(await db.payment.findUnique({ where: { id: billingRecord.id } }));
        await db.payment.delete({ where: { id: billingRecord.id } });
        const deleted = await call('/auth/delete-account', 'DELETE', { currentPassword: 'Delete-fixture!123' }, pair);
        assert.equal(deleted.status, 200, deleted.body.message);assert.equal(await db.user.findUnique({ where: { id: deletable.id } }), null);
        assert.equal(values.has(`short:${link.short_code}`), false);
        assert.equal((await call('/auth/profile', 'GET', undefined, pair)).status, 401);
      });
      throw rollback;
    }, { timeout: 120000 });
  } catch (error) { if (error !== rollback) throw error; }
  finally { server?.closeAllConnections(); if (server) await new Promise(resolve => server.close(resolve)); await prisma.$disconnect(); }
});
