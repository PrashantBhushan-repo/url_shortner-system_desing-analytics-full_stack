// Shared helpers for the benchmark k6 scripts.
// Env (set by bench/run-k6.ps1): BASE_URL, CODES (CSV from bench/seed.ps1), BENCH_JWT_SECRET (test-only secret).
import { SharedArray } from 'k6/data';
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';

export const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:8080';

// short_code,clicks,url_id,user_id,email ; most-clicked first.
export const links = new SharedArray('links', () => {
  const lines = open(__ENV.CODES).trim().split('\n').slice(1);
  return lines.map((line) => {
    const [code, clicks, urlId, userId, email] = line.trim().split(',');
    return { code, clicks: Number(clicks), urlId, userId, email };
  });
});

// Pick a link with the same popularity shape as the seed (rank^7.2: top 20% of links get ~80% of picks).
export function popularLink() {
  return links[Math.min(links.length - 1, Math.floor(links.length * Math.pow(Math.random(), 7.2)))];
}

export function randomLink() {
  return links[Math.floor(Math.random() * links.length)];
}

// Same claims the app's createAccessToken() signs after a successful login (HS256, no sessionId).
// Load tests sign tokens directly because real login needs an emailed one-time code.
export function accessToken(link, ttlSeconds = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (obj) => encoding.b64encode(JSON.stringify(obj), 'rawurl');
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    userId: link.userId, email: link.email, role: 'USER', tokenVersion: 0, iat: now, exp: now + ttlSeconds,
  })}`;
  return `${body}.${crypto.hmac('sha256', __ENV.BENCH_JWT_SECRET, body, 'base64rawurl')}`;
}

export function authHeaders(token) {
  return { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } };
}

// The six requests the Analytics page makes for one link (frontend/src/services/analyticsApi.js).
export function analyticsPaths(urlId, range = '30d') {
  return [
    `/api/analytics/${urlId}/overview?range=${range}`,
    `/api/analytics/${urlId}/timeseries?range=${range}`,
    `/api/analytics/${urlId}/referrers?range=${range}`,
    `/api/analytics/${urlId}/geo?range=${range}`,
    `/api/analytics/${urlId}/devices?range=${range}`,
    '/api/subscription',
  ];
}
