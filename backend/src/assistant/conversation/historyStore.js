/**
 * historyStore.js
 *
 * Redis List–backed conversation history for the AI assistant.
 *
 * ─── Design ──────────────────────────────────────────────────────────────────
 * Stores up to MAX_TURNS {role, content} pairs per conversation in a Redis
 * List. The history is passed to synthesizeAnswer() as Gemini `contents[]`
 * so the LLM can resolve follow-up questions naturally.
 *
 * ─── Security model ──────────────────────────────────────────────────────────
 * History is UNTRUSTED conversational input, never authoritative facts.
 * - Stored in a *separate* key from ConversationStore's typed-reference hash
 *   (no cross-contamination with lastTool / lastLinkId / etc.)
 * - Each content entry is capped at CONTENT_MAX_CHARS before storage
 * - TTL matches ConversationStore (20 min / 1200 s) so history evicts together
 * - The key is namespaced and scoped to conversationId — no cross-user reads
 * - History is never passed into systemInstruction; it goes into contents[]
 *   (prior turns), where Gemini treats it as user/model dialogue, not rules
 *
 * ─── Failure model ───────────────────────────────────────────────────────────
 * All methods are non-throwing. Any Redis error is silently swallowed and the
 * caller degrades to a stateless single-turn response. The service is never
 * interrupted by a history failure.
 */

// Maximum number of {role,content} entries kept (one user message or one model reply each), so 20 = 10 exchanges.
// How many of them reach the model is decided by the token budget in conversation/memory.js (A3), not by this cap;
// older ones are condensed into a summary note (B5).
const MAX_TURNS   = 20;

// Content is bounded before storing so a long previous answer cannot
// bloat the prompt or allow injection via stored text.
const CONTENT_MAX_CHARS = 500;

// Redis key prefix — separate namespace from conversation state hash.
const PREFIX = 'assistant:v2:history:';

// TTL matches ConversationStore so both expire together (20 minutes).
const TTL_SECONDS = 1200;

// Zod-free validation: only 'user' and 'model' are accepted roles.
const VALID_ROLES = new Set(['user', 'model']);

function isValidTurn(turn) {
  return (
    turn !== null &&
    typeof turn === 'object' &&
    VALID_ROLES.has(turn.role) &&
    typeof turn.content === 'string' &&
    turn.content.length > 0 &&
    turn.content.length <= CONTENT_MAX_CHARS
  );
}

/**
 * Owner-scoped history key. History must never be readable by guessing or
 * replaying another user's conversationId, so the key binds the conversation
 * to the HMAC owner hash (user id, or guest network key) of the caller.
 */
export function historyKey(ownerHash, conversationId) {
  if (typeof ownerHash !== 'string' || !/^[a-f0-9]{16,128}$/.test(ownerHash)) throw new Error('Invalid history owner');
  if (typeof conversationId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(conversationId)) throw new Error('Invalid conversation ID');
  return `${ownerHash}:${conversationId}`;
}

export class HistoryStore {
  /**
   * @param {{ client: import('ioredis').Redis, prefix?: string }} options
   */
  constructor({ client, prefix = PREFIX }) {
    this.client = client;
    this.prefix = prefix;
  }

  /**
   * Load the conversation history for a given conversationId.
   * Returns an array of { role: 'user'|'model', content: string } objects,
   * oldest-first, ready to pass as Gemini `contents[]` prior turns.
   *
   * Returns [] on any error or if no history exists yet.
   *
   * @param {string} conversationId
   * @returns {Promise<Array<{role:'user'|'model', content:string}>>}
   */
  async load(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') return [];
    try {
      const key = this.prefix + conversationId;
      // LRANGE 0 -1 returns all entries in insertion order (oldest first).
      const raw = await this.client.lrange(key, 0, -1);
      const turns = [];
      for (const item of raw) {
        let turn;
        try { turn = JSON.parse(item); } catch { continue; }
        // Discard any entry that fails validation — protects against corrupt
        // Redis data or a future format change.
        if (isValidTurn(turn)) turns.push({ role: turn.role, content: turn.content });
      }
      return turns;
    } catch {
      // Redis unavailability is non-fatal. Return empty → stateless turn.
      return [];
    }
  }

  /**
   * Append a completed exchange (user message + model reply) to history.
   * Automatically trims to MAX_TURNS and refreshes the TTL.
   *
   * Silently ignores invalid turns and Redis errors.
   *
   * @param {string} conversationId
   * @param {{ role:'user'|'model', content:string }[]} turns
   */
  async append(conversationId, turns) {
    if (!conversationId || typeof conversationId !== 'string') return;
    // Validate and sanitise each turn before storing.
    const safe = turns
      .filter(t => t && VALID_ROLES.has(t.role) && typeof t.content === 'string' && t.content.trim())
      .map(t => ({ role: t.role, content: t.content.trim().slice(0, CONTENT_MAX_CHARS) }))
      .filter(t => t.content.length > 0);
    if (!safe.length) return;
    try {
      const key = this.prefix + conversationId;
      const pipeline = this.client.pipeline();
      for (const turn of safe) {
        pipeline.rpush(key, JSON.stringify(turn));
      }
      // Keep list bounded: trim to the last MAX_TURNS entries after pushing.
      pipeline.ltrim(key, -MAX_TURNS, -1);
      // Refresh TTL on every write so an active conversation never expires.
      pipeline.expire(key, TTL_SECONDS);
      await pipeline.exec();
    } catch {
      // History append failure is non-fatal — the answer was already returned.
    }
  }

  /**
   * Delete the history for a conversationId (e.g. on explicit reset).
   * Silently ignores errors.
   *
   * @param {string} conversationId
   */
  async clear(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') return;
    try { await this.client.del(this.prefix + conversationId); } catch {}
  }
}
