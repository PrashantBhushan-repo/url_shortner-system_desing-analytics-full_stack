// Low-entropy, voluntarily supplied browser brands; never fingerprint a visitor.
const brands = [
  ['Brave', 'Brave'], ['Microsoft Edge', 'Edge'], ['Opera GX', 'Opera GX'],
  ['Opera', 'Opera'], ['Vivaldi', 'Vivaldi'], ['Samsung Internet', 'Samsung Internet'],
  ['Google Chrome', 'Chrome'], ['Chromium', 'Chromium'],
];
export function browserBrandHeader(value) {
  return typeof value === 'string' && value.length <= 1024 && !/[\r\n\x00]/.test(value) ? value : '';
}
export function resolveBrowserIdentity(parsed = {}, rawBrands = '') {
  const header = browserBrandHeader(rawBrands);
  const reported = new Map();
  for (const match of header.matchAll(/"([^"\\]{1,64})"\s*;\s*v="([0-9.]{1,32})"/g)) reported.set(match[1], match[2]);
  // Prefer explicit Chromium-family brands over generic compatibility entries.
  // Other engine identities (Firefox/Safari) remain supplied by UAParser.
  for (const [brand, name] of brands) {
    if (reported.has(brand)) return { name, version: reported.get(brand), source: 'client-hints' };
  }
  return { name: parsed.name || 'Unknown', version: parsed.version || 'Unknown', source: 'user-agent' };
}
