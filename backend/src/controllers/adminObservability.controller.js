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

export function getAdminObservability(_req, res) {
  res.json({ success: true, data: traceViewerSettings() });
}
