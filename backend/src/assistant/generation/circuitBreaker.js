/**
 * Per-process circuit breaker for provider calls.
 *
 *   CLOSED ──(failureThreshold consecutive outages)──► OPEN
 *   OPEN   ──(cooldownMs elapsed)──► HALF_OPEN: exactly one probe call
 *   probe ok ─► CLOSED      probe fails ─► OPEN again
 *
 * Only provider outages count: 5xx, 429, transport errors and timeouts.
 * Caller errors (4xx other than 429) and user cancellations never trip it.
 * While OPEN, calls are rejected before any budget reservation or network
 * request, so callers fall back immediately (approved-evidence answers,
 * deterministic routing) instead of each waiting for a timeout.
 */
export function isProviderOutage(error, signal) {
  if (signal?.aborted && error?.name !== 'TimeoutError') return false; // user cancelled
  const status = error?.providerHttpStatus;
  if (Number.isInteger(status)) return status >= 500 || status === 429;
  return true; // transport failure, timeout, malformed/oversized response
}

export function createCircuitBreaker({ failureThreshold = 5, cooldownMs = 30_000, now = Date.now, onStateChange = () => {} } = {}) {
  if (!Number.isInteger(failureThreshold) || failureThreshold < 1) throw Error('Invalid circuit breaker threshold');
  if (!Number.isInteger(cooldownMs) || cooldownMs < 1) throw Error('Invalid circuit breaker cooldown');
  let state = 'CLOSED', failures = 0, openedAt = 0, probing = false;
  const transition = next => {
    if (next === state) return;
    state = next;
    try { onStateChange(next); } catch { /* diagnostics are best effort */ }
  };
  return {
    get state() { return state; },
    /** Returns true when a call may proceed. In HALF_OPEN, admits a single probe. */
    tryAcquire() {
      if (state === 'CLOSED') return true;
      if (state === 'OPEN' && now() - openedAt >= cooldownMs) transition('HALF_OPEN');
      if (state === 'HALF_OPEN' && !probing) { probing = true; return true; }
      return false;
    },
    success() { probing = false; failures = 0; transition('CLOSED'); },
    failure() {
      probing = false; failures += 1;
      if (state === 'HALF_OPEN' || failures >= failureThreshold) { openedAt = now(); transition('OPEN'); }
    },
    /** Non-outage outcome (cancel, caller error): releases a probe slot without judging health. */
    release() { probing = false; },
  };
}
