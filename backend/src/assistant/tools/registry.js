import { readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { AssistantGatewayError } from '../gateway/errors.js';

/**
 * Tool registry — the single source of truth for every assistant operation.
 *
 * Everything else is derived from this list, so adding a tool here makes it
 * available everywhere automatically:
 *   • LLM planner      function declarations (name, description, JSON schema)
 *   • validation       Zod schema (prepareToolCall)
 *   • authorization    authentication / resourceScope / risk / confirmation
 *   • conversation     allowed `lastTool` values
 *   • responses        resultFields allow-list + optional summarize()
 *
 * Read-only tools can also be added as plugins (see ./plugins/README.md):
 * drop a file in ./plugins exporting `defineTool({...})` and it is discovered
 * at startup. Plugins are READ-only by construction — writes need the reviewed
 * confirmation + idempotency flow in executor.js.
 */

const id = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n);
const shortCode = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const reference = z.object({ id: id.optional(), shortCode: shortCode.optional() }).strict().refine(value => Number(Boolean(value.id)) + Number(Boolean(value.shortCode)) === 1);
const range = z.enum(['24h', '7d', '30d']);
const url = z.string().trim().min(1).max(2048).refine(value => { try { const parsed = new URL(value);return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password; } catch { return false; } });
const alias = z.string().regex(/^[A-Za-z0-9_-]{3,64}$/);
const expiry = z.iso.datetime({ offset: true });
const noArgs = z.object({}).strict();
const linkArgs = z.object({ link: reference }).strict();

/** Shared argument building blocks for plugins. */
export const toolArgs = Object.freeze({ id, shortCode, linkReference: reference, range, url, noArgs, linkArgs });

const TOOL_NAME = /^[a-z][A-Za-z0-9]{2,47}$/;

function definition(name, schema, overrides = {}) {
  return Object.freeze({
    name, schema, risk: 'READ', authentication: 'USER', resourceScope: 'OWN_ACCOUNT',
    confirmation: 'NONE', executionEnabled: false, timeoutMs: 5000,
    requiredFeatures: Object.freeze([]), resultFields: Object.freeze([]),
    description: '', examples: Object.freeze([]), builtin: true,
    ...overrides,
  });
}

const builtins = [
  definition('getPublicPlans', z.object({ billingCycle: z.enum(['MONTHLY', 'QUARTERLY', 'YEARLY']).optional() }).strict(), {
    authentication: 'PUBLIC', resourceScope: 'PUBLIC', resultFields: Object.freeze(['plans', 'currency', 'billingCycle', 'asOf']),
    description: 'Live public PBUrls plan prices and plan limits. Use for pricing, plan comparison or "how much does it cost".',
    examples: Object.freeze(['how much is the pro plan yearly?', 'compare plans']) }),
  definition('getMySubscription', noArgs, {
    resultFields: Object.freeze(['plan', 'status', 'periodEnd', 'cancelAtPeriodEnd', 'usage', 'limits', 'asOf']),
    description: "The signed-in user's own current plan, subscription status, usage, remaining links and plan limits.",
    examples: Object.freeze(['what plan am I on?', 'how many links do I have left?']) }),
  definition('listMyLinks', z.object({ search: z.string().trim().max(200).optional(), status: z.enum(['all', 'active', 'inactive', 'expired']).default('all'), page: z.number().int().min(1).max(10000).default(1), limit: z.number().int().min(1).max(20).default(10) }).strict(), {
    resultFields: Object.freeze(['links', 'page', 'hasMore', 'asOf']),
    description: "List or search the signed-in user's own short links, optionally filtered by status or a search term.",
    examples: Object.freeze(['show my expired links', 'find my links about docs']) }),
  definition('getLinkDetails', linkArgs, {
    resultFields: Object.freeze(['link', 'status', 'asOf']),
    description: "Details of one of the user's links: destination URL, status, expiry. Needs a link id or short code.",
    examples: Object.freeze(['where does abc123 point?']) }),
  definition('getLinkAnalytics', z.object({ link: reference, range, breakdowns: z.array(z.enum(['overview', 'timeseries', 'geo', 'devices', 'referrers'])).min(1).max(5).default(['overview']) }).strict(), {
    resultFields: Object.freeze(['link', 'range', 'timezone', 'metrics', 'status', 'asOf', 'ingestionNote']),
    description: "Click analytics for one of the user's links over 24h, 7d or 30d (overview, timeseries, countries, devices, referrers).",
    examples: Object.freeze(['clicks for abc123 last 7 days', 'where is traffic to link 42 coming from this month']) }),
  definition('getMyTopLinks', z.object({ limit: z.number().int().min(1).max(10).default(5), range: z.literal('30d').default('30d') }).strict(), {
    resultFields: Object.freeze(['links', 'range', 'asOf']),
    description: "The user's most-clicked links over the last 30 days.",
    examples: Object.freeze(['my top 3 links']) }),
  definition('generateLinkQr', linkArgs, {
    requiredFeatures: Object.freeze(['qr_code_allowed']), resultFields: Object.freeze(['link', 'qrDataUrl', 'trackedDestination']),
    description: "Generate a tracked QR code image for one of the user's links.",
    examples: Object.freeze(['QR code for abc123']) }),
  definition('createShortLink', z.object({ longUrl: url, customAlias: alias.optional(), expiresAt: expiry.optional(), customDomainId: id.optional() }).strict(), {
    risk: 'WRITE', confirmation: 'EXPLICIT_REQUEST', resultFields: Object.freeze(['link', 'operationId']),
    description: 'Create a new short link for a destination URL the user typed, optionally with a custom alias or expiry.',
    examples: Object.freeze(['shorten https://example.com/page as promo-1']) }),
  definition('updateLink', z.object({ link: reference, patch: z.object({ longUrl: url.optional(), expiresAt: expiry.nullable().optional() }).strict().refine(value => Object.keys(value).length > 0) }).strict(), {
    risk: 'WRITE', confirmation: 'REQUIRED', resultFields: Object.freeze(['link', 'operationId']),
    description: "Change the destination URL or expiry of one of the user's links. Always shows a preview that the user must confirm.",
    examples: Object.freeze(['point abc123 to https://example.com/new']) }),
  definition('deactivateLink', linkArgs, {
    risk: 'DESTRUCTIVE', confirmation: 'REQUIRED', resultFields: Object.freeze(['linkId', 'status', 'operationId']),
    description: "Deactivate (disable) one of the user's links. Always shows a preview that the user must confirm.",
    examples: Object.freeze(['disable link abc123']) }),
];

