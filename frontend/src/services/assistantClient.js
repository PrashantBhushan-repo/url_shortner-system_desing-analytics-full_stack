import API, { getAccessToken, getAuthSessionEpoch } from './urlApi.js';

// Client deadline sits just above the server's 30 s request deadline.
const REQUEST_TIMEOUT_MS = 35000;
const TOOL_NAME = /^[a-z][A-Za-z0-9]{2,47}$/;

export function safeInternalHref(value) {
  if (typeof value !== 'string' || value.length > 500 || !value.startsWith('/') || /[\\\s]/.test(value) || [...value].some(char => char.charCodeAt(0) < 32) || value.startsWith('//')) return null;
  try {
    const url = new URL(value, 'https://pburls.invalid');
    if (url.origin !== 'https://pburls.invalid' || (url.pathname !== '/' && !/^\/(?:help|pricing|dashboard|settings|analytics|billing|auth)(?:\/|$)/.test(url.pathname))) return null;
    return url.pathname + url.search + url.hash;
  } catch { return null; }
}

export function safeWebHref(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

const text = (value, max = 500) => typeof value === 'string' ? value.slice(0, max) : '';
// Explicitly exclude bearer confirmation tokens and QR bytes from the visible data view.
export function displayData(value, depth = 0) {
  if (depth > 5) return '[Nested data omitted]';
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return value.slice(0, 2048);
  if (Array.isArray(value)) return value.slice(0, 30).map(item => displayData(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/token|secret|password|qrDataUrl/i.test(key)).slice(0, 40)
    .map(([key, item]) => [key.slice(0, 80), displayData(item, depth + 1)]));
  return null;
}

export function normalizeAssistantResponse(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.message !== 'string' || raw.message.length > 10000 || typeof raw.code !== 'string') throw Error('Unsupported assistant response');
  const sources = (Array.isArray(raw.sources) ? raw.sources : []).slice(0, 12).flatMap(source => {
    const href = safeInternalHref(source?.href);
    const ref = Number.isInteger(source?.ref) && source.ref > 0 && source.ref < 100 ? source.ref : null;
    return href ? [{ title: text(source.title, 150) || 'Product guide', section: text(source.sectionId, 100), href, version: text(source.version, 80), ref }] : [];
  });
  const actions = (Array.isArray(raw.actions) ? raw.actions : []).slice(0, 6).flatMap(action => {
    const href = action?.type === 'navigate' && safeInternalHref(action.href);
    return href ? [{ label: text(action.label, 100) || 'Open page', href }] : [];
  });
  if (raw.outcome === 'AUTH_REQUIRED' && !actions.some(action => action.href.startsWith('/auth'))) actions.push({ label: 'Sign in', href: '/auth' });
  let confirmation = null;
  if (raw.outcome === 'CONFIRM') {
    const data = raw.data;
    if (!data || !['updateLink', 'deactivateLink'].includes(data.action) || !/^[a-f0-9]{64}$/.test(data.confirmationToken || '') ||
      !Number.isFinite(Date.parse(data.expiresAt)) || !data.link || !safeWebHref(data.link.longUrl)) throw Error('Unsupported confirmation preview');
    if (data.action === 'updateLink') {
      const patch = data.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
        Object.keys(patch).some(key => !['longUrl', 'expiresAt'].includes(key)) ||
        ('longUrl' in patch && !safeWebHref(patch.longUrl)) ||
        ('expiresAt' in patch && patch.expiresAt !== null && (typeof patch.expiresAt !== 'string' || !Number.isFinite(Date.parse(patch.expiresAt))))) throw Error('Unsupported confirmation change');
    }
    confirmation = { token: data.confirmationToken, expiresAt: data.expiresAt, action: data.action,
      link: displayData(data.link), patch: displayData(data.patch || {}) };
  }
  const qr = raw.data?.qrDataUrl;
  const suggestions = (Array.isArray(raw.suggestions) ? raw.suggestions : []).slice(0, 4)
    .flatMap(item => typeof item === 'string' && item.trim() ? [item.trim().slice(0, 100)] : []);
  return { message: text(raw.message, 10000), code: text(raw.code, 100), outcome: text(raw.outcome, 40), success: raw.success === true,
    tool: typeof raw.tool === 'string' && TOOL_NAME.test(raw.tool) ? raw.tool : null, suggestions,
    requestId: text(raw.requestId, 100), sources, actions, confirmation, data: displayData(raw.data),
    qr: typeof qr === 'string' && qr.length < 250000 && /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(qr) ? qr : null,
    // A reached turn limit is handled by rotating the short-term context; it is not "lost".
    contextLost: raw.conversation?.contextSaved === false && raw.conversation?.limitReached !== true,
    contextLimit: raw.conversation?.limitReached === true,
    thread: normalizeThreadStatus(raw.thread) };
}

