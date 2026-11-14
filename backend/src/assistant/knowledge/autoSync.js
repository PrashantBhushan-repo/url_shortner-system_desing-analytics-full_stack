import { KnowledgeStore } from './store.js';
import { ingestKnowledge } from './ingest.js';
import { createKnowledgeRetriever } from './retrieve.js';
import { evaluateRetrieval } from './evaluate.js';
import { sha256 } from './corpus.js';

/**
 * Automatic knowledge release — new or edited articles go live without a
 * manual CLI run, behind an automated quality gate.
 *
 *   packaged corpus hash == active release?  → nothing to do ('current')
 *   otherwise:
 *     1. stage   ingestKnowledge(): embeds ONLY new/changed sections (the
 *                embedding cache is keyed by content hash), bounded allowance
 *     2. gate    evaluateRetrieval() on the staged release with the reviewed
 *                question set; must meet minRecall / minMrr and must not be
 *                worse than the currently active release by more than `tolerance`
 *     3. activate compare-and-set on the active pointer (expectedActive), so
 *                concurrent instances cannot clobber each other
 *
 * A failed gate leaves the previous release serving traffic ('rejected').
 * Multiple instances are safe: staging is idempotent (release id is derived
 * from corpus + embedding profile) and activation is CAS-guarded.
 */
export async function autoSyncKnowledge({
  pool, corpus, embedder, fixture,
  maxNewTexts = 500, minRecall = 0.85, minMrr = 0.7, tolerance = 0.02,
  signal, store = new KnowledgeStore(pool),
}) {
  const releaseId = sha256(JSON.stringify([corpus.corpusHash, embedder.profile.hash]));
  const active = await store.active();
  if (active?.id === releaseId) return { status: 'current', releaseId };

  const staged = await ingestKnowledge({ store, corpus, embedder, maxNewTexts, signal });
  // Candidate and baseline evaluations ask the same questions: embed each once.
  const memo = new Map();
  const queryEmbedder = { profile: embedder.profile, embed: async (texts, options = {}) => {
    if (options.purpose !== 'query' || texts.length !== 1) return embedder.embed(texts, options);
    if (!memo.has(texts[0])) memo.set(texts[0], (await embedder.embed(texts, options))[0]);
    return [memo.get(texts[0])];
  } };
  const evaluate = id => evaluateRetrieval({ retrieve: createKnowledgeRetriever({ store, embedder: queryEmbedder, topK: 5, releaseId: id }), fixture, signal });
  const candidate = summary(await evaluate(staged.id));

  let baseline = null;
  if (active && active.profile_hash === embedder.profile.hash) {
    try { baseline = summary(await evaluate(active.id)); } catch { baseline = null; }
  }
  const reasons = [];
  if (!(candidate.recallAtK >= minRecall)) reasons.push(`recall ${candidate.recallAtK} < ${minRecall}`);
  if (!(candidate.meanReciprocalRank >= minMrr)) reasons.push(`mrr ${candidate.meanReciprocalRank} < ${minMrr}`);
  if (baseline && candidate.recallAtK < baseline.recallAtK - tolerance) reasons.push(`recall regressed from ${baseline.recallAtK}`);
  if (baseline && candidate.meanReciprocalRank < baseline.meanReciprocalRank - tolerance) reasons.push(`mrr regressed from ${baseline.meanReciprocalRank}`);
  if (reasons.length) return { status: 'rejected', releaseId: staged.id, newEmbeddings: staged.newEmbeddings, candidate, baseline, reasons };

  signal?.throwIfAborted();
  try {
    await store.activate(staged.id, active?.id ?? null);
  } catch (error) {
    // Another instance won the compare-and-set. Fine if it activated the same release.
    if ((await store.active())?.id === staged.id) return { status: 'current', releaseId: staged.id };
    throw error;
  }
  return { status: 'activated', releaseId: staged.id, previous: active?.id ?? null, newEmbeddings: staged.newEmbeddings, candidate, baseline };
}

const round = value => (Number.isFinite(value) ? Math.round(value * 1000) / 1000 : null);
function summary(report) {
  return { cases: report.cases, recallAtK: round(report.recallAtK), meanReciprocalRank: round(report.meanReciprocalRank), p95Ms: report.latencyMs?.p95 ?? null };
}
