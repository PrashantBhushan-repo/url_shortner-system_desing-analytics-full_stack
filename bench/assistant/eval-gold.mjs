// B1 evaluation harness (docs/assistant/IMPROVEMENT_PLAN.md): sends every gold question through the real assistant HTTP
// API (POST /api/assistant/v2/stream, exactly as the chat widget does) and scores the answers in one table.
//
// Per question it records:
// - route category and answer mode/code
// - retrieval quality from the cited sources: article recall, required-section coverage and MRR
// - latency: client time to first token (TTFT), total time, and the server's own first_token and stage timings
// - tokens and cost from the budget ledger (AssistantUsageCall rows for the request id): input, output and thinking
//   tokens, reserved vs actual tokens (problem A1), and LLM calls per question (0 = answered without any LLM call)
// Answer correctness (LLM-as-judge or reference answers) is NOT scored yet: that needs the real model (Part 1, later).
//
// Works with the simulated provider (validates the harness and gives latency/accounting numbers; quality numbers are
// meaningless there) and with the real model (quality and cost numbers; needs an approved API budget).
//
// Usage (repo root):
//   node bench/assistant/eval-gold.mjs [--runs 3] [--base http://127.0.0.1:8080] [--label baseline]
//        [--db-container pburls-bench-db-1] [--db pburls_bench] [--limit 54]
// Output: D:\bench\assistant-eval\<stamp>-<label>\ results.jsonl, summary.json, summary.md
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { parseArgs } from 'node:util';


const { values: args } = parseArgs({ options: {
  runs: { type: 'string', default: '1' }, base: { type: 'string', default: 'http://127.0.0.1:8080' },
  label: { type: 'string', default: 'run' }, 'db-container': { type: 'string', default: 'pburls-bench-db-1' },
  db: { type: 'string', default: 'pburls_bench' }, limit: { type: 'string', default: '1000' },
  'gold-file': { type: 'string', default: 'backend/src/assistant/knowledge/evaluation.json' },
  // Gap between questions. 700 ms keeps one guest under ASSISTANT_GUEST_PER_MINUTE (max 100). Use 4000+ on the Gemini free tier.
  'pace-ms': { type: 'string', default: '700' },
} });
const goldFile = JSON.parse(readFileSync(args['gold-file'], 'utf8'));
const gold = (Array.isArray(goldFile) ? goldFile : goldFile.cases).slice(0, Number(args.limit));
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const out = join('D:/bench/assistant-eval', `${stamp}-${args.label}`);
mkdirSync(out, { recursive: true });

async function ask(question) {
  const started = performance.now();
  let ttft = null, done = null, error = null, text = '';
  const res = await fetch(`${args.base}/api/assistant/v2/stream`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: question, tone: 'concise' }), signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok || !res.body) {
    let body = {}; try { body = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, error: body.code || `HTTP_${res.status}`, totalMs: performance.now() - started };
  }
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n'); buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      let event; try { event = JSON.parse(line.slice(6)); } catch { continue; }
      if (event.type === 'delta') { if (ttft === null) ttft = performance.now() - started; text += event.text; }
      else if (event.type === 'done') done = event;
      else if (event.type === 'error') error = event.code || 'STREAM_ERROR';
    }
  }
  return { status: res.status, ttftMs: ttft, totalMs: performance.now() - started, done, error, text: done?.message ?? text };
}

function score(item, result) {
  const sources = result.done?.sources ?? [];
  const articles = [...new Set(sources.map(s => s.articleId))];
  const sections = new Set(sources.map(s => `${s.articleId}:${s.sectionId}`));
  const expected = item.expectedArticleIds ?? [];
  const required = item.requiredSectionIds ?? [];
  const firstHit = articles.findIndex(a => expected.includes(a));
  return {
    recall: expected.length ? expected.filter(a => articles.includes(a)).length / expected.length : null,
    sectionCoverage: required.length ? required.filter(s => sections.has(s)).length / required.length : null,
    reciprocalRank: expected.length ? (firstHit >= 0 ? 1 / (firstHit + 1) : 0) : null,
    sourcesReturned: sources.length,
  };
}

