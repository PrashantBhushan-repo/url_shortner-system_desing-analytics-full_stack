// T8 Mixed real traffic: every user action at once, in fixed proportions of a total action rate R per step.
//   90% redirect (GET /r/<code>, links picked by popularity, as visitors do)
//    4% "My links" page (GET /api/urls/me?page=1, by the owner of a random link)
//    3% Analytics page (the 6 requests of the page, 30-day range, for a random link, by its owner)
//    3% create link (POST /api/urls by a random Pro/Business user)
// Steps (R): 100, 200, 400, 600, 800, 1000, 1200 actions/s, 60 s each (10 s climb + 50 s hold). One open-model
// scenario per action type, all on the same schedule, so a slow action never slows the others' arrival rate.
// Per-step exact stats per action come from summary.json (tags flow + step); bench/analyze-mixed.mjs makes the table.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { BASE_URL, links, popularLink, randomLink, accessToken, authHeaders, analyticsPaths } from './lib.js';

const users = new SharedArray('users', () => open(__ENV.USERS || 'D:/bench/codes/users-unlimited-M.csv').trim().split('\n').slice(1)
  .map((l) => { const [userId, email] = l.trim().split(','); return { userId, email }; }));
const RATES = (__ENV.RATES || '100,200,400,600,800,1000,1200').split(',').map(Number);
const MIX = { redirect: 0.90, mylinks: 0.04, analytics: 0.03, create: 0.03 };
const FLOWS = Object.keys(MIX);

const stagesFor = (share) => RATES.flatMap((r) => [{ target: Math.max(1, Math.round(r * share)), duration: '10s' }, { target: Math.max(1, Math.round(r * share)), duration: '50s' }]);
const scenarios = {};
for (const f of FLOWS) {
  scenarios[f] = {
    executor: 'ramping-arrival-rate', exec: f, timeUnit: '1s',
    startRate: Math.max(1, Math.round(RATES[0] * MIX[f])), stages: stagesFor(MIX[f]),
    preAllocatedVUs: f === 'redirect' ? 200 : 50, maxVUs: f === 'redirect' ? 2000 : 600,
  };
}
const thresholds = { http_req_failed: [{ threshold: 'rate<0.05', abortOnFail: true, delayAbortEval: '30s' }] };
RATES.forEach((_, i) => {
  for (const f of FLOWS) {
    thresholds[`http_req_duration{flow:${f},step:s${i + 1}}`] = ['p(95)>=0'];
    thresholds[`http_reqs{flow:${f},step:s${i + 1}}`] = ['count>=0'];
    thresholds[`http_req_failed{flow:${f},step:s${i + 1}}`] = ['rate>=0'];
  }
});

export const options = { scenarios, thresholds, summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'] };

function stepLabel() {
  const elapsed = (Date.now() - exec.scenario.startTime) / 1000;
  const i = Math.floor(elapsed / 60);
  return elapsed - i * 60 < 10 && i > 0 ? 'climb' : `s${Math.min(i, RATES.length - 1) + 1}`;
}

export function setup() {
  console.log(`BENCH_START ${Date.now()}`);
  console.log(`BENCH_STEPS 60 ${RATES.join(',')}`);
  return { creators: users.map((u) => accessToken(u, 7200)) };
}

export function redirect() {
  const res = http.get(`${BASE_URL}/r/${popularLink().code}`, { redirects: 0, timeout: '10s', tags: { flow: 'redirect', step: stepLabel() } });
  check(res, { 'redirect: 302': (r) => r.status === 302 });
}

export function mylinks() {
  const owner = randomLink();
  const res = http.get(`${BASE_URL}/api/urls/me?page=1&pageSize=10`, { ...authHeaders(accessToken(owner, 600)), timeout: '30s', tags: { flow: 'mylinks', step: stepLabel() } });
  check(res, { 'my links: 200': (r) => r.status === 200 });
}

export function analytics() {
  const link = randomLink();
  const params = { ...authHeaders(accessToken(link, 600)), timeout: '30s', tags: { flow: 'analytics', step: stepLabel() } };
  // The page sends its requests in parallel, as the browser does. Geo/devices may be 403 on Free/Starter plans
  // (a plan rule, not an error of the app), so only 5xx and timeouts count as failures for this action.
  const responses = http.batch(analyticsPaths(link.urlId, '30d').map((p) => ['GET', `${BASE_URL}${p}`, null, { ...params, responseCallback: http.expectedStatuses({ min: 200, max: 499 }) }]));
  check(responses, { 'analytics: no 5xx': (rs) => rs.every((r) => r.status > 0 && r.status < 500) });
}

export function create(data) {
  const token = data.creators[Math.floor(Math.random() * data.creators.length)];
  const res = http.post(`${BASE_URL}/api/urls`, JSON.stringify({ longUrl: `https://dest.bench.pburls.test/mixed/${exec.vu.idInTest}-${exec.scenario.iterationInTest}-${Date.now()}` }),
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, timeout: '10s', tags: { flow: 'create', step: stepLabel() } });
  check(res, { 'create link: 201': (r) => r.status === 201 });
}

export default function () {}
