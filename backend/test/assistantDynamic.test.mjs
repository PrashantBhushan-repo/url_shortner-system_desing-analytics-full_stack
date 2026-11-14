// Dynamic assistant: registry-driven planner, tool plugins and knowledge-aware routing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { defineTool, registerTool, unregisterTool, toolDeclarations, toolNames, hasTool, toolArgs, loadToolPlugins } from '../src/assistant/tools/registry.js';
import { decisionFromCall, groundArguments, plannerDeclarations, createToolPlanner, PLANNER_FUNCTIONS } from '../src/assistant/routing/planner.js';
import { createAssistantHandler, capabilityMessage } from '../src/assistant/handler.js';
import { createToolExecutor } from '../src/assistant/tools/executor.js';
import { toolResultMessage } from '../src/assistant/responses/toolResult.js';
import { generationSettings } from '../src/assistant/generation/settings.js';
import { createRuntimeGemini } from '../src/assistant/generation/gemini.js';
import { embeddingProfile } from '../src/assistant/knowledge/embeddings.js';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';

const linkCountPlugin = () => defineTool({
  name: 'getMyLinkCountTest',
  description: 'How many short links the signed-in user owns, split into active and inactive.',
  examples: ['how many links do I have?'],
  schema: toolArgs.noArgs,
  resultFields: ['total', 'active', 'asOf'],
  async handler({ actor, db, now }) {
    return { total: await db.url.count({ where: { user_id: actor.userId } }), active: 2, asOf: now().toISOString(), secretInternal: 'never shown' };
  },
  summarize: data => `You have **${data.total}** links, ${data.active} active.`,
});

test('registry generates planner declarations from Zod schemas for every tool', () => {
  const declarations = toolDeclarations();
  assert.deepEqual(declarations.map(item => item.name).sort(), toolNames().sort());
  const analytics = declarations.find(item => item.name === 'getLinkAnalytics');
  assert.equal(analytics.parametersJsonSchema.type, 'object');
  assert.deepEqual(analytics.parametersJsonSchema.properties.range.enum, ['24h', '7d', '30d']);
  assert.ok(!('$schema' in analytics.parametersJsonSchema));
  assert.match(declarations.find(item => item.name === 'deactivateLink').description, /must confirm/);
});

test('defineTool rejects unsafe plugins: writes, missing description, missing field allow-list', () => {
  const base = { name: 'pluginProbe', description: 'A valid description for testing.', schema: toolArgs.noArgs, resultFields: ['x'], handler: async () => ({ x: 1 }) };
  assert.throws(() => defineTool({ ...base, risk: 'WRITE' }), /READ-only/);
  assert.throws(() => defineTool({ ...base, description: 'short' }), /description/);
  assert.throws(() => defineTool({ ...base, resultFields: [] }), /resultFields/);
  assert.throws(() => defineTool({ ...base, schema: {} }), /Zod schema/);
  assert.throws(() => defineTool({ ...base, name: 'Bad Name' }), /Invalid tool name/);
  assert.throws(() => registerTool({ name: 'getPublicPlans', builtin: true }), /defineTool/);
});

test('a registered plugin is automatically available to the planner, capabilities, conversation state and responses', async t => {
  registerTool(linkCountPlugin());
  t.after(() => unregisterTool('getMyLinkCountTest'));
  assert.ok(hasTool('getMyLinkCountTest'));
  assert.ok(plannerDeclarations().some(item => item.name === 'getMyLinkCountTest'));
  assert.match(capabilityMessage({ tools: true, knowledge: true }), /How many short links the signed-in user owns/);
  assert.equal(toolResultMessage('getMyLinkCountTest', { total: 7, active: 2 }), 'You have **7** links, 2 active.');
  assert.throws(() => registerTool(linkCountPlugin()), /already registered/);

  // The executor runs it with live session checks and filters to resultFields.
  const now = () => new Date('2026-11-12T00:00:00Z');
  const db = {
    user: { findUnique: async () => ({ id: 'u1', status: 'ACTIVE', tokenVersion: 3 }) },
    refreshToken: { findUnique: async () => ({ userId: 'u1', revoked: false, expiresAt: new Date('2030-01-01') }) },
    url: { count: async ({ where }) => { assert.equal(where.user_id, 'u1'); return 7; } },
  };
  const executor = createToolExecutor({ db, policies: {}, baseUrl: 'https://pburls.example', now });
  const actor = { kind: 'user', userId: 'u1', sessionId: 's1', tokenVersion: 3, expiresAt: Date.parse('2030-01-01') };
  const data = await executor.execute({ name: 'getMyLinkCountTest', args: {}, actor });
  assert.deepEqual(data, { total: 7, active: 2, asOf: '2026-11-12T00:00:00.000Z' }, 'non-allow-listed fields never leave the executor');
  await assert.rejects(executor.execute({ name: 'getMyLinkCountTest', args: {}, actor: { ...actor, tokenVersion: 2 } }), { code: 'INVALID_SESSION' });
});

