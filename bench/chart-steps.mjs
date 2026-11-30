// Interview chart for a stepped load test (e.g. T1 redirect): one SVG, three stacked panels on the same x-axis (load step):
//   1. requests/s handled vs requested      2. p95 / p99 latency (log scale) vs the 100 ms target
//   3. CPU of each app container as % of its Docker limit (shows which part runs out first)
// The capacity step (last passing) and the first failing step are shaded and labelled on the chart.
// Inputs: the run's steps.json (bench/analyze-steps.mjs) and console.txt (BENCH_START), plus the bench Prometheus
// (127.0.0.1:4328) for container CPU. Output: <run folder>/chart.svg; --publish <path> also copies it into the repo.
// Usage: node bench/chart-steps.mjs <run id> [--title "T1 Redirect, baseline"] [--publish docs/benchmarks/charts/t1-baseline.svg]
import { readFileSync, writeFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
let dir = args[0];
if (!existsSync(dir)) dir = join('D:/bench/k6-output', dir);
const steps = JSON.parse(readFileSync(join(dir, 'steps.json'), 'utf8'));
const raw = readFileSync(join(dir, 'console.txt'));
const consoleText = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf8');
const loadStart = Number(consoleText.match(/BENCH_START (\d+)/)[1]) / 1000;
const stepLen = Number(consoleText.match(/BENCH_STEPS (\d+)/)[1]);
const rows = steps.rows;
const title = opt('--title') || `Load test ${steps.runId}`;

// ---- Container CPU per step (average over each step's 50 s hold, as a fraction of the container's CPU limit) ----
const PROM = 'http://127.0.0.1:4328/api/v1/query';
const CONTAINERS = ['backend', 'redirect', 'db', 'worker', 'redis', 'nginx'];
async function cpuAt(endS, windowS) {
  const q = `sum by(container)(increase(container_cpu_usage_seconds_total{container=~"${CONTAINERS.join('|')}"}[${windowS}s])) / ${windowS}`
    + ` / on(container) (max by(container)(container_spec_cpu_quota{container=~"${CONTAINERS.join('|')}"}) / max by(container)(container_spec_cpu_period{container=~"${CONTAINERS.join('|')}"}))`;
  const r = await fetch(`${PROM}?query=${encodeURIComponent(q)}&time=${endS}`).then((x) => x.json());
  const out = {};
  for (const s of r.data?.result || []) out[s.metric.container] = Number(s.value[1]);
  return out;
}
const cpu = [];
for (const r of rows) {
  const end = loadStart + r.step * stepLen;
  cpu.push(await cpuAt(Math.round(end), r.step === 1 ? stepLen : stepLen - 10));
}

// ---- Layout ----
const W = 980, ML = 78, MR = 150, PW = W - ML - MR;
const TOP = 92, PH = [190, 190, 170], GAP = 46;
const panelY = [TOP, TOP + PH[0] + GAP, TOP + PH[0] + PH[1] + 2 * GAP];
const H = panelY[2] + PH[2] + 92;
const n = rows.length;
const x = (i) => ML + (n === 1 ? PW / 2 : (i * PW) / (n - 1)); // i = 0..n-1
const C = { surface: '#ffffff', text: '#191919', text2: '#666666', grid: '#e6e6e6', axis: '#bdbdbd',
  s1: '#257de0', s2: '#f47230', s3: '#00b894', s4: '#f2a600', s5: '#ee7fac', ref: '#8c8c8c',
  good: '#0aac23', goodBg: 'rgba(10,172,35,0.10)', bad: '#dc3c3d', badBg: 'rgba(220,60,61,0.10)' };
const fmt = (v) => (v === 0 ? '0' : v >= 100 ? Math.round(v).toLocaleString('en-US') : v >= 10 ? v.toFixed(0) : v.toFixed(1));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
let svg = [];
const t = (xx, yy, s, o = {}) => svg.push(`<text x="${xx}" y="${yy}" fill="${o.fill || C.text2}" font-size="${o.size || 12}" font-weight="${o.weight || 400}" text-anchor="${o.anchor || 'start'}"${o.baseline ? ` dominant-baseline="${o.baseline}"` : ''}>${esc(s)}</text>`);
const path = (pts, color, dash) => svg.push(`<path d="${pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('')}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"${dash ? ' stroke-dasharray="5 4"' : ''}/>`);
const dot = (xx, yy, color, tip) => svg.push(`<circle cx="${xx.toFixed(1)}" cy="${yy.toFixed(1)}" r="4" fill="${color}" stroke="${C.surface}" stroke-width="2"><title>${esc(tip)}</title></circle>`);

// Bands for the capacity step and the first failing step, across all three panels.
const capIdx = steps.capacity ? rows.findIndex((r) => r.step === steps.capacity.step) : -1;
const failIdx = steps.firstFail ? rows.findIndex((r) => r.step === steps.firstFail.step) : -1;
const half = n > 1 ? PW / (n - 1) / 2 : 20;
for (const [idx, bg] of [[capIdx, C.goodBg], [failIdx, C.badBg]]) {
  if (idx < 0) continue;
  const bx0 = Math.max(ML - 16, x(idx) - half), bx1 = Math.min(ML + PW + 16, x(idx) + half);
  svg.push(`<rect x="${bx0}" y="${panelY[0] - 8}" width="${bx1 - bx0}" height="${panelY[2] + PH[2] - panelY[0] + 8}" fill="${bg}"/>`);
}

// Panel 1: throughput (linear)
{
  const y0 = panelY[0], h = PH[0];
  const max = Math.max(...rows.map((r) => Math.max(r.target || 0, r.achieved))) * 1.1;
  const y = (v) => y0 + h - (v / max) * h;
  const tick = [1, 2, 2.5, 5, 10].map((m) => m * 10 ** Math.floor(Math.log10(max / 4))).find((s) => max / s <= 6);
  for (let v = 0; v <= max; v += tick) {
    svg.push(`<line x1="${ML}" x2="${ML + PW}" y1="${y(v)}" y2="${y(v)}" stroke="${C.grid}"/>`);
    t(ML - 8, y(v), fmt(v), { anchor: 'end', baseline: 'middle', size: 11 });
  }
  t(ML, y0 - 14, 'Requests per second: sent by k6 (dashed) vs completed by the app', { fill: C.text, size: 13, weight: 600 });
  path(rows.map((r, i) => [x(i), y(r.target)]), C.ref, true);
  path(rows.map((r, i) => [x(i), y(r.achieved)]), C.s1);
  rows.forEach((r, i) => dot(x(i), y(r.achieved), C.s1, `Step ${r.step}: target ${fmt(r.target)}, completed ${fmt(r.achieved)} req/s`));
  const last = rows[n - 1];
  t(x(n - 1) + 10, y(last.achieved), 'completed', { fill: C.text, baseline: 'middle' });
  t(x(n - 1) + 10, y(last.target) - (Math.abs(y(last.target) - y(last.achieved)) < 14 ? 14 : 0), 'sent (target)', { baseline: 'middle' });
}

// Panel 2: latency, log scale
{
  const y0 = panelY[1], h = PH[1];
  const vals = rows.flatMap((r) => [r.p95, r.p99]).filter((v) => v > 0);
  const lo = 10 ** Math.floor(Math.log10(Math.min(...vals, 50))), hi = 10 ** Math.ceil(Math.log10(Math.max(...vals, 150)));
  const y = (v) => y0 + h - ((Math.log10(Math.max(v, lo)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * h;
  for (let v = lo; v <= hi; v *= 10) {
    svg.push(`<line x1="${ML}" x2="${ML + PW}" y1="${y(v)}" y2="${y(v)}" stroke="${C.grid}"/>`);
    t(ML - 8, y(v), v >= 1000 ? `${v / 1000} s` : `${v} ms`, { anchor: 'end', baseline: 'middle', size: 11 });
  }
  t(ML, y0 - 14, 'Response time (log scale): p95 and p99, measured by k6', { fill: C.text, size: 13, weight: 600 });
  const slo = steps.criteria.p95;
  svg.push(`<line x1="${ML}" x2="${ML + PW}" y1="${y(slo)}" y2="${y(slo)}" stroke="${C.bad}" stroke-width="1.5" stroke-dasharray="6 4"/>`);
  t(ML + 6, y(slo) - 6, `target: p95 ≤ ${slo} ms`, { fill: C.bad, size: 11 });
  path(rows.map((r, i) => [x(i), y(r.p99)]), C.s2);
  path(rows.map((r, i) => [x(i), y(r.p95)]), C.s1);
  rows.forEach((r, i) => { dot(x(i), y(r.p99), C.s2, `Step ${r.step} (${fmt(r.target)} req/s): p99 ${fmt(r.p99)} ms`); dot(x(i), y(r.p95), C.s1, `Step ${r.step} (${fmt(r.target)} req/s): p95 ${fmt(r.p95)} ms`); });
  const last = rows[n - 1];
  const y95 = y(last.p95), y99 = y(last.p99), sep = Math.abs(y95 - y99) < 14 ? 7 : 0;
  t(x(n - 1) + 10, y99 - sep, 'p99', { fill: C.text, baseline: 'middle' });
  t(x(n - 1) + 10, y95 + sep, 'p95', { fill: C.text, baseline: 'middle' });
}

// Panel 3: CPU % of limit per container
{
  const y0 = panelY[2], h = PH[2];
  const y = (v) => y0 + h - (Math.min(v, 1.1) / 1.1) * h;
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    svg.push(`<line x1="${ML}" x2="${ML + PW}" y1="${y(v)}" y2="${y(v)}" stroke="${v === 1 ? C.axis : C.grid}"${v === 1 ? ' stroke-dasharray="3 3"' : ''}/>`);
    t(ML - 8, y(v), `${v * 100}%`, { anchor: 'end', baseline: 'middle', size: 11 });
  }
  t(ML, y0 - 14, 'CPU used by each container, as % of its Docker limit (100% = that part is the bottleneck)', { fill: C.text, size: 13, weight: 600 });
  // Containers with no data in this run (e.g. "redirect" without the role split) are left out.
  for (let k = CONTAINERS.length - 1; k >= 0; k--) if (cpu.every((s) => s[CONTAINERS[k]] === undefined)) CONTAINERS.splice(k, 1);
  const colors = [C.s1, C.s2, C.s3, C.s4, C.s5, '#008a17'];
  const ends = [];
  if (cpu.every((s) => Object.keys(s).length === 0)) {
    // Note text, wrapped at sentence breaks (". "), on a white box so grid lines don't cross it.
    const note = (opt('--no-cpu-note') || 'Container CPU was not recorded for this run').split(/(?<=[.:]) /);
    svg.push(`<rect x="${ML + 20}" y="${y0 + h / 2 - 22}" width="${PW - 40}" height="${note.length * 18 + 14}" fill="${C.surface}"/>`);
    note.forEach((line, k) => t(ML + PW / 2, y0 + h / 2 - 4 + k * 18, line, { anchor: 'middle', size: 13, fill: C.text2 }));
    CONTAINERS.length = 0; // nothing to draw
  }
  CONTAINERS.forEach((c, k) => {
    const pts = rows.map((r, i) => [x(i), y(cpu[i][c] ?? 0)]);
    path(pts, colors[k]);
    rows.forEach((r, i) => dot(x(i), y(cpu[i][c] ?? 0), colors[k], `Step ${r.step} (${fmt(r.target)} req/s): ${c} CPU ${Math.round(100 * (cpu[i][c] ?? 0))}% of its limit`));
    ends.push({ c, yy: pts[n - 1][1], color: colors[k], v: cpu[n - 1][c] ?? 0 });
  });
  ends.sort((a, b) => a.yy - b.yy);
  for (let k = 1; k < ends.length; k++) if (ends[k].yy - ends[k - 1].yy < 14) ends[k].yy = ends[k - 1].yy + 14;
  for (const e of ends) {
    svg.push(`<rect x="${x(n - 1) + 10}" y="${e.yy - 4}" width="8" height="8" rx="2" fill="${e.color}"/>`);
    t(x(n - 1) + 22, e.yy, `${e.c} ${Math.round(e.v * 100)}%`, { fill: C.text, baseline: 'middle' });
  }
}

// X axis (shared): step targets
const xb = panelY[2] + PH[2];
rows.forEach((r, i) => t(x(i), xb + 18, fmt(r.target), { anchor: 'middle', size: 11 }));
t(ML + PW / 2, xb + 40, 'Load step: requests per second sent (each step held for 50 s after a 10 s climb)', { anchor: 'middle', size: 12 });

// Key-point labels at the top of their bands.
const label = (idx, color, lines, row = 0) => {
  if (idx < 0) return;
  // Text sits beside the step's point, on the side with more room, inside the plot.
  const anchor = x(idx) > ML + PW / 2 ? 'end' : 'start';
  const lx = anchor === 'end' ? x(idx) - 10 : x(idx) + 10;
  lines.forEach((s, k) => t(lx, panelY[0] + 10 + row * 40 + k * 15, s, { fill: k ? C.text : color, weight: k ? 400 : 700, anchor }));
};
if (steps.capacity) { const c = steps.capacity; label(capIdx, C.good, [`Capacity: ${fmt(c.target)} req/s`, `p95 ${fmt(c.p95)} ms · p99 ${fmt(c.p99)} ms · errors ${c.errPct.toFixed(2)}%`]); }
if (steps.firstFail) { const f = steps.firstFail; const why = [f.p95 > steps.criteria.p95 && `p95 ${fmt(f.p95)} ms`, f.errPct >= steps.criteria.errPct && `errors ${f.errPct.toFixed(1)}%`, f.target && f.achieved < 0.95 * f.target && `only ${fmt(f.achieved)} req/s completed`].filter(Boolean).join(' · '); label(failIdx, C.bad, [`Breaks at ${fmt(f.target)} req/s`, why], 1); }

const head = [
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="Segoe UI, Inter, Helvetica, Arial, sans-serif" role="img" aria-label="${esc(title)}">`,
  `<rect width="${W}" height="${H}" fill="${C.surface}"/>`,
  `<text x="${ML}" y="34" fill="${C.text}" font-size="19" font-weight="700">${esc(title)}</text>`,
  `<text x="${ML}" y="56" fill="${C.text2}" font-size="12">${esc(opt('--subtitle') || '')}</text>`,
  `<text x="${ML}" y="${H - 16}" fill="${C.text2}" font-size="11">Run ${esc(steps.runId)} · pass = p95 ≤ ${steps.criteria.p95} ms, errors &lt; ${steps.criteria.errPct}%, ≥95% of target completed · source: ${esc(steps.source || 'k6 summary.json (latency) + Prometheus (CPU)')}</text>`,
];
const out = join(dir, 'chart.svg');
writeFileSync(out, [...head, ...svg, '</svg>'].join('\n'));
console.log(`chart: ${out}`);
const pub = opt('--publish');
if (pub) { mkdirSync(dirname(pub), { recursive: true }); copyFileSync(out, pub); console.log(`published: ${pub}`); }
