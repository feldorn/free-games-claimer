// Theme derivation: turns a handful of anchor colors into values for every
// color token, so a theme is a few choices instead of 168 hex values.
//
// Each token keeps its place relative to the default theme. In OKLCH
// (perceptual lightness / chroma / hue):
//   - lightness: the token's position between the background anchor and its
//     family's anchor is preserved, so dark tints of green stay "a little
//     green over the background" even on a light background;
//   - chroma and hue: shifted the way the family's tint source moved.
// Blue-grey families (surface, border, text, on) take their tint from the
// background anchor, so a neutral background gives neutral greys.
//
// Pure ES module, no imports: the server builds theme CSS with it and the
// browser loads it as-is for the editor's live preview.

/** Family → which anchor sets the lightness axis end, and which sets the tint. */
const FAMILY_RULES = {
  surface: { axis: 'text', tint: 'bg' },
  text: { axis: 'text', tint: 'bg' },
  on: { axis: 'text', tint: 'bg' },
  border: { axis: 'border', tint: 'bg' },
  accent: { axis: 'accent', tint: 'accent' },
  danger: { axis: 'danger', tint: 'danger' },
  warn: { axis: 'warn', tint: 'warn' },
  info: { axis: 'info', tint: 'info' },
  violet: { axis: 'violet', tint: 'violet' },
  brand: { axis: 'brand', tint: 'brand' },
};

// ---- color math ------------------------------------------------------------
const toLin = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const toGam = c => c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;

export function parseHex(hex) {
  let h = String(hex).trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  if (!(/^[0-9a-fA-F]{6}$/).test(h)) return null;
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
}

export function toHex(rgb) {
  return '#' + rgb.map(c => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, '0')).join('');
}

export function rgbToOklch([r, g, b]) {
  const [lr, lg, lb] = [toLin(r), toLin(g), toLin(b)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  const C = Math.hypot(A, B);
  let H = Math.atan2(B, A) * 180 / Math.PI;
  if (H < 0) H += 360;
  return [L, C, H];
}

function oklchToRgbRaw([L, C, H]) {
  const a = C * Math.cos(H * Math.PI / 180);
  const b = C * Math.sin(H * Math.PI / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ].map(toGam);
}

/** OKLCH → sRGB, reducing chroma until the color fits the sRGB gamut. */
export function oklchToRgb([L, C, H]) {
  const Lc = Math.min(1, Math.max(0, L));
  const inGamut = rgb => rgb.every(c => Number.isFinite(c) && c >= -0.0005 && c <= 1.0005);
  const rgb = oklchToRgbRaw([Lc, C, H]);
  if (inGamut(rgb)) return rgb;
  let lo = 0, hi = C;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut(oklchToRgbRaw([Lc, mid, H]))) lo = mid; else hi = mid;
  }
  return oklchToRgbRaw([Lc, lo, H]);
}

function parseRgba(v) {
  const m = (/^rgba\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)$/).exec(String(v).trim());
  return m ? m.slice(1).map(Number) : null;
}

// ---- derivation ---------------------------------------------------------------

/**
 * Anchors in the default theme, by token name. A theme's `anchors` object
 * uses the same keys with new hex values; missing keys keep the default.
 */
export const ANCHOR_TOKENS = {
  bg: '--surface-8',
  text: '--text-25',
  border: '--border-8',
  accent: '--accent-13',
  danger: '--danger-12',
  warn: '--warn-12',
  info: '--info-2',
  violet: '--violet-4',
  brand: '--brand',
  ok: '--ok-text',
};

export const ANCHOR_LABELS = {
  bg: 'Background',
  text: 'Text',
  border: 'Borders',
  accent: 'Accent (OK, buttons, links)',
  danger: 'Danger (errors, logged out)',
  warn: 'Warning (pending, paused)',
  info: 'Info',
  violet: 'Secondary badges',
  brand: 'Title',
  ok: 'Status text (logged in, success)',
};

/** Default anchor hex values, read from the token list. */
export function defaultAnchors(tokens) {
  const byName = new Map(tokens.map(t => [t.name, t.value]));
  return Object.fromEntries(Object.entries(ANCHOR_TOKENS).map(([k, n]) => [k, byName.get(n)]));
}

/**
 * Derive every color token for the given anchors.
 * @param {{name: string, value: string, family: string}[]} tokens default tokens
 * @param {Record<string, string>} anchors new anchor colors (partial ok)
 * @returns {Record<string, string>} token name → value
 */
