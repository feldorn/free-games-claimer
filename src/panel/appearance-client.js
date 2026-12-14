// Settings → Appearance: theme picker + theme editor.
//
// Loaded by the panel as a module (/ui/appearance.js). Kept out of the
// panel's big PANEL_HTML template on purpose, so ordinary JS (regexes,
// template strings) works here without double escaping.
//
// The editor previews live by swapping the theme <link> for a <style> built
// with the same buildCss() the server uses; nothing is stored until Save.
import { COLOR_TOKENS, BASE_TOKENS } from './theme-tokens.js';
import { deriveColors, defaultAnchors, buildCss, ANCHOR_LABELS, parseHex, toHex } from './theme-derive.js';

const BASE = new URL('../', import.meta.url).pathname; // BASE_PATH + '/'
const DEFAULT_ANCHORS = defaultAnchors(COLOR_TOKENS);
const TOKEN_BY_NAME = new Map(COLOR_TOKENS.map(t => [t.name, t]));

const UI_FONTS = [
  ['', 'Default (system)'],
  ['system-ui, sans-serif', 'System UI'],
  ['\'Helvetica Neue\', Helvetica, Arial, sans-serif', 'Helvetica / Arial'],
  ['Verdana, Geneva, sans-serif', 'Verdana (wide)'],
  ['Georgia, \'Times New Roman\', serif', 'Georgia (serif)'],
  ['__custom', 'Custom…'],
];
const MONO_FONTS = [
  ['', 'Default (Menlo / Consolas)'],
  ['ui-monospace, SFMono-Regular, Menlo, monospace', 'System monospace'],
  ['\'Courier New\', Courier, monospace', 'Courier'],
  ['\'JetBrains Mono\', \'Fira Code\', \'Cascadia Code\', monospace', 'JetBrains / Fira / Cascadia (if installed)'],
  ['__custom', 'Custom…'],
];
const FAMILY_LABELS = {
  surface: 'Backgrounds',
  border: 'Borders',
  text: 'Text',
  on: 'Text on colored buttons',
  accent: 'Accent',
  danger: 'Danger',
  warn: 'Warning',
  info: 'Info',
  violet: 'Secondary badges',
  ok: 'Status text',
  'on-danger': 'Text on red buttons',
  brand: 'Title',
  overlay: 'Overlays',
};
const CSS_TEMPLATE = `/* Hand-written theme. Anything here loads after the panel's own styles.
   Override any token (see Settings → Appearance → All colors for the full
   list), or add your own rules. Example: */
:root {
  --surface-8: #101418;   /* page background */
  --text-25: #f2f2f2;     /* main text */
  --accent-13: #5aa9e6;   /* accent */
}
`;

let root = null;
let themes = [];
let active = 'default';
let draft = null; // { id, kind: 'editor'|'css', def?, css?, name }
let confirmDelete = null; // theme id awaiting a second click
let showAllColors = false;
let previewing = false;

// ---- helpers ---------------------------------------------------------------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));

