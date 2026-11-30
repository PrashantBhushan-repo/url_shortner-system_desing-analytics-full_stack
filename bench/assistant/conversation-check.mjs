// A3/B5 check: one long guest conversation (same conversationId) through the real API. Per turn it records the
// answer mode and the input tokens from the budget ledger, to show the prompt stays bounded as the chat grows.
// Usage (repo root): node bench/assistant/conversation-check.mjs [--turns 12] [--label name]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({ options: {
  turns: { type: 'string', default: '12' }, base: { type: 'string', default: 'http://127.0.0.1:8080' },
  label: { type: 'string', default: 'conversation' }, 'db-container': { type: 'string', default: 'pburls-bench-db-1' }, db: { type: 'string', default: 'pburls_bench' },
  // results.jsonl of an eval-gold run: use only questions that were grounded there (meaningful with the simulator).
  'grounded-from': { type: 'string' },
} });
const gold = JSON.parse(readFileSync('backend/src/assistant/knowledge/evaluation.json', 'utf8')).cases;
const grounded = args['grounded-from'] ? new Set(readFileSync(args['grounded-from'], 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l)).filter(r => r.code === 'GROUNDED_ANSWER').map(r => r.question)) : null;
const questions = gold.filter(c => c.expectedArticleIds?.length && (!grounded || grounded.has(c.question))).slice(0, Number(args.turns)).map(c => c.question);
const conversationId = randomUUID();
const rows = [];
for (const [i, question] of questions.entries()) {
  const res = await fetch(`${args.base}/api/assistant/v2/stream`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: question, tone: 'concise', conversationId }) });
  const text = await res.text();
  const done = text.split('\n').filter(l => l.startsWith('data: ')).map(l => { try { return JSON.parse(l.slice(6)); } catch { return null; } }).find(e => e?.type === 'done' || e?.type === 'error');
  rows.push({ turn: i + 1, question, status: res.status, code: done?.code, answerMode: done?.data?.answerMode ?? done?.answerMode ?? null, requestId: done?.requestId ?? null });
  await new Promise(r => setTimeout(r, 700));
}
const ids = rows.map(r => r.requestId).filter(Boolean).map(id => `'${id.replace(/[^a-f0-9-]/g, '')}'`).join(',');
const csv = ids ? execFileSync('docker', ['exec', '-i', args['db-container'], 'psql', '-U', 'postgres', '-d', args.db, '-Atq'],
  { input: `COPY (SELECT request_id, sum(coalesce(input_tokens,0)) FROM "AssistantUsageCall" WHERE kind='generation' AND request_id IN (${ids}) GROUP BY 1) TO STDOUT WITH CSV` }).toString() : '';
const input = new Map(csv.trim().split('\n').filter(Boolean).map(l => l.split(',')).map(([id, n]) => [id, Number(n)]));
for (const r of rows) r.inputTokens = input.get(r.requestId) ?? 0;
const out = join('D:/bench/assistant-eval', `${new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${args.label}`);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'conversation.json'), JSON.stringify(rows, null, 2));
console.table(rows.map(({ turn, code, answerMode, inputTokens }) => ({ turn, code, answerMode, inputTokens })));
console.log(`output: ${out}`);
