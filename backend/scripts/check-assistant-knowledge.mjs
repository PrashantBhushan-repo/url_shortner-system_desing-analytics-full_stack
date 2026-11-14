import { loadApprovedCorpus } from '../src/assistant/knowledge/corpus.js';

try {
  const corpus = await loadApprovedCorpus();
  console.log(`Approved knowledge: ${corpus.articles.length} articles, ${corpus.chunks.length} sections; SHA-256 ${corpus.corpusHash}`);
} catch (error) {
  // Validation errors contain field paths, not input values; avoid printing raw Zod issues.
  console.error(error.name === 'ZodError' ? 'Invalid knowledge schema. Check article fields and public evidence paths.'
    : error instanceof SyntaxError ? 'Invalid JSON in approved knowledge files. Check syntax without printing private input.' : error.message);
  process.exitCode = 1;
}
