/**
 * privateInput.js: one definition of "this message carries a credential or personal e-mail" (B6 finding).
 *
 * Before: only the knowledge path checked this (grounding.providerQuestion). A message the router could not place
 * (outside_scope) went to the LLM planner raw, and tool narration sent the question to the LLM too, so a pasted
 * password, API key, JWT or e-mail could reach the provider. Saved threads also stored the raw message.
 * Now the router refuses such messages first, before any LLM call, and the handler never saves them to a thread.
 */
export const PRIVATE_INPUT = /\b(?:password|passwd|secret|token|api[_ -]?key|otp)\s*[:=]\s*\S+|\bsnap_[a-f0-9]{48}\b|\b(?:ghp_|gho_|ghs_|github_pat_|glc_|glsa_|GOCSPX-)[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|\bBearer\s+\S+|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/i;

export const PRIVATE_INPUT_MESSAGE = 'Remove credentials, tokens and personal email addresses before asking a product question.';

export function containsPrivateInput(message) {
  return typeof message === 'string' && PRIVATE_INPUT.test(message);
}
