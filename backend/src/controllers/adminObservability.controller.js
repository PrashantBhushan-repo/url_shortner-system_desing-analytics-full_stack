const SERVICES = new Set(['pburls-backend', 'pburls-worker']);
const TRACE_ID = /^[0-9a-f]{32}$/i;
const TEMPO_UID = /^[A-Za-z0-9_-]{1,64}$/;

export function traceViewerSettings(env = process.env) {
  const raw = env.GRAFANA_URL || (env.NODE_ENV === 'production' ? '' : 'http://localhost:3001');
  try {
    const url = new URL(raw);
    const localHttp = env.NODE_ENV !== 'production' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname) && url.protocol === 'http:';
    if (!(url.protocol === 'https:' || localHttp) || url.username || url.password || url.search || url.hash) throw new Error('Invalid viewer URL');
    url.pathname = url.pathname.replace(/\/$/, '') + '/explore';
    return { configured: true, exploreUrl: url.href, viewer: 'Grafana Tempo' };
  } catch {
    return { configured: false, exploreUrl: null, viewer: 'Grafana Tempo', message: 'Set GRAFANA_URL to your Grafana stack URL in the backend runtime configuration, then restart or redeploy.' };
  }
}

// Builds a Grafana Explore deep link that opens Tempo with the query pre-filled.
// Returns null for invalid input so callers never forward unvalidated text to Grafana.
export function traceDeepLink({ traceId, service } = {}, env = process.env) {
  const settings = traceViewerSettings(env);
  if (!settings.configured) return null;
  let query;
  if (traceId) {
    if (!TRACE_ID.test(traceId)) return null;
    query = traceId.toLowerCase();
  } else if (service && service !== 'all') {
    if (!SERVICES.has(service)) return null;
    query = `{ resource.service.name = "${service}" }`;
  } else {
    query = '{}';
  }
  const uid = env.GRAFANA_TEMPO_UID;
  if (!uid || !TEMPO_UID.test(uid)) return settings.exploreUrl; // no datasource known: plain Explore
  const pane = {
    a: {
      datasource: uid,
      queries: [{ refId: 'A', datasource: { type: 'tempo', uid }, queryType: 'traceql', query }],
      range: { from: 'now-1h', to: 'now' },
    },
  };
  return `${settings.exploreUrl}?schemaVersion=1&orgId=1&panes=${encodeURIComponent(JSON.stringify(pane))}`;
}

export function getAdminObservability(req, res) {
  const settings = traceViewerSettings();
  const { traceId, service } = req.query || {};
  if (traceId !== undefined || service !== undefined) {
    const url = traceDeepLink({ traceId: String(traceId || ''), service: String(service || '') });
    if (!url) return res.status(400).json({ success: false, message: 'Invalid trace ID or service, or Grafana is not configured.' });
    return res.json({ success: true, data: { ...settings, url } });
  }
  res.json({ success: true, data: settings });
}
