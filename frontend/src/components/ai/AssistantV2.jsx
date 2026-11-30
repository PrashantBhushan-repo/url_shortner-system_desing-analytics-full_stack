import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import { createAssistantSession, assistantIdentityKey } from '../../services/assistantSession.js';
import { sendAssistantRequest, streamAssistantRequest, safeInternalHref, safeWebHref, getAssistantThread, submitAssistantFeedback, FEEDBACK_REASONS } from '../../services/assistantClient.js';
import AssistantHistory from './AssistantHistory.jsx';
import { getAuthSessionEpoch, getAccessToken } from '../../services/urlApi.js';
import './assistant.css';

const number = value => (Number.isFinite(value) ? new Intl.NumberFormat().format(value) : '—');
// Prices are minor currency units; the currency decides how many decimals exist.
const money = (minor, currency) => {
  if (!Number.isSafeInteger(minor) || minor < 0) return '—';
  try {
    const format = new Intl.NumberFormat(undefined, { style: 'currency', currency });
    return format.format(minor / 10 ** format.resolvedOptions().maximumFractionDigits);
  } catch { return '—'; }
};
const short = (value, max = 60) => (typeof value === 'string' && value.length > max ? `${value.slice(0, max - 1)}…` : value);

// ── Icons (decorative; every button carries its own accessible name) ─────────
const Icon = ({ children, size = 18 }) => <svg aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">{children}</svg>;
const SparkIcon = ({ size }) => <Icon size={size}><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" /><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" /></Icon>;
const HistoryIcon = () => <Icon><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3 2" /></Icon>;
const NewIcon = () => <Icon><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></Icon>;
const ExpandIcon = ({ wide }) => <Icon>{wide ? <><path d="M4 14h6v6" /><path d="M20 10h-6V4" /><path d="M14 10l7-7" /><path d="M3 21l7-7" /></> : <><path d="M15 3h6v6" /><path d="M9 21H3v-6" /><path d="M21 3l-7 7" /><path d="M3 21l7-7" /></>}</Icon>;
const CloseIcon = ({ size }) => <Icon size={size}><path d="M18 6L6 18" /><path d="M6 6l12 12" /></Icon>;

// The greeting bubble is shown once per browser, a few seconds after load.
const TIP_KEY = 'pburls:assistant-tip-seen';
const tipSeen = () => { try { return localStorage.getItem(TIP_KEY) === '1'; } catch { return true; } };
const markTipSeen = () => { try { localStorage.setItem(TIP_KEY, '1'); } catch { /* storage unavailable: tip simply may show again */ } };
const SendIcon = () => <Icon><path d="M12 19V5" /><path d="M5 12l7-7 7 7" /></Icon>;
const StopIcon = () => <svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" /></svg>;
const Avatar = () => <span className="assistant-avatar" aria-hidden="true"><SparkIcon size={16} /></span>;

/** One chip per page: several cited sections of the same article share a chip. */
function groupSources(sources = []) {
  const groups = new Map();
  for (const source of sources) {
    const key = `${source.href}\u0000${source.title}`;
    const group = groups.get(key) || { ...source, refs: [] };
    if (Number.isInteger(source.ref)) group.refs.push(source.ref);
    groups.set(key, group);
  }
  return [...groups.values()];
}

