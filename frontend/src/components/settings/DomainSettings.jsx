import { useState, useEffect, useCallback } from 'react';
import API from '../../services/urlApi';

export default function DomainSettings() {
  const [domains, setDomains] = useState([]);
  const [gateway, setGateway] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [hostname, setHostname] = useState('');
  const [busy, setBusy] = useState(null);
  const [copied, setCopied] = useState('');
  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const response = await API.get('/domains');
      setDomains(response.data?.data || []);
      setGateway(response.data?.gateway || null);
    } catch (failure) { setError(failure.response?.data?.message || 'Unable to load custom domains. Check your plan and connection.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { const timer = setTimeout(() => { void load(); }, 0); return () => clearTimeout(timer); }, [load]);
  const pending = domains.some(domain => domain.verified && !domain.ready);
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => { if (!document.hidden) void load(true); }, 30000);
    return () => clearInterval(timer);
  }, [pending, load]);

  async function add(event) {
    event.preventDefault(); setBusy('add'); setError(''); setSuccess('');
    try {
      const response = await API.post('/domains', { domain: hostname.trim() });
      setDomains(previous => [response.data.data, ...previous]); setHostname('');
      setSuccess('Hostname added. Add the DNS records shown below, then verify ownership.');
    } catch (failure) { setError(failure.response?.data?.message || 'Unable to add hostname.'); }
    finally { setBusy(null); }
  }
  async function verify(domain) {
    setBusy(domain.id); setError(''); setSuccess('');
    try {
      const response = await API.post(`/domains/${domain.id}/verify`);
      setDomains(previous => previous.map(item => item.id === domain.id ? response.data.data : item));
      setSuccess(response.data.message);
    } catch (failure) { setError(failure.response?.data?.message || 'Verification failed. Check the exact TXT record and allow propagation.'); }
    finally { setBusy(null); }
  }
  async function remove(domain) {
    if (!window.confirm(`Remove ${domain.domain}? Links must be switched to the default domain first.`)) return;
    setBusy(domain.id); setError(''); setSuccess('');
    try { await API.delete(`/domains/${domain.id}`); setDomains(previous => previous.filter(item => item.id !== domain.id)); setSuccess('Custom hostname removed. You can remove its DNS records.'); }
    catch (failure) { setError(failure.response?.data?.message || 'Unable to remove this hostname.'); }
    finally { setBusy(null); }
  }
  async function copy(value, key) {
    try { await navigator.clipboard.writeText(value); setCopied(key); }
    catch { setError('Clipboard unavailable. Select and copy the record value manually.'); }
  }
  return <section className="settings-radius border settings-border settings-surface p-6 shadow-xl" aria-labelledby="custom-domains-title">
    <div className="border-b settings-border pb-5"><h2 id="custom-domains-title" className="text-xl font-bold settings-ink">Custom domains</h2><p className="mt-2 text-xs settings-muted">Use a hostname you own, such as go.yourbrand.com, for branded short links. Buying a domain and connecting it are separate steps.</p></div>
    {error && <p role="alert" className="mt-4 rounded-xl border border-rose-500/30 p-4 text-xs settings-ink">{error}</p>}
    {success && <p role="status" className="mt-4 rounded-xl border settings-border p-4 text-xs settings-ink">{success}</p>}
    <form onSubmit={add} className="mt-6 flex flex-col sm:flex-row gap-3"><label className="flex-1 text-xs settings-muted">Domain or subdomain<input aria-label="Domain or subdomain" required maxLength={253} disabled={busy !== null} value={hostname} onChange={event => setHostname(event.target.value)} placeholder="go.yourbrand.com" className="mt-2 w-full rounded-xl border settings-border settings-surface px-4 py-3 text-sm settings-ink" /></label><button type="submit" disabled={busy !== null} className="settings-primary rounded-xl px-5 py-3 text-xs sm:self-end">{busy === 'add' ? 'Adding…' : 'Add hostname'}</button></form>
    <p className="mt-2 text-xs settings-muted">Enter the hostname only: no https://, port, /r/ or short code. Up to 10 hostnames per account.</p>
    <div className="mt-6 rounded-xl border settings-border p-4 text-xs settings-muted space-y-2"><h3 className="font-semibold settings-ink">Connect DNS where your nameservers are managed</h3><p>GoDaddy nameservers: edit GoDaddy DNS. Cloudflare nameservers: edit Cloudflare DNS, even if the domain was purchased elsewhere.</p><p>For a subdomain, add the CNAME shown below. For a root domain, use A records pointing to the same public server IPv4 as the gateway; remove conflicting A/AAAA records. In Cloudflare, use <strong>DNS only</strong> while connecting.</p><p>Add the separate TXT proof record. Some providers automatically append your domain name: enter only the relative part there, for example <code>_pburls-challenge.go</code> inside the yourbrand.com zone.</p><p>Keep the TXT record after setup. Ownership, routing and plan access are rechecked periodically. HTTPS setup runs every five minutes on production, with a one-hour delay after certificate failures.</p></div>
    {gateway && !gateway.production && <p role="status" className="mt-4 text-xs settings-muted">You are using local development. Public DNS must point to your deployed gateway, never localhost. Automatic HTTPS provisioning runs on the production EC2 server.</p>}
    <div className="mt-7 flex items-center justify-between"><h3 className="text-sm font-semibold settings-ink">Your hostnames</h3><button type="button" disabled={loading} onClick={() => { setError(''); void load(); }} className="rounded-lg border settings-border px-3 py-2 text-xs settings-ink">Refresh status</button></div>
    {loading ? <p role="status" className="mt-4 text-xs settings-muted">Loading hostnames…</p> : !domains.length ? <p className="mt-4 text-xs settings-muted">No custom hostnames added.</p> : <div className="mt-4 space-y-4">{domains.map(domain => <article key={domain.id} className="rounded-xl border settings-border p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3"><div><h4 className="text-sm font-semibold settings-ink break-all">{domain.domain}</h4><p className="mt-1 text-xs settings-muted">{domain.ready ? 'Active · HTTPS ready' : domain.verified ? 'Ownership verified · HTTPS pending' : 'DNS verification required'}</p></div><button type="button" disabled={busy !== null} onClick={() => remove(domain)} className="text-xs settings-muted underline">Remove</button></div>
      <p className="text-xs settings-muted" role="status">{domain.message}</p>
      <dl className="space-y-3 text-xs">{[
        ['CNAME name', domain.dns?.cnameName || domain.domain], ['CNAME target', gateway && !gateway.production ? 'Use your production gateway hostname (not localhost)' : domain.dns?.cnameTarget],
        ['TXT name', domain.dns?.txtName || `_pburls-challenge.${domain.domain}`], ['TXT value', domain.dns?.txtValue || domain.verificationToken],
      ].filter(([, value]) => value).map(([label, value]) => <div key={label} className="rounded-lg border settings-border p-3"><dt className="settings-muted">{label}</dt><dd className="mt-1 flex items-start justify-between gap-3"><code className="settings-ink break-all select-all">{value}</code><button type="button" aria-label={`Copy ${label} for ${domain.domain}`} onClick={() => copy(value, `${domain.id}-${label}`)} className="settings-muted shrink-0 underline">{copied === `${domain.id}-${label}` ? 'Copied' : 'Copy'}</button></dd></div>)}</dl>
      {!domain.ready && <button type="button" disabled={busy !== null} onClick={() => verify(domain)} className="settings-primary rounded-lg px-4 py-2 text-xs">{busy === domain.id ? 'Checking DNS…' : 'Verify DNS ownership'}</button>}
      {domain.ready && <p className="text-xs settings-muted">Choose this hostname in the link creation form. Branded links use https://{domain.domain}/r/SHORT_CODE.</p>}
    </article>)}</div>}
  </section>;
}
