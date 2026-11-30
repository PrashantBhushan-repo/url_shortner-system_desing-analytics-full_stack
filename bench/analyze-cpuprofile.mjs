// Where does a Node process spend its CPU? Reads a .cpuprofile (node --cpu-prof) and prints self time
// grouped by package (node_modules/<pkg>, app code, Node internals, GC, idle) and the top functions.
// Usage: node bench/analyze-cpuprofile.mjs <file.cpuprofile> [--top 25]
import { readFileSync } from 'node:fs';

const file = process.argv[2];
const top = Number(process.argv[process.argv.indexOf('--top') + 1]) || 25;
const prof = JSON.parse(readFileSync(file, 'utf8'));
const byId = new Map(prof.nodes.map((n) => [n.id, n]));
const self = new Map();
// Time per sample = timeDeltas; attribute each delta to the sampled node.
for (let i = 0; i < prof.samples.length; i++) {
  const id = prof.samples[i];
  self.set(id, (self.get(id) || 0) + (prof.timeDeltas[i] || 0));
}
const total = [...self.values()].reduce((a, b) => a + b, 0);

function group(cf) {
  const url = cf.url || '';
  const fn = cf.functionName;
  if (fn === '(idle)') return '(idle: waiting for I/O)';
  if (fn === '(garbage collector)') return '(garbage collection)';
  if (fn === '(program)') return '(V8/native: program)';
  const m = url.match(/node_modules\/((@[^/]+\/)?[^/]+)/);
  if (m) {
    if (/\.prisma|@prisma|generated\/prisma/.test(url)) return 'prisma';
    return m[1];
  }
  if (/generated\/prisma/.test(url)) return 'prisma';
  if (url.startsWith('node:') || !url) return '(node internals)';
  return 'app: ' + url.replace(/^.*\/app\//, '').replace(/^file:\/\//, '');
}

const groups = new Map(), fns = new Map();
for (const [id, t] of self) {
  const n = byId.get(id); const cf = n.callFrame;
  const g = group(cf);
  groups.set(g, (groups.get(g) || 0) + t);
  const key = `${cf.functionName || '(anonymous)'}  [${g}${cf.lineNumber >= 0 ? ':' + (cf.lineNumber + 1) : ''}]`;
  fns.set(key, (fns.get(key) || 0) + t);
}
const pct = (t) => ((100 * t) / total).toFixed(1).padStart(5) + '%';
const busy = total - (groups.get('(idle: waiting for I/O)') || 0);
console.log(`Profile ${file}\nDuration ${(total / 1e6).toFixed(1)} s, busy (non-idle) ${(busy / 1e6).toFixed(1)} s = ${((100 * busy) / total).toFixed(0)}%\n`);
console.log('Self time by package / area:');
for (const [g, t] of [...groups].sort((a, b) => b[1] - a[1]).slice(0, 20)) console.log(`  ${pct(t)}  ${g}`);
console.log(`\nTop ${top} functions by self time:`);
for (const [f, t] of [...fns].sort((a, b) => b[1] - a[1]).slice(0, top)) console.log(`  ${pct(t)}  ${f}`);
