import { sha256 } from './corpus.js';

export function embeddingProfile({ provider = 'gemini', model = 'gemini-embedding-001', dimensions = 768, revision = '1' } = {}) {
  if (!['gemini', 'test'].includes(provider) || !/^[a-zA-Z0-9._-]{1,80}$/.test(model)
    || !Number.isInteger(dimensions) || dimensions < 8 || dimensions > 3072 || !/^[a-zA-Z0-9._-]{1,32}$/.test(revision)) throw Error('Invalid embedding profile');
  const profile = { provider, model, dimensions, revision, inputFormat: 'title-heading-section-v1' };
  return Object.freeze({ ...profile, hash: sha256(JSON.stringify(profile)) });
}
export function validVector(input, dimensions) {
  if (!Array.isArray(input) || input.length !== dimensions || input.some(value => !Number.isFinite(value))) throw Error('Invalid embedding vector');
  const norm = Math.hypot(...input);
  if (!Number.isFinite(norm) || norm < 1e-12) throw Error('Invalid embedding magnitude');
  return input.map(value => value / norm);
}
export const vectorLiteral = values => '[' + values.join(',') + ']';
export const embeddingInput = chunk => `${chunk.title}\n${chunk.heading.replaceAll('-', ' ')}\n${chunk.text}`;

// External calls are only made when explicitly enabled by the operator CLI.
// Runtime chat does not instantiate this provider in Step 5.
export function createGeminiEmbedder({ apiKey, profile = embeddingProfile(), allowExternal = false, fetchImpl = fetch } = {}) {
  if (!allowExternal || !apiKey || profile.provider !== 'gemini' || profile.model !== 'gemini-embedding-001') throw Error('Embedding provider is not explicitly configured');
  return {
    profile,
    async embed(texts, { purpose = 'document', signal } = {}) {
      if (!['document', 'query'].includes(purpose) || !Array.isArray(texts) || texts.length < 1 || texts.length > 16
        || texts.some(text => typeof text !== 'string' || !text.trim() || text.length > 6000)) throw Error('Invalid bounded embedding batch');
      signal?.throwIfAborted();
      const requests = texts.map(text => ({ model: `models/${profile.model}`, content: { parts: [{ text }] },
        taskType: purpose === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT', outputDimensionality: profile.dimensions }));
      let response;
      try {
        response = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${profile.model}:batchEmbedContents`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify({ requests }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
        });
        if (!response.ok) throw Error('Provider rejected request');
        const reader = response.body.getReader(); const parts=[]; let size=0;
        for (;;) { const item=await reader.read(); if(item.done) break; size+=item.value.byteLength;
          if(size>3_000_000) { await reader.cancel(); throw Error('Provider response too large'); } parts.push(Buffer.from(item.value)); }
        const data=JSON.parse(Buffer.concat(parts).toString('utf8'));
        if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) throw Error('Incomplete provider batch');
        return data.embeddings.map(item => validVector(item.values, profile.dimensions));
      } catch { signal?.throwIfAborted(); throw Error('Embedding provider unavailable or invalid response; no automatic retry'); }
    },
  };
}
