// T5 step 2: many dashboards open at once. VUS virtual users each load "My links" (GET /api/urls/me) again as soon as
// the previous load finishes, for DURATION. USER picks whose list: "heavy" (bench1, 46,549 links) or "medium" (103).
// Shows requests/s, latency, MB/s sent by the backend, and (in Grafana) backend CPU and memory.
import http from 'k6/http';
import { check } from 'k6';
import { BASE_URL, accessToken, authHeaders } from './lib.js';

const USERS = {
  heavy: { userId: '4d22fb9d-795f-469e-a357-6070878c2acb', email: 'bench1@bench.pburls.test' },
  medium: { userId: '8cb9572e-2bd1-b829-d4cf-a35a12d1e799', email: 'bench1862@bench.pburls.test' },
};
const user = USERS[__ENV.USER || 'heavy'];
const QUERY = __ENV.QUERY || '';

export const options = {
  scenarios: { dashboards: { executor: 'constant-vus', vus: Number(__ENV.VUS || 10), duration: __ENV.DURATION || '60s' } },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  console.log(`BENCH_START ${Date.now()}`);
  return { token: accessToken(user, 7200) };
}

export default function ({ token }) {
  const res = http.get(`${BASE_URL}/api/urls/me${QUERY}`, { ...authHeaders(token), timeout: '60s', tags: { flow: 'my-links', endpoint: '/api/urls/me' } });
  check(res, { 'my links: 200': (r) => r.status === 200 });
}
