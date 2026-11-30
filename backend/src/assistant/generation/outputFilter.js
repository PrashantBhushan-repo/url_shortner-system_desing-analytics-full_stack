/**
 * outputFilter.js: last-line redaction of secrets and personal data in model output (docs/assistant/IMPROVEMENT_PLAN.md, A5).
 *
 * Input is already screened (grounding.providerQuestion refuses credentials and e-mail addresses) and the approved
 * corpus is checked for sensitive content at load time. But model text can still carry something it should not:
 * echoed from conversation history, from tool data, or invented by the model. This filter runs on everything the model
 * writes before it reaches the user, including streamed deltas.
 *
 * Redacted (replaced with a visible "[removed …]" marker):
 *   - PBUrls API keys (snap_ + 48 hex), GitHub/Grafana/Google OAuth tokens, OpenAI-style sk- keys, AWS access key ids
 *   - Bearer tokens, JWTs, PEM private-key blocks
 *   - e-mail addresses (the approved docs contain none, so any e-mail in an answer did not come from them)
 *   - payment card numbers (13–19 digits, spaces/dashes allowed, Luhn-valid only, so ordinary numbers are untouched)
 *
 * Streaming: createStreamRedactor() holds back a short tail and only releases text up to a whitespace boundary, after
 * redacting the whole buffer, so a secret split across two chunks is still caught before any part of it is sent.
 */
import client from 'prom-client';
import { metricsRegistry } from '../../telemetry/metrics.js';
import { logger } from '../../telemetry/logger.js';

const redactions = new client.Counter({
  name: 'pburls_assistant_output_redactions_total',
  help: 'Secrets or personal data removed from assistant output before it reached the user (A5). kind is bounded.',
  labelNames: ['kind'],
  registers: [metricsRegistry],
});

const RULES = [
  ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[removed private key]'],
  ['api_key', /\bsnap_[a-f0-9]{48}\b/gi, '[removed API key]'],
  ['token', /\b(?:ghp_|gho_|ghs_|github_pat_|glc_|glsa_|GOCSPX-|xox[abp]-)[A-Za-z0-9_-]{8,}/g, '[removed token]'],
  ['token', /\bsk-[A-Za-z0-9_-]{20,}/g, '[removed token]'],
  ['token', /\bAKIA[0-9A-Z]{16}\b/g, '[removed token]'],
  ['token', /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, '[removed token]'],
  ['token', /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[removed token]'],
  ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[removed e-mail]'],
];
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

/** @returns {{text: string, kinds: string[]}} */
export function redactOutput(text) {
  if (typeof text !== 'string' || !text) return { text: text ?? '', kinds: [] };
  const kinds = [];
  let out = text;
  for (const [kind, pattern, marker] of RULES) {
    out = out.replace(pattern, () => { kinds.push(kind); return marker; });
  }
  out = out.replace(CARD, match => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19 || !luhn(digits)) return match;
    kinds.push('card');
    return '[removed card number]';
  });
  return { text: out, kinds };
}

function record(kinds, where) {
  if (!kinds.length) return;
  try { for (const kind of kinds) redactions.inc({ kind }); } catch { /* metrics only */ }
  logger.warn('assistant.output.redacted', { outcome: where, kinds: [...new Set(kinds)].join(',') });
}

/** Redact a complete message (non-streamed answers, tool narration, the final stored message). */
export function filterOutput(text, where = 'message') {
  const { text: out, kinds } = redactOutput(text);
  record(kinds, where);
  return out;
}

/**
 * Streaming redactor. push(chunk) returns the text that is safe to send now; finish() returns the rest.
 * Releases text only up to a whitespace that has at least HOLD characters after it, after redacting the whole buffer,
 * so a token or card number cut across chunks is complete (and redacted) before any of it is released.
 */
const HOLD = 48;
const MAX_BUFFER = 4096;
export function createStreamRedactor(where = 'stream') {
  let buffer = '';
  return {
    push(chunk) {
      if (typeof chunk !== 'string' || !chunk) return '';
      // Redact complete words only: the trailing word may still be growing (e.g. "name@example.co" + "m").
      const joined = buffer + chunk;
      let lastSpace = -1;
      for (let i = joined.length - 1; i >= 0; i--) if (/\s/.test(joined[i])) { lastSpace = i; break; }
      const { text, kinds } = redactOutput(joined.slice(0, lastSpace + 1));
      record(kinds, where);
      buffer = text + joined.slice(lastSpace + 1);
      let cut = -1;
      // Never release "Bearer " without the token after it (an opaque token matches no other rule).
      for (let i = buffer.length - HOLD; i >= 0; i--) if (/\s/.test(buffer[i]) && !/\bBearer\s*$/i.test(buffer.slice(Math.max(0, i - 8), i + 1))) { cut = i + 1; break; }
      if (cut <= 0) {
        if (buffer.length <= MAX_BUFFER) return '';
        cut = buffer.length - HOLD; // pathological: no whitespace for 4 KB; release what is already redacted
      }
      const out = buffer.slice(0, cut);
      buffer = buffer.slice(cut);
      return out;
    },
    finish() {
      const { text, kinds } = redactOutput(buffer);
      record(kinds, where);
      buffer = '';
      return text;
    },
  };
}
