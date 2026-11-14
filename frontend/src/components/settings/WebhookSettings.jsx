import { developerDate } from '../../services/developerConfig';
import { useState, useEffect, useCallback } from 'react';
import { Eye, EyeOff, Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react';
import API from '../../services/urlApi';
import { DeveloperHero, DeveloperNotice, DeveloperEmpty, DeveloperSecret } from './DeveloperSettingsUI';

const createSecret = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('');

export default function WebhookSettings() {
  const [webhooks, setWebhooks] = useState([]), [loading, setLoading] = useState(true);
  const [error, setError] = useState(''), [success, setSuccess] = useState('');
  const [targetUrl, setTargetUrl] = useState(''), [eventType, setEventType] = useState('click.created');
  const [secret, setSecret] = useState(createSecret), [showSecret, setShowSecret] = useState(false);
  const [submitting, setSubmitting] = useState(false), [deletingId, setDeletingId] = useState(null), [copiedId, setCopiedId] = useState(null);
  const fetchWebhooks = useCallback(async () => {
    setLoading(true);setError('');
    try { const response = await API.get('/webhooks');setWebhooks(response.data?.data || []); }
    catch (err) { setError(err.response?.data?.message || 'Unable to load webhooks. Check your connection and plan access.'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { const timer = setTimeout(() => { void fetchWebhooks(); }, 0);return () => clearTimeout(timer); }, [fetchWebhooks]);
  const register = async event => {
    event.preventDefault();if (submitting || !targetUrl.trim()) return;
    setSubmitting(true);setError('');setSuccess('');
    try {
      const response = await API.post('/webhooks', { targetUrl: targetUrl.trim(), event: eventType, secret: secret.trim() });
      if (!response.data?.data?.id) throw Error('The webhook response was incomplete. Refresh the list before trying again.');
      setWebhooks(current => [response.data.data, ...current]);setTargetUrl('');setSecret(createSecret());setShowSecret(false);setSuccess('Webhook registered. Matching click events will be sent to this endpoint.');
    } catch (err) { setError(err.response?.data?.message || err.message || 'Unable to register this webhook.'); }
    finally { setSubmitting(false); }
  };
  const remove = async hook => {
    if (deletingId || !window.confirm('Delete this webhook? New events will no longer be sent to its endpoint.')) return;
    setDeletingId(hook.id);setError('');setSuccess('');
    try { await API.delete(`/webhooks/${hook.id}`);setWebhooks(current => current.filter(item => item.id !== hook.id));setSuccess('Webhook deleted.'); }
    catch (err) { setError(err.response?.data?.message || 'Unable to delete this webhook.'); }
    finally { setDeletingId(null); }
  };
  const copy = async hook => {
    try { await navigator.clipboard.writeText(hook.secret);setCopiedId(hook.id);setTimeout(() => setCopiedId(null), 2000); }
    catch { setError('Copy is unavailable. Reveal the secret and copy it manually.'); }
  };
  return <div className="dev-settings">
    <DeveloperHero number="02" eyebrow="Event delivery" title="Keep your tools in the loop." meta={loading ? 'Loading endpoints' : `${webhooks.length} ${webhooks.length === 1 ? 'endpoint' : 'endpoints'}`}>Send click events to your own application as they are processed. Register an endpoint, choose the event, and use a shared secret to verify incoming requests.</DeveloperHero>
    <DeveloperNotice>{success}</DeveloperNotice><DeveloperNotice error onRetry={fetchWebhooks}>{error}</DeveloperNotice>
    <section className="dev-panel" aria-labelledby="webhook-form-title"><div className="dev-panel-head"><div><h4 id="webhook-form-title">Add an endpoint</h4><p>PBUrls sends JSON payloads using HTTP POST.</p></div><span className="dev-badge">POST · JSON</span></div><form className="dev-panel-body" onSubmit={register}>
      <label className="dev-field" htmlFor="webhook-target">Endpoint URL<input id="webhook-target" type="url" value={targetUrl} placeholder="https://api.example.com/webhooks/pburls" onChange={event => setTargetUrl(event.target.value)} disabled={submitting} required /><small>Use a public HTTPS endpoint that accepts POST requests.</small></label>
      <div className="dev-two-columns"><label className="dev-field" htmlFor="webhook-event">Event<select id="webhook-event" value={eventType} disabled={submitting} onChange={event => setEventType(event.target.value)}><option value="click.created">New click · click.created</option></select><small>Sent after the analytics worker processes a click.</small></label><label className="dev-field" htmlFor="webhook-secret">Signing secret<div className="dev-input-actions"><input id="webhook-secret" type={showSecret ? 'text' : 'password'} value={secret} required disabled={submitting} onChange={event => setSecret(event.target.value)} autoComplete="off" spellCheck={false} /><button className="dev-icon-button" type="button" aria-label={showSecret ? 'Hide signing secret' : 'Show signing secret'} onClick={() => setShowSecret(current => !current)}>{showSecret ? <EyeOff size={15} /> : <Eye size={15} />}</button><button className="dev-icon-button" type="button" aria-label="Generate a new signing secret" disabled={submitting} onClick={() => setSecret(createSecret())}><RefreshCw size={15} /></button></div><small>Save this secret in your receiving application.</small></label></div>
      <div><button className="dev-button primary" type="submit" disabled={submitting}>{submitting ? <Loader2 size={15} className="dev-spin" /> : <Plus size={15} />}{submitting ? 'Registering…' : 'Register webhook'}</button></div>
    </form></section>
    <section aria-labelledby="webhook-list-title"><div className="dev-section-heading"><div><h4 id="webhook-list-title">Registered endpoints</h4><p>Manage the destinations receiving your events.</p></div><span className="dev-count">{loading ? '—' : webhooks.length}</span></div>
      {loading ? <DeveloperEmpty loading title="Loading your endpoints…" /> : webhooks.length === 0 ? <DeveloperEmpty title={error ? 'Endpoint list unavailable' : 'No webhooks yet'}>{error ? 'Try loading your endpoints again.' : 'Add your first endpoint above to receive click events.'}</DeveloperEmpty> : <div className="dev-resource-list">{webhooks.map(hook => <article className="dev-resource" key={hook.id}><div className="dev-resource-top"><div className="dev-resource-name"><h5>{hook.target_url}</h5><div className="dev-resource-meta"><span className="dev-badge">{hook.event}</span><span>Registered {developerDate(hook.created_at, 'Date unavailable')}</span></div></div><button className="dev-button danger" type="button" aria-label={`Delete webhook ${hook.target_url}`} disabled={Boolean(deletingId)} onClick={() => remove(hook)}>{deletingId === hook.id ? <Loader2 size={14} className="dev-spin" /> : <Trash2 size={14} />}Delete</button></div>{hook.secret && <div className="dev-resource-footer"><span>Signing secret · HMAC-SHA256</span><DeveloperSecret value={hook.secret} label={`secret for ${hook.target_url}`} onCopy={() => copy(hook)} copied={copiedId === hook.id} /></div>}</article>)}</div>}
    </section>
    <aside className="dev-crosslink"><div><strong>Verify requests before processing events</strong><p>Compare the <code>X-PBUrls-Signature</code> header with an HMAC-SHA256 digest of the raw request body, using your signing secret.</p></div><span className="dev-badge">HMAC-SHA256</span></aside>
  </div>;
}
