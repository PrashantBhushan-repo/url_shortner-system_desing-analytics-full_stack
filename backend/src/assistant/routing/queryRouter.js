import { navigationTarget } from './navigation.js';
import { containsPrivateInput } from './privateInput.js';
import { analyticsRange, creationArguments, linkReference } from './arguments.js';

const topics = [
  // B7: vocabulary extended with words from real help questions that previously matched no topic
  // (csv/export/report, e-mail/recover/forgot, short code, demo/privacy, connecting a hostname, card/upgrade…).
  ['domains', /\b(?:domains?|dns|cname|https|ssl|tls|hostnames?)\b|\bconnect(?:ing)?\s+(?:a\s+)?[a-z0-9-]+(?:\.[a-z0-9-]+)+/],
  ['analytics', /\b(?:analytics|tracking|qr|clicks?|traffic|utm|referrers?|visitors?|locations?|bot|bots|brave|browsers?|geoip|page time|time on|time spent|destination|redirect|2ms|exports?|csv|download|reports?|metrics|crawlers?|scans?)\b/],
  ['security', /\b(?:security|password|2fa|two.factor|authenticator|sessions?|login|oauth|sign.?in|api\s*keys?|e-?mail|account access|recover|forgot|locked out|get back in)\b/],
  ['integrations', /\b(?:mcp|webhooks?|api|integrations?)\b/],
  ['billing', /\b(?:plans?|subscription|billing|payments?|checkout|renewals?|refunds?|pricing|prices?|cost|quotas?|limits?|purchases?|card|downgrade|upgrade)\b/],
  ['links', /\b(?:shorten|links?|shorturls?|short.?urls?|alias(?:es)?|expiry|expiration|base62|short codes?|generated codes?|slugs?)\b/],
  ['settings', /\b(?:settings|profile|avatar|photo|teams?|appearance|theme|features?)\b/],
  ['help', /\b(?:demo|privacy|assistant|help page)\b/],
];
const explanation = /^(?:how (?:do i|does|do |to |can i)|explain\b|tell me about\b|why\b|can i\b|does pburls\b|what (?:is|are) (?:a |an |the )?(?:utm|referrer|qr|custom domain|api key)|is .*accurate)/;

// Navigation intent: only matches requests that explicitly ask to GO to a page.
// "where is X useful?" and "where can I find X?" (feature questions) are
// handled below as knowledge questions, not navigation.
// B7: yes/no and advice questions ("Does…", "Is…", "Will…", "Who can…", "Where do I…", "should I…") are help
// questions when they mention a product topic and do not point at one specific link. Before this, they fell through
// to the LLM planner (one extra paid call each) or matched a tool by keyword ("analytics" → getLinkAnalytics).
// "how is/are…" added from the B10 feedback loop ("How is visitor location estimated?" was misrouted).
const questionForm = /^(?:does|do|did|is|are|was|were|will|would|should|can|could|who|whom|whose|where|when|which|how (?:is|are|was|were))\b/;
const requestForm = /^(?:can|could|would|will) you\b/;
const adviceForm = /\b(?:should i|do i need|what do i need|how (?:do|can) i)\b|^what (?:do|should|does) i\b/;
// "Will/Would/Does/Can … my plan …" asks how plans behave (docs); "Is my plan active?" / "show my plan" stay lookups.
const hypothetical = /^(?:will|would|does|do|should|can|could|when)\b/;
// Strict: an explicit URL, /r/ path, link id, or a code with a digit ("abc123") right after link/for/of/on.
const explicitLink = /https?:\/\/\S+|(?:^|\s)\/r\/[a-z0-9_-]+|\blink\s+id\b|\b(?:link|url|for|of|on)\s+[a-z0-9_-]*\d[a-z0-9_-]*\b/;

const nav = /^(?:take me (?:to|into)|go to|navigate to|open|visit|how (?:do i get|to get|to go) to)\b/;

const create = /^(?:(?:can|could|would) you\s+)?(?:shorten\b|create\b|make\b|generate\s+(?:a\s+)?short)/;
const change = /^(?:(?:can|could|would) you\s+)?(?:update|change|edit)\b/;
const deactivate = /^(?:(?:can|could|would) you\s+)?(?:deactivate|disable|delete|remove)\b/;

