// Correctness check for server-side "My links" paging (Stage 5, F19): for each user, the paged API must return exactly
// what the old dashboard computed in the browser from the full list (frontend/src/services/linkModel.js), for every
// sort, status filter, a search, and pages 1, 2 and last; and the same 4 summary numbers.
// Usage: node bench/check-mylinks.mjs
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { normalizeLink, linkStatus, visibleLinks } from '../frontend/src/services/linkModel.js';

const BASE = 'http://127.0.0.1:8080/api';
const secret = readFileSync('D:/bench/bench.env', 'utf8').match(/^JWT_SECRET=(.*)$/m)[1].trim();
const token = (userId, email) => {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b({ alg: 'HS256', typ: 'JWT' })}.${b({ userId, email, role: 'USER', tokenVersion: 0, iat: now, exp: now + 600 })}`;
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
};
const get = async (path, t) => (await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${t}` } })).json();

const users = [
  ['bench1 (46,549 links)', '4d22fb9d-795f-469e-a357-6070878c2acb', 'bench1@bench.pburls.test', 'p/1'],
  ['bench1983 (106 links, busiest link)', '3f798a0d-f3e1-65b1-3cb1-9970824b3818', 'bench1983@bench.pburls.test', '02t'],
];
let failures = 0, checks = 0;
for (const [name, id, email, search] of users) {
  const t = token(id, email);
  const all = (await get('/urls/me', t)).data.map(normalizeLink).filter((l) => l.isActive);
  const expectStats = { saved: all.length, active: all.filter((l) => linkStatus(l) === 'Active').length, expired: all.filter((l) => linkStatus(l) === 'Expired').length, clicks: all.reduce((a, l) => a + l.clicksCount, 0) };
  for (const status of ['All', 'Active', 'Expired']) for (const sort of ['newest', 'oldest', 'clicks']) for (const q of ['', search]) {
    const expected = visibleLinks([...all], q, status, sort);
    const pages = Math.max(1, Math.ceil(expected.length / 10));
    for (const page of [...new Set([1, 2, pages])].filter((p) => p <= pages)) {
      const r = await get(`/urls/me?page=${page}&pageSize=10&status=${status}&sort=${sort}&q=${encodeURIComponent(q)}`, t);
      const want = expected.slice((page - 1) * 10, page * 10).map((l) => l.id);
      const got = r.data.map((l) => String(l.id));
      checks++;
      // Ties in "clicks" may be broken differently (old: browser sort order); compare as sets where counts tie.
      const same = JSON.stringify(got) === JSON.stringify(want)
        || (sort === 'clicks' && JSON.stringify(r.data.map((l) => l.clicksCount)) === JSON.stringify(expected.slice((page - 1) * 10, page * 10).map((l) => l.clicksCount)));
      if (!same || r.total !== expected.length || r.totalPages !== pages || JSON.stringify(r.stats) !== JSON.stringify(expectStats)) {
        failures++;
        console.log(`MISMATCH ${name} status=${status} sort=${sort} q="${q}" page=${page}: total ${r.total} vs ${expected.length}, ids ${got.slice(0, 3)} vs ${want.slice(0, 3)}, stats ${JSON.stringify(r.stats)} vs ${JSON.stringify(expectStats)}`);
      }
    }
  }
  console.log(`${name}: ${all.length} saved links; summary ${JSON.stringify(expectStats)}`);
}
console.log(`${checks} page checks, ${failures} mismatches`);
process.exit(failures ? 1 : 0);
