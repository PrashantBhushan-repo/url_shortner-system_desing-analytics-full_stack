// Before/after chart for single-user request times (e.g. T3 analytics), from analyze-t3.mjs output (t3.json).
// One row per request; bars for each run, on a log scale (times span 10 ms to 60 s). Labels are written on the bars.
// Usage: node bench/chart-compare.mjs --link busiest --out docs/benchmarks/charts/stage-3/t3-busiest.svg --title "..."
//        --run "Before|<run id>" --run "After index|<run id>" --run "After COUNT(*)|<run id>" [--iteration 1]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const runs = args.flatMap((a, i) => (a === '--run' ? [args[i + 1]] : [])).map((s) => { const [label, id] = s.split('|'); return { label, rows: JSON.parse(readFileSync(join('D:/bench/k6-output', id, 't3.json'), 'utf8')) }; });
const link = opt('--link') || 'busiest';
const iteration = Number(opt('--iteration') || 1);
const endpoints = [...new Set(runs.flatMap((r) => r.rows.filter((x) => x.link === link).map((x) => x.endpoint)))];
const data = endpoints.map((e) => ({
  label: e.replace('/api/analytics/:id/', '').replace('/api/', ''),
  values: runs.map((r) => r.rows.find((x) => x.link === link && x.endpoint === e && x.iteration === iteration)),
})).filter((d) => d.values.every((v) => v && v.status === 200) && d.label !== 'subscription');
// Whole page = the 6 requests one after another.
data.push({ label: 'whole page', values: runs.map((r) => ({ ms: r.rows.filter((x) => x.link === link && x.iteration === iteration).reduce((a, x) => a + x.ms, 0), status: 200 })) });

const W = 980, ML = 130, MR = 40, top = 96, barH = 16, gap = 6, groupGap = 18;
const H = top + data.length * (runs.length * (barH + gap) + groupGap) + 70;
const lo = 1, hi = 1e6; // 1 ms .. 1,000 s
const x = (ms) => ML + ((Math.log10(Math.max(ms, lo)) - Math.log10(lo)) / (Math.log10(hi) - Math.log10(lo))) * (W - ML - MR);
const colors = ['#ec4647', '#f2a600', '#257de0', '#00b894'];
const fmt = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const svg = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="Segoe UI, Inter, Helvetica, Arial, sans-serif">`,
  `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
  `<text x="${ML}" y="34" font-size="19" font-weight="700" fill="#191919">${esc(opt('--title') || '')}</text>`,
  `<text x="${ML}" y="56" font-size="12" fill="#666666">${esc(opt('--subtitle') || '')}</text>`];
for (const t of [1, 10, 100, 1000, 10000, 100000, 1000000]) {
  svg.push(`<line x1="${x(t)}" x2="${x(t)}" y1="${top - 10}" y2="${H - 60}" stroke="#e6e6e6"/>`);
  svg.push(`<text x="${x(t)}" y="${H - 44}" font-size="11" fill="#666666" text-anchor="middle">${fmt(t)}</text>`);
}
svg.push(`<text x="${ML + (W - ML - MR) / 2}" y="${H - 24}" font-size="12" fill="#666666" text-anchor="middle">Response time, one user, ${iteration === 1 ? 'first (cold) load' : `load ${iteration} (warm)`} (log scale)</text>`);
let y = top;
for (const d of data) {
  svg.push(`<text x="${ML - 10}" y="${y + (runs.length * (barH + gap)) / 2}" font-size="13" font-weight="${d.label === 'whole page' ? 700 : 400}" fill="#191919" text-anchor="end" dominant-baseline="middle">${esc(d.label)}</text>`);
  d.values.forEach((v, k) => {
    const w = Math.max(2, x(v.ms) - ML);
    svg.push(`<rect x="${ML}" y="${y}" width="${w}" height="${barH}" rx="4" fill="${colors[k]}"><title>${esc(runs[k].label)}: ${fmt(v.ms)}</title></rect>`);
    svg.push(`<text x="${ML + w + 6}" y="${y + barH / 2}" font-size="11" fill="#191919" dominant-baseline="middle">${fmt(v.ms)}${k === 0 ? '' : d.values[0].ms / v.ms >= 1.1 ? `  (${(d.values[0].ms / v.ms).toFixed(d.values[0].ms / v.ms >= 10 ? 0 : 1)}× faster)` : '  (no change)'}</text>`);
    y += barH + gap;
  });
  y += groupGap;
}
// Legend (one entry per run, in bar order).
runs.forEach((r, k) => {
  svg.push(`<rect x="${ML + k * 210}" y="68" width="10" height="10" rx="2" fill="${colors[k]}"/>`);
  svg.push(`<text x="${ML + k * 210 + 16}" y="77" font-size="12" fill="#191919">${esc(r.label)}</text>`);
});
svg.push('</svg>');
const out = opt('--out');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, svg.join('\n'));
console.log(`chart: ${out}`);
