/**
 * assistant.controller.js
 *
 * Thin HTTP adapter between Express and the assistant handler.js pipeline.
 *
 * ─── What changed (and why) ──────────────────────────────────────────────────
 * The original controller was 893 lines of hardcoded if/else keyword matching
 * (synthesizeResponse, navKeywords, lowerMsg.includes("refund"), etc.).
 *
 * That pattern:
 *   ❌ Missed paraphrased queries ("trim this URL", "how much does it cost?")
 *   ❌ Responded with stale hard-coded copy that drifted from real docs
 *   ❌ Duplicated intent routing that now lives in handler.js + queryRouter.js
 *   ❌ Bypassed the LLM classifier, RAG retrieval, and synthesis pipeline
 *
 * This file is now a pure HTTP adapter. All intelligence lives in:
 *   handler.js        → routing + tool execution
 *   grounding.js      → RAG retrieval + synthesis
 *   queryRouter.js    → regex + LLM classifier
 *
 * ─── Response normalisation ───────────────────────────────────────────────────
 * The new handler returns a typed { code, message, data, ... } object.
 * This adapter maps it to the legacy envelope shape:
 *   { success, type, message, data, latencyMs, suggestions }
 * …so the existing frontend keeps working without any UI changes.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { randomUUID } from 'node:crypto';
import { syncKnowledgeBase } from '../mcp/knowledge/index.js';
import { dynamicKnowledgeRegistry } from '../mcp/knowledge/dynamicRegistry.js';
import { assistantHandler } from '../assistant/index.js';

// ─── Response normaliser ──────────────────────────────────────────────────────
// Maps the handler's typed result object to the v1 envelope shape.
// The UI reads `type`, `message`, `data`, `success`, and `suggestions`.
// New fields (code, sources, usage, answerMode) are forwarded transparently.
function normaliseResponse(result, startTime) {
  const latencyMs = Date.now() - startTime;

  // Map handler codes → legacy type strings the frontend already knows.
  const TYPE_MAP = {
    GROUNDED_ANSWER:          'KNOWLEDGE_RAG',
    TOOL_RESULT:              'ACTION_TOOL',
    CONFIRMATION_REQUIRED:    'CONFIRM_REQUIRED',
    KNOWLEDGE_NOT_READY:      'KNOWLEDGE_NOT_READY',
    INSUFFICIENT_EVIDENCE:    'KNOWLEDGE_NOT_FOUND',
    UNSUPPORTED_OPERATION:    'UNSUPPORTED',
    TOOL_NOT_READY:           'TOOL_NOT_READY',
  };

  const type = TYPE_MAP[result.code] ?? result.code ?? 'ASSISTANT_RESPONSE';

  // Default suggestion chips — keep the UI helpful even if the handler
  // does not emit specific suggestions (tool/knowledge results don't).
  const suggestions = result.suggestions ?? defaultSuggestions(result.code);

  return {
    success:     result.success ?? (result.httpStatus ? result.httpStatus < 400 : true),
    type,
    code:        result.code,
    message:     result.message ?? '',
    data:        result.data   ?? undefined,
    sources:     result.sources ?? undefined,
    usage:       result.usage   ?? undefined,
    latencyMs,
    suggestions,
    // Conversation context is passed through for the UI's history panel.
    ...(result.conversation ? { conversation: result.conversation } : {}),
  };
}

function defaultSuggestions(code) {
  if (code === 'GROUNDED_ANSWER') {
    return [
      'Show my subscription plan',
      'How to configure custom domain?',
      'Show my top performing links',
    ];
  }
  return [
    'Create a short link',
    'Show subscription plans & limits',
    'How to configure custom domain CNAME?',
    'Show my top performing links',
  ];
}

// ─── Main chat handler ────────────────────────────────────────────────────────
/**
 * POST /api/assistant/chat
 *
 * Validates the request, resolves actor identity from the JWT (if present),
 * delegates all intent routing + execution to the assistant pipeline, and
 * normalises the typed result back to the v1 HTTP envelope.
 */
