import express from 'express';
import { performance } from 'node:perf_hooks';
import { validateAssistantRequest } from './request.js';
import { requestLifecycle } from './lifecycle.js';
import { AssistantGatewayError, sendGatewayError } from './errors.js';
import { withStageTimings, timed, recordStage, currentTimings, serverTimingHeader, timingSummary } from '../telemetry/stages.js';
import { logger } from '../../telemetry/logger.js';
import { feedbackInput } from '../conversation/feedbackStore.js';

function logTiming(context, startedAt, outcome, route) {
  recordStage('total', performance.now() - startedAt, outcome);
  try {
    logger.info('assistant.request.timing', {
      request_id: context.requestId, outcome,
      duration_ms: Math.round(performance.now() - startedAt),
      assistant_stages: timingSummary(),
      ...(route?.category ? { assistant_category: route.category } : {}),
      ...(route?.intent ? { assistant_intent: route.intent } : {}),
    });
  } catch { /* Telemetry never affects the response. */ }
}

export function createAssistantGateway({ settings, getAdmission, resolveIdentity, handler, getThreads, getFeedback, capabilities = {} }) {
  const router = express.Router();

  // Public configuration only: no identity, DB, Redis or provider work for discovery.
  router.get('/capabilities', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ uiVersion: 2, enabled: settings.enabled, tools: settings.enabled && capabilities.tools === true,
      knowledge: settings.enabled && capabilities.knowledge === true,
      conversation: settings.enabled && capabilities.conversation === true,
      streaming: settings.enabled && capabilities.streaming === true,
      ...(getFeedback ? { feedback: settings.enabled } : {}),
      ...(capabilities.history ? { history: settings.enabled && Boolean(getThreads), historyRetentionDays: capabilities.historyRetentionDays } : {}) });
  });

  const guard = (req, res, next) => {
    if (!settings.enabled) return next(new AssistantGatewayError('ASSISTANT_DISABLED', 503, 'The new assistant is not enabled.'));
    if (!req.is('application/json')) return next(new AssistantGatewayError('JSON_REQUIRED', 415, 'Use application/json for assistant requests.'));
    next();
  };
  const json = express.json({ limit: '16kb', strict: true, inflate: false });

  // ── Saved conversations (signed-in users only) ─────────────────────────────
  // List / open / rename / delete / clear. Same edge rate limits as chat; every
  // store call is scoped to the authenticated user, so a foreign or expired
  // thread ID is indistinguishable from a missing one (404).
  if (getThreads) {
    const enabled = (_req, _res, next) => next(settings.enabled ? undefined : new AssistantGatewayError('ASSISTANT_DISABLED', 503, 'The new assistant is not enabled.'));
    const notFound = error => (error?.code === 'THREAD_NOT_FOUND' ? new AssistantGatewayError('THREAD_NOT_FOUND', 404, 'This conversation does not exist or has expired.') : error);
    const threadRoute = work => (req, res, next) => withStageTimings(async () => {
      const context = req.assistant;
      try {
        const admission = await context.wait(getAdmission());
        await admission.edge(req.ip, context);
        const actor = await context.wait(resolveIdentity(req.headers.authorization, context.signal));
        if (actor.kind !== 'user') throw new AssistantGatewayError('AUTH_REQUIRED', 401, 'Sign in to see your conversation history.');
        const data = await context.wait(work({ req, actor, threads: await getThreads() }));
        context.signal.throwIfAborted();
        if (!res.headersSent && !res.destroyed) res.json({ success: true, data: data ?? {}, requestId: context.requestId });
      } catch (error) { next(notFound(error)); }
    });
    const lifecycle = requestLifecycle(settings.deadlineMs);
    router.get('/threads', lifecycle, enabled, threadRoute(({ req, actor, threads }) => {
      const limit = req.query.limit === undefined ? 30 : Number(req.query.limit);
      const before = req.query.before;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (before !== undefined && (typeof before !== 'string' || Number.isNaN(Date.parse(before))))) {
        throw new AssistantGatewayError('INVALID_REQUEST', 400, 'Use limit 1–100 and an ISO date cursor.');
      }
      return threads.list(actor.userId, { limit, before });
    }));
    router.get('/threads/:threadId', lifecycle, enabled, threadRoute(({ req, actor, threads }) => threads.get(actor.userId, req.params.threadId)));
    router.patch('/threads/:threadId', lifecycle, enabled, guard, json, threadRoute(({ req, actor, threads }) => {
      const title = req.body?.title;
      if (typeof title !== 'string' || !title.trim() || title.length > 120 || Object.keys(req.body).length !== 1) throw new AssistantGatewayError('INVALID_REQUEST', 400, 'Provide a title of 1–120 characters.');
      return threads.rename(actor.userId, req.params.threadId, title);
    }));
    router.delete('/threads/:threadId', lifecycle, enabled, threadRoute(async ({ req, actor, threads }) => { await threads.remove(actor.userId, req.params.threadId); return { deleted: 1 }; }));
    router.delete('/threads', lifecycle, enabled, threadRoute(async ({ actor, threads }) => ({ deleted: await threads.removeAll(actor.userId) })));

    // Answer feedback (thumbs). Server derives identity; the store only accepts
    // an assistant message in a live thread owned by that user.
    if (getFeedback) {
      router.post('/feedback', lifecycle, enabled, guard, json, threadRoute(async ({ req, actor }) => {
        const parsed = feedbackInput.safeParse(req.body);
        if (!parsed.success) throw new AssistantGatewayError('INVALID_REQUEST', 400, 'Provide messageId, rating (up|down) and an optional reason and comment.');
        let saved;
        try { saved = await (await getFeedback()).submit(actor.userId, parsed.data); }
        catch (error) {
          if (error?.code === 'FEEDBACK_RATE_LIMIT') throw new AssistantGatewayError('FEEDBACK_RATE_LIMIT', 429, 'Too much feedback right now. Please try again later.');
          throw error;
        }
        if (!saved) throw new AssistantGatewayError('MESSAGE_NOT_FOUND', 404, 'This answer does not exist or has expired.');
        return saved;
      }));
    }
  }

  // Shared admission: validation → edge limits → identity → actor limits.
  async function admit(req, context) {
    const input = validateAssistantRequest(req.body);
    const admission = await timed('admission.connect', () => context.wait(getAdmission()));
    await timed('admission.edge', () => admission.edge(req.ip, context));
    const actor = await timed('identity', () => context.wait(resolveIdentity(req.headers.authorization, context.signal)));
    await timed('admission.actor', () => admission.actor(actor, input.conversationId, context));
    context.signal.throwIfAborted();
    return { input, actor };
  }
  const handlerContext = (context, input, actor) => ({ input, actor, requestId: context.requestId, networkKey: context.networkKey, signal: context.signal, deadlineAt: context.deadlineAt });

  router.post('/chat', requestLifecycle(settings.deadlineMs), guard, json, (req, res, next) => withStageTimings(async () => {
    const context = req.assistant, startedAt = performance.now();
    let outcome = 'error', route;
    try {
      const { input, actor } = await admit(req, context);
      if (!handler) throw new AssistantGatewayError('ASSISTANT_NOT_READY', 503, 'The new assistant is being prepared. Please use the existing assistant for now.');
      const result = await timed('handler', () => context.wait(handler(handlerContext(context, input, actor))));
      context.signal.throwIfAborted();
      const { httpStatus = 200, ...payload } = result;
      route = { category: payload.category };
      if (![200, 400, 401, 403, 404, 409, 410, 422, 429, 503, 504].includes(httpStatus)) throw new Error('Unsupported assistant response status');
      outcome = httpStatus < 400 ? 'ok' : 'rejected';
      if (!res.headersSent && !res.destroyed) {
        res.set('Server-Timing', serverTimingHeader(currentTimings()));
        res.status(httpStatus).json({ ...payload, requestId: context.requestId });
      }
    } catch (error) { next(error); }
    finally { logTiming(context, startedAt, outcome, route); }
  }));

  // ── Streaming SSE endpoint ─────────────────────────────────────────────────
  // POST /stream — identical admission and identity checks as /chat.
  // Response: text/event-stream, one JSON object per "data:" line:
  //   data: {"type":"delta","text":"..."}
  //   data: {"type":"done", ...full response envelope...}
  //   data: {"type":"error","code":"...","message":"...","httpStatus":N}
  router.post('/stream', requestLifecycle(settings.deadlineMs), guard, json, (req, res, next) => withStageTimings(async () => {
    const context = req.assistant, startedAt = performance.now();
    let outcome = 'error', route;
    try {
      // Admission/identity failures are returned as normal JSON errors with
      // proper HTTP status codes (429, 401 …) before the stream opens.
      const { input, actor } = await admit(req, context);
      if (!handler) throw new AssistantGatewayError('ASSISTANT_NOT_READY', 503, 'The new assistant is being prepared.');

      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'Connection': 'keep-alive',
        // Disable proxy buffering (nginx, Vercel, etc.) so chunks reach the client immediately.
        'X-Accel-Buffering': 'no',
        'X-Request-Id': context.requestId,
      });
      res.flushHeaders();

      const write = event => {
        if (res.destroyed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify(event)}\n\n`);
        if (typeof res.flush === 'function') res.flush();
      };
      let first = true;
      // Every message is routed by the same handler as /chat. Only knowledge
      // answers produce deltas; tools/simple replies arrive as one done event.
      const onDelta = text => {
        if (typeof text !== 'string' || !text) return;
        if (first) { recordStage('first_token', performance.now() - startedAt); first = false; }
        write({ type: 'delta', text });
      };
      const result = await timed('handler', () => context.wait(handler({ ...handlerContext(context, input, actor), onDelta })));
      context.signal.throwIfAborted();
      const { httpStatus = 200, ...payload } = result;
      route = { category: payload.category };
      write({ type: 'done', ...payload, httpStatus, requestId: context.requestId, timing: currentTimings().map(({ stage, ms }) => ({ stage, ms: Math.round(ms) })) });
      if (!res.destroyed) res.end();
      outcome = httpStatus < 400 ? 'ok' : 'rejected';
    } catch (error) {
      if (res.headersSent) {
        // Headers already sent — emit error event and close cleanly.
        if (!res.destroyed) {
          const known = error instanceof AssistantGatewayError;
          res.write(`data: ${JSON.stringify({ type: 'error', code: known ? error.code : 'ASSISTANT_UNAVAILABLE', message: known ? error.message : 'The assistant is temporarily unavailable.', httpStatus: known ? error.status : 503 })}\n\n`);
          res.end();
        }
      } else {
        next(error);
      }
    } finally { logTiming(context, startedAt, outcome, route); }
  }));

  router.use((error, req, res, _next) => {
    if (error.type === 'encoding.unsupported') error = new AssistantGatewayError('UNSUPPORTED_ENCODING', 415, 'Compressed assistant request bodies are not supported.');
    sendGatewayError(res, error, req.assistant?.requestId);
  });
  return router;
}
