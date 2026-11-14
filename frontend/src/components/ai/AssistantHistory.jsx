import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { clearAssistantThreads, deleteAssistantThread, listAssistantThreads, renameAssistantThread } from '../../services/assistantClient.js';
import { DAY, expiryLabel, historyGroup, relativeTime } from '../../services/assistantHistoryFormat.js';

const ORDER = ['Today', 'Yesterday', 'Previous 7 days', 'Previous 30 days', 'Older'];

export default function AssistantHistory({ signedIn, currentThreadId, version, retentionDays, onOpen, onDeleted, onClose, opening }) {
  const [state, setState] = useState({ threads: [], nextCursor: null, loading: signedIn, error: '', retentionDays });
  const [filter, setFilter] = useState('');
  const [confirming, setConfirming] = useState(null); // thread id, or 'all'
  const [editing, setEditing] = useState(null);       // { id, title }
  const [reload, setReload] = useState(0);
  const searchRef = useRef(null);

  useEffect(() => {
    if (!signedIn) return;
    const controller = new AbortController();
    listAssistantThreads({ signal: controller.signal }).then(result => {
      setState({ threads: result.threads, nextCursor: result.nextCursor, loading: false, error: '', retentionDays: result.retentionDays ?? retentionDays });
    }).catch(error => {
      if (error.code !== 'ERR_CANCELED') setState(previous => ({ ...previous, loading: false, error: 'Conversation history could not be loaded.' }));
    });
    return () => controller.abort();
  }, [signedIn, version, reload, retentionDays]);
  useEffect(() => { searchRef.current?.focus(); }, []);

  const groups = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const visible = state.threads.filter(thread => !needle || thread.title.toLowerCase().includes(needle));
    const byGroup = new Map();
    for (const thread of visible) {
      const group = historyGroup(thread.updatedAt);
      byGroup.set(group, [...(byGroup.get(group) || []), thread]);
    }
    return ORDER.filter(name => byGroup.has(name)).map(name => [name, byGroup.get(name)]);
  }, [state.threads, filter]);

  const loadMore = async () => {
    setState(previous => ({ ...previous, loading: true }));
    try {
      const result = await listAssistantThreads({ before: state.nextCursor });
      setState(previous => ({ ...previous, threads: [...previous.threads, ...result.threads.filter(item => !previous.threads.some(existing => existing.id === item.id))], nextCursor: result.nextCursor, loading: false }));
    } catch { setState(previous => ({ ...previous, loading: false, error: 'More conversations could not be loaded.' })); }
  };
  const remove = async id => {
    setConfirming(null);
    try {
      await deleteAssistantThread(id);
      setState(previous => ({ ...previous, threads: previous.threads.filter(thread => thread.id !== id) }));
      onDeleted?.(id);
    } catch { setState(previous => ({ ...previous, error: 'That conversation could not be deleted. Try again.' })); }
  };
  const clearAll = async () => {
    setConfirming(null);
    try {
      await clearAssistantThreads();
      for (const thread of state.threads) onDeleted?.(thread.id);
      setState(previous => ({ ...previous, threads: [], nextCursor: null }));
    } catch { setState(previous => ({ ...previous, error: 'History could not be cleared. Try again.' })); }
  };
  const saveTitle = async event => {
    event.preventDefault();
    if (!editing) return; // Enter submits, then blur fires: save once.
    const { id, title } = editing;
    setEditing(null);
    if (!title.trim()) return;
    try {
      const updated = await renameAssistantThread(id, title.trim().slice(0, 120));
      if (updated) setState(previous => ({ ...previous, threads: previous.threads.map(thread => (thread.id === id ? { ...thread, title: updated.title } : thread)) }));
    } catch { setState(previous => ({ ...previous, error: 'That conversation could not be renamed.' })); }
  };

  const days = state.retentionDays ?? retentionDays;
  return <aside className="assistant-history" aria-label="Conversation history">
    <div className="assistant-history-head">
      <strong>History</strong>
      <button type="button" className="assistant-icon assistant-history-close" onClick={onClose} aria-label="Close history">×</button>
    </div>
    {!signedIn ? (
      <div className="assistant-history-empty">
        <p>Sign in to save your conversations and continue them later.</p>
        <Link className="assistant-chip" to="/auth">Sign in</Link>
      </div>
    ) : <>
      <label className="assistant-history-search">
        <span className="assistant-sr">Search conversations</span>
        <input ref={searchRef} type="search" value={filter} maxLength={100} placeholder="Search conversations…" onChange={event => setFilter(event.target.value)} />
      </label>
      {state.error && <p className="assistant-error" role="alert">{state.error} <button type="button" className="assistant-link-button" onClick={() => setReload(value => value + 1)}>Retry</button></p>}
      <div className="assistant-history-list">
        {state.loading && !state.threads.length ? <div className="assistant-history-skeleton" role="status" aria-label="Loading history"><span /><span /><span /></div>
          : !state.threads.length ? <div className="assistant-history-empty"><p>No saved conversations yet.</p><small>Your chats appear here after the first answer.</small></div>
          : !groups.length ? <div className="assistant-history-empty"><p>No conversations match “{filter}”.</p></div>
          : groups.map(([group, threads]) => <section key={group} aria-label={group}>
            <h4>{group}</h4>
            <ul>
              {threads.map(thread => {
                const current = thread.id === currentThreadId;
                const soon = Date.parse(thread.expiresAt) - Date.now() < 3 * DAY;
                return <li key={thread.id} className={`assistant-history-item${current ? ' is-current' : ''}`}>
                  {editing?.id === thread.id ? (
                    <form onSubmit={saveTitle} className="assistant-history-rename">
                      <input aria-label="Conversation title" value={editing.title} maxLength={120} autoFocus onChange={event => setEditing({ ...editing, title: event.target.value })} onBlur={saveTitle} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setEditing(null); } }} />
                    </form>
                  ) : (
                    <button type="button" className="assistant-history-open" aria-current={current ? 'true' : undefined} disabled={opening} onClick={() => onOpen(thread)}>
                      <span className="assistant-history-title">{thread.title}</span>
                      <small>{relativeTime(thread.updatedAt)} · {thread.messageCount} messages · <span className={soon ? 'assistant-history-soon' : ''}>{expiryLabel(thread.expiresAt)}</span></small>
                    </button>
                  )}
                  {confirming === thread.id ? (
                    <span className="assistant-history-confirm">
                      <button type="button" className="assistant-icon assistant-danger" onClick={() => void remove(thread.id)}>Delete</button>
                      <button type="button" className="assistant-icon" onClick={() => setConfirming(null)}>Keep</button>
                    </span>
                  ) : editing?.id !== thread.id && (
                    <span className="assistant-history-actions">
                      <button type="button" className="assistant-icon" aria-label={`Rename ${thread.title}`} title="Rename" onClick={() => setEditing({ id: thread.id, title: thread.title })}>✎</button>
                      <button type="button" className="assistant-icon" aria-label={`Delete ${thread.title}`} title="Delete" onClick={() => setConfirming(thread.id)}>🗑</button>
                    </span>
                  )}
                </li>;
              })}
            </ul>
          </section>)}
        {state.nextCursor && <button type="button" className="assistant-chip assistant-history-more" disabled={state.loading} onClick={() => void loadMore()}>{state.loading ? 'Loading…' : 'Load older conversations'}</button>}
      </div>
      <footer className="assistant-history-foot">
        {days && <small>Conversations are deleted automatically {days} day{days === 1 ? '' : 's'} after the last message.</small>}
        {state.threads.length > 0 && (confirming === 'all'
          ? <span className="assistant-history-confirm"><button type="button" className="assistant-icon assistant-danger" onClick={() => void clearAll()}>Delete all history</button><button type="button" className="assistant-icon" onClick={() => setConfirming(null)}>Cancel</button></span>
          : <button type="button" className="assistant-icon" onClick={() => setConfirming('all')}>Clear all</button>)}
      </footer>
    </>}
  </aside>;
}
