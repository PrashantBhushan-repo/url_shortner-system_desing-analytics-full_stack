import { useCallback, useEffect, useState } from 'react';
import API from '../../services/urlApi';

const ISSUE_NAMES = { js_error: 'JavaScript error', broken_resource: 'Failed to load', rage_click: 'Rage click', dead_click: 'Dead click' };
const STATUS = {
  basic_active: 'Basic analytics active', advanced_active: 'Advanced analytics active',
  connection_required: 'Website connection required', tracking_disabled: 'Tracking disabled',
};
const REASON = {
  connect_website: 'Connect the website this link points to, once. Every link to the same website then reuses the connection.',
  verify_domain: 'Add the DNS record below to prove you control this website, then verify it.',
  install_script: 'Your website is verified. Install the tracker below; this status updates after a consenting visitor loads it.',
  legacy_grace: 'This link was set up before website connections existed and still collects data. Connect the website before 14 Dec 2026 to keep advanced analytics.',
};
const METHODS = [['snippet', 'Add a script tag'], ['wordpress', 'WordPress plugin'], ['gtm', 'Google Tag Manager']];
const number = value => value == null ? '—' : Number(value).toLocaleString(undefined, { maximumFractionDigits: 1 });
const when = value => value ? new Date(value).toLocaleString() : 'No clicks yet';

