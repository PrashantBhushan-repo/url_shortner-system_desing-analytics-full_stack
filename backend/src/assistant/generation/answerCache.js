/**
 * answerCache.js: release-scoped cache of grounded answers (docs/assistant/IMPROVEMENT_PLAN.md, B3).
 *
 * Many people ask the same help question ("How do I make a QR code?"). Without a cache, every one of them pays for a
 * full LLM generation. Help answers come only from the approved, versioned documentation, so the same question over
 * the same evidence with the same prompt gives an equivalent answer: it can be served from Redis instead.
 *
 * ─── What makes an entry valid (all part of the key) ──────────────────────────
 *   - knowledge release id   a new release (docs changed) can never serve an old answer
 *   - evidence section ids   retrieval still runs; a different evidence set is a different entry
 *   - provider fingerprint   model + prompt text + output limit; changing any of them starts fresh
 *   - normalised question, tone, current page
 *
 * ─── What is never cached ─────────────────────────────────────────────────────
 *   - turns with conversation history (follow-ups depend on earlier messages)
 *   - fallback answers (provider failed; the approved-text fallback is not a model answer)
 *   - anything from tools or account data (this cache is only used by the knowledge path)
 *
 * Entries hold the answer text, the cited section ids and refs, or an abstention marker. No user id, actor hash or
 * conversation id is stored, and the key is a SHA-256, so the question text is not readable from Redis keys.
 *
 * ─── Failure model ────────────────────────────────────────────────────────────
 * Non-throwing: a Redis error or malformed entry counts as a miss and the normal LLM path runs.
 */
import { createHash } from 'node:crypto';
import client from 'prom-client';
import { metricsRegistry } from '../../telemetry/metrics.js';

const PREFIX = 'assistant:v2:answer:';
const MAX_ENTRY_BYTES = 16_384;

const lookups = new client.Counter({
  name: 'pburls_assistant_answer_cache_total',
  help: 'Grounded-answer cache lookups and stores (B3). result: hit | miss | store | error',
  labelNames: ['result'],
  registers: [metricsRegistry],
});
const count = result => { try { lookups.inc({ result }); } catch { /* metrics only */ } };

/** Same question, written slightly differently, should share an entry: case, spacing, Unicode form, trailing marks. */
export function normalizeQuestion(question) {
  return String(question ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[\s?.!]+$/u, '');
}

export class AnswerCache {
  /**
   * @param {object} opts
   * @param {import('ioredis').Redis} opts.client
   * @param {number} opts.ttlSeconds  0 disables the cache
   * @param {string} opts.fingerprint provider fingerprint (model + prompt + output limit)
   */
  constructor({ client: redis, ttlSeconds, fingerprint }) {
    this.client = redis;
    this.ttlSeconds = ttlSeconds;
    this.fingerprint = fingerprint;
  }

  get enabled() { return Boolean(this.client && this.ttlSeconds > 0 && this.fingerprint); }

  key({ releaseId, question, tone, pageContext, evidenceIds }) {
    const material = JSON.stringify({ v: 1, f: this.fingerprint, r: releaseId, q: normalizeQuestion(question), t: tone ?? 'concise', p: pageContext ?? '/', e: [...evidenceIds] });
    return PREFIX + createHash('sha256').update(material).digest('hex');
  }

  /** @returns {Promise<null | {abstained:true} | {message:string, cited:{ref:number,id:string}[]}>} */
  async get(key) {
    if (!this.enabled) return null;
    try {
      const raw = await this.client.get(key);
      if (!raw) { count('miss'); return null; }
      const entry = JSON.parse(raw);
      if (entry?.abstained === true) { count('hit'); return { abstained: true }; }
      if (typeof entry?.message !== 'string' || !entry.message || !Array.isArray(entry.cited)
        || !entry.cited.every(c => Number.isInteger(c?.ref) && typeof c?.id === 'string')) { count('error'); return null; }
      count('hit');
      return { message: entry.message, cited: entry.cited };
    } catch { count('error'); return null; }
  }

  async set(key, entry) {
    if (!this.enabled) return;
    try {
      const raw = JSON.stringify(entry);
      if (Buffer.byteLength(raw, 'utf8') > MAX_ENTRY_BYTES) return;
      await this.client.set(key, raw, 'EX', this.ttlSeconds);
      count('store');
    } catch { count('error'); }
  }
}
