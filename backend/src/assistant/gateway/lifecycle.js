import { randomUUID } from 'node:crypto';
import { AssistantGatewayError, sendGatewayError } from './errors.js';

export function requestLifecycle(deadlineMs) {
  return (req, res, next) => {
    const requestId = randomUUID();
    const controller = new AbortController();
    const cleanups = new Set();
    let stopped = false;
    const stop = reason => {
      if (stopped) return;
      stopped = true;clearTimeout(timer);
      if (reason) controller.abort(reason);
      req.off('aborted', disconnected);res.off('close', disconnected);res.off('finish', finished);
      for (const cleanup of cleanups) void Promise.resolve().then(cleanup).catch(() => {});
      cleanups.clear();
    };
    const disconnected = () => stop(new AssistantGatewayError('CLIENT_DISCONNECTED', 499, 'Request cancelled.'));
    const finished = () => { stop();if (!req.complete) req.destroy(); };
    const timer = setTimeout(() => {
      const error = new AssistantGatewayError('REQUEST_TIMEOUT', 504, 'The assistant took too long. Please try again.');
      // stop() detaches normal finish listeners; retain socket cleanup for incomplete bodies.
      if (!req.complete) res.once('finish', () => req.destroy());
      stop(error);sendGatewayError(res, error, requestId);
    }, deadlineMs);
    timer.unref?.();
    req.once('aborted', disconnected);res.once('close', disconnected);res.once('finish', finished);
    res.setHeader('X-Request-Id', requestId);res.setHeader('Cache-Control', 'no-store');
    req.assistant = {
      requestId, signal: controller.signal, deadlineAt: Date.now() + deadlineMs,
      onCleanup(fn) { if (stopped) void Promise.resolve().then(fn).catch(() => {});else cleanups.add(fn); },
      async wait(promise) {
        if (controller.signal.aborted) { void Promise.resolve(promise).catch(() => {});throw controller.signal.reason; }
        return new Promise((resolve, reject) => {
          const abort = () => reject(controller.signal.reason);
          controller.signal.addEventListener('abort', abort, { once: true });
          Promise.resolve(promise).then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', abort));
        });
      },
    };
    next();
  };
}
