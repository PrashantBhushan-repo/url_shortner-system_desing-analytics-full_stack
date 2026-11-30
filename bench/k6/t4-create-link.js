// T4 Create link capacity: POST /api/urls through Nginx, by many different users at once.
// Same stepped open model as T1 (ramping-arrival-rate; 60 s steps = 10 s climb + 50 s hold; per-step exact stats in
// summary.json via step tags; setup() prints BENCH_START / BENCH_STEPS for run-k6.ps1 marks and analyze-steps.mjs).
// Users: random Pro/Business accounts (no link limit), from users-unlimited-<stage>.csv (bench/seed export), so
// requests are spread over 2,528 accounts like real traffic and no request is refused by a plan limit.
// Each request creates a new link to a unique destination (no password, no custom alias, no expiry).
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { BASE_URL, accessToken } from './lib.js';

const users = new SharedArray('users', () => open(__ENV.USERS || 'D:/bench/codes/users-unlimited-M.csv').trim().split('\n').slice(1)
  .map((l) => { const [userId, email] = l.trim().split(','); return { userId, email }; }));
const RATES = (__ENV.RATES || '10,25,50,100,200,300,400,600').split(',').map(Number);
const stages = [];
for (const r of RATES) stages.push({ target: r, duration: '10s' }, { target: r, duration: '50s' });
const perStep = {};
RATES.forEach((_, i) => {
  perStep[`http_req_duration{step:s${i + 1}}`] = ['p(95)>=0'];
  perStep[`http_reqs{step:s${i + 1}}`] = ['count>=0'];
  perStep[`http_req_failed{step:s${i + 1}}`] = ['rate>=0'];
});
function stepLabel() {
  const elapsed = (Date.now() - exec.scenario.startTime) / 1000;
  const i = Math.floor(elapsed / 60);
  return elapsed - i * 60 < 10 && i > 0 ? 'climb' : `s${Math.min(i, RATES.length - 1) + 1}`;
}

export const options = {
  scenarios: { create: { executor: 'ramping-arrival-rate', startRate: RATES[0], timeUnit: '1s', preAllocatedVUs: 100, maxVUs: 1500, stages } },
  thresholds: { http_req_failed: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '30s' }], ...perStep },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  console.log(`BENCH_START ${Date.now()}`);
  console.log(`BENCH_STEPS 60 ${RATES.join(',')}`);
  // Tokens signed once per user (2 h), as a logged-in browser would hold one.
  return { tokens: users.map((u) => accessToken(u, 7200)) };
}

export default function ({ tokens }) {
  const token = tokens[Math.floor(Math.random() * tokens.length)];
  const body = JSON.stringify({ longUrl: `https://dest.bench.pburls.test/new/${exec.vu.idInTest}-${exec.scenario.iterationInTest}-${Date.now()}` });
  const res = http.post(`${BASE_URL}/api/urls`, body, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    timeout: '10s', tags: { flow: 'create-link', step: stepLabel() },
  });
  check(res, { 'create link: 201': (r) => r.status === 201 });
}
