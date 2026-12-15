// Panel themes: built-ins plus user themes in data/themes/.
//
// A theme is either
//   - <id>.json, made by the Settings → Appearance editor:
//       { name, anchors, fonts: { ui, mono }, fontScale, radiusScale,
//         overrides: { tokenName: color }, customCss }
//     and turned into CSS here (derived token values + custom CSS), or
//   - <id>.css, a stylesheet someone wrote by hand, served as-is.
// The active theme's CSS is served at {BASE_PATH}/theme.css and loaded
// after the panel's built-in styles, so it can override any token or rule.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { dataDir } from '#src/paths.js';
import { COLOR_TOKENS, BASE_TOKENS } from '#src/panel/theme-tokens.js';
import { buildCss } from '#src/panel/theme-derive.js';

export const THEMES_DIR = dataDir('themes');
export const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_THEME_BYTES = 256 * 1024;
const COLOR_VALUE_RE = /^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(,\s*[\d.]+\s*)?\))$/;
// Font stacks go inside a :root declaration; refuse anything that could end it.
const FONT_VALUE_RE = /^[^;{}<>\\]{1,200}$/;

export const BUILTIN_THEMES = [
  {
    id: 'default',
    name: 'Default',
    builtin: true,
    description: 'The original navy and teal look.',
  },
  {
    id: 'minimal-dark',
    name: 'Minimal dark',
    builtin: true,
    description: 'Neutral near-black greys with color reserved for status. Palette by thedavidweng (PR #204).',
    anchors: {
      bg: '#0a0a0b',
      text: '#ededef',
      border: '#232327',
      accent: '#4cc38a',
      danger: '#e5484d',
      warn: '#e2a336',
      brand: '#ededef',
      ok: '#a1a1aa',
    },
    fonts: {
      ui: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, \'Segoe UI\', Roboto, \'Helvetica Neue\', Arial, sans-serif',
      mono: 'ui-monospace, \'SF Mono\', SFMono-Regular, Menlo, Consolas, \'Liberation Mono\', monospace',
    },
    overrides: {
      '--surface-1': '#0a0a0b',
      '--surface-2': '#0a0a0b',
      '--surface-5': '#111113',
      '--surface-25': '#17171a',
      '--surface-36': '#17171a',
      '--surface-37': '#202024',
      '--surface-39': '#17171a',
      '--surface-44': '#2f2f35',
      '--border-3': '#232327',
      '--text-1': '#56565e',
      '--text-6': '#56565e',
      '--text-12': '#797982',
      '--text-15': '#a1a1aa',
      '--text-20': '#ededef',
      '--text-21': '#a1a1aa',
      '--text-27': '#ededef',
      '--text-28': '#ededef',
      '--on-3': '#56565e',
    },
  },
  {
    id: 'daylight',
    name: 'Daylight',
    builtin: true,
    description: 'A light theme using the colors of GitHub\'s Primer design system (github.com/primer/primitives, MIT).',
    anchors: { bg: '#f6f8fa', text: '#1f2328', border: '#d0d7de', accent: '#0969da', danger: '#a40e26', warn: '#9a6700', info: '#0969da', violet: '#8250df', brand: '#1f2328', ok: '#1a7f37' },
    overrides: {
      '--accent-12': '#0550ae',
      '--accent-4': '#ddf4ff',
      '--accent-5': '#ddf4ff',
      '--accent-9': '#b6e3ff',
      '--warn-3': '#fff8c5',
      '--warn-14': '#7d4e00',
      '--warn-17': '#7d4e00',
      '--warn-18': '#7d4e00',
      '--on-2': '#ffffff',
      '--surface-46': '#ffffff',
      '--border-a6': 'rgba(31, 35, 40, 0.08)',
    },
  },
  {
    id: 'catppuccin-frappe',
    name: 'Catppuccin Frappé',
    builtin: true,
    description: 'Soft slate-blue pastels from the Catppuccin Frappé palette (github.com/catppuccin/palette, MIT).',
    anchors: { bg: '#303446', text: '#c6d0f5', border: '#51576d', accent: '#ca9ee6', danger: '#e78284', warn: '#e5c890', info: '#8caaee', violet: '#babbf1', brand: '#babbf1', ok: '#a6d189' },
    overrides: {
      '--accent-4': '#3a3850',
      '--accent-5': '#3b3a52',
      '--accent-9': '#3e3c57',
      '--surface-46': '#303446',
    },
  },
  {
    id: 'gruvbox-material',
    name: 'Gruvbox Material',
    builtin: true,
    description: 'Warm retro browns and muted earth tones from Gruvbox Material (github.com/sainnhe/gruvbox-material, MIT, based on morhetz/gruvbox).',
    anchors: { bg: '#282828', text: '#d4be98', border: '#504945', accent: '#89b482', danger: '#ea6962', warn: '#d8a657', info: '#7daea3', violet: '#d3869b', brand: '#e78a4e' },
    overrides: {
      '--text-28': '#ddc7a1',
      '--text-27': '#ddc7a1',
      '--text-15': '#bdae93',
      '--text-12': '#a89984',
      '--accent-4': '#333d2e',
      '--accent-5': '#36412f',
      '--accent-9': '#3b4835',
      '--surface-46': '#282828',
    },
  },
];