export default function EngagementReport({ urlId, range, refreshKey }) {
  const [data, setData] = useState(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [copied, setCopied] = useState(''), [picked, setPicked] = useState(null), [notice, setNotice] = useState('');
  const load = useCallback(async signal => {
    try { const response = await API.get(`/analytics/${urlId}/engagement?range=${range}`, { signal }); setData(response.data.data); setError(''); }
    catch (failure) { if (failure.code !== 'ERR_CANCELED') setError(failure.response?.data?.message || 'Link tracking could not be loaded.'); }
  }, [urlId, range]);
  useEffect(() => { const controller = new AbortController(); const timer = setTimeout(() => { void load(controller.signal); }, 0); return () => { clearTimeout(timer); controller.abort(); }; }, [load, refreshKey]);
  const site = data?.tracking?.site;
  const method = picked ?? site?.installMethod ?? 'snippet';

  async function run(action, fallback) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); await load(); }
    catch (failure) { setError(failure.response?.data?.message || fallback); }
    finally { setBusy(false); }
  }
  const setMode = mode => run(() => API.put(`/analytics/${urlId}/tracking`, { mode }), 'Unable to change tracking.');
  const connect = () => run(() => API.post('/sites', { domain: data.tracking.domain, installMethod: method }), 'Unable to connect this website.');
  const chooseMethod = value => { setPicked(value); if (site && site.installMethod !== value) void run(() => API.patch(`/sites/${site.id}`, { installMethod: value }), 'Unable to save the install method.'); };
  const verify = () => run(async () => { await API.post(`/sites/${site.id}/verify`); setNotice('Ownership verified.'); }, 'Verification failed.');
  const disconnect = () => run(() => API.delete(`/sites/${site.id}`), 'Unable to disconnect this website.');
  async function downloadPlugin() {
    try {
      const response = await API.get(`/sites/${site.id}/wordpress-plugin`, { responseType: 'blob' });
      const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(response.data), download: 'pburls-analytics.php' });
      link.click(); URL.revokeObjectURL(link.href);
    } catch (failure) { setError(failure.response?.data?.message || 'Unable to download the plugin.'); }
  }
  const copy = async (text, label) => { try { await navigator.clipboard.writeText(text); setCopied(label); } catch { setError('Select and copy the text manually.'); } };

  const snippet = data && site ? `<!-- Render only AFTER the visitor grants analytics consent. -->\n<script defer src="${site.scriptUrl}" data-site="${site.siteKey}" data-consent="granted"></script>` : '';
  const gtm = data && site ? `<!-- Google Tag Manager: new "Custom HTML" tag. Trigger it from your consent-granted trigger. -->\n<script defer src="${site.scriptUrl}" data-site="${site.siteKey}" data-consent="granted"></script>` : '';
  const status = data?.tracking?.status;
  const basic = data?.basic;
  const showAdvanced = data && (data.mode === 'advanced');
  const showReport = data && (data.sessions > 0 || (showAdvanced && site?.verified));

  return <section className="an-card an-engagement" aria-labelledby="destination-engagement-title">
    <div className="an-card-head"><h3 id="destination-engagement-title">Link tracking and destination engagement</h3>{status && <span className={`an-card-badge an-status is-${status}`} data-status={status}>{STATUS[status]}</span>}</div>
    {error && <p role="alert" className="an-unavail">{error}</p>}
    {notice && <p role="status" className="an-live-note">{notice}</p>}
    {data && <>
      <div className="an-mode" role="group" aria-label="Tracking level">{[
        ['basic', 'Basic', 'Clicks, referrers, devices, locations, campaigns and redirect speed. Automatic for every link; works with any destination.'],
        ['advanced', 'Advanced', 'Adds time on page, scroll, problems visitors hit and goals. Needs a website you control and have connected.'],
        ['off', 'Off', 'Stops recording clicks and destination activity for this link.'],
      ].map(([value, label, hint]) => <button key={value} type="button" disabled={busy} aria-pressed={data.mode === value} className={data.mode === value ? 'is-selected' : ''} onClick={() => data.mode !== value && setMode(value)}><strong>{label}</strong><small>{hint}</small></button>)}</div>
      {data.tracking.reason && <p className="an-live-note an-reason">{REASON[data.tracking.reason]}</p>}

      {data.mode !== 'off' && basic && <>
        <h4>Basic analytics <small className="an-live-note">collected by our redirect server — no installation</small></h4>
        <div className="an-engagement-stats is-compact">{[
          ['Clicks', basic.clicks, ''], ['Avg redirect time', basic.averageRedirectMs, ' ms'], ['Slowest 5% of redirects', basic.p95RedirectMs, ' ms'],
        ].map(([label, value, unit]) => <div key={label}><small>{label}</small><strong>{number(value)}{value != null && unit}</strong></div>)}</div>
        <p className="an-live-note">Last click: {when(basic.lastClickAt)}.{basic.redirectStatuses.length > 0 && <> Redirect results: {basic.redirectStatuses.map(row => `${row.status} × ${number(row.clicks)}`).join(', ')}.</>} Redirect time is our server's processing time, not the destination site's speed. Locations, devices, referrers and campaign labels are in the sections above.</p>
      </>}

      {showAdvanced && <div className="an-connect">
        <h4>Website connection</h4>
        <p className="an-live-note">Time on page and visitor problems can only be measured by a tracker running on the destination website, so the website owner must connect it. You connect a website once and every link to it is covered.</p>
        {!site ? <>
          <p className="an-live-note">This link points to <strong>{data.tracking.domain || 'an unsupported address'}</strong>. Connect it only if you control it.</p>
          <button className="an-lock-btn" disabled={busy || !data.tracking.domain} onClick={connect}>{busy ? 'Connecting…' : `Connect ${data.tracking.domain || 'website'}`}</button>
        </> : <>
          <p className="an-live-note"><strong>{site.domain}</strong> · {site.verified ? 'ownership verified' : 'ownership not yet verified'} · {site.installed ? `tracker last seen ${when(site.lastSeenAt)}` : 'tracker not seen yet'}</p>
          {!site.verified && <div className="an-dns">
            <p className="an-live-note">Add this DNS TXT record at your domain provider, wait a few minutes, then verify. This proves you control the website, so nobody else can measure it.</p>
            <dl><dt>Name</dt><dd><code>{site.dns.txtName}</code></dd><dt>Type</dt><dd><code>TXT</code></dd><dt>Value</dt><dd><code>{site.dns.txtValue}</code></dd></dl>
            <button className="an-lock-btn" disabled={busy} onClick={verify}>{busy ? 'Checking…' : 'Verify ownership'}</button>
          </div>}
          {site.verified && <>
            <div className="an-methods" role="group" aria-label="Install method">{METHODS.map(([value, label]) => <button key={value} type="button" disabled={busy} aria-pressed={method === value} className={method === value ? 'is-selected' : ''} onClick={() => chooseMethod(value)}>{label}</button>)}</div>
            {method === 'snippet' && <><p className="an-live-note">Paste this into your site's pages, rendered only after the visitor grants analytics consent.</p><pre className="an-tracking-code">{snippet}</pre><button className="an-lock-btn" onClick={() => copy(snippet, 'snippet')}>{copied === 'snippet' ? 'Copied' : 'Copy script tag'}</button></>}
            {method === 'wordpress' && <><p className="an-live-note">Download the plugin, upload it in WordPress under Plugins → Add New → Upload, and activate it. It adds the tracker for signed-out visitors. Connect your consent tool through the <code>pburls_consent_granted</code> filter or call <code>window.PBUrlsTracking.start()</code> after consent.</p><button className="an-lock-btn" onClick={downloadPlugin}>Download WordPress plugin</button></>}
            {method === 'gtm' && <><p className="an-live-note">In Google Tag Manager create a Custom HTML tag with the code below and fire it from your consent-granted trigger. Publish the container afterwards.</p><pre className="an-tracking-code">{gtm}</pre><button className="an-lock-btn" onClick={() => copy(gtm, 'gtm')}>{copied === 'gtm' ? 'Copied' : 'Copy tag code'}</button></>}
            <p className="an-live-note">Tag sections with data-pb-section="pricing", give important buttons a readable problem label with data-pb-label="checkout-button", and report a goal with window.PBUrlsTracking.goal('signup'). Never send names, emails, form values or sensitive page paths. The tracker honors Do Not Track and Global Privacy Control.</p>
          </>}
          <button className="an-lock-btn is-quiet" disabled={busy} onClick={disconnect}>Disconnect {site.domain}</button>
        </>}
      </div>}

      {showReport && <>
        <h4>Destination engagement</h4>
        <div className="an-engagement-stats">{[
          ['Tracked sessions', data.sessions, ''], ['Page views', data.pageViews, ''], ['Avg active seconds / session', data.averageActiveSeconds, 's'], ['Pages / tracked session', data.pagesPerSession, ''], ['Engaged sessions %', data.engagementRate, '%'], ['Sessions with reported goal %', data.conversionRate, '%'],
        ].map(([label, value, unit]) => <div key={label}><small>{label}</small><strong>{number(value)}{value != null && unit}</strong></div>)}</div>
        <p className="an-live-note">Engaged sessions have at least 10 active seconds, two page views, or a reported goal. Active time requires a visible, focused page and activity within 30 seconds. Attribution lasts 30 minutes; measurements cover consenting visitors on the connected website and are estimates, not verified purchases.</p>

        <h4>Destination pages</h4>
        {data.pages.length ? <div className="an-engagement-table"><table><thead><tr><th>Page path</th><th>Views</th><th>Avg active time</th><th>Avg max scroll</th><th>Avg load</th><th>Exits</th><th>Quick exits</th><th>Problems</th></tr></thead><tbody>{data.pages.map(row => { const problems = (row.errors || 0) + (row.rage_clicks || 0) + (row.dead_clicks || 0); return <tr key={row.page}><td>{row.page}</td><td>{number(row.views)}</td><td>{number(row.average_active_ms / 1000)}s</td><td>{number(row.average_scroll_depth)}%</td><td>{row.average_load_ms == null ? '—' : `${number(row.average_load_ms / 1000)}s`}</td><td>{number(row.exits)}</td><td>{number(row.quick_exits)}</td><td title={`${row.errors || 0} errors, ${row.rage_clicks || 0} rage clicks, ${row.dead_clicks || 0} dead clicks`}>{number(problems)}</td></tr>; })}</tbody></table></div> : <div className="an-engagement-empty"><strong>No destination activity yet</strong>Install the tracker on your connected website, then open the short link and grant analytics consent. Ordinary redirect clicks cannot measure time on the destination.</div>}

        {data.sessions > 0 && <div className="an-friction">
          <h4>Problems visitors faced</h4>
          <div className="an-engagement-stats is-compact">{[
            ['Quick exits % (one page, under 10s)', data.quickExitRate, '%'], ['Sessions with a problem %', data.problemSessionRate, '%'], ['Avg page load (main content)', data.averageLoadMs == null ? null : data.averageLoadMs / 1000, 's'],
          ].map(([label, value, unit]) => <div key={label}><small>{label}</small><strong>{number(value)}{value != null && unit}</strong></div>)}</div>
          {data.insights?.length ? <ul className="an-insights">{data.insights.map((item, index) => <li key={index} className={`is-${item.severity}`}><span className="an-insight-badge">{item.severity}</span><div><strong>{item.message}</strong><small>{item.hint} · {number(item.sessions)} {item.sessions === 1 ? 'visit' : 'visits'}</small></div></li>)}</ul> : <p className="an-live-note">No problems detected in this period. Quick-exit, slow-page and scroll findings appear once a page has at least 3 tracked views.</p>}
          {data.issues?.length > 0 && <div className="an-engagement-table"><table><thead><tr><th>Problem</th><th>Page</th><th>Element or message</th><th>Sessions</th><th>Times</th></tr></thead><tbody>{data.issues.map((row, index) => <tr key={index}><td>{ISSUE_NAMES[row.type] || row.type}</td><td>{row.page}</td><td>{row.target}</td><td>{number(row.sessions)}</td><td>{number(row.occurrences)}</td></tr>)}</tbody></table></div>}
          <p className="an-live-note">Rage clicks are 3+ fast clicks on the same spot. Dead clicks are button or link clicks that change nothing within a second. Error messages are scrubbed of emails, URLs and long numbers before storage.</p>
        </div>}

        {(data.sections.length > 0 || data.goals.length > 0) && <div className="an-engagement-grid">
          <div><h4>Section activity</h4>{data.sections.length ? <ul className="an-detail-list">{data.sections.map(row => <li key={row.label}><span>{row.label}<small>{number(row.views)} page views</small></span><strong>{number(row.average_active_ms / 1000)}s average</strong></li>)}</ul> : <p className="an-live-note">No named section activity received.</p>}<p className="an-live-note">Sections must be at least 25% visible. Their times can overlap and should not be added together.</p></div>
          <div><h4>Client-reported goals</h4>{data.goals.length ? <ul className="an-detail-list">{data.goals.map(row => <li key={row.label}><span>{row.label}<small>Reported on page views; not verified transactions</small></span><strong>{number(row.page_views)}</strong></li>)}</ul> : <p className="an-live-note">No goals reported in this period.</p>}</div>
        </div>}
      </>}

      <div className="an-engagement-grid">
        <div><h4>Campaign attribution</h4><p className="an-live-note">Labels from your shared URLs, separate from browser referrers.</p>
          {data.campaigns.length ? <div className="an-engagement-table"><table><thead><tr><th>UTM source</th><th>Medium</th><th>Campaign</th><th>Clicks</th></tr></thead><tbody>{data.campaigns.map((row, index) => <tr key={index}><td>{row.source || 'Unspecified'}</td><td>{row.medium || 'Unspecified'}</td><td>{row.campaign || 'Unspecified'}</td><td>{number(row.clicks)}</td></tr>)}</tbody></table></div> : <div className="an-engagement-empty"><strong>No campaign labels recorded</strong>Add utm_source, utm_medium and utm_campaign when sharing a short link to compare your channels.</div>}
        </div>
      </div>
    </>}
  </section>;
}