const MESSAGE_ID = /^[1-9]d{0,17}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function normalizeThreadStatus(thread) {
  if (!thread || typeof thread !== 'object' || !UUID.test(thread.id || '')) return null;
  return { id: thread.id, saved: thread.saved === true, title: text(thread.title, 120) || null,
    expiresAt: Number.isFinite(Date.parse(thread.expiresAt)) ? thread.expiresAt : null, notFound: thread.reason === 'NOT_FOUND',
    messageId: MESSAGE_ID.test(String(thread.messageId ?? '')) ? String(thread.messageId) : null };
}

// ── Saved conversation history ────────────────────────────────────────────────
const threadSummary = item => (UUID.test(item?.id || '') ? [{
  id: item.id, title: text(item.title, 120) || 'Conversation', messageCount: Number(item.messageCount) || 0,
  updatedAt: Number.isFinite(Date.parse(item.updatedAt)) ? item.updatedAt : null,
  expiresAt: Number.isFinite(Date.parse(item.expiresAt)) ? item.expiresAt : null,
}] : []);

export async function listAssistantThreads({ before, limit = 30, signal } = {}) {
  const params = new URLSearchParams({ limit: String(limit), ...(before ? { before } : {}) });
  const { data } = await API.get(`/assistant/v2/threads?${params}`, { signal, timeout: 10000 });
  const body = data?.data ?? {};
  return { threads: (Array.isArray(body.threads) ? body.threads : []).flatMap(threadSummary), nextCursor: typeof body.nextCursor === 'string' ? body.nextCursor : null,
    retentionDays: Number.isInteger(body.retentionDays) ? body.retentionDays : null };
}

/** A saved thread's messages in the same shape the chat renders live answers. */
export async function getAssistantThread(id, { signal } = {}) {
  if (!UUID.test(id)) throw Error('Invalid conversation');
  const { data } = await API.get(`/assistant/v2/threads/${id}`, { signal, timeout: 10000 });
  const body = data?.data ?? {};
  const [summary] = threadSummary(body);
  if (!summary) throw Error('Unsupported conversation');
  const messages = (Array.isArray(body.messages) ? body.messages : []).flatMap(item => {
    if (!['user', 'assistant'].includes(item?.role) || typeof item.content !== 'string') return [];
    if (item.role === 'user') return [{ role: 'user', message: text(item.content, 2000), restored: true }];
    try {
      const savedMessageId = MESSAGE_ID.test(String(item.id ?? '')) ? String(item.id) : null;
      // Saved answers keep text, sources and chips. Live result data is not stored.
      return [{ role: 'assistant', restored: true, ...normalizeAssistantResponse({ message: item.content, code: item.code || 'SAVED_ANSWER', outcome: item.outcome, success: true, sources: item.sources, suggestions: item.suggestions, tool: item.tool }), suggestions: [], savedMessageId }];
    } catch { return []; }
  });
  return { ...summary, messages };
}

export async function renameAssistantThread(id, title) {
  if (!UUID.test(id)) throw Error('Invalid conversation');
  const { data } = await API.patch(`/assistant/v2/threads/${id}`, { title }, { timeout: 10000 });
  return threadSummary(data?.data)[0] ?? null;
}
export async function deleteAssistantThread(id) {
  if (!UUID.test(id)) throw Error('Invalid conversation');
  await API.delete(`/assistant/v2/threads/${id}`, { timeout: 10000 });
}
export async function clearAssistantThreads() {
  const { data } = await API.delete('/assistant/v2/threads', { timeout: 10000 });
  return Number(data?.data?.deleted) || 0;
}

export const FEEDBACK_REASONS = [['incorrect', 'Incorrect'], ['incomplete', 'Incomplete'], ['irrelevant', 'Not relevant'], ['outdated', 'Outdated'], ['missing_feature', 'Missing feature'], ['tool_failure', 'Action failed'], ['poor_explanation', 'Hard to follow']];

/** Thumbs on a saved answer. Re-sending changes the same vote (idempotent). */
export async function submitAssistantFeedback(messageId, rating, reason) {
  if (!MESSAGE_ID.test(String(messageId)) || !['up', 'down'].includes(rating)) throw Error('Invalid feedback');
  const { data } = await API.post('/assistant/v2/feedback', { messageId: String(messageId), rating, ...(rating === 'down' && reason ? { reason } : {}) }, { timeout: 10000 });
  return data?.data ?? null;
}

