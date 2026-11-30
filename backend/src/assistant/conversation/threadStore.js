import { z } from 'zod';

/**
 * Saved assistant conversations ("threads") for signed-in users.
 *
 *  • Ownership: every query is scoped by user_id. A thread ID belonging to
 *    another user behaves exactly like a missing thread.
 *  • Expiry: a thread lives `retentionDays` after its LAST activity (sliding).
 *    Expired threads are invisible at once and deleted by purgeExpired().
 *  • Bounds: at most `maxThreads` per user (oldest pruned) and `maxMessages`
 *    per thread (oldest messages pruned), message text ≤ 10 000 characters.
 *  • Privacy: messages store display text and a small allow-listed `meta`
 *    (code, outcome, tool, sources, suggestions). Raw tool data, QR images and
 *    confirmation tokens are never persisted.
 *
 * Raw SQL keeps this independent of a regenerated Prisma client.
 */

const uuid = z.uuid();
const DAY = 86_400_000;
const MAX_CONTENT = 10_000;

export class ThreadNotFoundError extends Error {
  constructor() { super('Conversation not found'); this.code = 'THREAD_NOT_FOUND'; }
}

/** Deterministic title from the first user message (no extra model call). */
export function threadTitle(message) {
  const text = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return 'New conversation';
  return text.length > 80 ? `${text.slice(0, 79).trimEnd()}…` : text;
}

const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : undefined);

/** Allow-list of response fields kept for redisplay. */
export function messageMeta(response = {}) {
  const sources = Array.isArray(response.sources) ? response.sources.slice(0, 12).flatMap(source => {
    const href = text(source?.href, 500);
    if (!href || !href.startsWith('/')) return [];
    return [{ ...(Number.isInteger(source.ref) ? { ref: source.ref } : {}), title: text(source.title, 150) || 'Product guide', href, ...(source.sectionId ? { sectionId: text(source.sectionId, 100) } : {}) }];
  }) : [];
  const meta = {
    ...(response.code ? { code: text(response.code, 60) } : {}),
    ...(response.outcome ? { outcome: text(response.outcome, 40) } : {}),
    ...(response.tool ? { tool: text(response.tool, 48) } : {}),
    ...(sources.length ? { sources } : {}),
  };
  const suggestions = Array.isArray(response.suggestions) ? response.suggestions.filter(item => typeof item === 'string').slice(0, 4).map(item => item.slice(0, 100)) : [];
  if (suggestions.length) meta.suggestions = suggestions;
  return meta;
}

const rowThread = row => ({
  id: row.id, title: row.title, messageCount: Number(row.message_count),
  createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
});
const rowMessage = row => ({ id: String(row.id), role: row.role, content: row.content, createdAt: new Date(row.created_at).toISOString(), ...(row.meta && typeof row.meta === 'object' ? row.meta : {}) });

