// Epic store URL helpers (#210).
// Zero local imports, safe to unit-test without a browser.

// A store product page: /p/<slug> or /bundles/<slug>, with an optional
// locale prefix (/en-US/p/...), query string or trailing slash.
const PRODUCT_PATH_RX = /^\/(?:[a-z]{2}(?:-[A-Za-z]{2,4})?\/)?(?:p|bundles)\/[^/]+\/?$/;

// True when `url` is an Epic store product (or bundle) page. GamerPower links
// some giveaways to Epic landing pages instead, e.g. mobile games resolve to
// /mobile ("Download Epic Games for Mobile"), which has no Get button.
export function isEpicProductUrl(url) {
  try {
    return PRODUCT_PATH_RX.test(new URL(url, 'https://store.epicgames.com').pathname);
  } catch {
    return false;
  }
}
