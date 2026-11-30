// Correctness check for C15 (unlimited plans skip the creation lock): plan link limits must still be enforced.
// - a Free user already at the 50-link limit: refused
// - a Free user under the limit: allowed, and refused once the limit is reached (20 parallel attempts must not
//   overshoot it: the lock still serialises limited plans)
// - a Pro user: allowed
// Usage: node bench/check-create-limits.mjs   (creates real rows in the bench DB; run a reset afterwards)
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';

const BASE = 'http://127.0.0.1:8080/api';
const secret = readFileSync('D:/bench/bench.env', 'utf8').match(/^JWT_SECRET=(.*)$/m)[1].trim();
const token = (userId, email) => {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b({ alg: 'HS256', typ: 'JWT' })}.${b({ userId, email, role: 'USER', tokenVersion: 0, iat: now, exp: now + 600 })}`;
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
};
const sql = (q) => execSync('docker exec -i pburls-bench-db-1 psql -U postgres -d pburls_bench -Atq', { input: q }).toString().trim();
const create = async (u) => (await fetch(`${BASE}/urls`, { method: 'POST', headers: { Authorization: `Bearer ${token(u.id, u.email)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ longUrl: `https://dest.bench.pburls.test/limit-check/${crypto.randomUUID()}` }) })).status;
const pick = (where) => { const [id, email, n] = sql(`SELECT u.id, u.email, (SELECT count(*) FROM "Url" x WHERE x.user_id=u.id AND x.is_active) n FROM "User" u JOIN "Subscription" s ON s.user_id=u.id JOIN "Plan" p ON p.id=s.plan_id WHERE ${where} LIMIT 1;`).split('|'); return { id, email, n: Number(n) }; };
const active = (u) => Number(sql(`SELECT count(*) FROM "Url" WHERE user_id='${u.id}' AND is_active;`));

let ok = true;
const atLimit = pick(`p.name='Free' AND (SELECT count(*) FROM "Url" x WHERE x.user_id=u.id AND x.is_active) >= 50`);
const s1 = await create(atLimit);
console.log(`Free user at ${atLimit.n} links: create -> ${s1} (expected refused, 4xx)`); ok &&= s1 >= 400 && s1 < 500;

const under = pick(`p.name='Free' AND (SELECT count(*) FROM "Url" x WHERE x.user_id=u.id AND x.is_active) BETWEEN 30 AND 45`);
const statuses = await Promise.all(Array.from({ length: 20 }, () => create(under)));
const after = active(under);
console.log(`Free user with ${under.n} links, 20 parallel creates: ${statuses.filter((s) => s === 201).length} created, ${statuses.filter((s) => s !== 201).length} refused; now ${after} active links (expected exactly 50, never more)`);
ok &&= after === 50 && statuses.filter((s) => s === 201).length === 50 - under.n;

const pro = pick(`p.name='Pro'`);
const s3 = await create(pro);
console.log(`Pro user (${pro.n} links): create -> ${s3} (expected 201)`); ok &&= s3 === 201;
console.log(ok ? 'PASS: limits enforced' : 'FAIL');
process.exit(ok ? 0 : 1);
