import { z } from 'zod';
import client from 'prom-client';
import { metricsRegistry } from '../../telemetry/metrics.js';

/**
 * Feedback on saved assistant answers.
 *
 *  • Ownership is enforced in the SQL itself: the target must be an ASSISTANT
 *    message in a live thread owned by the caller. Anything else behaves like
 *    a missing target (null → 404), so IDs of other users' answers leak nothing.
 *  • One vote per (user, answer). Re-submitting updates that vote (idempotent).
 *  • A per-user hourly cap bounds abuse; the same user can never move an
 *    answer's aggregate by more than one vote.
 *  • The stored snapshot is allow-listed routing metadata (code, outcome, tool,
 *    source article paths) — never message text, so it survives thread expiry
 *    without retaining conversation content.
 *  • A negative rating is a signal, not proof the answer was wrong.
 */
export const FEEDBACK_REASONS = ['incorrect', 'incomplete', 'irrelevant', 'outdated', 'missing_feature', 'tool_failure', 'poor_explanation', 'other'];

export const feedbackInput = z.object({
  messageId: z.string().regex(/^[1-9]\d{0,17}$/),
  rating: z.enum(['up', 'down']),
  reason: z.enum(FEEDBACK_REASONS).optional(),
  comment: z.string().trim().max(500).optional(),
}).strict().refine(value => value.rating === 'down' || (value.reason === undefined), { message: 'reason is only valid for a down rating' });

export class FeedbackRateLimitError extends Error {
  constructor() { super('Too much feedback submitted recently'); this.code = 'FEEDBACK_RATE_LIMIT'; }
}

const feedbackTotal = new client.Counter({
  name: 'pburls_assistant_feedback_total',
  help: 'Assistant answer feedback submissions',
  labelNames: ['rating', 'reason'],
  registers: [metricsRegistry],
});

function snapshotOf(meta) {
  const source = meta && typeof meta === 'object' ? meta : {};
  const short = (value, max) => (typeof value === 'string' ? value.slice(0, max) : undefined);
  const paths = Array.isArray(source.sources) ? source.sources.slice(0, 12).map(item => short(item?.href, 200)).filter(Boolean) : [];
  return {
    ...(short(source.code, 60) ? { code: short(source.code, 60) } : {}),
    ...(short(source.outcome, 40) ? { outcome: short(source.outcome, 40) } : {}),
    ...(short(source.tool, 48) ? { tool: short(source.tool, 48) } : {}),
    ...(paths.length ? { sources: paths } : {}),
  };
}

export class FeedbackStore {
  constructor({ db, hourlyLimit = 60, now = () => new Date() }) {
    if (!Number.isInteger(hourlyLimit) || hourlyLimit < 1 || hourlyLimit > 1000) throw Error('hourlyLimit must be 1–1000');
    Object.assign(this, { db, hourlyLimit, now });
  }

  /** @returns {Promise<{messageId:string,rating:string,reason:string|null}|null>} null = target not found for this user. */
  async submit(userId, raw) {
    const input = feedbackInput.parse(raw);
    if (typeof userId !== 'string' || !userId) return null;
    const now = this.now();
    const messageId = BigInt(input.messageId);
    const reason = input.rating === 'down' ? input.reason ?? null : null;
    const comment = input.comment ? input.comment : null;

    const [target] = await this.db.$queryRaw`
      SELECT m.id, m.meta FROM "AssistantMessage" m JOIN "AssistantThread" t ON t.id = m.thread_id
      WHERE m.id = ${messageId} AND m.role = 'assistant' AND t.user_id = ${userId} AND t.expires_at > ${now}`;
    if (!target) return null;

    // Updating an existing vote does not count against the cap.
    const [{ recent, existing }] = await this.db.$queryRaw`
      SELECT count(*) FILTER (WHERE updated_at > ${new Date(now.getTime() - 3_600_000)})::int AS recent,
             count(*) FILTER (WHERE message_id = ${messageId})::int AS existing
      FROM "AssistantFeedback" WHERE user_id = ${userId}`;
    if (!existing && recent >= this.hourlyLimit) throw new FeedbackRateLimitError();

    const snapshot = JSON.stringify(snapshotOf(target.meta));
    const [row] = await this.db.$queryRaw`
      INSERT INTO "AssistantFeedback" (user_id, message_id, rating, reason, comment, snapshot, created_at, updated_at)
      VALUES (${userId}, ${messageId}, ${input.rating}, ${reason}, ${comment}, ${snapshot}::jsonb, ${now}, ${now})
      ON CONFLICT (user_id, message_id) DO UPDATE
        SET rating = EXCLUDED.rating, reason = EXCLUDED.reason, comment = EXCLUDED.comment, updated_at = EXCLUDED.updated_at
      RETURNING message_id, rating, reason`;
    try { feedbackTotal.inc({ rating: row.rating, reason: row.reason ?? 'none' }); } catch { /* metrics only */ }
    return { messageId: String(row.message_id), rating: row.rating, reason: row.reason };
  }

  /** The caller's own votes for the given answer IDs, so the UI can show the chosen state. */
  async mine(userId, messageIds) {
    const ids = (messageIds ?? []).filter(id => /^[1-9]\d{0,17}$/.test(id)).slice(0, 200).map(BigInt);
    if (!userId || !ids.length) return {};
    const rows = await this.db.$queryRaw`SELECT message_id, rating FROM "AssistantFeedback" WHERE user_id = ${userId} AND message_id = ANY(${ids}::bigint[])`;
    return Object.fromEntries(rows.map(row => [String(row.message_id), row.rating]));
  }
}