export const handleAssistantChat = async (req, res, next) => {
  const startTime = Date.now();
  try {
    const { message, tone = 'concise', pageContext = '/', conversationId, execution, context } = req.body ?? {};

    // ── Basic input validation ──────────────────────────────────────────────
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Message is required and must be a non-empty string.' });
    }
    if (message.length > 2000) {
      return res.status(400).json({ success: false, error: 'Message must be 2000 characters or fewer.' });
    }

    // ── Resolve actor identity ──────────────────────────────────────────────
    // req.user is set by optionalAuthMiddleware; translate to the handler's
    // typed actor format without re-verifying the token (already done by MW).
    const actor = resolveActorFromReq(req);

    // ── Build handler input ─────────────────────────────────────────────────
    const input = {
      message: message.trim(),
      tone:    ['concise', 'technical', 'friendly'].includes(tone) ? tone : 'concise',
      pageContext: typeof pageContext === 'string' ? pageContext : '/',
      ...(conversationId ? { conversationId } : {}),
      ...(execution      ? { execution }      : {}),
      ...(context        ? { context }         : {}),
    };

    // ── Delegate to the assistant pipeline ─────────────────────────────────
    // All routing (regex → LLM classifier → tool/knowledge dispatch) happens
    // inside assistantHandler. This controller is intentionally dumb.
    const requestId = randomUUID();
    const networkKey = req.ip ?? 'unknown';
    // Same lifecycle guarantees as the v2 gateway: a hard deadline, and
    // provider/tool work is cancelled when the client disconnects.
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', onClose);
    const deadline = setTimeout(() => controller.abort(), LEGACY_DEADLINE_MS);
    deadline.unref?.();
    let result;
    try {
      result = await assistantHandler({ input, actor, requestId, networkKey, signal: controller.signal, deadlineAt: Date.now() + LEGACY_DEADLINE_MS });
    } finally {
      clearTimeout(deadline);
      res.off('close', onClose);
    }
    if (res.headersSent || res.destroyed) return;
    if (controller.signal.aborted) {
      return res.status(504).json({ success: false, type: 'REQUEST_TIMEOUT', code: 'REQUEST_TIMEOUT', message: 'The assistant took too long. Please try again.', requestId });
    }

    // ── Normalise and respond ───────────────────────────────────────────────
    const { httpStatus = 200, ...payload } = normaliseResponse(result, startTime);
    return res.status(httpStatus).json({ ...payload, requestId });

  } catch (error) {
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      if (!res.headersSent && !res.destroyed) return res.status(504).json({ success: false, type: 'REQUEST_TIMEOUT', code: 'REQUEST_TIMEOUT', message: 'The assistant took too long. Please try again.' });
      return;
    }
    next(error);
  }
};

const LEGACY_DEADLINE_MS = 30000;

// ─── Sync knowledge base ──────────────────────────────────────────────────────
/**
 * POST /api/assistant/sync  (admin-authenticated)
 * Triggers a manual re-index of the knowledge corpus.
 */
export const syncKnowledgeBaseController = async (req, res, next) => {
  try {
    await syncKnowledgeBase();
    res.status(200).json({
      success: true,
      message: 'Knowledge base synchronized and re-indexed successfully.',
      syncedAt: dynamicKnowledgeRegistry.lastSyncedAt,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Translate the Express req.user (set by optionalAuthMiddleware) into the
 * handler's typed actor object without duplicating JWT verification.
 *
 * The handler expects:
 *   { kind: 'guest' }
 *   { kind: 'user', userId, role, sessionId, tokenVersion, writeEligible }
 */
function resolveActorFromReq(req) {
  const user = req.user ?? null;
  if (!user) return Object.freeze({ kind: 'guest' });
  return Object.freeze({
    kind:          'user',
    userId:        String(user.id),
    role:          user.role ?? 'USER',
    sessionId:     user.sessionId ?? null,
    tokenVersion:  user.tokenVersion ?? 0,
    // Write operations require a fresh session-bound token (not just a JWT).
    // The middleware sets writeEligible; fall back to false for safety.
    writeEligible: user.writeEligible ?? false,
  });
}