const registry = new Map(builtins.map(tool => [tool.name, tool]));

/**
 * Define a plugin tool. Plugins are always READ-only, never confirmable writes,
 * and must declare a description (used by the LLM planner) and a handler.
 *
 *   export default defineTool({
 *     name: 'getMyLinkCount',
 *     description: 'How many links the signed-in user owns.',
 *     schema: toolArgs.noArgs,
 *     resultFields: ['count', 'asOf'],
 *     async handler({ args, actor, db, signal, now }) { … return { count, asOf } },
 *     summarize: data => `You have ${data.count} links.`,   // optional
 *   });
 */
export function defineTool(spec) {
  if (!spec || typeof spec !== 'object') throw Error('Tool spec must be an object');
  const { name, description, schema, handler, resultFields = [], authentication = 'USER', examples = [], summarize, timeoutMs = 5000, usesLinkContext = false } = spec;
  if (!TOOL_NAME.test(name || '')) throw Error(`Invalid tool name: ${name}`);
  if (typeof description !== 'string' || description.length < 10 || description.length > 400) throw Error(`Tool ${name} needs a 10–400 character description`);
  if (!(schema instanceof z.ZodType)) throw Error(`Tool ${name} needs a Zod schema`);
  if (typeof handler !== 'function') throw Error(`Tool ${name} needs a handler`);
  if (!['USER', 'PUBLIC'].includes(authentication)) throw Error(`Tool ${name} has invalid authentication`);
  if (!Array.isArray(resultFields) || !resultFields.length || resultFields.some(field => typeof field !== 'string')) throw Error(`Tool ${name} must allow-list resultFields`);
  if ('risk' in spec && spec.risk !== 'READ') throw Error(`Plugin tool ${name} must be READ-only; writes need the reviewed confirmation flow`);
  if (summarize !== undefined && typeof summarize !== 'function') throw Error(`Tool ${name} summarize must be a function`);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10000) throw Error(`Tool ${name} timeoutMs must be 100–10000`);
  return definition(name, schema, {
    authentication, resourceScope: authentication === 'PUBLIC' ? 'PUBLIC' : 'OWN_ACCOUNT', timeoutMs,
    resultFields: Object.freeze([...resultFields]), description, examples: Object.freeze([...examples]),
    handler, summarize, usesLinkContext: Boolean(usesLinkContext), builtin: false,
  });
}