export async function assistantCapabilities(signal) {
  const { data } = await API.get('/assistant/v2/capabilities', { signal, timeout: 8000 });
  if (data?.uiVersion !== 2 || typeof data.enabled !== 'boolean') throw Error('Unsupported assistant configuration');
  return { enabled: data.enabled, tools: data.tools === true, knowledge: data.knowledge === true, conversation: data.conversation === true, streaming: data.streaming === true,
    feedback: data.feedback === true, history: data.history === true, historyRetentionDays: Number.isInteger(data.historyRetentionDays) ? data.historyRetentionDays : null };
}

// Preserve typed HTTP errors for the UI. Never expose Axios internals or request headers.
export async function sendAssistantRequest(payload, signal) {
  try {
    const response = await API.post('/assistant/v2/chat', payload, { signal, timeout: REQUEST_TIMEOUT_MS, maxContentLength: 400000 });
    return { answer: normalizeAssistantResponse(response.data), status: response.status, retryAfter: 0 };
  } catch (error) {
    if (signal.aborted || error.code === 'ERR_CANCELED') throw error;
    if (!error.response) throw Object.assign(Error('The connection was interrupted. The action may have completed. Retry the same request to check safely.'), { transport: true });
    let answer;
    try { answer = normalizeAssistantResponse(error.response.data); }
    catch { throw Object.assign(Error('The assistant returned an unsupported response. An action may have completed; retry the same request to check.'), { transport: true }); }
    const seconds = Number(error.response.headers?.['retry-after']);
    return { answer, status: error.response.status, retryAfter: Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 86400) : error.response.status === 429 ? 30 : 0 };
  }
}

const canceled = () => Object.assign(Error('Account session changed'), { code: 'ERR_CANCELED' });
const interrupted = () => Object.assign(Error('The connection was interrupted. The action may have completed. Retry the same request to check safely.'), { transport: true });

/** Parse an SSE body into events, calling onEvent for each `data:` JSON line. */
export async function readEventStream(body, onEvent) {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = '', total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > 2_000_000) { await reader.cancel(); throw interrupted(); }
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, index); buffer = buffer.slice(index + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        let event; try { event = JSON.parse(line.slice(6)); } catch { continue; }
        if (event && typeof event === 'object') onEvent(event);
      }
    }
  }
}

/**
 * Streaming variant of sendAssistantRequest (POST /assistant/v2/stream).
 * Knowledge answers arrive as text deltas (onDelta); every other reply arrives
 * as a single `done` event with the same envelope as /chat. Admission and auth
 * errors are plain JSON responses; an expired session falls back to the Axios
 * path, which owns token refresh.
 */
export async function streamAssistantRequest(payload, signal, { onDelta } = {}) {
  const epoch = getAuthSessionEpoch(), token = getAccessToken();
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(`${API.defaults.baseURL}/assistant/v2/stream`, {
      method: 'POST', credentials: 'include', signal: AbortSignal.any([signal, timeout]),
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    if (signal.aborted) throw Object.assign(error, { code: 'ERR_CANCELED' });
    throw interrupted();
  }
  if (epoch !== getAuthSessionEpoch()) throw canceled();

  if (!/text\/event-stream/.test(response.headers.get('content-type') || '')) {
    // Refresh-and-retry belongs to the Axios interceptor.
    if (response.status === 401 && token) return sendAssistantRequest(payload, signal);
    let raw; try { raw = await response.json(); } catch { throw interrupted(); }
    let answer; try { answer = normalizeAssistantResponse(raw); } catch { throw interrupted(); }
    const seconds = Number(response.headers.get('retry-after'));
    return { answer, status: response.status, retryAfter: Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 86400) : response.status === 429 ? 30 : 0 };
  }

  let done = null, failure = null;
  try {
    await readEventStream(response.body, event => {
      if (epoch !== getAuthSessionEpoch()) throw canceled();
      if (event.type === 'delta' && typeof event.text === 'string') onDelta?.(event.text.slice(0, 10000));
      else if (event.type === 'done') done = event;
      else if (event.type === 'error') failure = event;
    });
  } catch (error) {
    if (signal.aborted || error.code === 'ERR_CANCELED') throw Object.assign(error, { code: 'ERR_CANCELED' });
    throw interrupted();
  }
  if (done) {
    const { httpStatus = 200, ...raw } = done;
    let answer; try { answer = normalizeAssistantResponse(raw); } catch { throw interrupted(); }
    return { answer, status: httpStatus, retryAfter: 0 };
  }
  if (failure) {
    const status = Number.isInteger(failure.httpStatus) ? failure.httpStatus : 503;
    return { answer: normalizeAssistantResponse({ message: String(failure.message || 'The assistant is temporarily unavailable.'), code: String(failure.code || 'ASSISTANT_UNAVAILABLE'), outcome: 'ERROR', success: false, requestId: response.headers.get('x-request-id') || '' }), status, retryAfter: 0 };
  }
  throw interrupted();
}
