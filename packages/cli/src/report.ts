import { icons, themeCss } from '@vt/theme';
import type { CompareSummary } from './compare-local.ts';

const REPORT_CSS = `
.vt-sidebar .tools { padding: 12px; display: grid; gap: 10px; border-bottom: 1px solid var(--vt-border); }
.vt-filters { display: flex; gap: 4px; flex-wrap: wrap; }
.vt-filters button {
  height: 26px; padding: 0 9px; border-radius: 999px; border: 1px solid var(--vt-border); background: var(--vt-bg);
  color: var(--vt-text-2); font-size: 12.5px; font-weight: 500; cursor: pointer;
}
.vt-filters button[aria-pressed="true"] { background: var(--vt-text); border-color: var(--vt-text); color: var(--vt-bg); }
.vt-filters .n { opacity: .65; margin-left: 4px; font-variant-numeric: tabular-nums; }
.vt-list { overflow: auto; flex: 1; padding-bottom: 12px; }
.vt-storyhead { display: flex; align-items: center; gap: 12px; padding: 14px 20px 10px; border-bottom: 1px solid var(--vt-border); flex-wrap: wrap; }
.vt-storyhead .path { color: var(--vt-text-3); font-size: 12px; }
.vt-storyhead h1 { font-size: 17px; margin: 0; letter-spacing: -0.01em; }
.vt-storyhead .nav { margin-left: auto; display: flex; gap: 4px; align-items: center; }
.vt-toolbar { display: flex; align-items: center; gap: 12px; padding: 8px 20px; border-bottom: 1px solid var(--vt-border); flex-wrap: wrap; }
.vt-toolbar label { display: inline-flex; align-items: center; gap: 8px; color: var(--vt-text-2); font-size: 13px; }
.vt-toolbar .spacer { flex: 1; }
.vt-pair { display: flex; gap: 24px; align-items: flex-start; }
.vt-slider-range { display: block; margin-bottom: 10px; }
.vt-hints { display: flex; gap: 14px; padding: 8px 20px; border-top: 1px solid var(--vt-border); color: var(--vt-text-3); font-size: 12px; background: var(--vt-bg); }
.vt-hints span { display: inline-flex; gap: 5px; align-items: center; }
.vt-summary { display: flex; gap: 6px; }
`;

/** A single self-contained HTML page for reviewing a local comparison. */
export function renderReport(summary: CompareSummary): string {
  const reviewable = summary.entries.filter((e) => e.kind !== 'unchanged');
  const data = JSON.stringify({ ...summary, entries: reviewable }).replace(/</g, '\\u003c');
  const iconData = JSON.stringify(icons).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Visual changes · Visual Tests</title>
<script>try { const t = localStorage.getItem('vt-theme'); if (t) document.documentElement.dataset.theme = t; } catch {}</script>
<style>${themeCss}${REPORT_CSS}</style>
</head>
<body>
<div class="vt-app">
  <header class="vt-topbar">
    <div class="vt-brand">${icons.logo}<span>Visual Tests</span></div>
    <div class="vt-crumbs"><span class="sep">/</span><strong>Local comparison</strong></div>
    <div class="spacer"></div>
    <div class="vt-summary" id="summary"></div>
    <button class="vt-button ghost icon" id="theme" title="Switch light or dark"></button>
  </header>
  <div class="vt-body">
    <aside class="vt-sidebar">
      <div class="tools">
        <label class="vt-input">${icons.search}<input id="search" type="search" placeholder="Filter stories" autocomplete="off"></label>
        <div class="vt-filters" id="filters"></div>
      </div>
      <nav class="vt-list" id="list" aria-label="Changed stories"></nav>
    </aside>
    <main class="vt-main">
      <div class="vt-storyhead" id="head"></div>
      <div class="vt-toolbar" id="toolbar"></div>
      <div class="vt-canvas" id="stage"></div>
      <div class="vt-hints">
        <span><kbd>J</kbd><kbd>K</kbd> next / previous</span>
        <span><kbd>1</kbd><kbd>2</kbd><kbd>3</kbd> view</span>
        <span><kbd>/</kbd> filter</span>
      </div>
    </main>
  </div>
</div>
<script type="application/json" id="data">${data}</script>
<script type="application/json" id="icons">${iconData}</script>
<script>
const data = JSON.parse(document.getElementById('data').textContent);
const ICONS = JSON.parse(document.getElementById('icons').textContent);
const all = data.entries;
const state = { current: all[0]?.key ?? null, mode: 'side', zoom: 'fit', opacity: 70, slider: 50, boxes: true, filter: 'all', query: '' };
const $ = (sel) => document.querySelector(sel);
const html = (s) => { const t = document.createElement('template'); t.innerHTML = s.trim(); return t.content.firstChild; };
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(n.style, v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null) n.append(kid);
  return n;
};
const icon = (name) => html(ICONS[name]);
const LABEL = { changed: 'Changed', new: 'New', removed: 'Removed' };

