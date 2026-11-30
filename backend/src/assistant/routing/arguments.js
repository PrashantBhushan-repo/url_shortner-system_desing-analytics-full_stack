const reserved = new Set(['my', 'your', 'the', 'a', 'an', 'this', 'that', 'it', 'all', 'each', 'every', 'both', 'these', 'those', 'them', 'selected', 'link', 'links', 'url', 'urls', 'for', 'of', 'on', 'last', 'past', 'today', 'yesterday', 'last7days', 'last30days', 'http', 'https', 'code', 'please', 'with', 'now']);
const tokenPattern = String.raw`(?:"([^"\n]+)"|'([^'\n]+)'|([A-Za-z0-9_-]+))`;

export function linkReference(message, selectedLinkId, allowedOrigins = []) {
  if (/\b(?:for|of|on)\s+[A-Za-z0-9_-]+\s+(?:and|versus|vs)\s+[A-Za-z0-9_-]+\b/i.test(message)) return null;
  const byId = message.match(/\blink\s+id\s*[:=]?\s*([0-9]+)/i);
  if (byId) return { id: byId[1] };
  const full = message.match(/https?:\/\/[^\s<>"`]+/i);
  if (full) {
    try {
      const url = new URL(full[0]), match = url.pathname.match(/^\/r\/([A-Za-z0-9_-]{1,64})\/?$/);
      return match && allowedOrigins.includes(url.origin) ? { shortCode: match[1] } : null;
    } catch { return null; }
  }
  const relative = message.match(/(?:^|\s)\/r\/([A-Za-z0-9_-]{1,64})(?=[\s?/#]|$)/);
  if (relative) return { shortCode: relative[1] };
  const patterns = [
    new RegExp(String.raw`\b(?:for|of|on)\s+(?:link\s+)?${tokenPattern}`, 'i'),
    new RegExp(String.raw`\b(?:deactivate|disable|delete|remove)\s+(?:link\s+)?${tokenPattern}`, 'i'),
    new RegExp(String.raw`\b(?:update|change|edit)\s+(?:(?:the\s+)?(?:destination|expiry)\s+(?:for|of)\s+)?(?:link\s+)?${tokenPattern}`, 'i'),
    new RegExp(String.raw`\b(?:details|analytics|stats|statistics|qr(?:\s+code)?)\s+${tokenPattern}`, 'i'),
    // "How many clicks did abc123 get?" (B7)
    new RegExp(String.raw`\bdid\s+(?:link\s+)?${tokenPattern}\s+(?:get|receive|have)\b`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern), code = match && (match[1] || match[2] || match[3]);
    if (code && !reserved.has(code.toLowerCase()) && !/^\d+(?:d|h|days?)$/i.test(code)) return { shortCode: code };
  }
  return selectedLinkId ? { id: selectedLinkId } : null;
}

export function analyticsRange(message) {
  const normalized = message.toLowerCase();
  if (/\b(?:yesterday|today|last month|this week|last week)\b/.test(normalized)) return { value: null, missing: 'exactPeriod' };
  const matches = [...normalized.matchAll(/\b(?:last\s+|past\s+)?(\d+)\s*(hours?|hrs?|h|days?|d|weeks?|months?|years?)\b/g)];
  if (!matches.length) return { value: null, missing: 'range' };
  const values = [...new Set(matches.map(match => `${Number(match[1])}${match[2].startsWith('h') ? 'h' : match[2].startsWith('d') ? 'd' : match[2]}`))];
  if (values.length !== 1 || !['24h', '7d', '30d'].includes(values[0])) return { value: null, missing: 'supportedRange' };
  return { value: values[0], missing: null };
}

export function creationArguments(message) {
  const urls = message.match(/(?:https?|javascript|data|ftp):[^\s<>"`]+/gi) || [];
  const options = message.replace(/(?:https?|javascript|data|ftp):[^\s<>"`]+/gi, ' ');
  const args = {}, missing = [];
  if (urls.length !== 1) missing.push(urls.length ? 'oneDestinationUrl' : 'longUrl');else args.longUrl = urls[0];
  const named = options.match(/\b(?:alias|slug)\s*(?:=|:)?\s*(?:"([^"\n]+)"|'([^'\n]+)'|([^\s]+))/i);
  if (named) args.customAlias = named[1] || named[2] || named[3];else if (/\b(?:alias|slug)\b/i.test(options)) missing.push('customAlias');
  const expiry = options.match(/\b(?:expiry|expires?(?:\s+at)?|expiration)\s*(?:=|:)?\s*(\d{4}-\d\d-\d\dT[^\s]+)/i);
  if (expiry) args.expiresAt = expiry[1];else if (/\b(?:expir\w*|tomorrow|valid until)\b/i.test(options)) missing.push('expiresAt');
  const domain = options.match(/\bdomain\s+id\s*(?:=|:)?\s*(\d+)/i);
  if (domain) args.customDomainId = domain[1];else if (/\bdomain\b/i.test(options)) missing.push('customDomainId');
  if (/\bpassword\b/i.test(options)) missing.push('unsupportedPasswordOption');
  return { args, missing };
}
