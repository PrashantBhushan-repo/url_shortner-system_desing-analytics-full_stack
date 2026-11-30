// Simulated Gemini: a stand-in for the Gemini HTTP API, used as the `fetchImpl` of the real provider
// (generation/gemini.js) and of the knowledge embedder (knowledge/embeddings.js). Only the network call to Google is
// replaced; budget reservation and settlement, the circuit breaker, retries, response validation and SSE parsing all
// run unchanged. Used for load and capacity tests at zero API cost, and for fault-injection tests.
//
// Never enabled by default: runtime.js uses it only with ASSISTANT_PROVIDER=simulated plus an explicit
// acknowledgement (see simulatedProviderEnabled). Answers are canned text built from the evidence it is given, so
// quality measured with it means nothing; latency, throughput, token accounting and failure handling do.
//
// Endpoints answered (same URLs and shapes as the real API):
//   :embedContent          one query embedding          { embedding: { values } }   (no usageMetadata, like the real API)
//   :batchEmbedContents    document embeddings          { embeddings: [{ values }] }
//   :generateContent       JSON answer (planner, evidence selection, tool wording)
//   :streamGenerateContent SSE stream of text chunks, usageMetadata on the last chunk
import crypto from 'node:crypto';

const DEFAULTS = {
  ttftMs: 350,          // time to first token of a generation
  tokensPerSecond: 180, // output speed after the first token
  embedMs: 60,          // one embedding call
  cachedFraction: 0,    // share of prompt tokens reported as prompt-cache hits (cachedContentTokenCount, A6)
  jitter: 0.2,          // ±20% random variation on every delay
  faults: { errorRate: 0, errorStatus: 503, timeoutRate: 0, badJsonRate: 0 },
};

export const estimateTokens = text => Math.max(1, Math.ceil(String(text ?? '').length / 4));

/** Deterministic unit vector for a text, so the same text always embeds the same way. */
export function simulatedVector(text, dimensions = 768) {
  const values = new Array(dimensions);
  let seed = crypto.createHash('sha256').update(String(text)).digest();
  for (let i = 0; i < dimensions; i++) {
    if (i % 32 === 0 && i) seed = crypto.createHash('sha256').update(seed).digest();
    values[i] = seed[i % 32] / 255 - 0.5;
  }
  const norm = Math.hypot(...values) || 1;
  return values.map(v => Number((v / norm).toFixed(6)));
}

const promptText = body => [
  ...(body?.systemInstruction?.parts ?? []).map(p => p.text ?? ''),
  ...(body?.contents ?? []).flatMap(c => (c.parts ?? []).map(p => p.text ?? '')),
  body?.tools ? JSON.stringify(body.tools) : '',
].join('\n');

function lastUserJson(body) {
  const last = (body?.contents ?? []).at(-1)?.parts?.[0]?.text;
  try { return JSON.parse(last); } catch { return {}; }
}

/** The answer text a grounded streaming call returns: cites the first evidence item, or the sentinel. */
function groundedAnswer(body) {
  const data = lastUserJson(body);
  const evidence = Array.isArray(data.evidence) ? data.evidence : [];
  if (!evidence.length) return 'INSUFFICIENT_EVIDENCE';
  const first = evidence[0];
  const excerpt = String(first.text ?? '').replace(/\s+/g, ' ').slice(0, 360);
  const n = first.n ?? 1;
  return `${first.title ?? 'PBUrls help'}: ${excerpt} [${n}]` + (evidence[1] ? ` See also ${evidence[1].title ?? 'related help'} [${evidence[1].n ?? 2}].` : '');
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason ?? Object.assign(Error('Aborted'), { name: 'AbortError' }));
  const timer = setTimeout(resolve, Math.max(0, ms));
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? Object.assign(Error('Aborted'), { name: 'AbortError' })); }, { once: true });
});

const json = (status, payload) => new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

/**
 * Returns a fetch-compatible function that simulates the Gemini API.
 * @param {object} [options] ttftMs, tokensPerSecond, embedMs, jitter, faults {errorRate, errorStatus, timeoutRate, badJsonRate}, random
 */
