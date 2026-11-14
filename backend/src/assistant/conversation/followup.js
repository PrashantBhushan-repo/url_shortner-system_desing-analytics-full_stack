/**
 * followup.js
 *
 * Resolves follow-up messages for the assistant conversation flow.
 *
 * ─── What this file does ─────────────────────────────────────────────────────
 * When a user sends a follow-up like "and for 7 days?" or "do that for my
 * other link", this module patches the raw input message with structured
 * context from the last conversation state (lastTool, lastLinkId, lastRange)
 * so the router can classify it correctly.
 *
 * ─── Division of responsibility (after #4 Conversation Memory) ───────────────
 *
 *  resolveFollowup()  →  handles TOOL follow-ups only
 *                        (analytics, link details, QR, subscription)
 *                        These go to the executor, not Gemini, so LLM memory
 *                        cannot help — structured state injection is the only
 *                        way to resolve them.
 *
 *  Gemini history     →  handles KNOWLEDGE follow-ups automatically
 *                        ("why is it inaccurate?", "what about limits?")
 *                        The LLM sees prior turns and resolves pronouns/context
 *                        without any regex needed here.
 *
 * ─── Security invariants (never change these) ────────────────────────────────
 *  1. Write operations (create/update/deactivate) are never inferred from state.
 *     A "yes deactivate it" must route to the tool with an explicit link ref,
 *     not silently pull lastLinkId from history.
 *  2. Explicit idempotency keys (input.execution) are never altered.
 *  3. URLs in the message are never replaced — they are the user's intent.
 *  4. Only allow-listed tool names are accepted in lastTool.
 *  5. lastLinkId is validated as a safe integer string before use.
 */

import { analyticsRange, linkReference } from '../routing/arguments.js';
import { hasTool, toolDefinition } from '../tools/registry.js';

// ─── Allow-listed read tools that can safely contribute lastLinkId context ───
// Write tools are excluded — their link target must come from the user, never
// from history. This prevents "deactivate it" from silently targeting a stale ID.
const LINK_CONTEXT_TOOLS = new Set([
  'getLinkAnalytics',
  'getLinkDetails',
  'generateLinkQr',
  'listMyLinks',
  'getMyTopLinks',
]);

// Read-only plugin tools may opt in with defineTool({ usesLinkContext: true }).
const linkContextTool = name => LINK_CONTEXT_TOOLS.has(name)
  || (hasTool(name) && toolDefinition(name).usesLinkContext === true && toolDefinition(name).risk === 'READ');

// ─── Mutation guard ───────────────────────────────────────────────────────────
// Messages that contain write-intent words must never be patched with stored
// context. The user must supply explicit targets for all mutations.
const WRITE_INTENT = /\b(?:create|shorten|update|change|edit|delete|deactivate|disable|remove|confirm|approve|password|token|secret)\b/i;