test('plugin discovery loads defineTool modules from a directory', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'assistant-plugins-'));
  t.after(async () => { unregisterTool('getDiscoveredProbe'); await rm(directory, { recursive: true, force: true }); });
  const registryUrl = pathToFileURL(join(process.cwd(), 'src/assistant/tools/registry.js')).href;
  await writeFile(join(directory, 'probe.js'), `import { defineTool, toolArgs } from ${JSON.stringify(registryUrl)};
export default defineTool({ name: 'getDiscoveredProbe', description: 'A discovered probe tool for tests.', schema: toolArgs.noArgs, resultFields: ['ok'], handler: async () => ({ ok: true }) });`);
  await writeFile(join(directory, 'NOTES.md'), 'ignored');
  const loaded = await loadToolPlugins(directory);
  assert.deepEqual(loaded.map(tool => tool.name), ['getDiscoveredProbe']);
  assert.ok(toolDeclarations().some(item => item.name === 'getDiscoveredProbe'));
});

test('planner grounding: hallucinated IDs, URLs and aliases are dropped and become clarifications', () => {
  const ask = (message, call, selectedLinkId) => decisionFromCall(call, { message, selectedLinkId });

  const grounded = ask('show stats for abc123 last 7 days', { name: 'getLinkAnalytics', args: { link: { shortCode: 'abc123' }, range: '7d' } });
  assert.equal(grounded.disposition, 'PREPARE_TOOL');
  assert.deepEqual(grounded.arguments, { link: { shortCode: 'abc123' }, range: '7d' });

  const invented = ask('show stats for my best link', { name: 'getLinkAnalytics', args: { link: { shortCode: 'abc123' }, range: '7d' } });
  assert.equal(invented.disposition, 'CLARIFY');
  assert.deepEqual(invented.missingFields, ['link']);

  const partialNumber = ask('stats for link 42 in 24h', { name: 'getLinkAnalytics', args: { link: { id: '4' }, range: '24h' } });
  assert.equal(partialNumber.disposition, 'CLARIFY', '"4" is not grounded by "42"');

  const selected = ask('stats for this one in 24h', { name: 'getLinkAnalytics', args: { link: { id: '99' }, range: '24h' } }, '99');
  assert.equal(selected.disposition, 'PREPARE_TOOL');

  const url = ask('please shorten https://example.com/a?b=1', { name: 'createShortLink', args: { longUrl: 'https://example.com/a?b=1', customAlias: 'made-up' } });
  assert.deepEqual(url.arguments, { longUrl: 'https://example.com/a?b=1' });
  assert.equal(url.disposition, 'PREPARE_TOOL');

  const fakeUrl = ask('shorten my homepage', { name: 'createShortLink', args: { longUrl: 'https://evil.example' } });
  assert.equal(fakeUrl.disposition, 'CLARIFY');

  assert.equal(ask('x', { name: 'dropDatabase', args: {} }), null);
  assert.equal(ask('weather?', { name: PLANNER_FUNCTIONS.none }), null);
  assert.equal(ask('how do custom domains work', { name: PLANNER_FUNCTIONS.docs }).category, 'KNOWLEDGE');
  assert.equal(ask('take me to webhooks', { name: PLANNER_FUNCTIONS.page, args: { page: 'Webhooks' } }).navigation.href, '/settings/webhooks');
  assert.equal(ask('open admin', { name: PLANNER_FUNCTIONS.page, args: { page: '/admin' } }), null);
  assert.deepEqual(groundArguments({ status: 'active', limit: 5 }, { message: 'x', enums: new Set(['active']) }), { status: 'active', limit: 5 });
});

