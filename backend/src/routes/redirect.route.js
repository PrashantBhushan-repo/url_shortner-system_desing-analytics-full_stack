// The public short-link route, GET /r/:shortCode (about 90% of all traffic).
//
// Fast path (performance report C18): the main app registers this route right after the metrics middleware, before
// the API middleware (helmet, CORS, JSON body and cookie parsing, request scope) and the ~20 /api/... routers. A
// redirect uses none of those: it has no body, reads one or two cookies itself, never reads the user's plan, and is
// opened directly by browsers (no CORS). Nginx adds HSTS, nosniff and its Referrer-Policy on every /r/ response.
import { redirectUrl } from "../controllers/url.controller.js";
import { validateShortCodeParam } from "../middlewares/validateShortCode.middleware.js";
import { redirectLimiter } from "../middlewares/rateLimit.middleware.js";
import { config } from "../config/config.js";

// The headers a redirect had when it went through helmet and the app's header middleware (the browser follows the
// Location header; these only matter for error responses and for what the destination sees as the referrer).
const redirectHeaders = (_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  next();
};

export function registerRedirectRoute(app) {
  // REDIRECT_RATE_LIMIT_AT_EDGE=true: Nginx limits redirects per client IP (limit_req, C20), so the per-request Redis
  // round trip of the application limiter is skipped. Default false: the application keeps limiting.
  const limiters = config.rateLimit.redirect.atEdge ? [] : [redirectLimiter];
  app.get("/r/:shortCode", redirectHeaders, ...limiters, validateShortCodeParam, redirectUrl);
}