export function createSimulatedGeminiFetch(options = {}) {
  const o = { ...DEFAULTS, ...options, faults: { ...DEFAULTS.faults, ...(options.faults ?? {}) } };
  const random = o.random ?? Math.random;
  const vary = ms => ms * (1 + (random() * 2 - 1) * o.jitter);
  const stats = { calls: 0, byKind: {}, faults: 0 };
  const usageFor = (inputTokens, outputTokens) => {
    const cached = Math.floor(inputTokens * o.cachedFraction);
    return { promptTokenCount: inputTokens, candidatesTokenCount: outputTokens, totalTokenCount: inputTokens + outputTokens, ...(cached ? { cachedContentTokenCount: cached } : {}) };
  };

  async function fault(signal) {
    const r = random();
    if (r < o.faults.timeoutRate) { stats.faults++; await sleep(10 * 60_000, signal); }
    if (r < o.faults.timeoutRate + o.faults.errorRate) {
      stats.faults++;
      return json(o.faults.errorStatus, { error: { code: o.faults.errorStatus, status: o.faults.errorStatus === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE', message: 'Simulated provider fault' } });
    }
    if (r < o.faults.timeoutRate + o.faults.errorRate + o.faults.badJsonRate) {
      stats.faults++;
      return new Response('{"candidates": [ not json', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return null;
  }

  async function simulatedFetch(url, init = {}) {
    const href = String(url);
    const signal = init.signal;
    const body = init.body ? JSON.parse(init.body) : {};
    const kind = href.includes(':batchEmbedContents') ? 'batchEmbed' : href.includes(':embedContent') ? 'embed'
      : href.includes(':streamGenerateContent') ? 'stream' : href.includes(':generateContent') ? 'generate' : 'unknown';
    stats.calls++; stats.byKind[kind] = (stats.byKind[kind] ?? 0) + 1;
    if (kind === 'unknown') return json(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Unknown simulated endpoint' } });

    const failed = await fault(signal);
    if (failed) return failed;

    if (kind === 'embed') {
      await sleep(vary(o.embedMs), signal);
      const text = body.content?.parts?.map(p => p.text).join('\n') ?? '';
      const tokens = estimateTokens(text);
      // Like the real API: embedContent returns no usageMetadata (the simulator used to add it, which hid an accounting gap).
      void tokens;
      return json(200, { embedding: { values: simulatedVector(text, body.outputDimensionality ?? 768) } });
    }
    if (kind === 'batchEmbed') {
      await sleep(vary(o.embedMs), signal);
      return json(200, { embeddings: (body.requests ?? []).map(r => ({ values: simulatedVector(r.content?.parts?.map(p => p.text).join('\n') ?? '', r.outputDimensionality ?? 768) })) });
    }

    const inputTokens = estimateTokens(promptText(body));
    if (kind === 'generate') {
      let parts;
      if (body.tools) parts = [{ text: 'No tool applies.' }]; // planner: no function call → the keyword router's result stands
      else if (body.generationConfig?.responseMimeType === 'application/json') {
        const evidence = lastUserJson(body).evidence ?? [];
        parts = [{ text: JSON.stringify({ insufficientEvidence: !evidence.length, evidenceIds: evidence.slice(0, 2).map(e => String(e.id ?? e.n ?? '')).filter(Boolean) }) }];
      } else {
        const data = lastUserJson(body);
        parts = [{ text: `Here is what I found for ${data.toolName ?? 'your request'}: ${JSON.stringify(data.data ?? {}).slice(0, 300)}` }];
      }
      const outputTokens = estimateTokens(parts.map(p => p.text).join(''));
      await sleep(vary(o.ttftMs + (outputTokens / o.tokensPerSecond) * 1000), signal);
      return json(200, {
        candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: usageFor(inputTokens, outputTokens),
      });
    }

    // Streaming: first chunk after ttftMs, then ~4 tokens per chunk at tokensPerSecond; usage on the last chunk.
    const answer = groundedAnswer(body);
    const pieces = answer.match(/.{1,16}/gs) ?? [answer];
    const outputTokens = estimateTokens(answer);
    const perPieceMs = (4 / o.tokensPerSecond) * 1000;
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        try {
          await sleep(vary(o.ttftMs), signal);
          for (let i = 0; i < pieces.length; i++) {
            const last = i === pieces.length - 1;
            const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: pieces[i] }] }, ...(last ? { finishReason: 'STOP' } : {}) }],
              ...(last ? { usageMetadata: usageFor(inputTokens, outputTokens) } : {}) };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            if (!last) await sleep(vary(perPieceMs), signal);
          }
          controller.close();
        } catch (error) { controller.error(error); }
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  simulatedFetch.stats = stats;
  return simulatedFetch;
}

/**
 * The simulated provider is used only when explicitly requested AND acknowledged, so a stray environment variable can
 * never replace the real model in production by accident.
 */
export function simulatedProviderEnabled(env = process.env) {
  if (env.ASSISTANT_PROVIDER !== 'simulated') return false;
  if (env.ASSISTANT_SIMULATED_PROVIDER_ACK !== 'not-for-real-users') {
    throw Error('ASSISTANT_PROVIDER=simulated also requires ASSISTANT_SIMULATED_PROVIDER_ACK=not-for-real-users');
  }
  return true;
}

/** Options from the environment: ASSISTANT_SIMULATED_TTFT_MS, _TOKENS_PER_SECOND, _EMBED_MS, _FAULTS (JSON). */
export function simulatedOptionsFromEnv(env = process.env) {
  const num = (name, fallback) => (env[name] !== undefined && Number.isFinite(Number(env[name])) ? Number(env[name]) : fallback);
  let faults = {};
  if (env.ASSISTANT_SIMULATED_FAULTS) { try { faults = JSON.parse(env.ASSISTANT_SIMULATED_FAULTS); } catch { throw Error('ASSISTANT_SIMULATED_FAULTS must be JSON'); } }
  return { ttftMs: num('ASSISTANT_SIMULATED_TTFT_MS', DEFAULTS.ttftMs), tokensPerSecond: num('ASSISTANT_SIMULATED_TOKENS_PER_SECOND', DEFAULTS.tokensPerSecond),
    embedMs: num('ASSISTANT_SIMULATED_EMBED_MS', DEFAULTS.embedMs), cachedFraction: num('ASSISTANT_SIMULATED_CACHED_FRACTION', DEFAULTS.cachedFraction), faults };
}
