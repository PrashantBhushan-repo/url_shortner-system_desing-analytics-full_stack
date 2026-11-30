// Per-step results of a stepped k6 run (e.g. T1 redirect), from its summary.json.
// Prints a markdown table, finds the capacity (last step that meets the target), and writes steps.json next to the run.
// Usage: node bench/analyze-steps.mjs <run folder or run id> [--p95 100] [--err 1]
//
// A step "passes" when: p95 <= --p95 ms, failures < --err %, and the server kept up: the requests completed in
// the step's 50 s window reached at least 95% of the target rate (an open-model test drops requests it can't start).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : dflt; };
let dir = args[0];
if (!dir) { console.error('usage: node bench/analyze-steps.mjs <run folder | run id>'); process.exit(1); }
if (!existsSync(dir)) dir = join('D:/bench/k6-output', dir);
const P95 = opt('--p95', 100), ERR = opt('--err', 1), HOLD_S = 50;

const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
const runId = readFileSync(join(dir, 'run-id.txt'), 'utf8').trim();
// Step targets: from the "BENCH_STEPS <seconds> <rate,rate,...>" line the script printed in setup().
// (PowerShell 5's Tee-Object writes console.txt as UTF-16.)
const raw = readFileSync(join(dir, 'console.txt'));
const consoleText = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf8');
const stepsLine = (consoleText.match(/BENCH_STEPS (\d+) ([\d,]+)/) || []);
const targets = stepsLine[2] ? stepsLine[2].split(',').map(Number) : [];
const m = summary.metrics;

const rows = [];
const nSteps = Math.max(targets.length, ...Object.keys(m).map((k) => Number((k.match(/step:s(d+)/) || [])[1]) || 0));
const noData = [];
for (let i = 1; i <= nSteps; i++) {
  if (!m[`http_reqs{step:s${i}}`]?.count) { if (m[`http_reqs{step:s${i}}`]) noData.push(i); continue; } // no request started in this step (e.g. every VU stuck waiting)
  const d = m[`http_req_duration{step:s${i}}`] || {};
  const n = m[`http_reqs{step:s${i}}`].count;
  const f = m[`http_req_failed{step:s${i}}`] || {};
  const target = targets[i - 1] ?? null;
  const achieved = n / (i === 1 ? HOLD_S + 10 : HOLD_S); // step 1 has no climb before it: its window is the full 60 s
  const errPct = 100 * (f.value ?? 0);
  const kept = target ? achieved >= 0.95 * target : true;
  rows.push({
    step: i, target, achieved: Math.round(achieved), p50: d.med, p95: d['p(95)'], p99: d['p(99)'], max: d.max,
    errPct, requests: n, pass: d['p(95)'] <= P95 && errPct < ERR && kept,
  });
}
// A step cut short by the safety watchdog (or k6's abort threshold) has too little data, and its "achieved" rate reads
// low because it covers only part of the window: it is left out of the table and noted instead.
let cutShort = null;
const stopped = existsSync(join(dir, 'safety-stop.txt')) || /stopping test prematurely|Safety stop/.test(consoleText);
// Only the last step with data, and only if it got clearly less than its target (stopped part-way).
if (stopped && rows.length) { const last = rows[rows.length - 1]; if (last.target && last.achieved < 0.9 * last.target) cutShort = rows.pop(); }
if (noData.length) console.log(`No requests started in step(s) ${noData.join(', ')}: every k6 VU was waiting on slow responses (the app had stalled).`);

const f1 = (x) => (x == null ? '' : x >= 100 ? Math.round(x).toLocaleString('en-US') : x.toFixed(1));
console.log(`Run ${runId}: pass = p95 <= ${P95} ms, errors < ${ERR}%, achieved >= 95% of target\n`);
console.log('| Step | Target req/s | Achieved req/s | p50 ms | p95 ms | p99 ms | max ms | Errors % | Pass |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  console.log(`| ${r.step} | ${r.target?.toLocaleString('en-US') ?? '?'} | ${r.achieved.toLocaleString('en-US')} | ${f1(r.p50)} | ${f1(r.p95)} | ${f1(r.p99)} | ${f1(r.max)} | ${r.errPct.toFixed(2)} | ${r.pass ? 'yes' : '**no**'} |`);
}
let capacity = null;
for (const r of rows) { if (r.pass) capacity = r; else break; }
console.log(`\nCapacity (last passing step before the first failing one): ${capacity ? `${capacity.target.toLocaleString('en-US')} req/s (achieved ${capacity.achieved.toLocaleString('en-US')}, p95 ${f1(capacity.p95)} ms, p99 ${f1(capacity.p99)} ms)` : 'none'}`);
const firstFail = rows.find((r) => !r.pass);
if (firstFail) console.log(`First failing step: ${firstFail.step} (${firstFail.target?.toLocaleString('en-US')} req/s): p95 ${f1(firstFail.p95)} ms, errors ${firstFail.errPct.toFixed(2)}%, achieved ${firstFail.achieved.toLocaleString('en-US')}`);
if (cutShort) console.log(`Left out: step ${cutShort.step} (${cutShort.target} req/s), cut short by the safety stop (p95 ${f1(cutShort.p95)} ms over its partial window).`);
writeFileSync(join(dir, 'steps.json'), JSON.stringify({ runId, criteria: { p95: P95, errPct: ERR }, capacity, firstFail, rows, cutShort }, null, 1));