// ── Markdown with safe links and clickable [n] citations ──────────────────────
// Model text is rendered as Markdown without raw HTML. Links are re-validated:
// internal routes navigate in-app, external http(s) links open in a new tab,
// anything else renders as plain text. Images are never loaded.
function Markdown({ text, sources = [], navigate }) {
  // `<` is escaped first so any HTML in model output is shown as inert text
  // (never parsed as markup), then [n] markers become citation links.
  const withCitations = useMemo(() => text.replace(/</g, '&lt;').replace(/\[(\d{1,2})\](?!\()/g, '[$1](#cite-$1)'), [text]);
  const components = useMemo(() => ({
    img: () => null,
    a: ({ href = '', children }) => {
      const cite = /^#cite-(\d{1,2})$/.exec(href);
      if (cite) {
        const source = sources.find(item => item.ref === Number(cite[1]));
        return source
          ? <sup className="assistant-cite"><a href={source.href} title={source.title} onClick={event => { event.preventDefault(); navigate(source.href); }}>{cite[1]}</a></sup>
          : <sup className="assistant-cite">{cite[1]}</sup>;
      }
      const internal = safeInternalHref(href);
      if (internal) return <a href={internal} onClick={event => { event.preventDefault(); navigate(internal); }}>{children}</a>;
      const external = safeWebHref(href);
      return external ? <a href={external} target="_blank" rel="noopener noreferrer nofollow">{children}</a> : <span>{children}</span>;
    },
  }), [sources, navigate]);
  return <div className="assistant-markdown"><ReactMarkdown components={components} skipHtml>{withCitations}</ReactMarkdown></div>;
}

// ── Result cards ──────────────────────────────────────────────────────────────
function LinkResult({ link, clicks }) {
  const [copyStatus, setCopyStatus] = useState('');
  if (!link || typeof link !== 'object') return null;
  const href = safeWebHref(link.shortUrl);
  return <div className="assistant-link-result">
    <div className="assistant-link-head">
      <strong>{String(link.shortCode || 'Link')}</strong>
      {typeof link.status === 'string' && <span className={`assistant-badge assistant-badge--${link.status}`}>{link.status}</span>}
      {Number.isFinite(clicks) && <span className="assistant-clicks">{number(clicks)} clicks</span>}
    </div>
    {href && <a href={href} target="_blank" rel="noopener noreferrer">{href} <span className="assistant-sr">(opens a new tab)</span></a>}
    {typeof link.longUrl === 'string' && <span className="assistant-muted" title={link.longUrl}>→ {short(link.longUrl, 70)}</span>}
    {href && <button className="assistant-chip" onClick={async () => { try { await navigator.clipboard.writeText(href); setCopyStatus('Copied'); } catch { setCopyStatus('Copy unavailable. Select the link above.'); } }}>Copy</button>}
    {copyStatus && <small role="status">{copyStatus}</small>}
  </div>;
}

function Stat({ label, value }) {
  return <div className="assistant-stat"><span>{label}</span><strong>{value}</strong></div>;
}

function ResultCard({ item }) {
  const data = item.data;
  if (!data || item.outcome === 'CONFIRM') return null;
  if (item.tool === 'getLinkAnalytics' && data.metrics?.overview) {
    const overview = data.metrics.overview;
    return <div className="assistant-card">
      <div className="assistant-card-title">{String(data.link?.shortCode || 'Link')} · last {String(data.range || '')}</div>
      <div className="assistant-stats">
        <Stat label="Clicks" value={number(overview.totalClicks)} />
        <Stat label="Unique" value={number(overview.uniqueClicks)} />
        <Stat label="QR scans" value={number(overview.qrScans)} />
      </div>
    </div>;
  }
  if (item.tool === 'getMySubscription' && data.plan) {
    const used = data.usage?.urlsCount, remaining = data.usage?.remainingUrls;
    const total = Number.isFinite(used) && Number.isFinite(remaining) ? used + remaining : null;
    return <div className="assistant-card">
      <div className="assistant-card-title">{String(data.plan.name || data.plan.key)} <span className="assistant-badge">{String(data.status || '')}</span></div>
      {total ? <>
        <div className="assistant-meter" role="meter" aria-valuemin={0} aria-valuemax={total} aria-valuenow={used} aria-label="Active links used"><span style={{ width: `${Math.min(100, (used / total) * 100)}%` }} /></div>
        <small>{number(used)} of {number(total)} active links used</small>
      </> : <small>{number(used)} active links · no cap</small>}
    </div>;
  }
  if (Array.isArray(data.links)) {
    return <div className="assistant-card assistant-card--list">
      {data.links.slice(0, 20).map((link, index) => <LinkResult key={link.id || index} link={link} clicks={link.totalClicks} />)}
      {!data.links.length && <small>No links found.</small>}
    </div>;
  }
  if (data.link && typeof data.link === 'object') return <div className="assistant-card"><LinkResult link={data.link} /></div>;
  if (Array.isArray(data.plans)) {
    const cycle = typeof data.billingCycle === 'string' ? data.billingCycle : 'MONTHLY';
    return <div className="assistant-card assistant-card--plans">
      {data.plans.slice(0, 6).map((plan, index) => <div key={plan.key || index} className="assistant-plan">
        <strong>{String(plan.name || plan.key)}</strong>
        <span>{money(plan.prices?.[cycle], plan.currency)}<small>/{cycle.toLowerCase()}</small></span>
      </div>)}
    </div>;
  }
  return <details className="assistant-details"><summary>View result details</summary><pre>{JSON.stringify(data, null, 2)}</pre></details>;
}

// Thumbs on a saved answer. The vote is sent at once; a reason (down only) refines
// the same vote. Failures are shown and can be retried; they never affect the chat.
function Feedback({ messageId }) {
  const [vote, setVote] = useState(null);
  const [reason, setReason] = useState(null);
  const [status, setStatus] = useState('idle');
  const send = async (rating, why) => {
    setStatus('saving');
    try { await submitAssistantFeedback(messageId, rating, why); setVote(rating); setReason(why ?? null); setStatus('saved'); }
    catch { setStatus('error'); }
  };
  return <div className="assistant-feedback" role="group" aria-label="Rate this answer">
    <button className="assistant-icon" aria-label="Helpful" aria-pressed={vote === 'up'} disabled={status === 'saving'} onClick={() => void send('up')}>👍</button>
    <button className="assistant-icon" aria-label="Not helpful" aria-pressed={vote === 'down'} disabled={status === 'saving'} onClick={() => void send('down')}>👎</button>
    {status === 'saved' && vote === 'up' && <small className="assistant-muted" role="status">Thanks for the feedback</small>}
    {status === 'error' && <small className="assistant-muted" role="alert">Could not save feedback. Try again.</small>}
    {vote === 'down' && status !== 'error' && <span className="assistant-feedback-reasons">
      <small className="assistant-muted">What went wrong?</small>
      {FEEDBACK_REASONS.map(([value, label]) => <button key={value} className="assistant-chip" aria-pressed={reason === value} disabled={status === 'saving'} onClick={() => void send('down', value)}>{label}</button>)}
    </span>}
  </div>;
}

const Answer = memo(function Answer({ item, navigate, feedback }) {
  const [copied, setCopied] = useState(false);
  if (item.role === 'user') return <article className="assistant-message assistant-message--user"><p>{item.message}</p></article>;
  const sources = groupSources(item.sources);
  return <div className="assistant-row"><Avatar /><article className={`assistant-message assistant-message--assistant${item.partial ? ' assistant-message--partial' : ''}`}>
    <Markdown text={item.message} sources={item.sources} navigate={navigate} />
    {item.partial && <small className="assistant-muted">Stopped — answer incomplete.</small>}
    <ResultCard item={item} />
    {item.qr && <figure className="assistant-qr"><img src={item.qr} alt="Tracked QR code for your short link" width="180" height="180" /><figcaption><a href={item.qr} download="pburls-qr.png">Download QR image</a></figcaption></figure>}
    {sources.length > 0 && <nav aria-label="Answer sources" className="assistant-sources">
      {sources.map((source, index) => <a key={index} href={source.href} onClick={event => { event.preventDefault(); navigate(source.href); }}>
        {source.refs.map(ref => <span key={ref} className="assistant-source-ref">{ref}</span>)}{source.title}
      </a>)}
    </nav>}
    {item.actions?.length > 0 && <div className="assistant-actions">{item.actions.map((action, index) => <button className="assistant-chip" key={index} onClick={() => navigate(action.href)}>{action.label} →</button>)}</div>}
    {item.contextLost && <small className="assistant-muted">Conversation context was not saved. Include the link or topic in your next question.</small>}
    <div className="assistant-meta">
      <button className="assistant-icon" aria-label="Copy answer" onClick={async () => { try { await navigator.clipboard.writeText(item.message); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* clipboard unavailable */ } }}>{copied ? 'Copied' : 'Copy'}</button>
      {feedback && (item.thread?.messageId || item.savedMessageId) && !item.partial && <Feedback messageId={item.thread?.messageId || item.savedMessageId} />}
      {item.requestId && <small className="assistant-request" title="Request ID for support">#{item.requestId.slice(0, 8)}</small>}
    </div>
  </article></div>;
});

export default function AssistantV2({ capabilities }) {
  const navigate = useNavigate(), { pathname } = useLocation();
  const [session] = useState(() => {
    const epoch = getAuthSessionEpoch();
    const boundary = assistantIdentityKey(null, getAccessToken(), epoch);
    return createAssistantSession({ send: capabilities.streaming ? streamAssistantRequest : sendAssistantRequest,
      // Saved history is for signed-in users; guests keep an in-tab conversation.
      history: capabilities.history === true && Boolean(getAccessToken()), isCurrent: () => epoch === getAuthSessionEpoch() && boundary === assistantIdentityKey(null, getAccessToken(), epoch) });
  });
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const [open, setOpen] = useState(false), [wide, setWide] = useState(false), [input, setInput] = useState('');
  const [tip, setTip] = useState(false);
  // Greeting bubble: appears once, 4 s after load, and hides itself after 20 s.
  useEffect(() => {
    if (tipSeen()) return;
    let hide;
    const show = setTimeout(() => {
      markTipSeen(); setTip(true);
      hide = setTimeout(() => setTip(false), 20000);
    }, 4000);
    return () => { clearTimeout(show); clearTimeout(hide); };
  }, []);
  // Opening the assistant (launcher, tip or Ctrl+K) retires the greeting for good.
  const openAssistant = () => { setTip(false); markTipSeen(); setOpen(true); };
  const [now, setNow] = useState(Date.now);
  const [showHistory, setShowHistory] = useState(false), [historyVersion, setHistoryVersion] = useState(0);
  const [opening, setOpening] = useState(false), [openError, setOpenError] = useState('');
  const signedIn = Boolean(getAccessToken());
  const openThread = async thread => {
    setOpening(true); setOpenError('');
    try {
      session.openThread(await getAssistantThread(thread.id));
      if (!wide) setShowHistory(false);
      inputRef.current?.focus();
    } catch (error) {
      setOpenError(error.response?.status === 404 ? 'That conversation has expired or was deleted.' : 'That conversation could not be opened. Try again.');
      if (error.response?.status === 404) setHistoryVersion(value => value + 1);
    } finally { setOpening(false); }
  };
  const inputRef = useRef(null), launcherRef = useRef(null), endRef = useRef(null), wasOpen = useRef(false);
  const page = /^\/(?!\/)[A-Za-z0-9/_-]{0,199}$/.test(pathname) ? pathname : '/';

  useEffect(() => () => session.cancel(), [session]);
  useEffect(() => {
    if (open) inputRef.current?.focus();
    else if (wasOpen.current) launcherRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  // Ctrl/Cmd + K toggles the assistant from anywhere.
  useEffect(() => {
    const onKey = event => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setTip(false); markTipSeen(); setOpen(value => !value); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => { if (open && (state.messages.length || state.busy)) endRef.current?.scrollIntoView({ block: 'nearest', behavior: 'instant' }); }, [open, state.messages.length, state.busy, state.draft]);
  // Phones (portrait or landscape): the assistant is a full-screen sheet, so the page behind must
  // not scroll, and the sheet must fit the *visible* area. An on-screen keyboard shrinks
  // visualViewport but not the layout viewport on iOS Safari, which would otherwise hide the input.
  useEffect(() => {
    if (!open || !window.matchMedia) return;
    const root = document.documentElement, previous = root.style.overflow, vv = window.visualViewport;
    const phone = window.matchMedia('(max-width: 640px), (max-height: 520px) and (orientation: landscape)');
    const sync = () => {
      const active = phone.matches;
      root.style.overflow = active ? 'hidden' : previous;
      if (active && vv) { root.style.setProperty('--as-vv-h', `${Math.round(vv.height)}px`); root.style.setProperty('--as-vv-top', `${Math.round(vv.offsetTop)}px`); }
      else { root.style.removeProperty('--as-vv-h'); root.style.removeProperty('--as-vv-top'); }
    };
    sync();
    vv?.addEventListener('resize', sync); vv?.addEventListener('scroll', sync); phone.addEventListener('change', sync);
    return () => {
      vv?.removeEventListener('resize', sync); vv?.removeEventListener('scroll', sync); phone.removeEventListener('change', sync);
      root.style.overflow = previous; root.style.removeProperty('--as-vv-h'); root.style.removeProperty('--as-vv-top');
    };
  }, [open]);
  // Tick only while a countdown is visible (cooldown or confirmation expiry).
  // `now` is refreshed synchronously when a new cooldown/preview appears, so the
  // first rendered countdown is exact rather than based on a stale clock.
  const needsClock = open && (state.cooldownUntil > now || Boolean(state.pending));
  useEffect(() => {
    if (!needsClock) return;
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0), timer = setInterval(tick, 1000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [needsClock, state.cooldownUntil, state.pending]);

  const close = () => { session.cancel(); setOpen(false); };
  const remaining = Math.max(0, Math.ceil((state.cooldownUntil - now) / 1000));
  const expired = state.pending && Date.parse(state.pending.expiresAt) <= now;
  const ask = question => { if (!state.busy && !state.pending && !remaining) void session.ask(question, page); };
  const submit = event => {
    event.preventDefault();
    if (state.busy || state.pending || remaining || !input.trim() || input.length > 2000) return;
    // Only the path is sent, never query strings that might contain attribution or secrets.
    void session.ask(input, page); setInput('');
  };
  const last = state.messages.at(-1);
  const followUps = !state.busy && last?.role === 'assistant' ? last.suggestions ?? [] : [];
  const starters = [
    { question: 'What can you do?', hint: 'See everything I can help with' },
    ...(capabilities.knowledge ? [{ question: 'How does QR tracking work?', hint: 'Answers from the help docs, with sources' }] : []),
    ...(capabilities.tools ? [{ question: 'Show my subscription status', hint: 'Your plan, usage and limits' }, { question: 'List my links', hint: 'Find and inspect your short links' }] : []),
  ];

  return <div className={`assistant-v2${wide ? ' assistant-v2--wide' : ''}`}>
    {!open && tip && <div className="assistant-tip" role="status">
      <span className="assistant-avatar" aria-hidden="true"><SparkIcon size={15} /></span>
      <div className="assistant-tip-text">
        <strong>Need help? Ask me anything</strong>
        <span>Product questions, your links, analytics and plans.</span>
        <button type="button" className="assistant-chip assistant-tip-cta" onClick={openAssistant}>Ask now</button>
      </div>
      <button type="button" className="assistant-icon assistant-tip-close" onClick={() => setTip(false)} aria-label="Dismiss assistant tip" title="Dismiss"><CloseIcon size={14} /></button>
    </div>}
    {!open && <button ref={launcherRef} className="assistant-launcher" onClick={openAssistant} aria-label="Ask PBUrls" aria-expanded="false" aria-controls="pburls-assistant-dialog" title="Ask PBUrls (Ctrl+K)">
      <SparkIcon size={18} /><span className="assistant-launcher-label">Ask PBUrls</span>
    </button>}
    {open && <section role="dialog" aria-label="PBUrls assistant" id="pburls-assistant-dialog" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }} className="assistant-dialog">
      <header>
        <div className="assistant-brand">
          <span className="assistant-avatar assistant-avatar--lg" aria-hidden="true"><SparkIcon size={18} /></span>
          <div className="assistant-brand-text"><h2>PBUrls assistant</h2><span className="assistant-thread-title" title={state.threadTitle || undefined}>{state.threadTitle ? <span className="assistant-thread-text">{state.threadTitle}</span> : <><span className="assistant-online" aria-hidden="true" /><span className="assistant-thread-text">Product help and your workspace</span></>}</span></div>
        </div>
        <div className="assistant-header-actions">
          {capabilities.history && <button className="assistant-icon" onClick={() => setShowHistory(value => !value)} aria-pressed={showHistory} aria-label="Conversation history" title="Conversation history"><HistoryIcon /></button>}
          <button className="assistant-icon" onClick={() => { session.reset(); setInput(''); setOpenError(''); inputRef.current?.focus(); }} disabled={state.busy} aria-label="New conversation" title="New conversation"><NewIcon /></button>
          <button className="assistant-icon assistant-expand" onClick={() => setWide(value => !value)} aria-pressed={wide} aria-label={wide ? 'Compact view' : 'Expand view'} title={wide ? 'Compact view' : 'Expand view'}><ExpandIcon wide={wide} /></button>
          <button className="assistant-icon" onClick={close} aria-label="Close assistant" title="Close (Esc)"><CloseIcon /></button>
        </div>
      </header>
      <div className={`assistant-shell${showHistory ? ' assistant-shell--history' : ''}`}>
      {showHistory && <AssistantHistory signedIn={signedIn} currentThreadId={state.threadId} version={`${historyVersion}:${state.savedCount}`} retentionDays={capabilities.historyRetentionDays}
        opening={opening} onOpen={thread => void openThread(thread)} onDeleted={id => session.forgetThread(id)} onClose={() => setShowHistory(false)} />}
      <div className="assistant-main">
      <div className="assistant-messages" role="log" aria-label="Conversation" aria-live="polite" aria-relevant="additions text" aria-busy={state.busy}>
        {!state.messages.length && <div className="assistant-welcome">
          <span className="assistant-avatar assistant-avatar--hero" aria-hidden="true"><SparkIcon size={26} /></span>
          <h3>How can I help?</h3><p>Ask about PBUrls or a link in your account. Never paste passwords, API keys or payment details.</p>
          <div className="assistant-suggestions">{starters.map(({ question, hint }) => <button key={question} disabled={state.busy} onClick={() => ask(question)} aria-label={question}><strong>{question}</strong><span aria-hidden="true">{hint}</span></button>)}</div>
          {!capabilities.knowledge && <small>Product knowledge answers are not enabled yet.</small>}
          {!capabilities.tools && <small>Account operations are not enabled yet.</small>}
        </div>}
        {state.messages.map(item => <Answer key={item.id} item={item} navigate={navigate} feedback={capabilities.feedback === true && signedIn} />)}
        {state.busy && <div className="assistant-row"><Avatar />{state.draft
          ? <article className="assistant-message assistant-message--assistant assistant-message--streaming" aria-busy="true"><Markdown text={state.draft} navigate={navigate} /><span className="assistant-caret" aria-hidden="true" /></article>
          : <div className="assistant-typing" role="status" aria-label="Assistant is working"><span /><span /><span /></div>}</div>}
        {followUps.length > 0 && <div className="assistant-followups" aria-label="Suggested follow-ups">{followUps.map(question => <button key={question} className="assistant-chip" onClick={() => ask(question)}>{question}</button>)}</div>}
        <div ref={endRef} />
      </div>
      {state.pending && <div className="assistant-confirm" aria-label="Review proposed change">
        <strong>{state.pending.action === 'deactivateLink' ? 'Deactivate this link?' : 'Update this link?'}</strong>
        <p>Link: {String(state.pending.link.shortCode || state.pending.link.id)}</p>
        <p>Current destination: {state.pending.link.longUrl}</p>
        {state.pending.action === 'updateLink' && Object.entries(state.pending.patch).map(([key, value]) => <p key={key}>{key === 'longUrl' ? 'New destination' : 'New expiry'}: {value === null ? 'No expiry' : String(value)}</p>)}
        <small>{expired ? 'Preview expired. Dismiss it and ask again.' : `Expires ${new Date(state.pending.expiresAt).toLocaleTimeString()}. This change takes effect immediately after confirmation.`}</small>
        <div><button disabled={state.busy || expired || remaining > 0} onClick={() => void session.confirm()}>Confirm change</button><button className="assistant-secondary" disabled={state.busy} onClick={() => session.dismiss()}>Dismiss</button></div>
      </div>}
      {(state.error || openError) && <p className="assistant-error" role="alert">{state.error || openError}</p>}
      {state.notice && <p className="assistant-notice" role="status">{state.notice}</p>}
      {remaining > 0 && <p className="assistant-notice" role="status">Please wait {remaining} seconds before another request.</p>}
      {state.retry && <div className="assistant-retry"><button disabled={state.busy || remaining > 0} onClick={() => void session.retry()}>Retry same request</button><small>Uses the same operation key to avoid repeating a completed change.</small></div>}
      <form onSubmit={submit} className="assistant-composer">
        <label htmlFor="assistant-question" className="assistant-sr">Your PBUrls question</label>
        <div className="assistant-input">
          <textarea ref={inputRef} id="assistant-question" value={input} onChange={event => setInput(event.target.value)} maxLength={2000} rows={Math.min(6, input.split('\n').length)} disabled={Boolean(state.pending)} placeholder={state.pending ? 'Review the proposed change first' : 'Ask about PBUrls or your links…'} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(event); } }} />
          {state.busy
            ? <button type="button" className="assistant-send assistant-send--stop" onClick={() => session.cancel()} aria-label="Stop" title="Stop"><StopIcon /><span className="assistant-sr">Stop</span></button>
            : <button type="submit" className="assistant-send" disabled={!input.trim() || Boolean(state.pending) || remaining > 0} aria-label="Send" title="Send (Enter)"><SendIcon /><span className="assistant-sr">Send</span></button>}
        </div>
        <small className="assistant-hint"><span className="assistant-hint-keys">Enter to send · Shift+Enter for a new line</span>{state.threadId ? <span className="assistant-saved">Saved to history</span> : null}{input.length > 1500 ? <span className="assistant-count">{input.length}/2000</span> : null}</small>
      </form>
      </div>
      </div>
    </section>}
  </div>;
}
