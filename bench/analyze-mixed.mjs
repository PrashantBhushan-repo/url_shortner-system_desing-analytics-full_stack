// Per-step, per-action table for the mixed test (T8), from summary.json. A step passes when every action meets its
// target: redirect p95 <= 100 ms, create <= 200 ms, my links <= 500 ms, analytics (each request) <= 1000 ms, and each
// action's failures < 1% and >= 95% of its requests completed. Capacity = last passing step before the first failure.
// Usage: node bench/analyze-mixed.mjs <run id>
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let dir = process.argv[2];
if (!existsSync(dir)) dir = join('D:/bench/k6-output', dir);
const m = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')).metrics;
const raw = readFileSync(join(dir, 'console.txt'));
const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf8');
const rates = (text.match(/BENCH_STEPS \d+ ([\d,]+)/) || [])[1]?.split(',').map(Number) || [];
const stopped = existsSync(join(dir, 'safety-stop.txt')) || /stopping test prematurely/.test(text);
const MIX = { redirect: 0.90, mylinks: 0.04, analytics: 0.03, create: 0.03 };
const TARGET = { redirect: 100, create: 200, mylinks: 500, analytics: 1000 };
const REQS_PER_ACTION = { redirect: 1, mylinks: 1, analytics: 6, create: 1 };
const f1 = (x) => (x == null ? '' : x >= 100 ? Math.round(x).toLocaleString('en-US') : x.toFixed(1));

const steps = [];
for (let i = 1; i <= rates.length; i++) {
  const flows = {};
  for (const f of Object.keys(MIX)) {
    const d = m[`http_req_duration{flow:${f},step:s${i}}`] || {};
    const n = m[`http_reqs{flow:${f},step:s${i}}`]?.count || 0;
    const fail = 100 * (m[`http_req_failed{flow:${f},step:s${i}}`]?.value || 0);
    const expected = Math.max(1, Math.round(rates[i - 1] * MIX[f])) * REQS_PER_ACTION[f] * (i === 1 ? 60 : 50);
    flows[f] = { n, p50: d.med, p95: d['p(95)'], p99: d['p(99)'], fail, completedPct: (100 * n) / expected,
      pass: n > 0 && d['p(95)'] <= TARGET[f] && fail < 1 && n >= 0.95 * expected };
  }
  if (Object.values(flows).every((f) => f.n === 0)) continue;
  steps.push({ step: i, rate: rates[i - 1], flows, pass: Object.values(flows).every((f) => f.pass) });
}
let cut = null;
if (stopped && steps.length && Object.values(steps.at(-1).flows).some((f) => f.completedPct < 90)) cut = steps.pop();
let capacity = null; for (const s of steps) { if (s.pass) capacity = s; else break; }

console.log('| Step | Actions/s | Redirect p95 (target 100) | Create p95 (200) | My links p95 (500) | Analytics req p95 (1,000) | Failures % (r/c/m/a) | Pass |');
console.log('|---|---|---|---|---|---|---|---|');
for (const s of steps) {
  const c = (f) => `${f1(s.flows[f].p95)}${s.flows[f].pass ? '' : ' ✗'}`;
  console.log(`| ${s.step} | ${s.rate.toLocaleString('en-US')} | ${c('redirect')} | ${c('create')} | ${c('mylinks')} | ${c('analytics')} | ${['redirect', 'create', 'mylinks', 'analytics'].map((f) => s.flows[f].fail.toFixed(2)).join(' / ')} | ${s.pass ? 'yes' : '**no**'} |`);
}
console.log(`\nCapacity: ${capacity ? `${capacity.rate.toLocaleString('en-US')} actions/s (= ${Math.round(capacity.rate * 0.9)} redirects/s + ${Math.round(capacity.rate * 0.1)} dashboard/create actions/s)` : 'none'}`);
if (cut) console.log(`Left out: step ${cut.step} (${cut.rate} actions/s), cut short by the safety stop.`);
writeFileSync(join(dir, 'mixed.json'), JSON.stringify({ capacity, steps, cut }, null, 1));
