// B10 step 2 (docs/assistant/IMPROVEMENT_PLAN.md): merge REVIEWER-APPROVED candidates into the gold set
// (src/assistant/knowledge/evaluation.json). Dry run by default; --write applies. Every case is validated: question
// without credentials/e-mails and longer than 15 characters, existing article and section ids, no duplicate question
// or id. After merging, the router accuracy gate and eval runs include the new cases, and knowledge auto-sync uses
// them in its release gate (minimum recall/MRR).
// Usage (backend/): node scripts/assistant-gold-merge.mjs --file <reviewed.json> [--write]
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadPackagedCorpus } from '../src/assistant/knowledge/corpus.js';
import { mergeApprovedCandidates } from '../src/assistant/evaluation/candidates.js';

const { values: args } = parseArgs({ options: { file: { type: 'string' }, write: { type: 'boolean', default: false } } });
if (!args.file) throw Error('--file <reviewed candidates.json> is required');
const goldPath = new URL('../src/assistant/knowledge/evaluation.json', import.meta.url);
const gold = JSON.parse(readFileSync(goldPath, 'utf8'));
const { gold: next, added, rejected } = mergeApprovedCandidates(gold, JSON.parse(readFileSync(args.file, 'utf8')), { corpus: await loadPackagedCorpus() });
console.log(JSON.stringify({ before: gold.cases.length, added: added.map(c => c.id), rejected, after: next.cases.length, written: args.write && added.length > 0 }, null, 2));
if (args.write && added.length) writeFileSync(goldPath, JSON.stringify(next, null, 2) + '\n');
