// T4 Create link capacity: POST /api/urls through Nginx, as the dashboard's "Create a link" does.
// Open model, stepped like T1 (10 s climb + 50 s hold per step); per-step results via bench/analyze-steps.mjs.
// Each request is made by a random user from D:/bench/codes/creators-M.csv: 500 Pro/Business users (no link limit),
// 252 links each on average, including the 46,549-link account. Destinations are unique per request.
// What one create does on the server: plan-limit check (counts the user's active links), rate limiter, validation,
// then a transaction that locks the user, counts the active links again (uncached) and inserts with a unique code.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { BASE_URL, accessToken } from './lib.js';

const RATES = (__ENV.RATES || '10,25,50,100,200,300,400,600').split(',').map(Number);
const stages = [];
for (const r of RATES) stages.push({ target: r, duration: '10s' }, { target: r, duration: '50s' });

const creators = new SharedArray('creators', () => open(__ENV.CREATORS || 'D:/bench/codes/creators-M.csv').trim().split('\n').slice(1)
  .map((line) => { const [userId, email, plan, links] = line.trim().split(','); return { userId, email, plan, links: Number(links) }; }));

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
  // Tokens signed once per user (2 h), the same claims a real login gives.
  return { tokens: creators.map((u) => accessToken(u, 7200)) };
}

export default function ({ tokens }) {
  const i = Math.floor(Math.random() * creators.length);
  const body = JSON.stringify({ longUrl: `https://dest.bench.pburls.test/new/${exec.vu.idInTest}-${exec.scenario.iterationInTest}-${Date.now()}` });
  const res = http.post(`${BASE_URL}/api/urls`, body, {
    headers: { Authorization: `Bearer ${tokens[i]}`, 'Content-Type': 'application/json' },
    timeout: '10s', tags: { flow: 'create-link', step: stepLabel() },
  });
  check(res, { 'create link: 201': (r) => r.status === 201 });
}