// ─── Follow-up signal ─────────────────────────────────────────────────────────
// A message is considered a follow-up if it starts with a connective word
// or references a prior subject implicitly ("it", "that", "same").
// Kept deliberately broad — the security guards below make it safe.
const FOLLOWUP_SIGNAL = /^(?:and\b|also\b|what about\b|how about\b|why\b|why is that\b|same\b|show (?:its|that link's)\b|how (?:do i|can i|to) (?:fix|configure|enable|use) (?:it|that)\b)/i;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Returns true if lastLinkId is a valid safe integer string. */
function isValidLinkId(id) {
  return typeof id === 'string' &&
    /^[1-9][0-9]{0,18}$/.test(id) &&
    BigInt(id) <= 9223372036854775807n;
}

/**
 * Builds an analytics rewrite message, injecting the lastLinkId and
 * optionally the lastRange if the user did not specify one.
 */
function analyticsRewrite(message, linkId, lastRange) {
  const range = analyticsRange(message);
  const rangeSuffix = range.missing === 'range' && lastRange ? ` last ${lastRange}` : '';
  return `show analytics for link id ${linkId} ${message}${rangeSuffix}`.trim();
}

// ─── Main export ──────────────────────────────────────────────────────────────

/**
 * Resolves a follow-up input message by injecting prior conversation state.
 *
 * @param {object} input        The current assistant input ({ message, execution?, ... })
 * @param {object} state        ConversationStore state ({ lastTool, lastLinkId, lastRange, lastArticleId })
 * @param {object[]} articles   Corpus articles array (for lastArticleId → title lookup)
 * @returns {object}            Patched input (or original input, never mutated)
 */
export function resolveFollowup(input, state, articles) {
  // ── Invariant 1: Never patch write operations or explicit executions ───────
  if (input.execution) return input;
  if (WRITE_INTENT.test(input.message)) return input;

  // ── Invariant 2: Never override explicit link references or URLs ───────────
  // If the user already said "link id 99" or pasted a URL, their intent is
  // explicit — don't silently replace it with the stored lastLinkId.
  if (/https?:\/\//i.test(input.message)) return input;
  if (linkReference(input.message, undefined, [])) return input;

  // ── Determine if this looks like a follow-up at all ───────────────────────
  const isFollowup = FOLLOWUP_SIGNAL.test(input.message);

  // ── Case 1: Analytics range follow-up ─────────────────────────────────────
  // "and for 7 days" / "also show 30 days" after an analytics or link tool.
  // Only inject lastLinkId when the tool is in the read-only allow-list.
  if (
    isFollowup &&
    isValidLinkId(state.lastLinkId) &&
    linkContextTool(state.lastTool) &&
    /\b(?:analytics|stats|statistics|(?:last\s+)?(?:24\s*h(?:ours)?|7\s*d(?:ays)?|30\s*d(?:ays)?))\b/i.test(input.message)
  ) {
    return { ...input, message: analyticsRewrite(input.message, state.lastLinkId, state.lastRange) };
  }

  // ── Case 2: Subscription follow-up ────────────────────────────────────────
  // "and my usage?" / "what about my quota?" after viewing subscription.
  if (
    isFollowup &&
    state.lastTool === 'getMySubscription' &&
    /\b(?:usage|quota|limits?|expiry|expires?|renewal|status)\b/i.test(input.message)
  ) {
    return { ...input, message: 'show my subscription limits' };
  }

  // ── Case 3: Plan billing-cycle follow-up ──────────────────────────────────
  // "what about yearly?" / "and monthly pricing?" after viewing public plans.
  if (
    isFollowup &&
    state.lastTool === 'getPublicPlans' &&
    /\b(?:monthly|quarterly|yearly|annual)\b/i.test(input.message)
  ) {
    return { ...input, message: `show current plan prices ${input.message}` };
  }

  // ── Case 4: Knowledge topic follow-up ─────────────────────────────────────
  // "and what about the limits?" after a grounded knowledge answer.
  // Gemini's conversation memory (#4) handles the full context — we only
  // append the article title as a lightweight routing hint for the
  // regex router to pick the right evidence topic.
  if (isFollowup && state.lastArticleId) {
    const article = articles?.find(item => item.id === state.lastArticleId);
    if (article) {
      return { ...input, message: `${input.message}\nPrevious product topic: ${article.title}` };
    }
  }

  // ── Default: return input unchanged ───────────────────────────────────────
  return input;
}

// ─── State builder ────────────────────────────────────────────────────────────

/**
 * Builds the next ConversationStore state from a completed response.
 * Only typed references (IDs, tool names, ranges) are stored — never prose.
 *
 * @param {object} response  The handler response object
 * @param {object} route     The routing decision
 * @returns {object}         Next state (partial — merged by ConversationStore)
 */
export function nextConversationState(response, route) {
  // Never record state for failed responses or pending confirmations —
  // the user hasn't completed an action yet.
  if (!response.success || response.outcome === 'CONFIRM') return {};

  if (response.code === 'GROUNDED_ANSWER') {
    // Store the first source's articleId so knowledge follow-ups get topic context.
    return { lastArticleId: response.sources?.[0]?.articleId ?? null };
  }

  if (response.code === 'TOOL_RESULT') {
    return {
      lastTool: route.tool,
      // Link ID from tool result — only for read tools (write tools set it too,
      // but Case 1 above guards against using it for mutations).
      ...(response.data?.link?.id   ? { lastLinkId: String(response.data.link.id) } : {}),
      ...(response.data?.range      ? { lastRange: response.data.range }             : {}),
    };
  }

  return {};
}