/* Theme toggle */
function themeNow() {
  const set = document.documentElement.dataset.theme;
  if (set) return set;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function paintThemeButton() { $('#theme').replaceChildren(icon(themeNow() === 'dark' ? 'sun' : 'moon')); }
$('#theme').addEventListener('click', () => {
  const next = themeNow() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('vt-theme', next); } catch {}
  paintThemeButton();
});
paintThemeButton();

/* Summary */
$('#summary').append(
  el('span', { class: 'vt-badge changed' }, data.changed + ' changed'),
  el('span', { class: 'vt-badge new' }, data.new + ' new'),
  el('span', { class: 'vt-badge' }, data.removed + ' removed'),
  el('span', { class: 'vt-badge passed' }, data.unchanged + ' unchanged'),
);

function visible() {
  const q = state.query.toLowerCase();
  return all.filter((e) => (state.filter === 'all' || e.kind === state.filter)
    && (!q || (e.title + ' ' + e.name + ' ' + e.storyId + ' ' + e.viewport).toLowerCase().includes(q)));
}
function currentEntry() { return all.find((e) => e.key === state.current) ?? null; }

function renderFilters() {
  const count = (k) => all.filter((e) => k === 'all' || e.kind === k).length;
  $('#filters').replaceChildren(...['all', 'changed', 'new', 'removed'].map((k) =>
    el('button', { 'aria-pressed': String(state.filter === k), onclick: () => { state.filter = k; render(); } },
      k === 'all' ? 'All' : LABEL[k], el('span', { class: 'n' }, String(count(k))))));
}

function renderList() {
  const items = visible();
  const nav = $('#list');
  nav.replaceChildren();
  if (!items.length) { nav.append(el('div', { class: 'vt-group' }, 'No matching stories')); return; }
  let group = null;
  for (const e of items) {
    if (e.title !== group) { group = e.title; nav.append(el('div', { class: 'vt-group' }, group)); }
    const badge = e.kind === 'changed' ? el('span', { class: 'vt-badge changed' }, e.changedPercent.toFixed(1) + '%') : el('span', { class: 'vt-badge ' + e.kind }, LABEL[e.kind]);
    nav.append(el('button', { class: 'vt-item', 'aria-current': String(e.key === state.current), onclick: () => select(e.key) },
      el('img', { class: 'vt-thumb', src: e.head || e.base, alt: '', loading: 'lazy' }),
      el('span', {}, el('div', { class: 'title' }, e.name), el('div', { class: 'meta' }, e.viewport + (e.flaky ? ' · flaky' : ''))),
      badge));
  }
}

