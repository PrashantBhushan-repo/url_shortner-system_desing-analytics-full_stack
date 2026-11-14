import { allTools } from '../tools/registry.js';

/**
 * Follow-up suggestion chips, derived from the response and the live tool
 * registry. New tools' `examples` appear here automatically. Suggestions are
 * plain text the user can click to send; they never execute anything.
 */
const MAX = 3;
const clean = value => String(value ?? '').replace(/[\r\n<>`]/g, ' ').trim().slice(0, 80);
const safeCode = value => (/^[A-Za-z0-9_-]{1,64}$/.test(value ?? '') ? value : null);

export function suggestionsFor(response, route, { tools = true, knowledge = true } = {}) {
  if (!response?.success) return [];
  const out = [];
  const add = text => { const value = clean(text); if (value && !out.includes(value) && out.length < MAX) out.push(value); };
  const readExamples = () => allTools().filter(tool => tool.risk === 'READ').flatMap(tool => tool.examples.slice(0, 1));

  if (response.code === 'TOOL_RESULT') {
    const data = response.data ?? {};
    const code = safeCode(data.link?.shortCode) ?? safeCode(data.links?.[0]?.shortCode);
    if (route?.tool === 'getLinkAnalytics' && code) {
      if (data.range !== '30d') add(`Show analytics for ${code} last 30 days`);
      add(`QR code for ${code}`);
    } else if (['listMyLinks', 'getMyTopLinks', 'getLinkDetails', 'createShortLink', 'updateLink'].includes(route?.tool) && code) {
      add(`Show analytics for ${code} last 7 days`);
      add(`QR code for ${code}`);
    } else if (route?.tool === 'getMySubscription') {
      add('Compare plans');
    } else if (route?.tool === 'getPublicPlans') {
      add('What plan am I on?');
    }
    if (knowledge) add('How does click tracking work?');
    return out;
  }
  if (response.code === 'GROUNDED_ANSWER') {
    if (tools) for (const example of readExamples().slice(0, 2)) add(example);
    return out;
  }
  if (route?.category === 'SIMPLE' && ['greeting', 'capabilities', 'outside_scope', 'acknowledgement'].includes(route.intent)) {
    if (knowledge) add('How do custom domains work?');
    if (tools) for (const example of readExamples()) add(example);
    return out;
  }
  return out;
}