// Budget ledger rows for the given request ids (one psql call for the whole run).
function ledger(requestIds) {
  if (!requestIds.length) return new Map();
  const ids = requestIds.map(id => `'${id.replace(/[^a-f0-9-]/g, '')}'`).join(',');
  const sql = `COPY (SELECT request_id, kind, status, reserved_tokens, coalesce(input_tokens,0), coalesce(output_tokens,0), coalesce(thinking_tokens,0), coalesce(cached_tokens,0), coalesce(actual_tokens,0), coalesce(actual_cost, reserved_cost) FROM "AssistantUsageCall" WHERE request_id IN (${ids})) TO STDOUT WITH CSV`;
  const csv = execFileSync('docker', ['exec', '-i', args['db-container'], 'psql', '-U', 'postgres', '-d', args.db, '-Atq'], { input: sql }).toString();
  const byRequest = new Map();
  for (const line of csv.trim().split('\n').filter(Boolean)) {
    const [rid, kind, status, reserved, input, output, thinking, cached, actual, cost] = line.split(',');
    const r = byRequest.get(rid) ?? { calls: 0, generationCalls: 0, embeddingCalls: 0, reservedTokens: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, actualTokens: 0, costMicros: 0, unsettled: 0 };
    r.calls++; if (kind === 'generation') r.generationCalls++; else r.embeddingCalls++;
    r.reservedTokens += +reserved; r.inputTokens += +input; r.outputTokens += +output; r.thinkingTokens += +thinking; r.cachedTokens += +cached; r.actualTokens += +actual; r.costMicros += +cost;
    if (status !== 'SETTLED') r.unsettled++;
    byRequest.set(rid, r);
  }
  return byRequest;
}

const pct = (xs, p) => { const a = xs.filter(x => x != null).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)] : null; };
const mean = xs => { const a = xs.filter(x => x != null); return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; };

