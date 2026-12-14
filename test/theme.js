// Theme derivation + CSS building.
// Run with: node test/theme.js
import assert from 'node:assert/strict';
import { COLOR_TOKENS, themeRootCss } from '../src/panel/theme-tokens.js';
import { deriveColors, contrast, defaultAnchors, rgbToOklch, parseHex, toHex, oklchToRgb } from '../src/panel/theme-derive.js';
import { buildThemeCss, sanitizeTheme, BUILTIN_THEMES } from '../src/panel/theme-store.js';

let passed = 0;
const t = (title, fn) => {
  fn();
  console.log(`✓ [PASS] ${title}`);
  passed++;
};
const L = hex => rgbToOklch(parseHex(hex))[0];
const C = hex => rgbToOklch(parseHex(hex))[1];
const HEX_OR_RGBA = /^(#[0-9a-f]{6}|rgba\(\d+, \d+, \d+, [\d.]+\))$/;

t('token list: unique names, valid values, root css has every token', () => {
  const names = COLOR_TOKENS.map(x => x.name);
  assert.equal(new Set(names).size, names.length);
  for (const x of COLOR_TOKENS) assert.match(x.value, HEX_OR_RGBA, x.name);
  const css = themeRootCss();
  for (const n of names) assert.ok(css.includes(`${n}:`), n);
  assert.ok(!css.includes('`'));
});

t('oklch round trip is exact for every default hex', () => {
  for (const x of COLOR_TOKENS) {
    if (!x.value.startsWith('#')) continue;
    assert.equal(toHex(oklchToRgb(rgbToOklch(parseHex(x.value)))), x.value, x.name);
  }
});

t('no anchors (or the default anchors) reproduce the default theme exactly', () => {
  const def = Object.fromEntries(COLOR_TOKENS.map(x => [x.name, x.value]));
  assert.deepEqual(deriveColors(COLOR_TOKENS, {}), def);
  assert.deepEqual(deriveColors(COLOR_TOKENS, defaultAnchors(COLOR_TOKENS)), def);
  assert.equal(buildThemeCss({ name: 'x' }), '/* Theme: x */\n');
});

t('changing one hue family leaves the others untouched', () => {
  const out = deriveColors(COLOR_TOKENS, { accent: '#3b82f6' });
  for (const x of COLOR_TOKENS) {
    if (x.family === 'accent' || x.family === 'ok') continue; // status text follows the accent
    assert.equal(out[x.name], x.value, x.name);
  }
  assert.equal(out['--accent-13'], '#3b82f6');
  assert.notEqual(out['--accent-4'], '#1f3d2f');
});

t('minimal dark: anchors land exactly, surfaces go neutral, order kept', () => {
  const md = BUILTIN_THEMES.find(b => b.id === 'minimal-dark');
  const out = deriveColors(COLOR_TOKENS, md.anchors);
  assert.equal(out['--surface-8'], '#0a0a0b');
  assert.equal(out['--text-25'], '#ededef');
  assert.equal(out['--accent-13'], '#4cc38a');
  const surf = COLOR_TOKENS.filter(x => x.family === 'surface' && x.value.startsWith('#'));
  for (const x of surf) assert.ok(C(out[x.name]) < 0.02, `${x.name} ${out[x.name]} chroma`);
  // lightness order within the family is preserved
  for (let i = 1; i < surf.length; i++) {
    if (L(surf[i].value) > L(surf[i - 1].value) + 1e-9) assert.ok(L(out[surf[i].name]) >= L(out[surf[i - 1].name]) - 0.002, surf[i].name);
  }
});

t('light theme: tints and dim text move toward the light background', () => {
  const out = deriveColors(COLOR_TOKENS, { bg: '#ffffff', text: '#18181b', border: '#d4d4d8' });
  assert.equal(out['--surface-8'], '#ffffff');
  // dimmer-than-body text (e.g. --text-11 #8aa0c2) sits between bg and text: lighter than text
  assert.ok(L(out['--text-11']) > L('#18181b') + 0.2, out['--text-11']);
  assert.ok(L(out['--text-11']) < 0.95);
  // dark green tint background becomes a light tint
  assert.ok(L(out['--accent-4']) > 0.8, out['--accent-4']);
  for (const v of Object.values(out)) assert.match(v, HEX_OR_RGBA);
});

t('extreme anchors stay in gamut', () => {
  const out = deriveColors(COLOR_TOKENS, { bg: '#ff00ff', text: '#00ff00', accent: '#0000ff', danger: '#ffff00', border: '#00ffff' });
  for (const v of Object.values(out)) assert.match(v, HEX_OR_RGBA);
});

t('sanitize: rejects bad fonts, overrides, scales; caps name', () => {
  const s = sanitizeTheme({
    name: 'x'.repeat(100),
    anchors: { bg: '#123456', text: 'red', 'b g': '#000000' },
    fonts: { ui: 'Inter; } body { display:none', mono: 'Fira Code, monospace' },
    fontScale: 9,
    radiusScale: 0,
    overrides: { '--accent-13': '#abcdef', '--nope': '#000000', '--danger-12': 'url(x)' },
  });
  assert.equal(s.name.length, 60);
  assert.deepEqual(s.anchors, { bg: '#123456' });
  assert.deepEqual(s.fonts, { mono: 'Fira Code, monospace' });
  assert.equal(s.fontScale, 1);
  assert.equal(s.radiusScale, 0);
  assert.deepEqual(s.overrides, { '--accent-13': '#abcdef' });
});

t('buildThemeCss: fonts, scales, overrides, custom css', () => {
  const css = buildThemeCss({
    name: 'Mine */ evil',
    fonts: { ui: 'Inter, sans-serif' },
    fontScale: 1.1,
    radiusScale: 0,
    overrides: { '--accent-13': '#abcdef' },
    customCss: '.btn { text-transform: uppercase; }',
  });
  assert.ok(css.startsWith('/* Theme: Mine  evil */'));
  assert.ok(css.includes('--font-ui: Inter, sans-serif;'));
  assert.ok(css.includes('--font-scale: 1.1;'));
  assert.ok(css.includes('--radius-md: 0px;'));
  assert.ok(css.includes('--accent-13: #abcdef;'));
  assert.ok(css.trim().endsWith('.btn { text-transform: uppercase; }'));
});

t('built-in themes: readable text, status colors and button labels', () => {
  for (const b of BUILTIN_THEMES.filter(x => x.id !== 'default')) {
    const def = sanitizeTheme(b);
    const c = { ...deriveColors(COLOR_TOKENS, def.anchors), ...def.overrides };
    const bg = c['--surface-8'];
    const need = (fg, back, min, what) => {
      const r = contrast(c[fg], c[back] || back);
      assert.ok(r >= min, `${b.id}: ${what} ${fg} on ${back} = ${r.toFixed(2)} < ${min}`);
    };
    need('--text-25', '--surface-8', 7, 'main text');
    need('--text-12', '--surface-8', 4.5, 'dim text');
    for (const k of ['--accent-13', '--danger-12', '--warn-12']) need(k, '--surface-8', 4.5, 'status text');
    need('--on-1', '--accent-13', 4.5, 'accent button label');
    need('--on-danger', '--danger-12', 4.5, 'danger button label');
    need('--ok-text', '--surface-8', 4.5, 'status text');
    need('--accent-13', '--accent-5', 4.5, 'tinted button label');
    need('--accent-13', '--accent-4', 4.5, 'tinted button label');
    need('--accent-14', '--accent-9', 4.5, 'tinted button hover label');
    assert.ok(bg);
  }
});

t('--on-danger: default unchanged, follows the better anchor otherwise', () => {
  assert.equal(deriveColors(COLOR_TOKENS, {})['--on-danger'], '#ffffff');
  assert.equal(deriveColors(COLOR_TOKENS, { bg: '#ffffff', text: '#111111', danger: '#ff8080' })['--on-danger'], '#111111');
  assert.equal(deriveColors(COLOR_TOKENS, { bg: '#ffffff', text: '#111111', danger: '#900000' })['--on-danger'], '#ffffff');
});

t('--ok-text follows the accent unless set', () => {
  assert.equal(deriveColors(COLOR_TOKENS, {})['--ok-text'], '#4ecca3');
  assert.equal(deriveColors(COLOR_TOKENS, { accent: '#0969da' })['--ok-text'], '#0969da');
  assert.equal(deriveColors(COLOR_TOKENS, { accent: '#0969da', ok: '#1a7f37' })['--ok-text'], '#1a7f37');
});

console.log(`\n${passed} passed`);
