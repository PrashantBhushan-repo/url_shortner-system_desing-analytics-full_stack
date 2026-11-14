// One in-memory session per mounted identity boundary. Signed-in users with
// history enabled also get a saved thread (server-side, expiring), which can be
// reopened and continued later; guests stay in-tab only.
export function createAssistantSession({ send, isCurrent = () => true, uuid = () => crypto.randomUUID(), now = Date.now, history = false }) {
  const listeners = new Set();
  let disposed = false, active = null;
  // `draft` holds streamed answer text until the final envelope arrives.
  // `conversationId` is short-lived server context; `threadId` is the saved conversation.
  let state = { conversationId: uuid(), threadId: history ? uuid() : null, threadTitle: null, savedCount: 0, messages: [], busy: false, pending: null, retry: null, error: '', notice: '', cooldownUntil: 0, draft: '' };
  const emit = patch => {
    if (disposed || !isCurrent()) return;
    state = { ...state, ...patch };
    listeners.forEach(listener => listener());
  };
  const append = message => [...state.messages, { id: uuid(), ...message }].slice(-60);
  async function execute(payload, { label, appendUser = false } = {}) {
    if (disposed || !isCurrent() || active || now() < state.cooldownUntil) return;
    const controller = new AbortController();
    active = { controller, payload };
    emit({ busy: true, pending: null, retry: null, error: '', notice: '', draft: '', ...(appendUser ? { messages: append({ role: 'user', message: label || payload.message }) } : {}) });
    // Streamed text is batched into at most one render per frame-ish interval.
    let draft = '', flushTimer = null;
    const onDelta = text => {
      if (controller.signal.aborted || typeof text !== 'string') return;
      draft = (draft + text).slice(0, 10000);
      flushTimer ??= setTimeout(() => { flushTimer = null; if (!controller.signal.aborted) emit({ draft }); }, 40);
    };
    try {
      const { answer, status, retryAfter = 0 } = await send(payload, controller.signal, { onDelta });
      if (controller.signal.aborted || disposed || !isCurrent()) return;
      const pending = answer.confirmation ? { ...answer.confirmation, payload } : null;
      const threadPatch = {};
      if (answer.thread?.saved && answer.thread.id === state.threadId) { threadPatch.threadTitle = answer.thread.title || state.threadTitle; threadPatch.savedCount = state.savedCount + 1; }
      if (answer.thread?.notFound && answer.thread.id === state.threadId) {
        // Expired or deleted elsewhere: continue in a fresh saved conversation.
        Object.assign(threadPatch, { threadId: uuid(), threadTitle: null, notice: 'That saved conversation has expired or was deleted. New messages are saved as a new conversation.' });
      }
      // The short-term context hit its turn limit: rotate it, keep the saved thread.
      if (answer.contextLimit && payload.conversationId === state.conversationId) threadPatch.conversationId = uuid();
      emit({ messages: append({ role: 'assistant', ...answer }), pending, draft: '', ...threadPatch,
        retry: [503, 504].includes(status) ? payload : null, cooldownUntil: retryAfter > 0 ? now() + retryAfter * 1000 : 0 });
    } catch (error) {
      if (!controller.signal.aborted && !disposed && isCurrent()) emit({ draft: '', error: error.transport ? error.message : 'The request could not be completed. You can retry the same request safely.', retry: payload });
    } finally {
      clearTimeout(flushTimer);
      if (active?.controller === controller) { active = null; emit({ busy: false, draft: '' }); }
    }
  }
  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getSnapshot: () => state,
    ask(message, pageContext = '/') {
      if (state.pending || typeof message !== 'string' || !message.trim() || message.length > 2000) return;
      // Server decides whether an operation writes. Every request gets a stable retry key.
      return execute({ message: message.trim(), conversationId: state.conversationId, ...(state.threadId ? { threadId: state.threadId } : {}), tone: 'concise', pageContext,
        execution: { idempotencyKey: uuid() } }, { appendUser: true });
    },
    confirm() {
      const pending = state.pending;
      if (!pending || Date.parse(pending.expiresAt) <= now()) { emit({ pending: null, error: 'This preview expired. Ask for the change again.' }); return; }
      return execute({ ...pending.payload, execution: { ...pending.payload.execution, confirmationToken: pending.token } }, { appendUser: true, label: 'Confirm the displayed change' });
    },
    dismiss() { if (!active) emit({ pending: null, error: '' }); },
    retry() { if (state.retry) return execute(state.retry); },
    cancel() {
      if (!active) return;
      const { controller, payload } = active;
      controller.abort(); active = null;
      // Keep any answer text already streamed, clearly marked as incomplete.
      const partial = state.draft;
      emit({ busy: false, pending: null, retry: payload, draft: '',
        ...(partial ? { messages: append({ role: 'assistant', message: partial, code: 'STOPPED', outcome: 'STOPPED', partial: true, sources: [], actions: [], suggestions: [] }) } : {}),
        error: 'Stopped waiting. A submitted action may still have completed. Retry the same request to check safely.' });
    },
    reset() {
      if (active) active.controller.abort(); active = null;
      emit({ conversationId: uuid(), threadId: history ? uuid() : null, threadTitle: null, messages: [], busy: false, pending: null, retry: null, error: '', notice: '', draft: '', cooldownUntil: state.cooldownUntil });
    },
    /** Continue a saved conversation: show its messages, keep appending to it. */
    openThread(thread) {
      if (disposed || !history || typeof thread?.id !== 'string') return;
      if (active) { active.controller.abort(); active = null; }
      const messages = (Array.isArray(thread.messages) ? thread.messages : []).slice(-60).map(message => ({ id: uuid(), ...message }));
      // Fresh short-term context; the server rebuilds memory from the saved thread.
      emit({ conversationId: uuid(), threadId: thread.id, threadTitle: thread.title || null, messages, busy: false, pending: null, retry: null, error: '', notice: '', draft: '' });
    },
    /** A thread was deleted from the history list. */
    forgetThread(id) { if (id && id === state.threadId) this.reset(); },
    dispose() { disposed = true; active?.controller.abort(); active = null; listeners.clear(); }
  };
}

// This is a UI reset key only. The backend independently verifies every identity.
export function assistantIdentityKey(user, token, epoch) {
  if (!token) return `guest:${epoch}`;
  try {
    const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof claims.sessionId === 'string' && claims.sessionId && Number.isInteger(claims.tokenVersion)) return JSON.stringify([epoch, user?.id || claims.userId, claims.sessionId, claims.tokenVersion]);
  } catch { /* A legacy/malformed token gets a conservative reset boundary. */ }
  return JSON.stringify([epoch, user?.id || 'pending', token]);
}
