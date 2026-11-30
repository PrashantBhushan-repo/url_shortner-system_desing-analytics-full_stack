// Values remembered for the duration of ONE HTTP request (performance report: T4, C16).
// Plan entitlements are deliberately read from PostgreSQL, not from a cross-request cache, so a refund or downgrade
// takes effect on the next request (see planLimitService.getActiveSubscription). Within a single request, though, the
// same user's plan was read up to 3 times a few milliseconds apart (route middleware, feature checks, quota check):
// ~12 queries per link created. This scope lets one request reuse its own first read; nothing outlives the request.
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestScope = new AsyncLocalStorage();

export const requestScopeMiddleware = (req, res, next) => {
  requestScope.run({ subscriptions: new Map() }, next);
};
