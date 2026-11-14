// Closed route list: user text cannot supply arbitrary hrefs or admin endpoints.
const destinations = [
  [/\bapi\s*keys?\b/, '/settings/api-keys', 'API keys'],
  [/\bwebhooks?\b/, '/settings/webhooks', 'Webhooks'],
  [/\b(?:mcp|integrations?)\b/, '/settings/integrations', 'AI & MCP integration'],
  [/\b(?:two.factor|2fa|authenticator)\b/, '/settings/two-factor', 'Two-factor authentication'],
  [/\b(?:sessions?|security)\b/, '/settings/security', 'Sessions & security'],
  [/\bpassword\b/, '/settings/password', 'Password settings'],
  [/\b(?:domains?|dns|cname)\b/, '/settings/domains', 'Custom domains'],
  [/\bteams?\b/, '/settings/team', 'Team members'],
  [/\b(?:appearance|theme)\b/, '/settings/appearance', 'Appearance'],
  [/\bprofile\b/, '/settings/profile', 'Profile'],
  [/\bsettings\b/, '/settings/profile', 'Settings'],
  [/\b(?:pricing|plans?)\b/, '/pricing', 'Plans and pricing'],
  [/\b(?:billing|invoices?)\b/, '/billing', 'Billing'],
  [/\b(?:sign.?in|login|register|sign.?up)\b/, '/auth', 'Sign in'],
  [/\b(?:links?|dashboard|workspace)\b/, '/dashboard', 'Your links'],
  [/\b(?:help|guides?|docs)\b/, '/help', 'Help and guides'],
];

/** Allow-listed pages by label (used as a closed enum for the LLM planner). */
export const navigationPages = Object.freeze(
  [...new Map(destinations.map(([, href, label]) => [label, Object.freeze({ href, label })])).values()],
);

export function navigationTarget(message) {
  if (/(?:https?:\/\/|javascript:|data:|\/\/)/i.test(message)) return null;
  const match = destinations.find(([pattern]) => pattern.test(message));
  return match ? Object.freeze({ href: match[1], label: match[2] }) : null;
}
