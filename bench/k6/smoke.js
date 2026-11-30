// Smoke test: 1 virtual user, 30 s. Proves every flow the load tests use works end to end.
// Not a measurement: no load, just "does each request return the right answer?"
import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { BASE_URL, links, popularLink, accessToken, authHeaders, analyticsPaths } from './lib.js';

export const options = {
  vus: 1,
  duration: '30s',
  thresholds: { checks: ['rate==1.0'] },
};

export function setup() {
  const hot = links[0]; // the most-clicked link (stage S: 202,046 clicks)
  return { hot, token: accessToken(hot) };
}

export default function ({ hot, token }) {
  group('T1 redirect', () => {
    const link = popularLink();
    const res = http.get(`${BASE_URL}/r/${link.code}`, { redirects: 0, tags: { flow: 'redirect' } });
    check(res, {
      'redirect: 302': (r) => r.status === 302,
      'redirect: Location is the seeded destination': (r) => (r.headers.Location || '').startsWith('https://dest.bench.pburls.test/p/'),
    });
  });

  group('T3 analytics page (hot link)', () => {
    for (const path of analyticsPaths(hot.urlId)) {
      const res = http.get(`${BASE_URL}${path}`, { ...authHeaders(token), tags: { flow: 'analytics', endpoint: path.split('?')[0].replace(/\/\d+\//, '/:id/') } });
      check(res, { [`analytics: 200 ${path.split('?')[0].replace(/\/\d+\//, '/:id/')}`]: (r) => r.status === 200 });
    }
  });

  group('T5 my links', () => {
    const res = http.get(`${BASE_URL}/api/urls/me`, { ...authHeaders(token), tags: { flow: 'my-links' } });
    check(res, { 'my links: 200': (r) => r.status === 200 });
  });

  group('T4 create link', () => {
    const res = http.post(`${BASE_URL}/api/urls`, JSON.stringify({ longUrl: `https://dest.bench.pburls.test/new/${__ITER}-${Date.now()}` }),
      { ...authHeaders(token), tags: { flow: 'create-link' } });
    check(res, { 'create link: 201': (r) => r.status === 201 });
  });

  sleep(1);
}
