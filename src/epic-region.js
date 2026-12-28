// Epic's region-lock product page (#200): instead of the store page, Epic
// renders a full-page message such as "This content is currently
// unavailable for your platform or region" (German: "Dieser Inhalt ist für
// deine Plattform oder in deiner Region derzeit nicht verfügbar.") with a
// single "Back to store" button, so the Get button never appears. GamerPower
// lists such games worldwide, so they show up for accounts in other regions.
//
// Pure predicate over a page snapshot, so it is unit-tested in Node
// (test/epic-region.js); the Epic runner polls the snapshot.

import { RX, LOADING_TEXTS } from './locales/epic.js';

// Epic's exact sentence per language is regionLocked in src/locales/epic/. The
// two word lists below catch rewordings of it.
// "region" in the store's locales, as a whole word.
export const REGION_WORD_RX = /(^|[^\p{L}])(region|regionie|regionu|región|région|regione|região|regio|regiyon|регион[а-я]*|regionen?|地区|地域|지역|區域|地區)($|[^\p{L}])/iu;
// "unavailable" / "not available" in the same locales.
export const UNAVAILABLE_RX = /unavailable|not available|nicht verfügbar|no (está )?disponible|non disponible|indisponible|non (è )?disponibile|indisponível|não (está )?disponível|niedostępn|недоступ|не доступ|kullanılamıyor|mevcut değil|niet beschikbaar|利用できません|사용할 수 없|不可用|無法使用|无法使用/iu;

// Long pages are real store pages; the region-lock page is one sentence and
// a button (plus, at most, the store header and footer).
export const MAX_REGION_LOCK_TEXT = 3000;

/**
 * True when the page is Epic's region-lock page: no purchase button, no
 * product sidebar, short page text mentioning both the region and that the
 * content is unavailable.
 * @param {{ hasCta: boolean, hasSidebar: boolean, text: string }} page
 */
export function isRegionLockPage({ hasCta, hasSidebar, text }) {
  if (hasCta || hasSidebar) return false;
  const t = String(text || '');
  if (!t || t.length > MAX_REGION_LOCK_TEXT) return false;
  if (RX.regionLocked.test(t)) return true;
  return REGION_WORD_RX.test(t) && UNAVAILABLE_RX.test(t);
}

// Wait for the purchase button to render, or for Epic's region-lock page.
// Polls a snapshot from Node so the detection stays a unit-tested pure
// predicate (isRegionLockPage above). Throws on timeout like waitForFunction.
export async function waitCtaOrRegionLock(page, ctaSelector, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const snap = await page.evaluate(({ sel, loading }) => {
      const btn = document.querySelector(sel);
      const label = (btn?.textContent || '').replace(/[\s.…]+/g, ' ').trim().toLowerCase();
      return {
        // Any word in any script: Polish "Zdobądź", Japanese "入手", Turkish "Al".
        ready: (/\p{L}/u).test(label) && !loading.includes(label),
        hasCta: !!btn,
        hasSidebar: !!document.querySelector('section[class*="_sidebar_"]'),
        text: (document.body?.innerText || '').slice(0, 5000),
      };
    }, { sel: ctaSelector, loading: LOADING_TEXTS }).catch(() => null); // navigation in flight: retry
    if (page.isClosed()) throw new Error('Target page, context or browser has been closed');
    if (snap?.ready) return 'cta';
    if (snap && isRegionLockPage(snap)) return 'region';
    if (Date.now() >= deadline) throw new Error(`Timeout ${timeout}ms exceeded waiting for the purchase button`);
    await page.waitForTimeout(500);
  }
}
