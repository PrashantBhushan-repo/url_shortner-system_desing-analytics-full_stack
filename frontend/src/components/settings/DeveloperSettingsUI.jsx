import { useState } from 'react';
import { Check, Copy, Eye, EyeOff, Loader2 } from 'lucide-react';
import './developer-settings.css';

export function DeveloperHero({ number, eyebrow, title, children, meta }) {
  return <header className="dev-hero"><div className="dev-hero-top"><span className="dev-eyebrow">{number} / {eyebrow}</span>{meta && <span className="dev-badge">{meta}</span>}</div><h3>{title}</h3><p>{children}</p></header>;
}

export function DeveloperNotice({ error, children, onRetry }) {
  if (!children) return null;
  return <div className={`dev-notice${error ? ' is-error' : ''}`} role={error ? 'alert' : 'status'}><span>{children}</span>{onRetry && <button type="button" className="dev-button" onClick={onRetry}>Try again</button>}</div>;
}

export function DeveloperEmpty({ loading, title, children }) {
  return <div className="dev-empty" role={loading ? 'status' : undefined}>{loading && <Loader2 size={20} className="dev-spin" />}<strong>{title}</strong>{children && <p>{children}</p>}</div>;
}

export function DeveloperCode({ title, value, onCopy, copied, copyLabel = 'Copy configuration' }) {
  return <div className="dev-code"><div className="dev-code-bar"><span>{title}</span><button type="button" aria-label={copyLabel} onClick={onCopy}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy'}</button></div><pre tabIndex={0} aria-label={title}><code>{value}</code></pre></div>;
}

export function DeveloperSecret({ value, label, onCopy, copied, initiallyVisible = false }) {
  const [visible, setVisible] = useState(initiallyVisible);
  return <div className="dev-secret"><code aria-label={visible ? label : `${label} hidden`}>{visible ? value : '••••••••••••••••••••••••••••'}</code><div><button type="button" className="dev-icon-button" aria-label={`${visible ? 'Hide' : 'Show'} ${label}`} aria-pressed={visible} onClick={() => setVisible(current => !current)}>{visible ? <EyeOff size={16} /> : <Eye size={16} />}</button><button type="button" className="dev-icon-button" aria-label={`Copy ${label}`} onClick={onCopy}>{copied ? <Check size={16} /> : <Copy size={16} />}</button></div></div>;
}

