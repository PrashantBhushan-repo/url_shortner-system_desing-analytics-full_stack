/**
 * sharedSearch.js: process-wide entry point to the approved documentation search (A4).
 * The assistant registers its hybrid retriever when its generation runtime is enabled (assistant/index.js); other
 * surfaces (the MCP server) call searchApprovedKnowledge() and get the same corpus, with or without the runtime.
 */
import { loadPackagedCorpus } from './corpus.js';
import { createApprovedSearch } from './approvedSearch.js';

let semanticProvider = async () => null;
let searchPromise = null;
let corpusPromise = null;

/** The approved corpus, loaded once per process. */
export function getApprovedCorpus() {
  corpusPromise ??= loadPackagedCorpus();
  corpusPromise.catch(() => { corpusPromise = null; });
  return corpusPromise;
}

/** Called by assistant/index.js: () => Promise<{retrieve, scope} | null>. */
export function registerSemanticSearch(provider) {
  semanticProvider = typeof provider === 'function' ? provider : async () => null;
}

export async function searchApprovedKnowledge(query, options = {}) {
  searchPromise ??= getApprovedCorpus().then(corpus => createApprovedSearch({ corpus, getSemantic: () => semanticProvider() }));
  searchPromise.catch(() => { searchPromise = null; });
  return (await searchPromise)(query, options);
}
