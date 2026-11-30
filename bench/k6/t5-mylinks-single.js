// T5 step 1: how long does the dashboard's "My links" request (GET /api/urls/me) take for ONE user, no other load?
// Four users chosen to separate the two costs: many links (bench1: 46,549 links) and many clicks (bench1983: 106 links,
// one of them the busiest link, ~1.5M clicks in total), plus a typical medium (103 links) and a small (13 links) user.
// Each user's request is sent 3 times (1 = right after a reset, cold; 2-3 warm). Optional query string: QUERY env.
// Every request is printed as a "T5 {...}" line; bench/analyze-t3.mjs makes the table (same format as T3).
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { BASE_URL, accessToken, authHeaders } from './lib.js';

const USERS = [
  { who: 'most links (46,549)', userId: '4d22fb9d-795f-469e-a357-6070878c2acb', email: 'bench1@bench.pburls.test' },
  { who: 'busiest-link owner (106 links, 1.5M clicks)', userId: '3f798a0d-f3e1-65b1-3cb1-9970824b3818', email: 'bench1983@bench.pburls.test' },
  { who: 'medium (103 links)', userId: '8cb9572e-2bd1-b829-d4cf-a35a12d1e799', email: 'bench1862@bench.pburls.test' },
  { who: 'small (13 links)', userId: '0022751e-22ac-9e66-1141-6f07aea4f1b2', email: 'bench9781@bench.pburls.test' },
];
const QUERY = __ENV.QUERY || '';

export const options = {
  scenarios: { page: { executor: 'shared-iterations', vus: 1, iterations: Number(__ENV.ITERATIONS || 3), maxDuration: '60m' } },
};

export function setup() {
  console.log(`BENCH_START ${Date.now()}`);
  return { users: USERS.map((u) => ({ ...u, token: accessToken(u, 7200) })) };
}

export default function ({ users }) {
  const iteration = exec.scenario.iterationInTest + 1;
  for (const u of users) {
    const res = http.get(`${BASE_URL}/api/urls/me${QUERY}`, { ...authHeaders(u.token), timeout: '120s', tags: { flow: 'my-links', endpoint: '/api/urls/me' } });
    check(res, { 'my links: 200': (r) => r.status === 200 });
    let rows = null;
    try { rows = res.json('data').length; } catch { /* not JSON */ }
    console.log(`T5 ${JSON.stringify({ iteration, link: u.who, urlId: u.email, endpoint: `/api/urls/me${QUERY}`, status: res.status, ms: Math.round(res.timings.duration), bytes: res.body ? res.body.length : 0, rows })}`);
  }
}
