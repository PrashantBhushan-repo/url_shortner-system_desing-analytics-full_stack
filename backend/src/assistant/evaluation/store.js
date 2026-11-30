/**
 * Persistence for answer evaluations (raw SQL; independent of the generated client).
 *
 *  • Idempotent: UNIQUE(message_id, evaluator) + ON CONFLICT DO NOTHING means a
 *    retried or duplicated job never double-counts an answer.
 *  • Discovery is an anti-join, not job state: an answer is "pending" exactly
 *    while it has no row for this evaluator version. Losing a queue message
 *    therefore loses nothing; the next scan finds it.
 *  • Privacy: question/answer text is read in memory for scoring and is never
 *    written back. Stored rows hold scores, check results and routing metadata.
 */
const DAY = 86_400_000;

export class EvaluationStore {
  constructor({ db, now = () => new Date() }) { Object.assign(this, { db, now }); }

  /**
   * Oldest-first answers lacking a result for `evaluator`, with their question.
   * Answers that received a thumbs-down are returned first.
   */
  async pending({ evaluator, limit = 50, sinceDays = 7 }) {
    const take = Math.min(Math.max(Number.isInteger(limit) ? limit : 50, 1), 200);
    const since = new Date(this.now().getTime() - Math.min(Math.max(sinceDays, 1), 90) * DAY);
    return this.db.$queryRaw`
      SELECT m.id, m.content AS answer, m.meta, q.content AS question,
             EXISTS (SELECT 1 FROM "AssistantFeedback" f WHERE f.message_id = m.id AND f.rating = 'down') AS has_down
      FROM "AssistantMessage" m
      -- Retention (A8): never read a thread past its expiry, even before the purge job deletes it.
      JOIN "AssistantThread" t ON t.id = m.thread_id AND t.expires_at > ${this.now()}
      LEFT JOIN LATERAL (
        SELECT u.content FROM "AssistantMessage" u
        WHERE u.thread_id = m.thread_id AND u.role = 'user' AND u.id < m.id ORDER BY u.id DESC LIMIT 1) q ON true
      WHERE m.role = 'assistant' AND m.created_at > ${since}
        AND NOT EXISTS (SELECT 1 FROM "AssistantEvaluation" e WHERE e.message_id = m.id AND e.evaluator = ${evaluator})
      ORDER BY has_down DESC, m.id ASC LIMIT ${take}`;
  }

  /** @returns {Promise<boolean>} true when a new row was written. */
  async record({ messageId, evaluator, status, score = null, checks = {}, tags = [], meta = {}, judge = {} }) {
    const short = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);
    const written = await this.db.$executeRaw`
      INSERT INTO "AssistantEvaluation" (message_id, evaluator, status, score, checks, tags, answer_code, answer_outcome, answer_tool,
                                         scores, model, prompt_version, cost_micros, explanation, created_at)
      VALUES (${BigInt(messageId)}, ${evaluator}, ${status}, ${score}, ${JSON.stringify(checks)}::jsonb, ${tags}::text[],
              ${short(meta.code, 60)}, ${short(meta.outcome, 40)}, ${short(meta.tool, 48)},
              ${judge.scores ? JSON.stringify(judge.scores) : null}::jsonb, ${short(judge.model, 60)}, ${short(judge.promptVersion, 40)},
              ${Number.isSafeInteger(judge.costMicros) ? BigInt(judge.costMicros) : null}, ${short(judge.explanation, 400)}, ${this.now()})
      ON CONFLICT (message_id, evaluator) DO NOTHING`;
    return Number(written) === 1;
  }
}
