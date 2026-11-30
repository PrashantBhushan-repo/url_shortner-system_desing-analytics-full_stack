// B10 step 1 (docs/assistant/IMPROVEMENT_PLAN.md): export gold-set CANDIDATES from thumbs-down answers and failed
// evaluations, for human review. Read-only on the database. Questions with credentials/e-mails are skipped; the rest
// are redacted; no user, thread or message ids and no free-text comments are written.
//
// Usage (backend/):
//   DATABASE_URL=... node scripts/assistant-feedback-candidates.mjs [--days 30] [--limit 500] --out <file.json>
// The output is a review file: set "approved": true and fill expectedArticleIds (and optionally requiredSectionIds,
// reviewFocus) on the cases that are right, then run scripts/assistant-gold-merge.mjs. Keep the file out of git.
import pg from 'pg';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';
import { CANDIDATE_SQL, buildGoldCandidates } from '../src/assistant/evaluation/candidates.js';

const { values: args } = parseArgs({ options: { days: { type: 'string', default: '30' }, limit: { type: 'string', default: '500' }, out: { type: 'string' } } });
const url = process.env.ASSISTANT_EVAL_DATABASE_URL || process.env.DATABASE_URL;
if (!url) throw Error('Set DATABASE_URL (or ASSISTANT_EVAL_DATABASE_URL)');
if (!args.out) throw Error('--out <file.json> is required (keep it outside the repository)');
const days = Math.min(Math.max(Number(args.days), 1), 90), limit = Math.min(Math.max(Number(args.limit), 1), 5000);

const pool = new pg.Pool({ connectionString: url, max: 1, options: '-c default_transaction_read_only=on', statement_timeout: 30000 });
try {
  const { rows } = await pool.query(CANDIDATE_SQL, [days, limit]);
  const result = buildGoldCandidates(rows, { corpus: await loadPackagedCorpus() });
  const file = { generatedAt: new Date().toISOString(), windowDays: days, ...result,
    howToReview: 'For each correct candidate set approved: true and expectedArticleIds (ids from suggestedArticleIds or knowledge/content). diagnosis "misroute?" = the router does not send it to docs; "knowledge_gap?" = docs may be missing (write/approve an article first); then run scripts/assistant-gold-merge.mjs --file <this file>.' };
  writeFileSync(args.out, JSON.stringify(file, null, 2));
  const by = result.candidates.reduce((m, c) => ({ ...m, [c.diagnosis]: (m[c.diagnosis] ?? 0) + 1 }), {});
  console.log(JSON.stringify({ rows: rows.length, candidates: result.candidates.length, skippedPrivate: result.skippedPrivate, byDiagnosis: by, out: args.out }));
} finally { await pool.end(); }
