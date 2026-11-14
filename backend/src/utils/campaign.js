export function campaignTags(query = {}) {
  const result = {};
  for (const field of ['utm_source', 'utm_medium', 'utm_campaign']) {
    const value = query[field];
    if (typeof value === 'string' && value.trim() && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value)) result[field] = value.trim();
  }
  return result;
}
export function isQrRequest(query = {}) {
  return query.qr === 'true' || query.qr === '1' || query.src === 'qr';
}
export function redirectTrackingTags(query = {}) {
  return { ...campaignTags(query), ...(isQrRequest(query) ? { src: 'qr' } : {}) };
}
export function campaignDestination(longUrl, tags) {
  if (!Object.keys(tags).length) return longUrl;
  const destination = new URL(longUrl);
  for (const [key, value] of Object.entries(tags)) destination.searchParams.set(key, value);
  return destination.toString();
}
