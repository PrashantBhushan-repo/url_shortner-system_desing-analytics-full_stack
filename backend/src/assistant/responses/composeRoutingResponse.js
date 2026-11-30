import { PRIVATE_INPUT_MESSAGE } from '../routing/privateInput.js';
const questions = {
  featureName: 'Which feature would you like to use: short links, QR codes, analytics, custom domains, account security, API keys, webhooks or another PBUrls feature?',
  link: 'Which short-link code or link ID should I use?',
  range: 'Which period: the last 24 hours, 7 days or 30 days?',
  supportedRange: 'This operation supports the last 24 hours, 7 days or 30 days. Which one should I use?',
  exactPeriod: 'Please choose a supported period: last 24 hours, 7 days or 30 days. Calendar-day queries need timezone-aware support that is not ready yet.',
  topLinksRange: 'Top links currently uses a fixed 30-day period. Would you like that period?',
  longUrl: 'What destination URL should I shorten? Include https:// or http://.',
  oneDestinationUrl: 'Please provide one destination URL for this creation request.',
  customAlias: 'What custom alias should the short link use?',
  expiresAt: 'Please provide the expiry as an ISO timestamp with timezone, or omit expiry.',
  customDomainId: 'Please select a custom domain in the normal link form. Domain-name resolution in chat is not ready yet.',
  unsupportedPasswordOption: 'Password-protected creation in chat is not supported yet. Please use the normal link form.',
  supportedPatch: 'Which supported change do you want to make? Start with the new destination URL.',
  oneAction: 'Please request one action at a time. Which action should I prepare first?',
  destinationPage: 'Which PBUrls page would you like to open?',
};

export function routingResponse(route, overrides = {}) {
  return { success: false, category: route.category, outcome: 'UNAVAILABLE', code: 'ASSISTANT_CAPABILITY_NOT_READY', message: 'This assistant capability is being prepared.', sources: [], actions: [], data: null, usage: null, ...overrides };
}

export function simpleResponse(route) {
  if (route.intent === 'private_input') return routingResponse(route, { code: 'REMOVE_PRIVATE_INPUT', message: PRIVATE_INPUT_MESSAGE });
  if (route.disposition === 'REFUSE') return routingResponse(route, { code: 'UNSUPPORTED_OPERATION', message: 'I cannot perform that operation here. Please use the permitted PBUrls account flows.' });
  if (route.disposition === 'CLARIFY') return clarificationResponse(route);
  const messages = {
    greeting:      "Hello! I'm the PBUrls assistant. I can help with short links, QR codes, analytics, plans and account features. What would you like to know?",
    acknowledgement: "You're welcome! Is there anything else I can help you with?",
    capabilities:  "I can answer questions about PBUrls features, help with short links, QR codes, analytics, plans and account settings. What would you like to know?",
    outside_scope: "I'm the PBUrls assistant — I can help with short links, QR codes, click analytics, plans and account features. Try asking something like \"how do I create a short link?\" or \"what analytics are available?\"",
  };
  if (route.intent === 'navigation') return routingResponse(route, { success: true, outcome: 'ANSWER', code: 'NAVIGATION', message: `Open ${route.navigation.label} using the link below.`, actions: [{ type: 'navigate', ...route.navigation }] });
  return routingResponse(route, { success: true, outcome: 'ANSWER', code: 'SIMPLE_RESPONSE', message: messages[route.intent] || messages.outside_scope });
}

export function clarificationResponse(route) {
  return routingResponse(route, { success: true, outcome: 'CLARIFY', code: 'MISSING_INFORMATION', message: route.missingFields.map(field => questions[field] || 'Please clarify the requested operation.').join(' '), data: { missingFields: route.missingFields } });
}