async function api(method, path, body) {
  const r = await fetch(`${BASE}api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function toast(msg, kind) {
  if (typeof window.showToast === 'function') window.showToast(msg, kind);
}

function themeLink() {
  return document.getElementById('themeCss');
}

function reloadThemeLink() {
  const l = themeLink();
  if (l) l.href = `${BASE}theme.css?v=${Date.now()}`;
}

function draftCss() {
  if (!draft) return '';
  return draft.kind === 'css' ? draft.css : buildCss(draft.def, COLOR_TOKENS, BASE_TOKENS);
}

function applyPreview() {
  if (!draft) return stopPreview();
  let st = document.getElementById('themePreview');
  if (!st) {
    st = document.createElement('style');
    st.id = 'themePreview';
    document.head.appendChild(st);
  }
  st.textContent = draftCss();
  const l = themeLink();
  if (l) l.disabled = true;
  previewing = true;
}

function stopPreview() {
  const st = document.getElementById('themePreview');
  if (st) st.remove();
  const l = themeLink();
  if (l) l.disabled = false;
  previewing = false;
}

let previewQueued = false;
function schedulePreview() {
  if (previewQueued) return;
  previewQueued = true;
  requestAnimationFrame(() => {
    previewQueued = false;
    applyPreview();
  });
}

function blankDef(name) {
  return { name, anchors: {}, fonts: {}, fontScale: 1, radiusScale: 1, overrides: {}, customCss: '' };
}

// ---- rendering ---------------------------------------------------------------
function swatchHtml(t) {
  if (t.kind === 'css') return '<div class="ap-swatch ap-swatch-css">CSS</div>';
  const c = deriveColors(COLOR_TOKENS, t.anchors || {});
  return `<div class="ap-swatch" style="background:${c['--surface-8']}">` +
    `<div class="ap-sw-head" style="background:${c['--surface-16']};border-bottom-color:${c['--surface-30']}"></div>` +
    `<div class="ap-sw-card" style="background:${c['--surface-30']};border-color:${c['--border-8']}">` +
      `<span class="ap-sw-line" style="background:${c['--text-25']}"></span>` +
      `<span class="ap-sw-line short" style="background:${c['--text-11']}"></span>` +
      `<span class="ap-sw-dots"><i style="background:${c['--accent-13']}"></i><i style="background:${c['--danger-12']}"></i><i style="background:${c['--warn-12']}"></i></span>` +
    '</div></div>';
}

function cardHtml(t) {
  const isActive = t.id === active;
  const actions = [];
  if (!isActive) actions.push(`<button class="btn btn-run-single" data-act="use" data-id="${esc(t.id)}">Use</button>`);
  if (t.kind === 'builtin') {
    actions.push(`<button class="btn btn-check" data-act="customize" data-id="${esc(t.id)}">Customize</button>`);
  } else {
    actions.push(`<button class="btn btn-check" data-act="edit" data-id="${esc(t.id)}">${t.kind === 'css' ? 'Edit CSS' : 'Edit'}</button>`);
    actions.push(confirmDelete === t.id
      ? `<button class="btn btn-login" data-act="delete-confirm" data-id="${esc(t.id)}">Confirm delete</button>`
      : `<button class="btn btn-cancel" data-act="delete" data-id="${esc(t.id)}">Delete</button>`);
  }
  const sub = t.kind === 'builtin' ? t.description || 'Built-in' : t.kind === 'css' ? `data/themes/${esc(t.id)}.css` : `data/themes/${esc(t.id)}.json`;
  return `<div class="ap-card${isActive ? ' active' : ''}">` +
    swatchHtml(t) +
    `<div class="ap-card-name">${esc(t.name)}${isActive ? ' <span class="ap-badge">In use</span>' : ''}</div>` +
    `<div class="ap-card-sub">${sub}</div>` +
    `<div class="ap-card-actions">${actions.join('')}</div>` +
  '</div>';
}

function pickerHtml() {
  const bypass = document.documentElement.dataset.themeBypass === '1';
  const escapeUrl = `${location.origin}${location.pathname}?theme=default`;
  return '<div class="settings-pane-title">Appearance<span class="spacer"></span>' +
      '<button class="btn btn-check-all" data-act="new-css">New CSS theme</button>' +
      (active !== 'default' ? '<button class="btn btn-check-all" data-act="reset">Reset to default</button>' : '') +
    '</div>' +
    (bypass ? '<div class="ap-note ap-note-warn">This page was opened with <code>?theme=default</code>, so your theme is switched off for this visit. Reload without it to see your theme again.</div>' : '') +
    `<div class="ap-grid">${themes.map(cardHtml).join('')}</div>` +
    '<div class="ap-note">Pick a theme, or <b>Customize</b> one to make your own: change a few colors, fonts, text size and corner roundness, and every shade follows. ' +
      'Themes are saved in <code>data/themes/</code>; you can also drop a hand-written <code>.css</code> file there. ' +
      `If a theme ever makes the panel hard to read, open <code>${esc(escapeUrl)}</code> to load the default look, then switch back here.</div>`;
}

function fontSelectHtml(kind, value) {
  const list = kind === 'ui' ? UI_FONTS : MONO_FONTS;
  const known = list.some(([v]) => v === (value || ''));
  const sel = known ? value || '' : '__custom';
  const opts = list.map(([v, label]) => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(label)}</option>`).join('');
  return `<select data-font="${kind}">${opts}</select>` +
    (sel === '__custom' ? `<input type="text" data-font-custom="${kind}" value="${esc(value || '')}" placeholder="e.g. Inter, sans-serif">` : '');
}

