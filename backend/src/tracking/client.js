/* PBUrls destination engagement. Install only on sites you control. */
(() => {
  if (window.PBUrlsTracking) return;
  const script = document.currentScript;
  const endpoint = new URL('./events', script.src).href;
  const key = 'pburls-engagement-v1';
  const incoming = new URL(location.href);
  let token = incoming.searchParams.get('_pbv');
  incoming.searchParams.delete('_pbv');
  if (token) history.replaceState(history.state, '', incoming);
  let running = false, stopped = false, timer, observer, mutations, sectionRefresh;
  let viewId, page, sequence, activeMs, scrollDepth, sections, goals, lastTick, lastActivity;
  let visible, focused, pinged = false;
  let visibleSections, sectionTimes;
  // Friction signals. Collected from script load so errors raised while the
  // first page renders are kept, but only sent after start() (consent).
  let issues = new Map(), firstViewId, lcp = 0, leaving = false, clicks = [];
  const watching = new WeakSet();
  const uuid = () => crypto.randomUUID();
  function scrub(value) {
    return String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/[^\s@'"`]+@[^\s@'"`]+\.[a-z]{2,}/gi, '[email]')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi, '[url]').replace(/[A-Za-z0-9_-]{24,}/g, '[id]').replace(/\d{4,}/g, '[n]')
      .replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  function addIssue(type, target) {
    if (stopped) return;
    const label = scrub(target), key = type + '\u0000' + label, current = issues.get(key);
    if (!label || (!current && issues.size >= 12)) return;
    issues.set(key, { type, target: label, count: Math.min(1000, (current?.count || 0) + 1) });
  }
  function resource(value) {
    try { const url = new URL(value, location.href); return url.origin === location.origin ? url.pathname : url.host + url.pathname; } catch { return 'unknown'; }
  }
  // Name an element without reading its text (text may contain personal data).
  function describe(element) {
    const named = element.closest?.('[data-pb-label]')?.getAttribute('data-pb-label');
    if (named) return named;
    const target = element.closest?.('a,button,[role="button"],input,select,textarea,label,summary') || element;
    let label = (target.tagName || 'element').toLowerCase();
    if (target.id) label += '#' + target.id;
    else if (typeof target.className === 'string' && target.className.trim()) label += '.' + target.className.trim().split(/\s+/)[0];
    const section = target.closest?.('[data-pb-section]')?.getAttribute('data-pb-section');
    return (section ? section + ' > ' : '') + label;
  }
  addEventListener('error', event => {
    const element = event.target;
    if (element && element !== window && element.tagName) addIssue('broken_resource', element.tagName.toLowerCase() + ' ' + resource(element.currentSrc || element.src || element.href));
    else addIssue('js_error', event.message || 'Script error');
  }, true);
  addEventListener('unhandledrejection', event => addIssue('js_error', 'Unhandled rejection: ' + (event.reason?.message || event.reason || 'unknown')));
  try { new PerformanceObserver(list => { for (const entry of list.getEntries()) lcp = entry.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch { /* LCP unsupported. */ }
  function loadMs() {
    if (viewId !== firstViewId) return null; // SPA navigations have no page load.
    const nav = performance.getEntriesByType?.('navigation')?.[0];
    const value = lcp || (nav?.loadEventEnd > 0 ? nav.loadEventEnd : 0);
    return value > 0 ? Math.min(120000, Math.round(value)) : null;
  }
  function click(event) {
    if (!running || stopped || !(event.target instanceof Element)) return;
    const now = performance.now();
    clicks = clicks.filter(item => now - item.time < 1000 && Math.hypot(item.x - event.clientX, item.y - event.clientY) < 40);
    clicks.push({ time: now, x: event.clientX, y: event.clientY });
    if (clicks.length === 3) addIssue('rage_click', describe(event.target));
    // Dead click: a button/link that changes nothing (no DOM change, no navigation) within 1s.
    const actionable = event.target.closest('button,[role="button"],a[href]');
    if (!actionable || actionable.disabled || watching.has(actionable) || actionable.matches('a[target="_blank"],a[download]') || !window.MutationObserver) return;
    watching.add(actionable);
    const before = location.href, focusBefore = document.activeElement;
    let changed = false;
    const watcher = new MutationObserver(() => { changed = true; });
    watcher.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    setTimeout(() => {
      watcher.disconnect(); watching.delete(actionable);
      if (!changed && !leaving && running && location.href === before && document.activeElement === focusBefore) addIssue('dead_click', describe(actionable));
    }, 1000);
  }
  function readClaim(value) {
    try { const part = value.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(atob(part)); } catch { return null; }
  }
  function valid(value) {
    const claim = readClaim(value);
    return claim?.scope === 'destination-engagement' && [].concat(claim.aud).includes(location.origin) && claim.exp * 1000 > Date.now();
  }
  function tick() {
    const now = performance.now();
    // Visible, focused and activity within the last 30 seconds. Cap timer gaps.
    if (visible && focused) {
      const delta = Math.max(0, Math.min(now - lastTick, 5000, lastActivity + 30000 - lastTick));
      activeMs += delta;
      for (const label of visibleSections) {
        if (delta > 0 && (sections.has(label) || sections.size < 20)) { sections.add(label); sectionTimes.set(label, (sectionTimes.get(label) || 0) + delta); }
      }
    }
    lastTick = now;
    visible = !document.hidden; focused = document.hasFocus();
  }
  function flush() {
    if (!running || stopped || !valid(token)) return;
    tick();
    const payload = JSON.stringify({ token, viewId, page, sequence: ++sequence, activeMs: Math.min(1800000, Math.round(activeMs)), scrollDepth, sections: [...sections], sectionTimes: Object.fromEntries([...sectionTimes].map(([key,value]) => [key,Math.min(1800000,Math.round(value))])), goals: [...goals], loadMs: loadMs(), issues: [...issues.values()] });
    const blob = new Blob([payload], { type: 'text/plain;charset=UTF-8' });
    if (!navigator.sendBeacon?.(endpoint, blob)) void fetch(endpoint, { method: 'POST', body: payload, headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, credentials: 'omit', keepalive: true }).catch(() => {});
  }
  function activity() { if (!running || stopped) return; tick(); lastActivity = performance.now(); }
  function scroll() {
    activity();
    const height = Math.max(document.documentElement.scrollHeight - innerHeight, 0);
    scrollDepth = Math.max(scrollDepth, height ? Math.min(100, Math.round(scrollY / height * 100)) : 100);
  }
  function observeSections() {
    observer?.disconnect();
    visibleSections.clear();
    if (!window.IntersectionObserver) return;
    observer = new IntersectionObserver(entries => {
      tick();
      for (const entry of entries) {
        const label = entry.target.getAttribute('data-pb-section');
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(label || '')) continue;
        if (entry.isIntersecting && entry.intersectionRatio >= 0.25 && visibleSections.size < 20) visibleSections.add(label);
        else visibleSections.delete(label);
      }
    }, { threshold: [0.25] });
    document.querySelectorAll('[data-pb-section]').forEach(element => observer.observe(element));
  }
  function beginPage() {
    if (viewId) issues = new Map(); // The first view keeps issues raised before consent.
    viewId = uuid(); firstViewId ||= viewId; clicks = []; page = location.pathname.slice(0, 256); sequence = 0; activeMs = 0; scrollDepth = 0; sections = new Set(); goals = new Set(); visibleSections = new Set(); sectionTimes = new Map(); lastTick = lastActivity = performance.now(); visible = !document.hidden; focused = document.hasFocus();
    observeSections(); scroll(); flush();
  }
  function navigate() {
    if (!running || stopped || location.pathname === page) return;
    flush(); beginPage();
  }
  function start() {
    if (running || stopped || navigator.globalPrivacyControl || navigator.doNotTrack === '1') return false;
    // Install check: sent only after consent, and never when the visitor opted out.
    if (script.dataset.site && !pinged) {
      pinged = true;
      const ping = JSON.stringify({ site: script.dataset.site }), url = new URL('./ping', script.src).href;
      if (!navigator.sendBeacon?.(url, new Blob([ping], { type: 'text/plain;charset=UTF-8' }))) void fetch(url, { method: 'POST', body: ping, headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, credentials: 'omit', keepalive: true }).catch(() => {});
    }
    try { token ||= sessionStorage.getItem(key); } catch { /* Storage can be unavailable. */ }
    if (!valid(token)) return false;
    try { sessionStorage.setItem(key, token); } catch { /* Current page can still be measured. */ }
    running = true; beginPage();
    mutations = new MutationObserver(() => { clearTimeout(sectionRefresh); sectionRefresh = setTimeout(observeSections, 250); });
    if (document.body) mutations.observe(document.body, { childList: true, subtree: true });
    let sinceFlush = 0;
    timer = setInterval(() => { if (!valid(token)) { window.PBUrlsTracking.stop(); return; } tick(); sinceFlush += 1; if (sinceFlush >= 15 && sequence < 10000) { sinceFlush = 0; flush(); } }, 1000);
    for (const name of ['pointerdown', 'keydown', 'touchstart']) addEventListener(name, activity, { passive: true });
    addEventListener('scroll', scroll, { passive: true });
    document.addEventListener('visibilitychange', () => { tick(); flush(); if (!document.hidden) { lastTick = performance.now(); observeSections(); } });
    addEventListener('blur', flush);
    addEventListener('focus', activity);
    addEventListener('pagehide', () => { leaving = true; flush(); });
    addEventListener('beforeunload', () => { leaving = true; });
    document.addEventListener('click', click, true);
    addEventListener('pageshow', event => { if (event.persisted) { leaving = false; lastTick = lastActivity = performance.now(); observeSections(); } });
    for (const name of ['pushState', 'replaceState']) {
      const original = history[name];
      history[name] = function (...args) { const result = original.apply(this, args); navigate(); return result; };
    }
    addEventListener('popstate', navigate);
    return true;
  }
  window.PBUrlsTracking = {
    start,
    goal(label) { if (running && !stopped && /^[a-zA-Z0-9_-]{1,64}$/.test(label || '') && goals.size < 10) { goals.add(label); flush(); } },
    stop() { stopped = true; running = false; clearInterval(timer); clearTimeout(sectionRefresh); observer?.disconnect(); mutations?.disconnect(); try { sessionStorage.removeItem(key); } catch { /* No persistent tracking state. */ } },
  };
  if (script.dataset.consent === 'granted') start();
})();