export class ThreadStore {
  constructor({ db, retentionDays = 30, maxThreads = 100, maxMessages = 200, now = () => new Date() }) {
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) throw Error('retentionDays must be 1–365');
    if (!Number.isInteger(maxThreads) || maxThreads < 1 || maxThreads > 1000) throw Error('maxThreads must be 1–1000');
    if (!Number.isInteger(maxMessages) || maxMessages < 10 || maxMessages > 2000) throw Error('maxMessages must be 10–2000');
    Object.assign(this, { db, retentionDays, maxThreads, maxMessages, now });
  }

  expiry(from = this.now()) { return new Date(from.getTime() + this.retentionDays * DAY); }

  /**
   * Append messages to a thread, creating it on first use. Returns the thread.
   * Throws ThreadNotFoundError if the ID belongs to another user or has expired.
   */
  async append({ userId, threadId, messages }) {
    if (typeof userId !== 'string' || !userId || !uuid.safeParse(threadId).success) throw new ThreadNotFoundError();
    const clean = (messages ?? []).flatMap(item => {
      const content = typeof item?.content === 'string' ? item.content.trim().slice(0, MAX_CONTENT) : '';
      return ['user', 'assistant'].includes(item?.role) && content ? [{ role: item.role, content, meta: item.meta ?? {} }] : [];
    });
    if (!clean.length) return null;
    const now = this.now(), expires = this.expiry(now);
    const title = threadTitle(clean.find(item => item.role === 'user')?.content ?? clean[0].content);
    return this.db.$transaction(async tx => {
      // Create, or touch an existing live thread owned by this user. The WHERE
      // on the conflict branch makes a foreign or expired ID update nothing.
      const [thread] = await tx.$queryRaw`
        INSERT INTO "AssistantThread" (id, user_id, title, message_count, created_at, updated_at, expires_at)
        VALUES (${threadId}::uuid, ${userId}, ${title}, ${clean.length}, ${now}, ${now}, ${expires})
        ON CONFLICT (id) DO UPDATE SET message_count = "AssistantThread".message_count + EXCLUDED.message_count,
          updated_at = EXCLUDED.updated_at, expires_at = EXCLUDED.expires_at
        WHERE "AssistantThread".user_id = EXCLUDED.user_id AND "AssistantThread".expires_at > ${now}
        RETURNING id, title, message_count, created_at, updated_at, expires_at`;
      if (!thread) throw new ThreadNotFoundError();
      let assistantMessageId = null;
      for (const [index, item] of clean.entries()) {
        // Distinct timestamps keep user → assistant order stable within one append.
        const [saved] = await tx.$queryRaw`INSERT INTO "AssistantMessage" (thread_id, role, content, meta, created_at)
          VALUES (${threadId}::uuid, ${item.role}, ${item.content}, ${JSON.stringify(item.meta)}::jsonb, ${new Date(now.getTime() + index)}) RETURNING id`;
        if (item.role === 'assistant') assistantMessageId = String(saved.id);
      }
      let count = Number(thread.message_count);
      if (count > this.maxMessages) {
        await tx.$executeRaw`DELETE FROM "AssistantMessage" WHERE thread_id = ${threadId}::uuid AND id IN (
          SELECT id FROM "AssistantMessage" WHERE thread_id = ${threadId}::uuid ORDER BY id ASC LIMIT ${count - this.maxMessages})`;
        await tx.$executeRaw`UPDATE "AssistantThread" SET message_count = ${this.maxMessages} WHERE id = ${threadId}::uuid`;
        count = this.maxMessages;
      }
      // Keep the newest maxThreads per user.
      await tx.$executeRaw`DELETE FROM "AssistantThread" WHERE user_id = ${userId} AND id IN (
        SELECT id FROM "AssistantThread" WHERE user_id = ${userId} ORDER BY updated_at DESC, id OFFSET ${this.maxThreads})`;
      return { ...rowThread({ ...thread, message_count: count }), ...(assistantMessageId ? { assistantMessageId } : {}) };
    }, { timeout: 5000, maxWait: 2000 });
  }

  /** Newest-first live threads. `before` is an updatedAt cursor (ISO). */
  async list(userId, { limit = 30, before } = {}) {
    const take = Math.min(Math.max(Number.isInteger(limit) ? limit : 30, 1), 100);
    const cursor = before ? new Date(before) : null;
    if (cursor && Number.isNaN(cursor.getTime())) throw Error('Invalid cursor');
    const rows = await this.db.$queryRaw`
      SELECT id, title, message_count, created_at, updated_at, expires_at FROM "AssistantThread"
      WHERE user_id = ${userId} AND expires_at > ${this.now()} AND (${cursor}::timestamptz IS NULL OR updated_at < ${cursor})
      ORDER BY updated_at DESC, id LIMIT ${take + 1}`;
    const threads = rows.slice(0, take).map(rowThread);
    return { threads, nextCursor: rows.length > take ? threads.at(-1).updatedAt : null, retentionDays: this.retentionDays };
  }

  /** One live thread with its (newest maxMessages) messages, oldest first. */
  async get(userId, threadId) {
    if (!uuid.safeParse(threadId).success) throw new ThreadNotFoundError();
    const [thread] = await this.db.$queryRaw`
      SELECT id, title, message_count, created_at, updated_at, expires_at FROM "AssistantThread"
      WHERE id = ${threadId}::uuid AND user_id = ${userId} AND expires_at > ${this.now()}`;
    if (!thread) throw new ThreadNotFoundError();
    const messages = await this.db.$queryRaw`
      SELECT id, role, content, meta, created_at FROM "AssistantMessage" WHERE thread_id = ${threadId}::uuid ORDER BY id ASC LIMIT ${this.maxMessages}`;
    return { ...rowThread(thread), retentionDays: this.retentionDays, messages: messages.map(rowMessage) };
  }

  /**
   * Last `turns` messages as model history (user/model), for continuing a
   * thread after its short-lived Redis context has expired. Never throws.
   */
  async recentTurns(userId, threadId, { turns = 20, maxChars = 500 } = {}) {
    if (!userId || !uuid.safeParse(threadId).success) return [];
    try {
      const rows = await this.db.$queryRaw`
        SELECT m.role, m.content FROM "AssistantMessage" m JOIN "AssistantThread" t ON t.id = m.thread_id
        WHERE m.thread_id = ${threadId}::uuid AND t.user_id = ${userId} AND t.expires_at > ${this.now()}
        ORDER BY m.id DESC LIMIT ${turns}`;
      return rows.reverse().map(row => ({ role: row.role === 'assistant' ? 'model' : 'user', content: row.content.slice(0, maxChars) }));
    } catch { return []; }
  }

  async rename(userId, threadId, title) {
    const clean = threadTitle(title);
    if (!uuid.safeParse(threadId).success) throw new ThreadNotFoundError();
    const [row] = await this.db.$queryRaw`UPDATE "AssistantThread" SET title = ${clean}
      WHERE id = ${threadId}::uuid AND user_id = ${userId} AND expires_at > ${this.now()}
      RETURNING id, title, message_count, created_at, updated_at, expires_at`;
    if (!row) throw new ThreadNotFoundError();
    return rowThread(row);
  }

  async remove(userId, threadId) {
    if (!uuid.safeParse(threadId).success) throw new ThreadNotFoundError();
    const deleted = await this.db.$executeRaw`DELETE FROM "AssistantThread" WHERE id = ${threadId}::uuid AND user_id = ${userId}`;
    if (!deleted) throw new ThreadNotFoundError();
  }

  async removeAll(userId) {
    return Number(await this.db.$executeRaw`DELETE FROM "AssistantThread" WHERE user_id = ${userId}`);
  }

  /** Delete expired threads (messages cascade). Bounded batches. */
  async purgeExpired({ batch = 500 } = {}) {
    return Number(await this.db.$executeRaw`DELETE FROM "AssistantThread" WHERE id IN (
      SELECT id FROM "AssistantThread" WHERE expires_at <= ${this.now()} LIMIT ${batch})`);
  }
}
