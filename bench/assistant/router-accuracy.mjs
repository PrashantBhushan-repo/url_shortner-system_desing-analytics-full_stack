// B7 router accuracy (docs/assistant/IMPROVEMENT_PLAN.md): runs the deterministic keyword router offline (no server,
// no LLM) over three labelled sets and reports accuracy and how often the LLM planner would be needed.
//   1. knowledge gold set (backend/src/assistant/knowledge/evaluation.json, cases): every question must be KNOWLEDGE
//   2. live-data cases (same file, liveDataCases): must route to their requiredTool
//   3. scenario fixture (backend/test/fixtures/assistant-v2-scenarios.json): expected top-level category
// "Planner needed" = the route the handler would send to the LLM planner (intent outside_scope or confidence low).
// Usage (repo root): node bench/assistant/router-accuracy.mjs [--label name]   → prints a table, writes JSON to D:\bench\assistant-eval
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { routeAssistantQuery } from '../../backend/src/assistant/routing/queryRouter.js';

const { values: args } = parseArgs({ options: { label: { type: 'string', default: 'router' } } });
const gold = JSON.parse(readFileSync('backend/src/assistant/knowledge/evaluation.json', 'utf8'));
const fixture = JSON.parse(readFileSync('backend/test/fixtures/assistant-v2-scenarios.json', 'utf8'));
const route = message => routeAssistantQuery({ message, context: {} }, { allowedOrigins: ['https://pburls.example'] });
const plannerNeeded = r => r.intent === 'outside_scope' || r.confidence === 'low';

const sets = {
  knowledge: gold.cases.map(c => ({ id: c.id, message: c.question, expect: r => r.category === 'KNOWLEDGE' && !plannerNeeded(r), want: 'KNOWLEDGE' })),
  liveData: gold.liveDataCases.map((c, i) => ({ id: `live-${i + 1}`, message: c.question, expect: r => r.tool === c.requiredTool, want: c.requiredTool })),
  scenarios: fixture.cases.filter(c => c.expected.category !== null).map(c => ({ id: c.id, message: c.message, expect: r => r.category === c.expected.category, want: c.expected.category })),
  // 4. held-out phrasings (written before the B7 change): help questions must be confident KNOWLEDGE, tools must stay tools.
  heldOut: heldOut('backend/test/fixtures/router-generalization.json', 'held'),
  // 5. second held-out set, written after seeing set 4's misses and before the follow-up fix.
  heldOut2: heldOut('backend/test/fixtures/router-generalization-2.json', 'held2'),
};
function heldOut(file, prefix) {
  return JSON.parse(readFileSync(file, 'utf8')).cases.map((c, i) => ({ id: `${prefix}-${i + 1}`, message: c.message, want: c.tool ?? c.category,
    expect: r => c.tool ? r.tool === c.tool : c.category === 'KNOWLEDGE' ? r.category === 'KNOWLEDGE' && !plannerNeeded(r) : r.category === c.category }));
}
const report = {};
for (const [name, items] of Object.entries(sets)) {
  const results = items.map(item => { const r = route(item.message); return { id: item.id, message: item.message, want: item.want, got: r.tool ?? `${r.category}/${r.intent}${r.confidence ? `/${r.confidence}` : ''}`, ok: item.expect(r), planner: plannerNeeded(r) }; });
  report[name] = { total: results.length, correct: results.filter(r => r.ok).length, plannerNeeded: results.filter(r => r.planner).length, misses: results.filter(r => !r.ok) };
}
console.table(Object.fromEntries(Object.entries(report).map(([k, v]) => [k, { total: v.total, correct: v.correct, accuracyPct: +(100 * v.correct / v.total).toFixed(1), plannerNeeded: v.plannerNeeded }])));
for (const [name, v] of Object.entries(report)) for (const m of v.misses) console.log(`${name}  ${m.id}  want ${m.want}  got ${m.got}  | ${m.message}`);
const out = join('D:/bench/assistant-eval', `${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${args.label}`);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'router.json'), JSON.stringify(report, null, 2));
console.log(`output: ${out}`);
