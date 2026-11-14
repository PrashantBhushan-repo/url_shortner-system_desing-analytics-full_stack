import { developerDate } from '../../services/developerConfig';
import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Loader2, Plus, Trash2 } from 'lucide-react';
import API from '../../services/urlApi';
import { DeveloperHero, DeveloperNotice, DeveloperEmpty, DeveloperSecret } from './DeveloperSettingsUI';

const normalizeKey = key => ({ ...key, created_at: key.created_at || key.createdAt, last_used_at: key.last_used_at || key.lastUsedAt });

export default function ApiKeySettings() {
  const [keys, setKeys] = useState([]), [loading, setLoading] = useState(true);
  const [error, setError] = useState(''), [success, setSuccess] = useState('');
  const [label, setLabel] = useState(''), [generating, setGenerating] = useState(false), [revokingId, setRevokingId] = useState(null);
  const [recent, setRecent] = useState(null), [copied, setCopied] = useState(false);

  const fetchKeys = useCallback(async () => {
    setLoading(true);setError('');
    try { const response = await API.get('/api-keys');setKeys((response.data?.data || []).map(normalizeKey)); }
    catch (err) { setError(err.response?.data?.message || 'Unable to load API keys. Check your connection and API access plan.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { const timer = setTimeout(() => { void fetchKeys(); }, 0);return () => clearTimeout(timer); }, [fetchKeys]);

  const generate = async event => {
    event.preventDefault();if (generating) return;
    setGenerating(true);setError('');setSuccess('');setCopied(false);
    try {
      const response = await API.post('/api-keys', { label: label.trim() || undefined });
      const key = response.data?.data, raw = response.data?.apiKey;
      if (!key?.id || !raw) throw Error('The key response was incomplete. Refresh the list before trying again.');
      setRecent({ id: key.id, value: raw });setKeys(current => [normalizeKey(key), ...current]);setLabel('');
      setSuccess(`“${key.label || 'Unnamed API key'}” is ready to use.`);
    } catch (err) { setError(err.response?.data?.message || err.message || 'Unable to generate an API key.'); }
    finally { setGenerating(false); }
  };
  const revoke = async key => {
    if (revokingId || !window.confirm(`Revoke “${key.label || 'Unnamed API key'}”? Applications using it will lose access.`)) return;
    setRevokingId(key.id);setError('');setSuccess('');
    try {
      await API.delete(`/api-keys/${key.id}`);setKeys(current => current.filter(item => item.id !== key.id));
      if (recent?.id === key.id) setRecent(null);
      setSuccess('API key revoked.');
    } catch (err) { setError(err.response?.data?.message || 'Unable to revoke this key.'); }
    finally { setRevokingId(null); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(recent.value);setCopied(true);setTimeout(() => setCopied(false), 2000); }
    catch { setError('Copy is unavailable. Select the revealed key and copy it manually.'); }
  };

  return <div className="dev-settings">
    <DeveloperHero number="01" eyebrow="Application access" title="A key for every connection." meta={loading ? 'Loading keys' : `${keys.length} active ${keys.length === 1 ? 'key' : 'keys'}`}>Give each application its own credential. Name your keys so you can recognize them, review their activity, and revoke access when a connection is no longer needed.</DeveloperHero>
    <DeveloperNotice>{success}</DeveloperNotice><DeveloperNotice error onRetry={fetchKeys}>{error}</DeveloperNotice>
    {recent && <section className="dev-secret-panel" aria-labelledby="new-api-key-title"><div><h4 id="new-api-key-title">Save your new API key</h4><p>This is the only time the full key is shown. Store it in your application’s secret settings or password manager.</p></div><DeveloperSecret key={recent.id} value={recent.value} label="new API key" onCopy={copy} copied={copied} initiallyVisible /><div><button type="button" className="dev-button" onClick={() => setRecent(null)}>I’ve saved this key</button></div></section>}
    <section className="dev-panel" aria-labelledby="create-api-key-title"><div className="dev-panel-head"><div><h4 id="create-api-key-title">Create an API key</h4><p>Use a descriptive name for the application or environment.</p></div></div><form className="dev-panel-body" onSubmit={generate}><div className="dev-form-row"><label className="dev-field" htmlFor="api-key-label">Key name <input id="api-key-label" placeholder="For example, Production backend" value={label} maxLength={100} disabled={generating} onChange={event => setLabel(event.target.value)} /></label><button className="dev-button primary" type="submit" disabled={generating}>{generating ? <Loader2 size={15} className="dev-spin" /> : <Plus size={15} />}{generating ? 'Generating…' : 'Generate key'}</button></div><p className="dev-helper">Keys belong to your account and follow its API access permissions. Keep them out of public repositories and browser code.</p></form></section>
    <section aria-labelledby="api-key-list-title"><div className="dev-section-heading"><div><h4 id="api-key-list-title">Your API keys</h4><p>Active credentials and their most recent recorded use.</p></div><span className="dev-count">{loading ? '—' : keys.length}</span></div>
      {loading ? <DeveloperEmpty loading title="Loading your keys…" /> : keys.length === 0 ? <DeveloperEmpty title={error ? 'Key list unavailable' : 'No API keys yet'}>{error ? 'Try loading the list again.' : 'Create a key above to connect your first application.'}</DeveloperEmpty> : <div className="dev-resource-list">{keys.map(key => <article className="dev-resource" key={key.id}><div className="dev-resource-top"><div className="dev-resource-name"><h5>{key.label || 'Unnamed API key'}</h5><div className="dev-resource-meta"><span>Created {developerDate(key.created_at, 'Date unavailable')}</span><span>Last used: {developerDate(key.last_used_at)}</span></div></div><button type="button" className="dev-button danger" aria-label={`Revoke ${key.label || 'Unnamed API key'}`} disabled={Boolean(revokingId)} onClick={() => revoke(key)}>{revokingId === key.id ? <Loader2 size={14} className="dev-spin" /> : <Trash2 size={14} />}Revoke</button></div></article>)}</div>}
    </section>
    <aside className="dev-crosslink"><div><strong>Connecting an AI client?</strong><p>Use the MCP configuration guide for Claude Desktop, Cursor or a remote agent.</p></div><Link className="dev-button" to="/settings/integrations">Configure MCP <ArrowRight size={14} /></Link></aside>
  </div>;
}
