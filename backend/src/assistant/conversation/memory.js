/**
 * memory.js: the one place that decides what conversation history the model sees
 * (docs/assistant/IMPROVEMENT_PLAN.md A2, A3, B5).
 *
 * ─── Where history comes from (A2) ───────────────────────────────────────────
 *   signed-in user with a saved thread  → ThreadStore (Postgres, durable, 30 days)
 *   anyone else with a conversationId   → HistoryStore (Redis list, 20 min, owner-scoped key)
 *   neither                             → no history
 * Both sources go through the SAME policy below, so a guest and a signed-in user get the same context window.
 * ConversationStore (typed lastLinkId / lastTool references) is deliberately separate: it holds structured,
 * owner-checked references for follow-up tool calls, never prompt text.
 *
 * ─── How much history the model sees (A3) ────────────────────────────────────
 * Before: the last 8 messages, whatever their size; and if the prompt grew past 16 KB, ALL history was dropped.
 * Now: newest turns are kept whole while they fit a token budget (ASSISTANT_HISTORY_TOKEN_BUDGET, default 800, about the same cost as the old 8-message cap), and
 * if a prompt is still too large, the oldest turns are dropped one by one (fitPromptBytes), not all at once.
 *
 * ─── Older turns are not simply forgotten (B5) ───────────────────────────────
 * Turns that do not fit become a short note, e.g.
 *   Earlier in this conversation the user asked: "how do I make a QR code"; "can I change the colour"
 * It is built from the user's own earlier questions, so it costs no LLM call, cannot invent facts, and keeps
 * follow-ups like "and for that one?" answerable after a long chat. The note is sent as data inside the current
 * turn (the prompts already treat history as input, never as instructions).
 */
import { historyKey } from './historyStore.js';

export const DEFAULT_HISTORY_TOKEN_BUDGET = 800;
const SUMMARY_MAX_CHARS = 600;
const SUMMARY_ITEM_MAX_CHARS = 120;

/** Same generous estimate as the budget reservation: ASCII ~3 chars/token, other characters 1 token each. */
export function estimateTextTokens(text) {
  let ascii = 0, other = 0;
  for (const ch of String(text ?? '')) ch.charCodeAt(0) < 128 ? ascii++ : other++;
  return Math.ceil(ascii / 3) + other + 8;
}

const validTurn = turn => turn && (turn.role === 'user' || turn.role === 'model') && typeof turn.content === 'string' && turn.content.trim();

/**
 * Keep the newest turns that fit tokenBudget; condense older user questions into a summary note.
 * @returns {{turns: {role:string,content:string}[], summary: string|null, dropped: number}}
 */
export function fitHistory(history, { tokenBudget = DEFAULT_HISTORY_TOKEN_BUDGET } = {}) {
  const all = Array.isArray(history) ? history.filter(validTurn) : [];
  const kept = [];
  let used = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const cost = estimateTextTokens(all[i].content);
    if (used + cost > tokenBudget) break;
    kept.unshift(all[i]);
    used += cost;
  }
  // The model's view must start with a user turn.
  while (kept.length && kept[0].role !== 'user') kept.shift();
  const older = all.slice(0, all.length - kept.length);
  return { turns: kept, summary: summarize(older), dropped: older.length };
}

function summarize(older) {
  const questions = older.filter(turn => turn.role === 'user')
    .map(turn => turn.content.replace(/\s+/g, ' ').trim().slice(0, SUMMARY_ITEM_MAX_CHARS).replace(/"/g, "'"));
  if (!questions.length) return null;
  // Most recent earlier questions matter most: fill from the newest back, then restore chronological order.
  const picked = [];
  let length = 0;
  for (let i = questions.length - 1; i >= 0; i--) {
    const item = `"${questions[i]}"`;
    if (length + item.length + 2 > SUMMARY_MAX_CHARS) break;
    picked.unshift(item);
    length += item.length + 2;
  }
  return picked.length ? `Earlier in this conversation the user asked: ${picked.join('; ')}` : null;
}

/**
 * Drop the oldest prior turns until the request body fits maxBytes (always keeping a user-first order).
 * build(contents) → request body. Throws when even the stateless prompt is too large.
 */
export function fitPromptBytes(build, priorTurns, currentTurn, maxBytes = 16000, tooLarge = 'Prompt too large') {
  let prior = [...priorTurns];
  for (;;) {
    const body = build([...prior, currentTurn]);
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') <= maxBytes) return { body, droppedTurns: priorTurns.length - prior.length };
    if (!prior.length) throw Error(tooLarge);
    prior.shift();
    while (prior.length && prior[0].role !== 'user') prior.shift();
  }
}

/** Gemini contents[] for prior turns. */
export const geminiTurns = turns => (Array.isArray(turns) ? turns : [])
  .filter(validTurn)
  .map(turn => ({ role: turn.role, parts: [{ text: turn.content }] }));

/**
 * @param {object} opts
 * @param {import('./historyStore.js').HistoryStore|null} opts.historyStore
 * @param {null|((q:{userId:string,threadId:string}) => Promise<{role:string,content:string}[]>)} opts.threadHistory
 * @param {number} [opts.tokenBudget]
 */
export function createConversationMemory({ historyStore = null, threadHistory = null, tokenBudget = DEFAULT_HISTORY_TOKEN_BUDGET } = {}) {
  return {
    tokenBudget,
    /**
     * @returns {Promise<{turns, summary, dropped, source:'thread'|'session'|'none', key:string|null}>}
     * key is set only for session (Redis) history: saved threads are appended by the handler for every turn.
     */
    async load({ actor, actorHash, input }) {
      const fromThread = Boolean(threadHistory && actor?.kind === 'user' && input?.threadId);
      const conversationId = input?.conversationId ?? null;
      const key = !fromThread && historyStore && conversationId ? historyKey(actorHash, conversationId) : null;
      const raw = fromThread ? await threadHistory({ userId: actor.userId, threadId: input.threadId })
        : key ? await historyStore.load(key) : [];
      const fitted = fitHistory(raw, { tokenBudget });
      return { ...fitted, source: fromThread ? 'thread' : key ? 'session' : 'none', key };
    },
    /** Record a completed exchange in session history (no-op for saved threads and anonymous single turns). */
    remember(key, question, answer) {
      if (!key || !historyStore) return;
      void historyStore.append(key, [{ role: 'user', content: question }, { role: 'model', content: answer.slice(0, 500) }]);
    },
  };
}