function colorRow(key, label, value, isDefault, resetAct) {
  return '<div class="ap-color-row">' +
    `<label class="ap-color-label">${esc(label)}</label>` +
    `<input type="color" data-color="${esc(key)}" value="${esc(value)}">` +
    `<input type="text" class="ap-hex" data-hex="${esc(key)}" value="${esc(value)}" spellcheck="false">` +
    (isDefault ? '' : `<button class="setting-revert" data-act="${resetAct}" data-key="${esc(key)}">Reset</button>`) +
  '</div>';
}

function allColorsHtml() {
  const d = draft.def;
  const derived = deriveColors(COLOR_TOKENS, d.anchors);
  let html = '';
  let fam = null;
  for (const t of COLOR_TOKENS) {
    if (t.family !== fam) {
      if (fam) html += '</div>';
      fam = t.family;
      html += `<div class="ap-fam"><div class="ap-fam-head">${esc(FAMILY_LABELS[fam] || fam)}</div>`;
    }
    const over = d.overrides[t.name];
    const val = over || derived[t.name];
    const isHex = (/^#[0-9a-f]{6}$/i).test(val);
    html += `<div class="ap-tok${over ? ' overridden' : ''}">` +
      (isHex ? `<input type="color" data-tok="${t.name}" value="${val}">` : `<span class="ap-tok-chip" style="background:${esc(val)}"></span>`) +
      `<code>${t.name}</code><span class="ap-tok-val">${esc(val)}</span>` +
      (over ? `<button class="setting-revert" data-act="tok-reset" data-key="${t.name}">Reset</button>` : '') +
    '</div>';
  }
  return html + '</div>';
}

function editorHtml() {
  const isNew = !draft.id;
  const head = `<div class="settings-pane-title">${isNew ? 'New theme' : 'Edit theme'}<span class="spacer"></span>` +
    '<button class="btn btn-cancel" data-act="cancel">Cancel</button>' +
    (draft.id ? '<button class="btn btn-check-all" data-act="save-new">Save as new</button>' : '') +
    '<button class="btn btn-run" data-act="save">Save and use</button></div>' +
    '<div class="ap-note">The whole panel previews your changes as you go. Nothing is saved until you click <b>Save and use</b>.</div>';
  const nameRow = '<div class="setting-group"><div class="setting-group-head">Name</div>' +
    `<div class="setting-input"><input type="text" data-field="name" value="${esc(draft.name)}" maxlength="60"></div></div>`;
  if (draft.kind === 'css') {
    return head + nameRow +
      '<div class="setting-group"><div class="setting-group-head">CSS</div>' +
      `<textarea class="ap-css ap-css-full" data-field="css" spellcheck="false">${esc(draft.css)}</textarea>` +
      '<div class="setting-hint">Loads after the panel\'s own styles. Override tokens in <code>:root</code> or add rules; use <code>!important</code> to beat inline styles.</div></div>';
  }
  const d = draft.def;
  const anchors = { ...DEFAULT_ANCHORS, ...d.anchors };
  // Unset status text follows the accent.
  if (!('ok' in d.anchors)) anchors.ok = anchors.accent;
  const colors = Object.keys(ANCHOR_LABELS).map(k => colorRow(k, ANCHOR_LABELS[k], anchors[k], !(k in d.anchors) || d.anchors[k] === DEFAULT_ANCHORS[k], 'anchor-reset')).join('');
  const overrideCount = Object.keys(d.overrides).length;
  return head + nameRow +
    `<div class="setting-group"><div class="setting-group-head">Colors</div><div class="ap-colors">${colors}</div>` +
      '<div class="setting-hint">Every other shade (hover states, tinted banners, dim text) is worked out from these.</div></div>' +
    '<div class="setting-group"><div class="setting-group-head">Text</div>' +
      `<div class="ap-field"><label>Font</label><div class="setting-input">${fontSelectHtml('ui', d.fonts.ui)}</div></div>` +
      `<div class="ap-field"><label>Monospace font</label><div class="setting-input">${fontSelectHtml('mono', d.fonts.mono)}</div></div>` +
      `<div class="ap-field"><label>Text size</label><div class="setting-input"><input type="range" min="80" max="130" step="5" data-range="fontScale" value="${Math.round(d.fontScale * 100)}"><span class="input-suffix" data-range-label="fontScale">${Math.round(d.fontScale * 100)}%</span></div></div>` +
    '</div>' +
    '<div class="setting-group"><div class="setting-group-head">Shape</div>' +
      `<div class="ap-field"><label>Corner roundness</label><div class="setting-input"><input type="range" min="0" max="200" step="25" data-range="radiusScale" value="${Math.round(d.radiusScale * 100)}"><span class="input-suffix" data-range-label="radiusScale">${Math.round(d.radiusScale * 100)}%</span></div></div>` +
    '</div>' +
    '<div class="setting-group"><div class="setting-group-head">Fine-tuning</div>' +
      `<button class="btn btn-check" data-act="toggle-all">${showAllColors ? 'Hide' : 'Show'} all ${COLOR_TOKENS.length} colors${overrideCount ? ` (${overrideCount} changed)` : ''}</button>` +
      (showAllColors ? `<div class="ap-all">${allColorsHtml()}</div>` : '') +
      '<div class="ap-field ap-field-block"><label>Custom CSS</label>' +
      `<textarea class="ap-css" data-field="customCss" spellcheck="false" placeholder=".btn { text-transform: uppercase; }">${esc(d.customCss)}</textarea>` +
      '<div class="setting-hint">Added after the colors above. For changes the controls don\'t cover; use <code>!important</code> to beat inline styles.</div></div>' +
    '</div>';
}

function render() {
  if (!root || !root.isConnected) return;
  root.innerHTML = draft ? editorHtml() : pickerHtml();
}

// ---- actions -------------------------------------------------------------------
async function load() {
  const r = await api('GET', '/themes');
  themes = r.themes || [];
  active = r.active || 'default';
}

async function useTheme(id) {
  await api('POST', '/themes/active', { id });
  active = id;
  reloadThemeLink();
}

async function startEdit(id, mode) {
  const t = await api('GET', `/themes/get?id=${encodeURIComponent(id)}`);
  if (t.kind === 'css') {
    draft = { id, kind: 'css', name: t.name, css: t.css };
  } else {
    const def = { ...blankDef(t.def.name), ...t.def };
    if (mode === 'customize') {
      def.name = t.id === 'default' ? 'My theme' : `${t.def.name} (custom)`;
      draft = { id: null, kind: 'editor', name: def.name, def };
    } else {
      draft = { id, kind: 'editor', name: def.name, def };
    }
  }
  showAllColors = false;
  applyPreview();
  render();
}

async function saveDraft(asNew) {
  if (!draft) return;
  const name = (draft.name || '').trim() || 'My theme';
  const body = draft.kind === 'css'
    ? { id: asNew ? undefined : draft.id, name, css: draft.css }
    : { id: asNew ? undefined : draft.id, def: { ...draft.def, name } };
  const r = await api('POST', '/themes/save', body);
  await useTheme(r.id);
  draft = null;
  stopPreview();
  await load();
  render();
  toast(`Theme "${name}" saved and in use`, 'success');
}

async function onClick(e) {
  const b = e.target.closest('[data-act]');
  if (!b || !root.contains(b)) return;
  const act = b.dataset.act;
  const id = b.dataset.id;
  try {
    if (act !== 'delete') confirmDelete = null;
    if (act === 'use') {
      await useTheme(id); render();
    } else if (act === 'reset') {
      await useTheme('default'); render();
    } else if (act === 'customize') await startEdit(id, 'customize');
    else if (act === 'edit') await startEdit(id, 'edit');
    else if (act === 'new-css') {
      draft = { id: null, kind: 'css', name: 'My CSS theme', css: CSS_TEMPLATE }; applyPreview(); render();
    } else if (act === 'delete') {
      confirmDelete = id; render();
    } else if (act === 'delete-confirm') {
      await api('POST', '/themes/delete', { id }); await load(); reloadThemeLink(); render();
    } else if (act === 'cancel') {
      draft = null; stopPreview(); render();
    } else if (act === 'save') await saveDraft(false);
    else if (act === 'save-new') await saveDraft(true);
    else if (act === 'toggle-all') {
      showAllColors = !showAllColors; render();
    } else if (act === 'anchor-reset') {
      delete draft.def.anchors[b.dataset.key]; applyPreview(); render();
    } else if (act === 'tok-reset') {
      delete draft.def.overrides[b.dataset.key]; applyPreview(); render();
    }
  } catch (err) {
    toast(`Appearance: ${err.message}`, 'error');
  }
}

function setAnchor(key, hex) {
  const rgb = parseHex(hex);
  if (!rgb) return false;
  const v = toHex(rgb);
  const base = key === 'ok' ? draft.def.anchors.accent || DEFAULT_ANCHORS.accent : DEFAULT_ANCHORS[key];
  if (v === base) delete draft.def.anchors[key];
  else draft.def.anchors[key] = v;
  return true;
}

// Show/hide one anchor row's Reset button without re-rendering.
// Status text with no color of its own shows (and follows) the accent.
function syncOkRow() {
  if ('ok' in draft.def.anchors) return;
  const v = draft.def.anchors.accent || DEFAULT_ANCHORS.accent;
  const sw = root.querySelector('[data-color="ok"]');
  const hex = root.querySelector('[data-hex="ok"]');
  if (sw) sw.value = v;
  if (hex) hex.value = v;
}

function refreshAnchorRow(key) {
  const input = root.querySelector(`[data-color="${key}"]`);
  const row = input && input.closest('.ap-color-row');
  if (!row) return;
  const btn = row.querySelector('[data-act="anchor-reset"]');
  const changed = key in draft.def.anchors;
  if (changed && !btn) row.insertAdjacentHTML('beforeend', `<button class="setting-revert" data-act="anchor-reset" data-key="${esc(key)}">Reset</button>`);
  else if (!changed && btn) btn.remove();
}

// Update the all-colors list values in place after an anchor changed.
function refreshAllColors() {
  if (!showAllColors) return;
  const derived = deriveColors(COLOR_TOKENS, draft.def.anchors);
  for (const row of root.querySelectorAll('.ap-tok')) {
    const name = row.querySelector('code')?.textContent;
    if (!name || draft.def.overrides[name]) continue;
    const val = derived[name];
    const input = row.querySelector('input[type="color"]');
    if (input && (/^#[0-9a-f]{6}$/i).test(val)) input.value = val;
    const chip = row.querySelector('.ap-tok-chip');
    if (chip) chip.style.background = val;
    const label = row.querySelector('.ap-tok-val');
    if (label) label.textContent = val;
  }
}

// Mark one all-colors row overridden (or not) without re-rendering.
function refreshTokRow(name) {
  const input = root.querySelector(`[data-tok="${name}"]`);
  const row = input && input.closest('.ap-tok');
  if (!row) return;
  const over = Boolean(draft.def.overrides[name]);
  row.classList.toggle('overridden', over);
  const btn = row.querySelector('[data-act="tok-reset"]');
  if (over && !btn) row.insertAdjacentHTML('beforeend', `<button class="setting-revert" data-act="tok-reset" data-key="${esc(name)}">Reset</button>`);
  else if (!over && btn) btn.remove();
}

function onInput(e) {
  if (!draft) return;
  const el = e.target;
  if (el.dataset.field === 'name') {
    draft.name = el.value; return;
  }
  if (el.dataset.field === 'css') {
    draft.css = el.value; schedulePreview(); return;
  }
  if (el.dataset.field === 'customCss') {
    draft.def.customCss = el.value; schedulePreview(); return;
  }
  if (el.dataset.color) {
    setAnchor(el.dataset.color, el.value);
    const hex = root.querySelector(`[data-hex="${el.dataset.color}"]`);
    if (hex) hex.value = el.value;
    refreshAnchorRow(el.dataset.color);
    syncOkRow();
    refreshAllColors();
    schedulePreview();
    return;
  }
  if (el.dataset.hex) {
    if (setAnchor(el.dataset.hex, el.value)) {
      const sw = root.querySelector(`[data-color="${el.dataset.hex}"]`);
      if (sw) sw.value = toHex(parseHex(el.value));
      refreshAnchorRow(el.dataset.hex);
      syncOkRow();
      refreshAllColors();
      schedulePreview();
    }
    return;
  }
  if (el.dataset.tok) {
    const def = TOKEN_BY_NAME.get(el.dataset.tok);
    const derived = deriveColors(COLOR_TOKENS, draft.def.anchors)[el.dataset.tok];
    if (el.value === derived) delete draft.def.overrides[el.dataset.tok];
    else if (def) draft.def.overrides[el.dataset.tok] = el.value;
    const val = el.parentElement.querySelector('.ap-tok-val');
    if (val) val.textContent = el.value;
    refreshTokRow(el.dataset.tok);
    schedulePreview();
    return;
  }
  if (el.dataset.range) {
    draft.def[el.dataset.range] = Number(el.value) / 100;
    const lab = root.querySelector(`[data-range-label="${el.dataset.range}"]`);
    if (lab) lab.textContent = `${el.value}%`;
    schedulePreview();
    return;
  }
  if (el.dataset.fontCustom) {
    draft.def.fonts[el.dataset.fontCustom] = el.value.trim();
    if (!draft.def.fonts[el.dataset.fontCustom]) delete draft.def.fonts[el.dataset.fontCustom];
    schedulePreview();
  }
}

function onChange(e) {
  if (!draft) return;
  const el = e.target;
  if (el.dataset.font) {
    const kind = el.dataset.font;
    if (el.value === '__custom') draft.def.fonts[kind] = draft.def.fonts[kind] || '';
    else if (el.value) draft.def.fonts[kind] = el.value;
    else delete draft.def.fonts[kind];
    schedulePreview();
    render();
    return;
  }
  // Color edits never re-render the whole editor here: `change` fires on
  // blur, i.e. on mousedown of whatever is clicked next, and replacing that
  // element mid-click swallows the click. onInput patches the affected rows
  // in place instead.
}

// Leaving Appearance (another Settings section or tab) drops the preview but
// keeps the draft; coming back re-applies it.
function watchLeave() {
  const view = document.getElementById('settingsView');
  if (!view || view.dataset.apWatch) return;
  view.dataset.apWatch = '1';
  const check = () => {
    const visible = root && root.isConnected && document.body.dataset.tab === 'settings';
    if (!visible && previewing) stopPreview();
  };
  new MutationObserver(check).observe(view, { childList: true });
  new MutationObserver(check).observe(document.body, { attributes: true, attributeFilter: ['data-tab'] });
}

async function mount(el) {
  root = el;
  if (!root.dataset.apBound) {
    root.dataset.apBound = '1';
    root.addEventListener('click', onClick);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);
  }
  watchLeave();
  try {
    await load();
  } catch (err) {
    root.innerHTML = `<div class="settings-pane-title">Appearance</div><div class="ap-note ap-note-warn">Couldn't load themes: ${esc(err.message)}</div>`;
    return;
  }
  if (draft) applyPreview();
  render();
}

window.fgcAppearance = { mount };
// The section may already be open if this module loaded after it rendered.
const pending = document.getElementById('appearanceRoot');
if (pending) mount(pending);