const rows = [];
for (let run = 1; run <= Number(args.runs); run++) {
  for (const item of gold) {
    const askedAt = performance.now();
    const result = await ask(item.question);
    rows.push({ run, id: item.id, question: item.question, expectAbstain: item.expectAbstain === true, status: result.status, error: result.error ?? null,
      category: result.done?.category ?? null, code: result.done?.code ?? null, answerMode: result.done?.data?.answerMode ?? null,
      requestId: result.done?.requestId ?? null, ttftMs: result.ttftMs, totalMs: result.totalMs,
      serverFirstTokenMs: result.done?.timing?.find(t => t.stage === 'first_token')?.ms ?? null, timing: result.done?.timing ?? [],
      ...score(item, result), answer: (result.text ?? '').slice(0, 600) });
    const wait = Number(args['pace-ms']) - (performance.now() - askedAt);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    process.stdout.write(`\rrun ${run}/${args.runs}  ${rows.length}/${gold.length * Number(args.runs)} questions`);
  }
}
process.stdout.write('\n');
const usage = ledger(rows.map(r => r.requestId).filter(Boolean));
for (const r of rows) Object.assign(r, usage.get(r.requestId) ?? { calls: 0, generationCalls: 0, embeddingCalls: 0, reservedTokens: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cachedTokens: 0, actualTokens: 0, costMicros: 0, unsettled: 0 });
writeFileSync(join(out, 'results.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');

const ok = rows.filter(r => !r.error && r.status === 200);
const summary = {
  label: args.label, base: args.base, runs: Number(args.runs), questions: gold.length, requests: rows.length,
  errors: rows.length - ok.length, errorCodes: Object.fromEntries([...new Set(rows.filter(r => r.error).map(r => r.error))].map(c => [c, rows.filter(r => r.error === c).length])),
  answered: ok.filter(r => r.code === 'GROUNDED_ANSWER').length,
  // B8: questions the docs do not answer. Correct = anything except a grounded answer or tool result.
  abstention: (() => { const a = ok.filter(r => r.expectAbstain); if (!a.length) return null;
    const falseAnswers = a.filter(r => ['GROUNDED_ANSWER', 'TOOL_RESULT'].includes(r.code)).length;
    return { cases: a.length, abstained: a.length - falseAnswers, falseAnswers, abstentionPct: (100 * (a.length - falseAnswers)) / a.length }; })(),
  quality: { recallAt4: mean(ok.map(r => r.recall)), mrr: mean(ok.map(r => r.reciprocalRank)), sectionCoverage: mean(ok.map(r => r.sectionCoverage)) },
  latencyMs: { ttftP50: pct(ok.map(r => r.ttftMs), 50), ttftP95: pct(ok.map(r => r.ttftMs), 95), totalP50: pct(ok.map(r => r.totalMs), 50), totalP95: pct(ok.map(r => r.totalMs), 95),
    serverFirstTokenP50: pct(ok.map(r => r.serverFirstTokenMs), 50) },
  tokensPerQuestion: { input: mean(ok.map(r => r.inputTokens)), output: mean(ok.map(r => r.outputTokens)), thinking: mean(ok.map(r => r.thinkingTokens)), actual: mean(ok.map(r => r.actualTokens)), reserved: mean(ok.map(r => r.reservedTokens)) },
  promptCacheHitPct: (() => { const i = ok.reduce((s, r) => s + r.inputTokens, 0); return i ? (100 * ok.reduce((s, r) => s + r.cachedTokens, 0)) / i : null; })(),
  reservedToActualRatio: (() => { const a = ok.reduce((s, r) => s + r.actualTokens, 0); return a ? ok.reduce((s, r) => s + r.reservedTokens, 0) / a : null; })(),
  llmCallsPerQuestion: mean(ok.map(r => r.generationCalls)), embeddingCallsPerQuestion: mean(ok.map(r => r.embeddingCalls)),
  answeredWithoutLlmPct: ok.length ? (100 * ok.filter(r => r.generationCalls === 0).length) / ok.length : null,
  costMicrosPer1000Questions: (() => { const m = mean(ok.map(r => r.costMicros)); return m == null ? null : m * 1000; })(),
  unsettledReservations: rows.reduce((s, r) => s + r.unsettled, 0),
  answerCorrectness: 'not scored yet (needs the real model; IMPROVEMENT_PLAN B1 part 2)',
};
writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
const f = (x, d = 1) => (x == null ? 'n/a' : Number(x).toFixed(d));
const md = `# Assistant gold-set evaluation: ${args.label}\n\n${summary.requests} requests (${summary.questions} questions × ${summary.runs} runs) against ${args.base}\n\n` +
  `| Metric | Value |\n|---|---|\n| Errors | ${summary.errors} ${JSON.stringify(summary.errorCodes)} |\n| Grounded answers | ${summary.answered} |\n` +
  (summary.abstention ? `| Correct abstentions (B8) | ${summary.abstention.abstained} / ${summary.abstention.cases} (${f(summary.abstention.abstentionPct, 1)}%), false answers ${summary.abstention.falseAnswers} |\n` : '') +
  `| Recall@4 (articles) | ${f(summary.quality.recallAt4, 3)} |\n| MRR | ${f(summary.quality.mrr, 3)} |\n| Required-section coverage | ${f(summary.quality.sectionCoverage, 3)} |\n` +
  `| TTFT p50 / p95 (ms) | ${f(summary.latencyMs.ttftP50, 0)} / ${f(summary.latencyMs.ttftP95, 0)} |\n| Total p50 / p95 (ms) | ${f(summary.latencyMs.totalP50, 0)} / ${f(summary.latencyMs.totalP95, 0)} |\n` +
  `| Input / output tokens per question | ${f(summary.tokensPerQuestion.input, 0)} / ${f(summary.tokensPerQuestion.output, 0)} |\n| Reserved ÷ actual tokens | ${f(summary.reservedToActualRatio, 2)} |\n| Prompt-cache hit (share of input tokens) | ${f(summary.promptCacheHitPct, 1)}% |\n` +
  `| LLM calls / embedding calls per question | ${f(summary.llmCallsPerQuestion, 2)} / ${f(summary.embeddingCallsPerQuestion, 2)} |\n| Answered without any LLM call | ${f(summary.answeredWithoutLlmPct, 1)}% |\n` +
  `| Estimated cost per 1,000 questions (micros) | ${f(summary.costMicrosPer1000Questions, 0)} |\n| Unsettled reservations | ${summary.unsettledReservations} |\n| Answer correctness | ${summary.answerCorrectness} |\n`;
writeFileSync(join(out, 'summary.md'), md);
console.log(md);
console.log(`output: ${out}`);
