const sections = {
  full: 'Full analytics report',
  overview: 'Traffic overview',
  audience: 'Audience breakdown',
  engagement: 'Destination engagement',
  locations: 'Location report',
};
export const analyticsImageSections = Object.entries(sections);

export async function downloadAnalyticsImage(root, { section = 'full', link, range, period, id }) {
  const source = section === 'full' ? root : root?.querySelector(`[data-report-section="${section}"]`);
  if (!source || !sections[section]) throw new Error('This report section is not available yet.');
  if (source.querySelector('[role="status"] .ws-spin, .ws-empty .ws-spin')) {
    throw new Error('This report is still loading. Wait a moment and try again.');
  }
  const stage = document.createElement('div');
  stage.className = 'workspace-page';
  stage.setAttribute('aria-hidden', 'true');
  stage.inert = true;
  const width = Math.ceil(source.getBoundingClientRect().width);
  Object.assign(stage.style, { position: 'fixed', left: '-100000px', top: '0', width: `${width + 48}px`, pointerEvents: 'none', minHeight: '0' });
  const capture = document.createElement('div');
  capture.className = 'an-depth-page an-image-capture';
  Object.assign(capture.style, { width: `${width + 48}px`, padding: '24px', boxSizing: 'border-box', background: 'var(--ws-bg)', color: 'var(--ws-ink)' });
  const heading = document.createElement('header');
  heading.className = 'an-image-heading';
  const title = document.createElement('h2');
  title.textContent = `PBUrls · ${sections[section]}`;
  const caption = document.createElement('p');
  caption.textContent = `${link || `Link ${id}`} · ${range} · ${period?.start ? new Date(period.start).toISOString().slice(0, 10) : ''} – ${period?.end ? new Date(period.end).toISOString().slice(0, 10) : ''} UTC`;
  heading.append(title, caption);
  const clone = source.cloneNode(true);
  // SVG presentation attributes retain var(...) strings when the DOM renderer
  // embeds them. Resolve inherited theme variables so dark-theme axes stay legible.
  const theme = getComputedStyle(source);
  clone.querySelectorAll('svg, svg *').forEach(node => {
    for (const name of ['fill', 'stroke', 'stop-color']) {
      const value = node.getAttribute(name);
      if (value?.includes('var(')) node.setAttribute(name, value.replace(/var\((--[\w-]+)\)/g, (_, key) => theme.getPropertyValue(key).trim()));
    }
  });
  clone.querySelectorAll('.ws-location-breadcrumb button').forEach(button => {
    const label = document.createElement('span');
    label.textContent = button.textContent;
    button.replaceWith(label);
  });
  // Report-only output: no navigation, setup snippets, transient tooltips or dialogs.
  clone.querySelectorAll('.ws-heading-actions, .an-section-nav, .an-image-menu, .an-image-feedback, .ws-search, .loc-tab-bar, button, input, select, dialog, .recharts-tooltip-wrapper, .loc-map-tooltip, .leaflet-control-zoom, .an-tracking-code, details:not(.an-metric-method)').forEach(node => node.remove());
  clone.querySelectorAll('.an-engagement-grid').forEach(grid => {
    if (grid.children.length === 1) grid.style.gridTemplateColumns = '1fr';
  });
  clone.querySelectorAll('img').forEach(image => {
    // Broken/blocked tiles aren't visible on screen either. Country outlines and
    // attribution remain; don't make a failed tile download break the report.
    const original = [...source.querySelectorAll('img')].find(item => item.src === image.src);
    if (original?.complete && !original.naturalWidth) image.remove();
  });
  // Expand horizontally scrollable tables in the snapshot without changing the UI.
  clone.querySelectorAll('.an-engagement-table, .ws-location-table-wrap, .an-table-wrap').forEach(node => {
    node.style.overflow = 'visible';
    node.querySelectorAll('table').forEach(table => { table.style.minWidth = '0'; table.style.width = '100%'; table.style.tableLayout = 'fixed'; });
  });
  const footer = document.createElement('p');
  footer.className = 'an-image-footnote';
  footer.textContent = `Snapshot saved ${new Date().toLocaleString()}. Includes the displayed filters, location view and loaded table rows. Review before sharing.`;
  capture.append(heading, clone, footer);
  stage.append(capture);
  document.body.append(stage);
  try {
    // The DOM snapshot is frozen before these asynchronous operations so live
    // refreshes or navigation cannot mix a different period into the image.
    await document.fonts?.ready;
    const { toBlob } = await import('html-to-image');
    const height = Math.ceil(capture.scrollHeight);
    const canvasWidth = width + 48;
    const pixelRatio = Math.min(2, Math.sqrt(16_000_000 / (canvasWidth * height)), 14000 / Math.max(canvasWidth, height));
    if (pixelRatio < 0.5) throw new Error('This report is too large for one image. Download the individual sections instead.');
    const blob = await toBlob(capture, { backgroundColor: getComputedStyle(capture).backgroundColor, pixelRatio, skipFonts: true, includeQueryParams: true });
    if (!blob || blob.size === 0) throw new Error('The image could not be generated. Try an individual section.');
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `pburls-${String(id).replace(/[^a-z0-9_-]/gi, '')}-${range}-${section}-${new Date().toISOString().slice(0, 10)}.png`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } finally { stage.remove(); }
}