/** Register a tool definition (plugins, tests). Names are unique. */
export function registerTool(tool) {
  if (!tool || tool.builtin !== false || typeof tool.handler !== 'function') throw Error('Only defineTool() plugin definitions can be registered');
  if (registry.has(tool.name)) throw Error(`Tool ${tool.name} is already registered`);
  registry.set(tool.name, tool);
  return tool;
}

/** Remove a plugin tool (tests / hot reload). Built-ins cannot be removed. */
export function unregisterTool(name) {
  const tool = registry.get(name);
  if (tool && tool.builtin === false) registry.delete(name);
}

// ── Plugin discovery ───────────────────────────────────────────────────────
// Every *.js file in ./plugins exporting a defineTool() default is registered
// at startup. A broken plugin fails startup loudly rather than silently.
const pluginDirectory = resolve(dirname(fileURLToPath(import.meta.url)), 'plugins');
export async function loadToolPlugins(directory = pluginDirectory) {
  let files;
  try { files = (await readdir(directory)).filter(file => /^[a-z][A-Za-z0-9-]*\.js$/.test(file)).sort(); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const loaded = [];
  for (const file of files) {
    const module = await import(pathToFileURL(resolve(directory, file)).href);
    const tools = Array.isArray(module.default) ? module.default : [module.default];
    for (const tool of tools) loaded.push(registerTool(tool));
  }
  return loaded;
}
await loadToolPlugins();

export function toolDefinition(name) {
  const tool = typeof name === 'string' ? registry.get(name) : null;
  if (!tool) throw new AssistantGatewayError('UNKNOWN_TOOL', 400, 'This assistant operation is not supported.');
  return tool;
}

export const hasTool = name => typeof name === 'string' && registry.has(name);
export const toolNames = () => [...registry.keys()];
export const allTools = () => [...registry.values()];

export function assertToolIdentity(name, actor) {
  const tool = toolDefinition(name);
  if (tool.authentication === 'USER' && (actor?.kind !== 'user' || typeof actor.userId !== 'string' || !actor.userId)) {
    throw new AssistantGatewayError('AUTH_REQUIRED', 401, 'Sign in to access your account or links.');
  }
  return tool;
}

export function prepareToolCall(name, args, actor) {
  const tool = assertToolIdentity(name, actor);
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) throw new AssistantGatewayError('INVALID_TOOL_ARGUMENTS', 400, 'The operation needs valid, supported inputs. Please check the link, date range or URL.');
  // Preparation is not execution or authorization. The executor checks
  // current account, resource, feature, confirmation and idempotency state.
  return Object.freeze({ name: tool.name, arguments: parsed.data, risk: tool.risk, resourceScope: tool.resourceScope, confirmation: tool.confirmation, executionEnabled: false });
}

/** Fields the LLM must not fill from conversation: they always come from the user. */
export function missingArgumentFields(name, args) {
  const parsed = toolDefinition(name).schema.safeParse(args);
  if (parsed.success) return [];
  return [...new Set(parsed.error.issues.map(issue => String(issue.path[0] ?? 'arguments')))];
}

export function toolCatalog() {
  return allTools().map(({ schema: _schema, handler: _handler, summarize: _summarize, ...metadata }) => ({ ...metadata }));
}

/**
 * Function declarations for LLM function calling, generated from the registry.
 * JSON Schema comes from the same Zod schema used for validation, so the model
 * and the validator can never disagree about a tool's arguments.
 */
// Guests still see account tools: choosing one yields a clear "sign in" answer
// (assertToolIdentity) instead of a confusing out-of-scope reply.
export function toolDeclarations() {
  return allTools()
    .map(tool => {
      const schema = z.toJSONSchema(tool.schema, { io: 'input', unrepresentable: 'any' });
      delete schema.$schema;
      const notes = [
        tool.risk !== 'READ' ? (tool.confirmation === 'REQUIRED' ? 'Changes data; user must confirm a preview.' : 'Changes data.') : 'Read-only.',
        tool.authentication === 'USER' ? 'Requires sign-in.' : 'Public.',
        tool.examples.length ? `Examples: ${tool.examples.map(example => `"${example}"`).join('; ')}` : '',
      ].filter(Boolean).join(' ');
      return { name: tool.name, description: `${tool.description} ${notes}`.trim().slice(0, 900), parametersJsonSchema: schema };
    });
}