// WCAG relative luminance / contrast ratio of two hex colors.
function luminance(hex) {
  const lin = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = parseHex(hex).map(lin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

export function deriveColors(tokens, anchors = {}) {
  const old = defaultAnchors(tokens);
  const neu = { ...old };
  for (const [k, v] of Object.entries(anchors || {})) if (k in old && parseHex(v)) neu[k] = toHex(parseHex(v));
  const O = Object.fromEntries(Object.entries(old).map(([k, v]) => [k, rgbToOklch(parseHex(v))]));
  const N = Object.fromEntries(Object.entries(neu).map(([k, v]) => [k, rgbToOklch(parseHex(v))]));
  const same = k => old[k].toLowerCase() === neu[k].toLowerCase();
  const out = {};
  for (const t of tokens) {
    // Status text: its own color when the theme sets one, else the accent.
    if (t.name === ANCHOR_TOKENS.ok) {
      const own = anchors && anchors.ok && parseHex(anchors.ok);
      out[t.name] = own ? toHex(own) : same('accent') ? t.value : neu.accent;
      continue;
    }
    // Label on solid danger buttons: whichever of the text and background
    // anchors reads better on the danger color.
    if (t.family === 'on-danger') {
      out[t.name] = same('danger') && same('text') && same('bg')
        ? t.value
        : contrast(neu.text, neu.danger) >= contrast(neu.bg, neu.danger) ? neu.text : neu.bg;
      continue;
    }
    const rule = FAMILY_RULES[t.family];
    // Families that don't follow anchors (overlays) keep their value.
    if (!rule) {
      out[t.name] = t.value;
      continue;
    }
    // Nothing this token depends on changed: keep the exact default value.
    if (same('bg') && same(rule.axis) && same(rule.tint)) {
      out[t.name] = t.value;
      continue;
    }
    const rgba = parseRgba(t.value);
    if (rgba) {
      // Translucent tints: same alpha, color from the tint anchor.
      const [r, g, b] = parseHex(neu[rule.tint]).map(c => Math.round(c * 255));
      out[t.name] = `rgba(${r}, ${g}, ${b}, ${rgba[3]})`;
      continue;
    }
    // An anchor token itself maps exactly to the chosen anchor color.
    const anchorKey = Object.keys(ANCHOR_TOKENS).find(k => ANCHOR_TOKENS[k] === t.name);
    if (anchorKey) {
      out[t.name] = neu[anchorKey];
      continue;
    }
    const [L, C, H] = rgbToOklch(parseHex(t.value));
    const [bgL0] = O.bg, [bgL1] = N.bg;
    const [axL0] = O[rule.axis], [axL1] = N[rule.axis];
    const span = axL0 - bgL0;
    const pos = Math.abs(span) < 1e-6 ? 0 : (L - bgL0) / span;
    const L1 = bgL1 + pos * (axL1 - bgL1);
    const [, tc0, th0] = O[rule.tint];
    const [, tc1, th1] = N[rule.tint];
    // Chroma: proportional when the tint source has real color, otherwise
    // additive so a neutral source can still be given a tint.
    const C1 = tc0 > 0.02 ? C * (tc1 / tc0) : Math.max(0, C + (tc1 - tc0));
    const H1 = tc1 < 0.005 ? H : (H + (th1 - th0) + 360) % 360;
    out[t.name] = toHex(oklchToRgb([L1, C1, H1]));
  }
  return out;
}

/** Scale a px radius by a factor (0 = square corners). */
export function scaleRadius(px, factor) {
  const n = parseFloat(px);
  return `${Math.round(n * factor * 10) / 10}px`;
}

/**
 * CSS for an (already sanitized) editor theme: the tokens that differ from
 * the default in a :root rule, then the theme's custom CSS. Shared by the
 * server (theme.css) and the editor's live preview so they can't drift.
 */
export function buildCss(def, colorTokens, baseTokens) {
  const colors = { ...deriveColors(colorTokens, def.anchors || {}), ...def.overrides || {} };
  const decl = [];
  const fonts = def.fonts || {};
  if (fonts.ui) decl.push(`  --font-ui: ${fonts.ui};`);
  if (fonts.mono) decl.push(`  --font-mono: ${fonts.mono};`);
  const fs = def.fontScale ?? 1;
  const rs = def.radiusScale ?? 1;
  if (fs !== 1) decl.push(`  --font-scale: ${fs};`);
  if (rs !== 1) {
    for (const t of baseTokens) if (t.name.startsWith('--radius-')) decl.push(`  ${t.name}: ${scaleRadius(t.value, rs)};`);
  }
  for (const t of colorTokens) if (colors[t.name] !== t.value) decl.push(`  ${t.name}: ${colors[t.name]};`);
  let css = `/* Theme: ${String(def.name || '').replace(/\*\//g, '')} */\n`;
  if (decl.length) css += `:root {\n${decl.join('\n')}\n}\n`;
  const custom = String(def.customCss || '').trim();
  if (custom) css += `\n/* Custom CSS */\n${custom}\n`;
  return css;
}