test('knowledge articles appear in the planner automatically (new docs need no routing code)', async () => {
  const corpus = await loadPackagedCorpus();
  const docs = plannerDeclarations({ articles: [...corpus.articles, { title: 'Brand new feature guide' }] }).find(item => item.name === PLANNER_FUNCTIONS.docs);
  assert.match(docs.description, /Brand new feature guide/);
  assert.match(docs.description, new RegExp(corpus.articles[0].title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('handler: messages the regex router cannot place are planned; plugin tools execute end to end', async t => {
  registerTool(linkCountPlugin());
  t.after(() => unregisterTool('getMyLinkCountTest'));
  const seen = [];
  const planner = createToolPlanner({ provider: { planToolCall: async ({ message, declarations }, context) => {
    seen.push({ message, names: declarations.map(item => item.name), actorHash: context.actorHash, timeoutMs: context.timeoutMs });
    return { name: 'getMyLinkCountTest', args: {} };
  } } });
  const executed = [];
  const handler = createAssistantHandler({
    getLlmClassifier: async () => planner,
    getActorHash: async () => 'c'.repeat(64),
    getExecutor: async () => ({ execute: async call => { executed.push(call.name); return { total: 7, active: 2 }; } }),
  });
  const result = await handler({ input: { message: 'tell me my link tally please' }, actor: { kind: 'user', userId: 'u1' }, networkKey: 'ip', requestId: randomUUID() });
  assert.equal(result.code, 'TOOL_RESULT');
  assert.equal(result.message, 'You have **7** links, 2 active.');
  assert.deepEqual(executed, ['getMyLinkCountTest']);
  assert.ok(seen[0].names.includes('getMyLinkCountTest') && seen[0].names.includes(PLANNER_FUNCTIONS.docs));
  assert.equal(seen[0].actorHash, 'c'.repeat(64), 'planner calls are budget-scoped to the actor');
  assert.equal(seen[0].timeoutMs, 4000);

  // Guests get an honest sign-in answer, not an execution.
  const guest = await handler({ input: { message: 'tell me my link tally please' }, actor: { kind: 'guest' }, networkKey: 'ip', requestId: randomUUID() });
  assert.equal(guest.outcome, 'AUTH_REQUIRED');
});

test('planner failures never break the request', async () => {
  const errors = [];
  const planner = createToolPlanner({ provider: { planToolCall: async () => { throw Object.assign(Error('down'), { code: 'PROVIDER_UNAVAILABLE' }); } }, onError: event => errors.push(event) });
  assert.equal(await planner({ message: 'anything' }), null);
  assert.deepEqual(errors, [{ error_type: 'PROVIDER_UNAVAILABLE' }]);
  assert.equal(createToolPlanner({ provider: {} }), null);
});

test('Gemini planToolCall sends registry declarations with forced function calling and parses the call', async () => {
  const settings = { ...generationSettings(), enabled: true, inputRate: 100000, outputRate: 400000, embeddingRate: 20000 };
  let body, signalTimeout;
  const budget = { async reserve(call) { return { id: randomUUID(), rates: call.rates }; }, async settle() {}, async summary() { return {}; } };
  const provider = createRuntimeGemini({ settings, embeddingProfile: embeddingProfile({ dimensions: 8 }), generationKey: 'k', embeddingKey: 'k', budget,
    fetchImpl: async (url, options) => { body = JSON.parse(options.body); signalTimeout = options.signal; return new Response(JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'getMySubscription', args: {} } }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 0, totalTokenCount: 12 } })); } });
  const declarations = plannerDeclarations();
  const call = await provider.planToolCall({ message: 'what plan am i on', declarations, system: 'route', pageContext: '/billing' }, { requestId: randomUUID(), actorHash: 'a'.repeat(64), timeoutMs: 4000 });
  assert.deepEqual(call, { name: 'getMySubscription', args: {} });
  assert.equal(body.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.deepEqual(body.toolConfig.functionCallingConfig.allowedFunctionNames, declarations.map(item => item.name));
  assert.equal(body.tools[0].functionDeclarations.length, declarations.length);
  assert.equal(JSON.parse(body.contents[0].parts[0].text).currentPage, '/billing');
  assert.ok(signalTimeout instanceof AbortSignal);

  const forged = createRuntimeGemini({ settings, embeddingProfile: embeddingProfile({ dimensions: 8 }), generationKey: 'k', embeddingKey: 'k', budget,
    fetchImpl: async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'notDeclared', args: {} } }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })) });
  assert.equal(await forged.planToolCall({ message: 'x', declarations, system: 's' }, { requestId: randomUUID(), actorHash: 'a'.repeat(64) }), null);
});

test('zod schemas of every tool are JSON-schema representable for the planner', () => {
  for (const declaration of toolDeclarations()) assert.doesNotThrow(() => JSON.stringify(declaration.parametersJsonSchema));
  assert.ok(z.toJSONSchema(toolArgs.linkArgs));
});
