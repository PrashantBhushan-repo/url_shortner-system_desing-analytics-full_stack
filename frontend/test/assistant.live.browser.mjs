// Explicit local Stage 3 acceptance. Real API and one real public Gemini question.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '../../backend/src/generated/prisma/client.js';
import { nativeDevelopmentEnvironment } from '../../backend/src/config/nativeDevelopment.js';

const requireBackend = createRequire(new URL('../../backend/package.json', import.meta.url));
const jwt = requireBackend('jsonwebtoken');
const dotenv = requireBackend('dotenv');
const Redis = requireBackend('ioredis');
const { chromium } = createRequire(import.meta.url)('../../.artifacts/observability/location-qa/node_modules/playwright');
if (!process.argv.includes('--allow-provider')) throw Error('Explicit --allow-provider is required for the one public knowledge request');
const env = nativeDevelopmentEnvironment({ role: 'backend', dockerEnv: dotenv.parse(await fs.readFile(new URL('../../.env.development', import.meta.url))) });
const url = new URL(env.DATABASE_URL);
assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '5435' && url.pathname === '/url_shortener');
const base = 'http://127.0.0.1:5173';
const output = new URL('../../.artifacts/assistant-stage3/', import.meta.url);
await fs.mkdir(output, { recursive: true });
const db = new PrismaClient({ datasources: { db: { url: url.toString() } } });
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 0 }); redis.on('error', () => {});
const userId = randomUUID(), sessionId = randomUUID(), run = randomBytes(6).toString('hex');
let browser, link, fixtureCreated = false;
const results = [], conversations = new Set(), errors = [];
const started = new Date().toISOString();
try {
  const capabilities = await (await fetch(base + '/api/assistant/v2/capabilities')).json();
  assert.deepEqual(capabilities, { uiVersion: 2, enabled: true, tools: true, knowledge: true, conversation: true });
  const plan = await db.plan.findFirst({ where: { is_active: true, limit: { qr_code_allowed: true } }, orderBy: { sort_order: 'desc' } });
  assert.ok(plan, 'An existing active plan with QR entitlement is required; never alter live plan configuration');
  const user = await db.user.create({ data: { id: userId, name: 'Assistant acceptance fixture', email: `assistant-stage3-${run}@example.invalid`, emailVerified: true, role: 'USER', status: 'ACTIVE' } });
  fixtureCreated = true;
  await db.subscription.create({ data: { user_id: userId, plan_id: plan.id, status: 'ACTIVE', billing_cycle: 'MONTHLY', current_period_end: new Date(Date.now() + 86400000) } });
  const refreshValue = randomBytes(32).toString('hex');
  await db.refreshToken.create({ data: { id: sessionId, userId, tokenHash: createHash('sha256').update(refreshValue).digest('hex'), expiresAt: new Date(Date.now() + 3600000), device: 'Local assistant acceptance fixture' } });
  // Match the existing development-only getJwtSecret() fallback without changing it.
  const token = jwt.sign({ userId, email: user.email, role: 'USER', tokenVersion: user.tokenVersion, sessionId }, env.JWT_SECRET || 'dev-secret', { expiresIn: '10m' });
  link = await db.url.create({ data: { user_id: userId, short_code: `qa3_${run}`, long_url: 'https://example.invalid/stage3-destination', is_active: true } });
  await db.click.createMany({ data: [
    { visitor_id: 'fixture-human-a', is_bot: false, is_qr_scan: false },
    { visitor_id: 'fixture-human-a', is_bot: false, is_qr_scan: true },
    { visitor_id: 'fixture-human-b', is_bot: false, is_qr_scan: false },
    { visitor_id: 'fixture-bot', is_bot: true, is_qr_scan: false },
  ].map((value, index) => ({ ...value, url_id: link.id, country: 'IN', browser: 'Chrome', device_type: 'desktop', clicked_at: new Date(Date.now() - (index + 1) * 60000) })) });

  browser = await chromium.launch({ headless: true, channel: 'chrome' });
  const guest = await browser.newContext({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' });
  const page = await guest.newPage(); page.setDefaultTimeout(15000); page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/help');
  await page.getByRole('button', { name: 'Ask PBUrls', exact: true }).click();
  async function ask(target, name, message, expectedCode) {
    const responsePromise = target.waitForResponse(response => response.url().endsWith('/api/assistant/v2/chat') && response.request().method() === 'POST', { timeout: 40000 });
    const input = target.getByRole('textbox', { name: 'Your PBUrls question' });
    await input.fill(message); await input.press('Enter');
    const response = await responsePromise, answer = await response.json();
    const payload = response.request().postDataJSON(); conversations.add(payload.conversationId);
    assert.equal(answer.code, expectedCode, `${name}: ${answer.code}`);
    await target.waitForFunction(message => { const log = document.querySelector('[role="log"]'); return log?.textContent.includes(message); }, answer.message);
    await target.waitForFunction(() => { const input = document.querySelector('#assistant-question'); return input && !input.disabled; });
    results.push({ name, code: answer.code, status: response.status(), requestId: answer.requestId, category: answer.category, sourceCount: answer.sources?.length || 0 });
    return answer;
  }
  await ask(page, 'guest greeting', 'Hello', 'SIMPLE_RESPONSE');
  await ask(page, 'outside scope', '2 + 2', 'SIMPLE_RESPONSE');
  const nav = await ask(page, 'navigation', 'Open pricing', 'NAVIGATION'); assert.equal(nav.actions[0].href, '/pricing');
  const prices = await ask(page, 'live public prices', 'What are the current plan prices?', 'TOOL_RESULT'); assert.ok(prices.data.plans.length);
  const knowledge = await ask(page, 'real grounded product answer', 'How does QR tracking work?', 'GROUNDED_ANSWER');
  assert.ok(knowledge.sources.some(source => source.articleId === 'qr-tracking')); assert.ok(knowledge.sources.some(source => source.sectionId === 'limits'));
  await page.getByRole('navigation', { name: 'Answer sources' }).waitFor();
  await page.screenshot({ path: fileURLToPath(new URL('guest-knowledge.png', output)) });
  const blocked = await ask(page, 'guest account denial', 'Show my subscription status', 'AUTH_REQUIRED'); assert.equal(blocked.success, false);

  const signed = await browser.newContext({ viewport: { width: 1440, height: 960 }, reducedMotion: 'reduce' });
  await signed.addInitScript(value => localStorage.setItem('pburls_access_token', value), token);
  const account = await signed.newPage(); account.setDefaultTimeout(15000); account.on('pageerror', error => errors.push(error.message));
  await account.goto(base + '/help');
  await account.getByRole('button', { name: 'Ask PBUrls', exact: true }).click();
  const subscription = await ask(account, 'current subscription', 'Show my subscription status', 'TOOL_RESULT');
  assert.equal(subscription.data.plan.key, plan.key); assert.equal(subscription.data.usage.urlsCount, 1);
  const followup = await ask(account, 'server-owned context follow-up', 'And what are my limits?', 'TOOL_RESULT'); assert.equal(followup.data.plan.key, plan.key);
  const listing = await ask(account, 'owned link listing', 'List my links', 'TOOL_RESULT'); assert.equal(listing.data.links.length, 1); assert.equal(listing.data.links[0].id, String(link.id));
  const details = await ask(account, 'current link details', `Show details for link id ${link.id}`, 'TOOL_RESULT'); assert.equal(details.data.link.longUrl, link.long_url);
  const analytics = await ask(account, 'real seeded analytics', `Show analytics for link id ${link.id} last 7 days`, 'TOOL_RESULT');
  assert.equal(analytics.data.metrics.overview.totalClicks, 4); assert.equal(analytics.data.metrics.overview.uniqueClicks, 2);
  assert.equal(analytics.data.metrics.overview.botClicks, 1); assert.equal(analytics.data.metrics.overview.qrScans, 1);
  const qr = await ask(account, 'tracked QR result', `Generate QR for link id ${link.id}`, 'TOOL_RESULT');
  assert.ok(qr.data.trackedDestination.endsWith(`/${link.short_code}?src=qr`));
  await account.getByRole('img', { name: 'Tracked QR code for your short link' }).waitFor();
  assert.equal(await account.getByRole('link', { name: 'Download QR image' }).getAttribute('download'), 'pburls-qr.png');
  await ask(account, 'unsupported calendar period clarification', `Show analytics for link id ${link.id} today`, 'MISSING_INFORMATION');
  await account.screenshot({ path: fileURLToPath(new URL('account-desktop.png', output)) });
  await account.setViewportSize({ width: 390, height: 844 });
  const box = await account.getByRole('dialog', { name: 'PBUrls assistant' }).boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= 391);
  await account.screenshot({ path: fileURLToPath(new URL('account-mobile.png', output)) });
  const reads = results.filter(item => item.code !== 'GROUNDED_ANSWER').map(item => item.requestId);
  assert.equal(await db.assistantUsageCall.count({ where: { request_id: { in: reads } } }), 0, 'private reads and simple routes never invoke Gemini');
  const calls = await db.assistantUsageCall.findMany({ where: { request_id: knowledge.requestId }, select: { kind: true } });
  assert.ok(calls.length >= 1 && calls.length <= 2 && calls.some(call => call.kind === 'generation'), 'knowledge request records generation and an embedding when its vector is not already cached');
  assert.equal(await db.assistantOperation.count({ where: { user_id: userId } }), 0, 'Stage 3 issued no assistant mutations');
  assert.deepEqual(errors, []);
  await fs.writeFile(new URL('report.json', output), JSON.stringify({ stage: 3, started, completed: new Date().toISOString(), realApi: true, mockedChatResponses: false,
    seededSession: true, passwordOtpFlowTested: false, readOnlyAssistantTests: true, capabilities, checks: results, fixtureAnalytics: { total: 4, unique: 2, bot: 1, qr: 1 }, knowledgeUsage: knowledge.usage }, null, 2));
  console.log(`Stage 3 real-browser acceptance passed: ${results.length} checks; one real public knowledge request; no assistant mutations.`);
} finally {
  await browser?.close();
  for (const id of conversations) if (/^[a-f0-9-]{36}$/.test(id)) await redis.del('assistant:v2:conversation:' + id);
  if (fixtureCreated) {
    await db.$transaction(async tx => {
      if (link) await tx.url.deleteMany({ where: { id: link.id, user_id: userId } });
      await tx.refreshToken.deleteMany({ where: { userId } });
      await tx.subscription.deleteMany({ where: { user_id: userId } });
      await tx.user.deleteMany({ where: { id: userId } });
    });
    console.log('Temporary account, session, subscription, link and click fixtures removed; real provider ledger retained.');
  }
  redis.disconnect(); await db.$disconnect();
}