const COLOR_NAMES = new Set(COLOR_TOKENS.map(t => t.name));

/** Clean an editor theme definition; drops anything malformed. */
export function sanitizeTheme(def) {
  const out = { name: String(def?.name || 'Untitled theme').slice(0, 60) };
  const anchors = {};
  for (const [k, v] of Object.entries(def?.anchors || {})) {
    if ((/^[a-z]+$/).test(k) && (/^#[0-9a-fA-F]{6}$/).test(String(v))) anchors[k] = String(v).toLowerCase();
  }
  out.anchors = anchors;
  const fonts = {};
  for (const k of ['ui', 'mono']) {
    const v = def?.fonts?.[k];
    if (v && FONT_VALUE_RE.test(String(v))) fonts[k] = String(v).trim();
  }
  out.fonts = fonts;
  const fs = Number(def?.fontScale);
  out.fontScale = Number.isFinite(fs) && fs >= 0.7 && fs <= 1.6 ? Math.round(fs * 100) / 100 : 1;
  const rs = Number(def?.radiusScale);
  out.radiusScale = Number.isFinite(rs) && rs >= 0 && rs <= 3 ? Math.round(rs * 100) / 100 : 1;
  const overrides = {};
  for (const [k, v] of Object.entries(def?.overrides || {})) {
    if (COLOR_NAMES.has(k) && COLOR_VALUE_RE.test(String(v).trim())) overrides[k] = String(v).trim();
  }
  out.overrides = overrides;
  out.customCss = String(def?.customCss || '').slice(0, MAX_THEME_BYTES);
  return out;
}

/** CSS for an editor theme: changed tokens in :root, then the custom CSS. */
export function buildThemeCss(def) {
  return buildCss(sanitizeTheme(def), COLOR_TOKENS, BASE_TOKENS);
}

function ensureDir() {
  if (!existsSync(THEMES_DIR)) mkdirSync(THEMES_DIR, { recursive: true });
}

/** All themes: built-ins first, then user themes sorted by name. */
export function listThemes() {
  const user = [];
  if (existsSync(THEMES_DIR)) {
    for (const f of readdirSync(THEMES_DIR)) {
      const m = (/^([a-z0-9][a-z0-9-]{0,39})\.(json|css)$/).exec(f);
      if (!m || BUILTIN_THEMES.some(b => b.id === m[1])) continue;
      if (m[2] === 'json') {
        try {
          const def = JSON.parse(readFileSync(path.join(THEMES_DIR, f), 'utf8'));
          user.push({ id: m[1], name: String(def.name || m[1]).slice(0, 60), kind: 'editor', anchors: def.anchors || {} });
        } catch { /* unreadable theme file: skip it */ }
      } else if (!user.some(u => u.id === m[1])) {
        let name = m[1];
        try {
          name = cssName(readFileSync(path.join(THEMES_DIR, f), 'utf8').slice(0, 400), m[1]);
        } catch { /* unreadable: keep the file name */ }
        user.push({ id: m[1], name, kind: 'css', anchors: {} });
      }
    }
  }
  user.sort((a, b) => a.name.localeCompare(b.name));
  return [
    ...BUILTIN_THEMES.map(b => ({ id: b.id, name: b.name, kind: 'builtin', description: b.description, anchors: b.anchors || {} })),
    ...user,
  ];
}

/** Full theme record (definition and/or raw CSS), or null. */
export function getTheme(id) {
  if (!THEME_ID_RE.test(String(id))) return null;
  const builtin = BUILTIN_THEMES.find(b => b.id === id);
  if (builtin) return { id, kind: 'builtin', name: builtin.name, def: sanitizeTheme(builtin) };
  const jsonPath = path.join(THEMES_DIR, `${id}.json`);
  if (existsSync(jsonPath)) {
    try {
      const def = sanitizeTheme(JSON.parse(readFileSync(jsonPath, 'utf8')));
      return { id, kind: 'editor', name: def.name, def };
    } catch {
      return null;
    }
  }
  const cssPath = path.join(THEMES_DIR, `${id}.css`);
  if (existsSync(cssPath)) {
    const text = readFileSync(cssPath, 'utf8').slice(0, MAX_THEME_BYTES);
    return { id, kind: 'css', name: cssName(text, id), css: stripCssName(text) };
  }
  return null;
}

/** CSS served for a theme id ('' for the default theme or an unknown id). */
export function themeCss(id) {
  if (!id || id === 'default') return '';
  const t = getTheme(id);
  if (!t) return '';
  return t.kind === 'css' ? t.css : buildThemeCss(t.def);
}

// A hand-written theme's display name lives in a leading comment:
// /* Theme: My theme */. Missing header → the file name is the name.
const CSS_NAME_RE = /^\s*\/\*\s*(?:Theme|Name)\s*:\s*([^*\n]{1,60}?)\s*\*\/[ \t]*\n?/i;
function cssName(text, fallback) {
  const m = CSS_NAME_RE.exec(text);
  return m ? m[1] : fallback;
}
function stripCssName(text) {
  return String(text).replace(CSS_NAME_RE, '');
}

function slugify(name) {
  const s = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  return s || 'theme';
}

/** Save an editor theme. Creates a new id unless `id` names an existing editor theme. */
export function saveTheme({ id, def }) {
  ensureDir();
  const clean = sanitizeTheme(def);
  let target = id && THEME_ID_RE.test(id) && existsSync(path.join(THEMES_DIR, `${id}.json`)) ? id : null;
  if (!target) {
    const base = slugify(clean.name);
    target = base;
    for (let n = 2; BUILTIN_THEMES.some(b => b.id === target) || existsSync(path.join(THEMES_DIR, `${target}.json`)) || existsSync(path.join(THEMES_DIR, `${target}.css`)); n++) target = `${base}-${n}`;
  }
  writeFileSync(path.join(THEMES_DIR, `${target}.json`), JSON.stringify(clean, null, 2));
  return target;
}

/** Save a hand-written CSS theme (new id from `name`, or overwrite `id`). */
export function saveCssTheme({ id, name, css }) {
  ensureDir();
  const text = String(css || '').slice(0, MAX_THEME_BYTES);
  let target = id && THEME_ID_RE.test(id) && existsSync(path.join(THEMES_DIR, `${id}.css`)) ? id : null;
  if (!target) {
    const base = slugify(name || 'custom');
    target = base;
    for (let n = 2; BUILTIN_THEMES.some(b => b.id === target) || existsSync(path.join(THEMES_DIR, `${target}.json`)) || existsSync(path.join(THEMES_DIR, `${target}.css`)); n++) target = `${base}-${n}`;
  }
  const label = String(name || target).replace(/\*\/|[\r\n]/g, ' ').trim().slice(0, 60) || target;
  writeFileSync(path.join(THEMES_DIR, `${target}.css`), `/* Theme: ${label} */\n${stripCssName(text)}`);
  return target;
}

/** Delete a user theme (built-ins can't be deleted). */
export function deleteTheme(id) {
  if (!THEME_ID_RE.test(String(id)) || BUILTIN_THEMES.some(b => b.id === id)) return false;
  let removed = false;
  for (const ext of ['json', 'css']) {
    const p = path.join(THEMES_DIR, `${id}.${ext}`);
    if (existsSync(p)) {
      unlinkSync(p);
      removed = true;
    }
  }
  return removed;
}