function renderHead(e) {
  const items = visible();
  const i = items.findIndex((x) => x.key === e.key);
  const badge = e.kind === 'changed'
    ? el('span', { class: 'vt-badge changed' }, e.changedPercent.toFixed(2) + '% changed')
    : el('span', { class: 'vt-badge ' + e.kind }, LABEL[e.kind]);
  $('#head').replaceChildren(...[
    el('div', {}, el('div', { class: 'path' }, e.title), el('h1', {}, e.name)),
    el('span', { class: 'vt-badge' }, e.viewport), badge,
    e.flaky ? el('span', { class: 'vt-badge flaky', title: 'Rendered differently between two captures' }, 'Flaky') : null,
    el('div', { class: 'nav' },
      el('span', { class: 'vt-muted', style: { fontSize: '12px', marginRight: '6px' } }, (i + 1) + ' of ' + items.length),
      el('button', { class: 'vt-button icon', title: 'Previous (K)', onclick: () => step(-1), disabled: i <= 0 }, icon('chevronLeft')),
      el('button', { class: 'vt-button icon', title: 'Next (J)', onclick: () => step(1), disabled: i >= items.length - 1 }, icon('chevronRight'))),
  ].filter(Boolean));
}

function renderToolbar(e) {
  const both = e.base && e.head;
  const mode = (m, label, ic, key) => el('button', { 'aria-pressed': String(state.mode === m), disabled: !both, title: label + ' (' + key + ')', onclick: () => { state.mode = m; render(); } }, icon(ic), label);
  const zoom = (z, label) => el('button', { 'aria-pressed': String(state.zoom === z), onclick: () => { state.zoom = z; render(); } }, label);
  const bar = $('#toolbar');
  bar.replaceChildren(
    el('div', { class: 'vt-seg', role: 'group', 'aria-label': 'View' }, mode('side', 'Side by side', 'sideBySide', '1'), mode('slider', 'Slider', 'slider', '2'), mode('highlight', 'Highlight', 'highlight', '3')),
    el('div', { class: 'vt-seg', role: 'group', 'aria-label': 'Zoom' }, zoom('fit', 'Fit'), zoom('100', '100%'), zoom('200', '200%')),
  );
  if (both && state.mode === 'highlight' && e.mask) {
    bar.append(
      el('div', { class: 'spacer' }),
      el('label', {}, 'Highlight', el('input', { class: 'vt-range', type: 'range', min: '0', max: '100', value: String(state.opacity),
        oninput: (ev) => { state.opacity = +ev.target.value; const m = $('#mask'); if (m) m.style.opacity = state.opacity / 100; } })),
      el('label', {}, el('input', { class: 'vt-check', type: 'checkbox', checked: state.boxes, onchange: (ev) => { state.boxes = ev.target.checked; render(); } }),
        'Outline ' + e.regions.length + (e.regions.length === 1 ? ' change' : ' changes')),
    );
  }
}

function scaleFor(e, columns) {
  if (state.zoom === '100') return 1;
  if (state.zoom === '200') return 2;
  const avail = $('#stage').clientWidth - 48 - (columns - 1) * 24;
  return Math.min(1, avail / columns / e.width);
}
const img = (src, w, h, extra = {}) => el('img', { src, width: String(Math.round(w)), height: String(Math.round(h)), alt: '', ...extra });
const frame = (e, s, ...layers) => el('div', { class: 'vt-frame' + (s > 1 ? ' pixelated' : ''), style: { width: e.width * s + 'px', height: e.height * s + 'px' } }, ...layers);
const shot = (label, ...kids) => el('div', { class: 'vt-shot' }, el('div', { class: 'label' }, label), ...kids);

