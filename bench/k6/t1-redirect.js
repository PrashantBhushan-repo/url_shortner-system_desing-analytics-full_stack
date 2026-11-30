// T1 Redirect capacity: GET /r/<code> through Nginx, the path every visitor takes.
// Open model: k6 starts exactly <rate> requests per second whatever the server does (ramping-arrival-rate),
// so an overloaded server shows up as rising latency, errors and dropped requests, not as a quietly lower load.
// Each step holds its rate for 50 s after a 10 s climb; per-step results come from bench/analyze-steps.mjs.
// Links are picked with the seed's popularity shape (rank^7.2), so hot links are requested most, as in real traffic.
// Every redirect also queues a click for the worker (the real flow), so the worker and Postgres are loaded too.
// setup() prints the start time and the step list; run-k6.ps1 (Grafana marks) and analyze-steps.mjs read them.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { BASE_URL, popularLink } from './lib.js';

const RATES = (__ENV.RATES || '50,100,200,400,600,800,1000,1250,1500,2000,2500,3000').split(',').map(Number);
const stages = [];
for (const r of RATES) stages.push({ target: r, duration: '10s' }, { target: r, duration: '50s' });

// Every request is labelled with its step ("s1".."sN"), or "climb" during the 10 s change between steps, and a
// (always-passing) threshold per step makes k6 report exact p50/p95/p99, request count and failures per step
// in summary.json. That avoids writing every request to disk at thousands of requests per second.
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
  discardResponseBodies: true,
  scenarios: {
    redirect: {
      executor: 'ramping-arrival-rate',
      startRate: RATES[0],
      timeUnit: '1s',
      preAllocatedVUs: 300,
      maxVUs: 3000,
      stages,
    },
  },
  thresholds: {
    // Stop the run once it is clearly past capacity (more than 5% failures), after 30 s of data.
    http_req_failed: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '30s' }],
    ...perStep,
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export function setup() {
  console.log(`BENCH_START ${Date.now()}`);
  console.log(`BENCH_STEPS 60 ${RATES.join(',')}`); // step length (s) and the target rate of each step
}

export default function () {
  const link = popularLink();
  const res = http.get(`${BASE_URL}/r/${link.code}`, { redirects: 0, tags: { flow: 'redirect', step: stepLabel() }, timeout: '10s' });
  check(res, { 'redirect: 302': (r) => r.status === 302 });
}
