// CPU used by each container during each step of a ramp run (from cAdvisor data in Prometheus).
// Window per step: its last 40 s (each step = 10 s ramp + 50 s hold, so this skips the ramp).
// Usage: node bench/step-cpu.mjs <run folder> [--prom http://127.0.0.1:4328] [--json]
// Prints one row per step: target req/s, then CPU cores used by backend, db, redis, nginx, worker.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--'));
const prom = args.includes('--prom') ? args[args.indexOf('--prom') + 1] : 'http://127.0.0.1:4328';
if (!dir || !existsSync(join(dir, 'console.txt'))) {
  console.error('usage: node bench/step-cpu.mjs <run folder with console.txt>');
  process.exit(1);
}
// run-k6.ps1 writes console.txt from PowerShell, which may save it as UTF-16 LE (BOM FF FE).
const raw = readFileSync(join(dir, 'console.txt'));
const consoleText = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString('utf16le') : raw.toString('utf8');
const start = Number(consoleText.match(/BENCH_START (\d+)/)?.[1]);
const stepsLine = consoleText.match(/BENCH_STEPS (\d+) ([\d,]+)/);
if (!start || !stepsLine) { console.error('BENCH_START / BENCH_STEPS not found in console.txt'); process.exit(1); }
const stepSec = Number(stepsLine[1]);
const rates = stepsLine[2].split(',').map(Number);
// Only the steps that ran (steps.json from analyze-steps.mjs), else every step that ended before the run's last line.
const ran = existsSync(join(dir, 'steps.json')) ? JSON.parse(readFileSync(join(dir, 'steps.json'), 'utf8')).rows.length : rates.length;

const services = ['backend', 'db', 'redis', 'nginx', 'worker'];
const windowSec = 40;
const query = `sum by (name) (increase(container_cpu_usage_seconds_total{cpu="total",name=~"pburls-bench-(${services.join('|')})-1"}[${windowSec}s])) / ${windowSec}`;

const rows = [];
for (let i = 0; i < ran; i++) {
  const end = (start + (i + 1) * stepSec * 1000) / 1000;
  const url = `${prom}/api/v1/query?query=${encodeURIComponent(query)}&time=${end}`;
  const res = await fetch(url).then((r) => r.json());
  const row = { step: i + 1, target: rates[i] };
  for (const s of services) {
    const hit = res.data?.result?.find((r) => r.metric.name === `pburls-bench-${s}-1`);
    row[s] = hit ? Number(Number(hit.value[1]).toFixed(2)) : null;
  }
  rows.push(row);
}
writeFileSync(join(dir, 'step-cpu.json'), JSON.stringify({ windowSec, unit: 'CPU cores', rows }, null, 2));
if (args.includes('--json')) { console.log(JSON.stringify(rows)); process.exit(0); }
console.log(`CPU cores used per step (average over the last ${windowSec} s of each ${stepSec} s step) - ${dir}`);
console.log(`| Step | Target req/s | ${services.join(' | ')} |`);
console.log(`|---|---|${services.map(() => '---').join('|')}|`);
for (const r of rows) console.log(`| ${r.step} | ${r.target.toLocaleString('en-US')} | ${services.map((s) => r[s] ?? '-').join(' | ')} |`);
