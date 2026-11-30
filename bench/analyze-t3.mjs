// Table of a T3 single-user run: time per endpoint, per link size, per iteration (1 = cold, 2-3 = warm),
// and the whole page (the 6 requests one after another; the browser sends some in parallel, so a real page can be
// faster than this sum, but never faster than its slowest request).
// Usage: node bench/analyze-t3.mjs <run id or folder>
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let dir = process.argv[2];
if (!existsSync(dir)) dir = join('D:/bench/k6-output', dir);
const raw = readFileSync(join(dir, 'console.txt'));
const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf8');
// Lines printed as "T3 {...}" or "T5 {...}" (any test number).
const rows = [...text.matchAll(/T\d+ (\{[^\n]*?\})(?:" source|$)/gm)].map((m) => JSON.parse(m[1].replace(/\\"/g, '"')));
const iterations = [...new Set(rows.map((r) => r.iteration))].sort();
const sizes = [...new Set(rows.map((r) => r.link))]; // in the order the script sent them
const endpoints = [...new Set(rows.map((r) => r.endpoint))];
const fmt = (ms) => (ms == null ? '' : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);

const out = [];
for (const size of sizes) {
  const first = rows.find((r) => r.link === size);
  const extra = first.rows != null ? `: ${first.rows} rows, ${(first.bytes / 1048576).toFixed(2)} MB` : '';
  out.push(`\n**${size}** (${first.urlId})${extra}\n`);
  out.push(`| Request | ${iterations.map((i) => (i === 1 ? 'cold (1st)' : `warm (${i})`)).join(' | ')} | status |`);
  out.push(`|---|${iterations.map(() => '---').join('|')}|---|`);
  for (const e of endpoints) {
    const cells = iterations.map((i) => fmt(rows.find((r) => r.link === size && r.endpoint === e && r.iteration === i)?.ms));
    const statuses = [...new Set(rows.filter((r) => r.link === size && r.endpoint === e).map((r) => r.status))].join('/');
    out.push(`| ${e} | ${cells.join(' | ')} | ${statuses} |`);
  }
  const page = iterations.map((i) => fmt(rows.filter((r) => r.link === size && r.iteration === i).reduce((a, r) => a + r.ms, 0)));
  const slowest = iterations.map((i) => fmt(Math.max(...rows.filter((r) => r.link === size && r.iteration === i).map((r) => r.ms))));
  out.push(`| **whole page (sum of 6)** | ${page.join(' | ')} | |`);
  out.push(`| **slowest single request** | ${slowest.join(' | ')} | |`);
}
console.log(out.join('\n'));
writeFileSync(join(dir, 't3.json'), JSON.stringify(rows, null, 1));
