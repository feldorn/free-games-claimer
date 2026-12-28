// Epic region-lock page detection (#200).
// Run with: node test/epic-region.js
import assert from 'node:assert/strict';
import { isRegionLockPage, waitCtaOrRegionLock } from '../src/epic-region.js';

let passed = 0;
const t = (title, fn) => {
  fn(); console.log(`✓ [PASS] ${title}`); passed++;
};
const page = text => ({ hasCta: false, hasSidebar: false, text });

t('German region-lock page (h1nnak screenshot, #200)', () => {
  assert.equal(isRegionLockPage(page('Dieser Inhalt ist für deine Plattform oder in deiner Region derzeit nicht verfügbar.\nZurück zum Store')), true);
});

t('English and other locales', () => {
  assert.equal(isRegionLockPage(page('This content is currently unavailable for your platform or region.\nBack to Store')), true);
  assert.equal(isRegionLockPage(page('Ce contenu est actuellement indisponible pour votre plateforme ou dans votre région.')), true);
  assert.equal(isRegionLockPage(page('Este contenido no está disponible actualmente para tu plataforma o región.')), true);
  assert.equal(isRegionLockPage(page('Questo contenuto non è disponibile per la tua piattaforma o regione.')), true);
  assert.equal(isRegionLockPage(page('Ta zawartość jest obecnie niedostępna na twojej platformie lub w twoim regionie.')), true);
  assert.equal(isRegionLockPage(page('Этот контент недоступен для вашей платформы или в вашем регионе.')), true);
});

t('Epic\'s exact es-ES and Italian sentences', () => {
  assert.equal(isRegionLockPage(page('Este contenido no se encuentra actualmente disponible en tu plataforma o región.')), true);
  assert.equal(isRegionLockPage(page('Questo contenuto non è attualmente disponibile sulla tua piattaforma o nella tua regione.')), true);
});

t('not a region lock', () => {
  // Page still loading / blank
  assert.equal(isRegionLockPage(page('')), false);
  // A product page has a CTA or sidebar, whatever its text says
  assert.equal(isRegionLockPage({ hasCta: true, hasSidebar: false, text: 'Not available in your region' }), false);
  assert.equal(isRegionLockPage({ hasCta: false, hasSidebar: true, text: 'Not available in your region' }), false);
  // Mentions region but nothing unavailable; mentions unavailable but no region
  assert.equal(isRegionLockPage(page('Region: Europe')), false);
  assert.equal(isRegionLockPage(page('This item is currently unavailable.')), false);
  // "regional"/"register" are not the word region
  assert.equal(isRegionLockPage(page('Register now, regional pricing unavailable')), false);
  // Long page text = a real store page
  assert.equal(isRegionLockPage(page('unavailable in your region ' + 'x'.repeat(4000))), false);
});

// Browser cases: the poller against mock pages (headless Chromium).
const { chromium } = await import('patchright');
const CTA = 'button[data-testid="purchase-cta-button"], section[class*="_sidebar_"] button:not([aria-label])';
const browser = await chromium.launch({ headless: true, channel: 'chromium' });
const pg = await browser.newPage();
const at = async (title, html, want, timeout = 3000) => {
  await pg.setContent(html);
  let got;
  try {
    got = await waitCtaOrRegionLock(pg, CTA, timeout);
  } catch {
    got = 'timeout';
  }
  assert.equal(got, want, title);
  console.log(`✓ [PASS] browser: ${title}`); passed++;
};
await at('region-lock page', '<div><h2>Dieser Inhalt ist für deine Plattform oder in deiner Region derzeit nicht verfügbar.</h2><button>Zurück zum Store</button></div>', 'region');
await at('product page', '<h1>Game</h1><section class="x_sidebar_y"><button data-testid="purchase-cta-button">Get</button></section>', 'cta');
for (const get of ['Zdobądź', '入手', '받기', 'Al']) await at(`product page, "${get}"`, `<section class="x_sidebar_y"><button data-testid="purchase-cta-button">${get}</button></section>`, 'cta', 1500);
await at('German loading label', '<section class="x_sidebar_y"><button data-testid="purchase-cta-button">Wird geladen…</button></section>', 'timeout', 1000);
await at('product page in library', '<section class="x_sidebar_y"><button data-testid="purchase-cta-button" disabled>In Library</button></section>', 'cta');
await at('hydrates after 1.5s', '<div id=r></div><script>setTimeout(()=>{r.innerHTML=\'<button data-testid="purchase-cta-button">Get</button>\'},1500)</script>', 'cta');
await at('loading sidebar mentioning region stays a timeout', '<section class="x_sidebar_y"><button data-testid="purchase-cta-button">Loading</button><p>Not available in your region</p></section>', 'timeout', 1500);
await at('blank page times out', '<div></div>', 'timeout', 1500);
await browser.close();

console.log(`\n${passed} passed`);