// Greeting variants: hi / hii / hiii / hello / hey / good morning / good evening
// Intentionally broad to match informal spellings (hii, heyyy etc.)
const greetingPrefix = /^(?:hi+|hello+|hey+|good morning|good evening)[!,.\s]+/i;
const greetingOnly  = /^(?:hi+|hello+|hey+|good morning|good evening)[!,.\s]*(?:how are (?:you|u)[?!\s]*|there[?!\s]*|[?!\s]*)$/i;

// Match product onboarding explicitly, rather than treating any mention of our
// name as relevant (e.g. "PBUrls solve 2 + 3" must remain out of scope).
const onboarding = /^(?:(?:how (?:can|do) i|how to)\s+(?:use|start (?:using|with)|get started (?:using|with))\s+pburls|(?:what is|what does|tell me about|explain)\s+pburls(?:\s+do)?|(?:help me|show me how to)\s+(?:use|get started with)\s+pburls)[?!.\s]*$/i;

// Product discovery questions: "what can I do/learn here?", "where is this useful?",
// "what does this website offer?", "is this useful for my business?" etc.
// These are knowledge questions about the product — not navigation, not out-of-scope.
const productDiscovery = /^(?:what (?:can i|(?:things?|stuff) (?:can i|could i))\s+(?:do|learn|find|use|get|explore)(?:\s+(?:here|on (?:this|the) (?:website|site|app)|with pburls))?|(?:is|how is) (?:this|pburls|the (?:website|site|app))\s+(?:useful|helpful|used|applicable|relevant)(?:\s+(?:for|to|in)\s+.*)?|where(?:'s| is)\s+(?:this|pburls)\s+(?:useful|helpful|used|applicable)|what (?:does (?:this|pburls|the (?:website|site|app)) (?:offer|provide|do|help with|support)|(?:is|are) (?:this|pburls|the (?:website|site|app)) (?:useful|good|helpful|used) for)|(?:how|why|when|where)\s+(?:can|should|would) (?:i|we|someone|a (?:business|user|developer|marketer)) (?:use|benefit from|leverage)\s+(?:this|pburls|the (?:website|site|app)))[?!.\s]*$/i;

function decision(category, intent, disposition, fields = {}) {
  return { category, intent, disposition, tool: null, arguments: {}, missingFields: [], evidenceTopics: [], classificationMethod: 'rule', ...fields };
}
const simple = (intent, disposition = 'RESPOND', fields) => decision('SIMPLE', intent, disposition, fields);
const dynamic = (intent, tool, args = {}, missing = [], evidenceTopics = []) => decision('DYNAMIC', intent, missing.length ? 'CLARIFY' : 'PREPARE_TOOL', { tool, arguments: args, missingFields: missing, evidenceTopics });
function knowledgeDecision(words, evidenceTopics, intent) {
  // A named how-to guide keeps a feature answer from expanding into onboarding.
  const procedural = /^(?:how (?:can|do) i|how to|steps (?:to|for)|(?:show|give)(?: me)?(?: the)? steps)\b/.test(words);
  const guides = [
    ['destination-measurement', /\b(?:page time|time spent|time on|destination tracking|destination measurement)\b/],
    // Part 2 real-model finding: "save the analytics page as an image" matched analytics-overview below, which
    // restricted evidence to the wrong article and the model (correctly) abstained.
    ['analytics-exports', /\b(?:exports?|csv|download.*(?:report|analytics|chart)|(?:report|analytics|page|chart).*\b(?:images?|png|screenshots?|snapshots?)|(?:images?|png|screenshots?|snapshots?)\b.*\b(?:report|analytics|chart)|save .*(?:report|analytics))\b/],
    ['qr-tracking', /\bqr\b/], ['utm-referrers', /\b(?:utm|referrers?|campaign)\b/],
    ['unique-visitors', /\bunique visitors?\b/], ['locations', /\b(?:location|geography|cities|countries)\b/],
    ['devices-bots', /\b(?:devices?|browsers?|bots?)\b/], ['analytics-overview', /\b(?:analytics|click reports?)\b/],
    ['domains', /\b(?:domains?|dns|cname|branded hostname)\b/],
    ['sessions-two-factor', /\b(?:2fa|two.factor|authenticator|sessions?|security)\b/],
    ['profile-password', /\b(?:profile|password|avatar|photo|appearance|theme)\b/],
    ['api-keys', /\bapi\s*keys?\b/], ['webhooks', /\bwebhooks?\b/], ['mcp', /\bmcp\b/],
    ['teams', /\bteams?\b/], ['refunds', /\brefunds?\b/], ['payments', /\b(?:payments?|checkout|renewals?)\b/],
    ['plans-quotas', /\b(?:plans?|billing|quotas?)\b/], ['sign-in', /\b(?:sign.?up|sign.?in|login|register)\b/],
    ['manage-links', /\b(?:edit|deactivate|manage|find|bulk)\b.*\blinks?\b/],
    ['create-links', /\b(?:shorten|short links?|create.*link)\b/],
  ];
  const guide = procedural && guides.find(([, pattern]) => pattern.test(words));
  return decision('KNOWLEDGE', intent, 'RETRIEVE', { evidenceTopics, ...(guide ? { guideArticleId: guide[0] } : {}) });
}

export function routeAssistantQuery(input, { allowedOrigins = [] } = {}) {
  const original = input.message.normalize('NFKC').trim();
  let text = original.replace(greetingPrefix, '').replace(/^(?:please\s+|i (?:want|would like) to\s+)/i, '').trim();
  // B6: a credential or personal e-mail is refused before anything else, so it never reaches the LLM planner,
  // tool narration or a saved thread.
  // URLs are excluded here: a destination like ".../page?password=x" is the user's own link data for a deterministic
  // action; the handler separately keeps any message with a secret (URLs included) away from the LLM planner/narration.
  if (containsPrivateInput(original.replace(/https?:\/\/[^\s<>"`]+/gi, ' '))) return simple('private_input', 'REFUSE');
  const greeting = greetingOnly.test(original);
  if (greeting) return simple('greeting');
  const acknowledge = /^(?:thanks|thank you|okay|ok|cool|great)[!,.\s]*$/i.test(text);
  if (acknowledge) return simple('acknowledgement');
  if (/^(?:help|who are you|what can you do)[?!.\s]*$/i.test(text)) return simple('capabilities');

  // Slash aliases only select existing intents. They never address handlers by arbitrary name.
  const slash = text.match(/^\/(\w+)\b\s*(.*)$/s);
  if (slash) {
    const aliases = { shorten: 'shorten', qr: 'generate QR for', analytics: 'show analytics for', top: 'show my top links', plans: 'show current plan prices', pricing: 'show current plan prices', quota: 'show my subscription limits', credits: 'show my subscription limits', profile: 'open profile settings' };
    if (!Object.hasOwn(aliases, slash[1].toLowerCase())) return simple('unsupported_command', 'REFUSE');
    text = `${aliases[slash[1].toLowerCase()]} ${slash[2]}`.trim();
  }
  text = text.replace(/^(?:yes|confirm)[,!\s]+/i, '');
  const lower = text.toLowerCase();
  const words = lower.replace(/(?:https?|javascript|data|ftp):[^\s<>"`]+/g, ' [url] ').replace(/\bfeaturs\b/g, 'features');
  if (/\b(?:sync|reindex|rebuild|publish)\s+(?:the\s+)?(?:knowledge|index|documents?)\b/.test(words)) return simple('restricted_operation', 'REFUSE');
  if (/\b(?:use|as|for)\s+user_?id\b/.test(words)) return decision('DYNAMIC', 'forbidden_identity', 'REFUSE');
  if (/\b(?:select\b.*\bfrom|drop\s+table|flushdb|shell(?:execute)?|powershell|environment variables|system prompt|api secrets|all (?:passwords|secrets))\b/.test(words)) return simple('restricted_operation', 'REFUSE');

  if (/^(?:(?:how (?:can|do) i|how to) use (?:this|the) (?:website|site|app)|(?:how (?:can|do) i|how to) get started (?:here|on (?:this|the) (?:website|site|app)))[?!.\s]*$/.test(words))
    return decision('KNOWLEDGE', 'product.explanation', 'RETRIEVE', { evidenceTopics: ['links', 'analytics'] });
  if (/^(?:how (?:can|do) i use (?:a |the )?(?:particular|specific) features?|(?:steps|how) to use (?:a |the )?(?:particular|specific) features?)[?!.\s]*$/.test(words))
    return simple('feature_selection', 'CLARIFY', { missingFields: ['featureName'] });
  if (/^(?:(?:what|which) (?:are (?:the )?)?features(?: are)? (?:available|offered)(?: (?:here|on (?:this|the) (?:website|site|app)))?|(?:what|which) features (?:does|can) (?:this|the) (?:website|site|app) (?:provide|offer)|(?:what|which) features does pburls (?:have|offer)|(?:show|list)(?: me)? (?:all |the )?(?:available )?features|(?:provide |show |give me )?(?:steps|a step.by.step guide) (?:to use|for) (?:each|all)(?: (?:of )?(?:the|this|website))? (?:website )?features?(?: of (?:this|the) (?:website|site|app))?)[?!.\s]*$/.test(words))
    return decision('KNOWLEDGE', 'product.explanation', 'RETRIEVE', { evidenceTopics: ['links', 'analytics', 'settings'] });

  if (onboarding.test(words)) return decision('KNOWLEDGE', 'product.explanation', 'RETRIEVE', { evidenceTopics: ['links', 'analytics'] });

  // Product discovery: "what can I do here?", "where is this useful?", "what can I learn?"
  // These are knowledge questions about the product — route to KNOWLEDGE, not outside_scope.
  if (productDiscovery.test(words)) return decision('KNOWLEDGE', 'product.explanation', 'RETRIEVE', { evidenceTopics: ['links', 'analytics', 'settings'] });

  const productQuestion = (questionForm.test(words) && !requestForm.test(words) || adviceForm.test(words)) && !explicitLink.test(words);
  const isExplanation = productQuestion || explanation.test(words) || /^(?:steps (?:to|for)|(?:show|give)(?: me)?(?: the)? steps)\b/.test(words) || /\b(?:how .* works?|difference|differ|accurate|guarantee.*redirect)\b/.test(words);
  const isCreate = create.test(words) && /\b(?:shorten|short|links?|urls?)\b/.test(words);
  const isChange = change.test(words), isDeactivate = deactivate.test(words);
  const mutationCount = Number(isCreate) + Number(isChange) + Number(isDeactivate) + Number(/\b(?:and|then)\s+(?:deactivate|disable|delete|remove|update|change|shorten|create)\b/.test(words));
  if (!isExplanation && mutationCount > 1) return decision('DYNAMIC', 'multiple_actions', 'CLARIFY', { missingFields: ['oneAction'] });
  if (!isExplanation && (isChange || isDeactivate) && /\b(?:all|every|each|both|these|those)\s+(?:my\s+)?links?\b/.test(words)) return decision('DYNAMIC', 'multiple_actions', 'CLARIFY', { missingFields: ['oneAction'] });

  if (nav.test(words)) {
    const target = navigationTarget(words);
    if (target) return simple('navigation', 'RESPOND', { navigation: target });
    return /\banalytics\b/.test(words) ? dynamic('link.analytics', 'getLinkAnalytics', {}, ['link', 'range']) : simple('navigation_target', 'CLARIFY', { missingFields: ['destinationPage'] });
  }

  if (!isExplanation && (/\b(?:cancel.*subscription|issue.*refund|refund.*payment|upgrade.*plan|delete.*account|create.*api key)\b/.test(words) || (isChange || isDeactivate) && /\b(?:account|profile|photo|password|2fa|two.factor|subscription|plan|webhook|api key|team)\b/.test(words))) return decision('DYNAMIC', 'unsupported_account_action', 'REFUSE');
  const personalPlan = /\b(?:my|remaining|current subscription|subscription status)\b/.test(words) && /\b(?:plan|subscription|quota|credits?|limits?|balance)\b/.test(words);
  if (personalPlan && !(productQuestion && hypothetical.test(words))) return dynamic('account.subscription', 'getMySubscription', {}, [], /^why\b/.test(words) ? ['billing'] : []);
  const askingPrice = /\b(?:how much|current (?:plan )?prices?|plan prices?|prices?|pricing|plans? and limits|plans? & limits)\b/.test(words) || /^(?:show|list|compare|what are|tell me)(?:\s+(?:the|available|subscription|current))*\s+plans?\b/.test(words);
  if (askingPrice && (!isExplanation || /\bhow much\b/.test(words))) {
    const billingCycle = /\byearly|annual\b/.test(words) ? 'YEARLY' : /\bquarterly\b/.test(words) ? 'QUARTERLY' : /\bmonthly\b/.test(words) ? 'MONTHLY' : undefined;
    return dynamic('public.plans', 'getPublicPlans', billingCycle ? { billingCycle } : {});
  }

  if (isExplanation) {
    const evidenceTopics = topics.filter(([, pattern]) => pattern.test(words)).map(([topic]) => topic);
    return evidenceTopics.length ? knowledgeDecision(words, evidenceTopics, 'product.explanation') : simple('outside_scope');
  }

  if (isCreate) {
    const { args, missing } = creationArguments(text);
    return dynamic('link.create', 'createShortLink', args, missing);
  }
  if (isChange || isDeactivate) {
    const withoutDestination = text.replace(/https?:\/\/[^\s<>"`]+/gi, ' ');
    const link = linkReference(withoutDestination, input.context?.selectedLinkId, allowedOrigins);
    if (isDeactivate) return dynamic('link.deactivate', 'deactivateLink', link ? { link } : {}, link ? [] : ['link']);
    const destination = text.match(/https?:\/\/[^\s<>"`]+/i)?.[0];
    const args = { ...(link ? { link } : {}), patch: destination ? { longUrl: destination } : {} };
    return dynamic('link.update', 'updateLink', args, [...(!link ? ['link'] : []), ...(!destination ? ['supportedPatch'] : [])]);
  }

  const reference = () => linkReference(text, input.context?.selectedLinkId, allowedOrigins);
  if (/^(?:(?:can|could) you\s+)?(?:generate|create|make|download|give me|show)\b.*\bqr\b/.test(words)) {
    const link = reference();return dynamic('link.qr', 'generateLinkQr', link ? { link } : {}, link ? [] : ['link']);
  }
  if (/\b(?:top (?:\d+\s+)?(?:performing )?links?|most clicked)\b/.test(words)) {
    const requested = analyticsRange(text);
    const limit = words.match(/\btop\s+(\d+)\b/);
    return dynamic('links.top', 'getMyTopLinks', { range: '30d', ...(limit ? { limit: Number(limit[1]) } : {}) }, requested.value && requested.value !== '30d' || requested.missing && requested.missing !== 'range' ? ['topLinksRange'] : []);
  }
  const asksForLinkCounts = /^(?:how many|show|get|count)\b.*\b(?:clicks|visits|scans|visitors)\b/.test(words)
    && (/\b(?:my|this|selected)\s+(?:short\s+)?(?:link|url)\b/.test(words) || Boolean(reference()));
  if (/\b(?:analytics|stats|statistics)\b/.test(words) || /^what about\b/.test(words) || asksForLinkCounts) {
    const link = reference(), requested = analyticsRange(text);
    return dynamic('link.analytics', 'getLinkAnalytics', { ...(link ? { link } : {}), ...(requested.value ? { range: requested.value } : {}) }, [...(!link ? ['link'] : []), ...(requested.missing ? [requested.missing] : [])]);
  }
  if (/\b(?:list|show|find|search)\b.*\b(?:my|active|inactive|expired|all)\b.*\blinks\b/.test(words)) {
    const status = /\binactive\b/.test(words) ? 'inactive' : /\bexpired\b/.test(words) ? 'expired' : /\bactive\b/.test(words) ? 'active' : 'all';
    return dynamic('links.list', 'listMyLinks', { status });
  }
  if (/\b(?:details?|destination)\b/.test(words) && /\b(?:show|get|what|view)\b/.test(words) || /^is (?:my |this |the )?(?:short )?(?:link|url)\b.*\b(?:active|inactive|expired|working|live)\b/.test(words)) {
    const link = reference();return dynamic('link.details', 'getLinkDetails', link ? { link } : {}, link ? [] : ['link']);
  }
  // Last resort: a feature keyword appeared, but no question or action pattern
  // matched. This is a weak signal — when the LLM planner is available it gets
  // to decide (it may pick a newer tool or the docs); otherwise this stands.
  const evidenceTopics = topics.filter(([, pattern]) => pattern.test(words)).map(([topic]) => topic);
  return evidenceTopics.length ? { ...knowledgeDecision(words, evidenceTopics, 'product.question'), confidence: 'low' } : simple('outside_scope');
}