function renderStage(e) {
  const stage = $('#stage');
  stage.replaceChildren();
  if (!e.base || !e.head) {
    const s = scaleFor(e, 1);
    stage.append(shot(e.kind === 'new' ? 'New story · no baseline yet' : 'Removed story · baseline only', frame(e, s, img(e.head || e.base, e.width * s, e.height * s))));
    return;
  }
  if (state.mode === 'side') {
    const s = scaleFor(e, 2);
    stage.append(el('div', { class: 'vt-pair' },
      shot('Baseline', frame(e, s, img(e.base, e.width * s, e.height * s, { class: 'vt-layer' }))),
      shot('New', frame(e, s, img(e.head, e.width * s, e.height * s, { class: 'vt-layer' })))));
    return;
  }
  const s = scaleFor(e, 1);
  const w = e.width * s, h = e.height * s;
  if (state.mode === 'slider') {
    const head = img(e.head, w, h, { class: 'vt-layer', style: { clipPath: 'inset(0 0 0 ' + state.slider + '%)' } });
    const handle = el('div', { class: 'vt-handle', style: { left: state.slider + '%' } });
    const range = el('input', { class: 'vt-range vt-slider-range', type: 'range', min: '0', max: '100', value: String(state.slider), style: { width: w + 'px' },
      'aria-label': 'Wipe between baseline and new',
      oninput: (ev) => { state.slider = +ev.target.value; head.style.clipPath = 'inset(0 0 0 ' + state.slider + '%)'; handle.style.left = state.slider + '%'; } });
    stage.append(shot(el('span', {}, 'Baseline', el('span', { class: 'vt-muted' }, '  ◂ drag ▸  '), 'New'), range, frame(e, s, img(e.base, w, h, { class: 'vt-layer' }), head, handle)));
    return;
  }
  const layers = [img(e.head, w, h, { class: 'vt-layer' })];
  if (e.mask) layers.push(img(e.mask, w, h, { class: 'vt-layer', id: 'mask', style: { opacity: String(state.opacity / 100) } }));
  if (state.boxes) {
    for (const r of e.regions) {
      layers.push(el('div', { class: 'vt-region', title: 'Changed area ' + r.width + '×' + r.height,
        style: { left: r.x * s + 'px', top: r.y * s + 'px', width: r.width * s + 'px', height: r.height * s + 'px' },
        onclick: () => { state.zoom = '200'; render(); stage.scrollTo({ left: Math.max(0, r.x * 2 - 48), top: Math.max(0, r.y * 2 - 48), behavior: 'smooth' }); } }));
    }
  }
  stage.append(shot('New · changed pixels in red', frame(e, s, ...layers)));
}

function render() {
  renderFilters();
  renderList();
  const items = visible();
  if (!items.some((x) => x.key === state.current)) state.current = items[0]?.key ?? null;
  const e = currentEntry();
  if (!e) {
    $('#head').replaceChildren(); $('#toolbar').replaceChildren();
    $('#stage').replaceChildren(el('div', { class: 'vt-empty' }, el('div', {}, el('h2', { style: { margin: '0 0 4px' } }, all.length ? 'No matching stories' : 'No visual changes'), el('div', {}, all.length ? 'Try another filter.' : data.unchanged + ' snapshots match the baseline.'))));
    return;
  }
  if (!(e.base && e.head) && state.mode !== 'side') state.mode = 'side';
  renderHead(e);
  renderToolbar(e);
  renderStage(e);
  renderList();
}

function select(key) { state.current = key; render(); document.querySelector('.vt-item[aria-current="true"]')?.scrollIntoView({ block: 'nearest' }); }
function step(d) { const items = visible(); const i = items.findIndex((x) => x.key === state.current); const next = items[i + d]; if (next) select(next.key); }

$('#search').addEventListener('input', (ev) => { state.query = ev.target.value; render(); });
document.addEventListener('keydown', (ev) => {
  if (ev.target instanceof HTMLInputElement && ev.target.type !== 'checkbox' && ev.target.type !== 'range') {
    if (ev.key === 'Escape') ev.target.blur();
    return;
  }
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.key === 'j') step(1);
  else if (ev.key === 'k') step(-1);
  else if (ev.key === '/') { ev.preventDefault(); $('#search').focus(); }
  else if (ev.key === '1') { state.mode = 'side'; render(); }
  else if (ev.key === '2') { state.mode = 'slider'; render(); }
  else if (ev.key === '3') { state.mode = 'highlight'; render(); }
});
let resizeTimer;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (state.zoom === 'fit') render(); }, 100); });
render();
</script>
</body>
</html>
`;
}
