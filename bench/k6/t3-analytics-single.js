// T3 step 1: how long does the Analytics page take for ONE user, with no other load?
// For three links of very different size (busiest ~1.47M clicks, medium ~11.6k, small ~220), the 6 requests the
// Analytics page makes (lib.js analyticsPaths, 30-day range) are sent one after another, 3 times:
// iteration 1 right after a reset (cold caches), iterations 2-3 warm.
// Every request's time is printed as a "T3 {...}" line; bench/analyze-t3.mjs turns them into a table.
// Time limit 120 s per request, so slow queries are measured instead of cut off at k6's default 60 s.
import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';
import { BASE_URL, links, accessToken, authHeaders, analyticsPaths } from './lib.js';

const SIZES = { 1: 'busiest', 29: 'medium', 2486: 'small' };

export const options = {
  scenarios: { page: { executor: 'shared-iterations', vus: 1, iterations: Number(__ENV.ITERATIONS || 3), maxDuration: '60m' } },
  summaryTrendStats: ['avg', 'min', 'med', 'p(95)', 'max'],
};

export function setup() {
  console.log(`BENCH_START ${Date.now()}`);
  const chosen = links.filter((l) => SIZES[l.urlId]);
  return { targets: chosen.map((l) => ({ ...l, size: SIZES[l.urlId], token: accessToken(l, 7200) })) };
}

export default function ({ targets }) {
  const iteration = exec.scenario.iterationInTest + 1;
  for (const t of targets) {
    for (const path of analyticsPaths(t.urlId, '30d')) {
      const endpoint = path.split('?')[0].replace(/\/\d+\//, '/:id/');
      const res = http.get(`${BASE_URL}${path}`, { ...authHeaders(t.token), timeout: '120s', tags: { flow: 'analytics', endpoint, link: t.size } });
      check(res, { 'analytics: 200': (r) => r.status === 200 });
      console.log(`T3 ${JSON.stringify({ iteration, link: t.size, urlId: t.urlId, endpoint, status: res.status, ms: Math.round(res.timings.duration), bytes: res.body ? res.body.length : 0 })}`);
    }
  }
}
