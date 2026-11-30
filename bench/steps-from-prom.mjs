// Per-step results of a stepped run from the bench Prometheus, for runs whose summary.json is missing
// (e.g. stopped by the safety watchdog). Latency percentiles here are ESTIMATES from k6's coarse histogram buckets
// (.. 100, 250, 500, 750, 1000, 2500 ms ..); request counts and errors are exact counters.
// Also gives per step: worker clicks saved/s, clicks waiting at step end, Redis/backend/db/worker CPU % of limit.
// Writes steps.json (same shape as analyze-steps.mjs, with "source": "prometheus") so chart-steps.mjs can draw it.
// Usage: node bench/steps-from-prom.mjs <run id> [--p95 100] [--err 1]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? Number(args[i + 1]) : d; };
const runId = args[0];
const dir = existsSync(runId) ? runId : join('D:/bench/k6-output', runId);
const id = readFileSync(join(dir, 'run-id.txt'), 'utf8').trim();
const raw = readFileSync(join(dir, 'console.txt'));
const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf8');
const start = Number(text.match(/BENCH_START (\d+)/)[1]) / 1000;
const [, len, rates] = text.match(/BENCH_STEPS (\d+) ([\d,]+)/);
const targets = rates.split(',').map(Number);
const win = JSON.parse(readFileSync(join(dir, 'run-window.json'), 'utf8').replace(/^\uFEFF/, ''));
const end = Date.parse(win.end) / 1000;
const P95 = opt('--p95', 100), ERR = opt('--err', 1);
const T = `testid="${id}"`;
const q = async (expr, at) => {
  const r = await fetch(`http://127.0.0.1:4328/api/v1/query?query=${encodeURIComponent(expr)}&time=${at}`).then((x) => x.json());
  const v = r.data?.result?.[0]?.value?.[1];
  return v === undefined ? null : Number(v);
};
const cpuPct = (c, w) => `100 * sum(increase(container_cpu_usage_seconds_total{container="${c}"}[${w}s])) / ${w} / (max(container_spec_cpu_quota{container="${c}"}) / max(container_spec_cpu_period{container="${c}"}))`;

const rows = [];
for (let i = 0; i < targets.length; i++) {
  const s0 = start + i * Number(len) + (i ? 10 : 0);
  const s1 = Math.min(start + (i + 1) * Number(len), end);
  const w = Math.round(s1 - s0);
  if (w < 15) break; // step not reached (or cut too short to say anything)
  const at = Math.round(s1);
  const reqs = await q(`sum(increase(k6_http_reqs_total{${T}}[${w}s]))`, at);
  const failed = (await q(`sum(increase(k6_http_req_failed_total{${T},condition="nonzero"}[${w}s]))`, at)) ?? 0;
  const p = async (x) => q(`histogram_quantile(${x}, sum by(le)(increase(k6_http_req_duration_milliseconds_bucket{${T}}[${w}s])))`, at);
  rows.push({
    step: i + 1, target: targets[i], window_s: w, partial: s1 < start + (i + 1) * Number(len) - 1,
    achieved: Math.round((reqs ?? 0) / w), p50: await p(0.5), p95: await p(0.95), p99: await p(0.99),
    errPct: reqs ? (100 * failed) / reqs : 0, requests: Math.round(reqs ?? 0),
    workerClicksPerS: await q(`sum(increase(pburls_queue_jobs_total{queue="click-queue",outcome="success"}[${w}s])) / ${w}`, at),
    clicksWaitingAtEnd: await q(`sum(pburls_queue_jobs{queue="click-queue",state="waiting"})`, at),
    cpuPctOfLimit: Object.fromEntries(await Promise.all(['backend', 'db', 'worker', 'redis', 'nginx'].map(async (c) => [c, await q(cpuPct(c, w), at)]))),
  });
}
for (const r of rows) r.pass = r.p95 <= P95 && r.errPct < ERR && r.achieved >= 0.95 * r.target && !r.partial;
let capacity = null;
for (const r of rows) { if (r.pass) capacity = r; else break; }
const firstFail = rows.find((r) => !r.pass) || null;

const f = (v) => (v == null ? 'n/a' : v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1));
console.log(`Run ${id} (from Prometheus; p50/p95/p99 are bucket estimates)\n`);
console.log('| Step | Target req/s | Achieved req/s | p50 ms* | p95 ms* | p99 ms* | Errors % | Worker clicks/s | Clicks waiting at end | CPU % of limit: backend / db / worker / redis / nginx | Pass |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  const c = r.cpuPctOfLimit;
  console.log(`| ${r.step}${r.partial ? ' (cut short)' : ''} | ${r.target.toLocaleString('en-US')} | ${r.achieved.toLocaleString('en-US')} | ${f(r.p50)} | ${f(r.p95)} | ${f(r.p99)} | ${r.errPct.toFixed(2)} | ${f(r.workerClicksPerS)} | ${r.clicksWaitingAtEnd == null ? 'n/a' : Math.round(r.clicksWaitingAtEnd).toLocaleString('en-US')} | ${['backend', 'db', 'worker', 'redis', 'nginx'].map((k) => f(c[k])).join(' / ')} | ${r.pass ? 'yes' : '**no**'} |`);
}
console.log(`\nCapacity: ${capacity ? `${capacity.target} req/s (p95 ~${f(capacity.p95)} ms)` : 'none'}; first failing step: ${firstFail ? `${firstFail.step} (${firstFail.target} req/s)` : 'none'}`);
writeFileSync(join(dir, 'steps.json'), JSON.stringify({ runId: id, source: 'prometheus (latency = bucket estimates)', criteria: { p95: P95, errPct: ERR }, capacity, firstFail, rows }, null, 1));
