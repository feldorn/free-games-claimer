// Humble store product-card parsing (pure, no browser).
//
// Humble rebuilt its store on Next.js in late 2026: /store/search and every
// category URL now redirect to /store, and /store/api/search returns 404, so
// there is no JSON to intercept any more. Each product card renders as
// several links to the same /store/<slug> href (image, title, price). The
// runner collects the textContent of every such link (textContent, not
// innerText: off-screen carousel cards have empty innerText) and this module
// turns those groups into products.

const RX_FREE = /^free$/i;
const RX_DISCOUNT = /%|^\+\d+$/; // "-90%", "+2" (extra-editions badge)

// A price label like "$8.99", "€0,00", "8,99 €", "Free". Returns the
// numeric value, 0 for free, or null when the text isn't a price.
export function priceFromText(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (RX_FREE.test(t)) return 0;
  if (RX_DISCOUNT.test(t) || t.length > 16) return null;
  if (!/^\D{0,4}\d[\d.,\s]*\D{0,4}$/.test(t)) return null;
  const digits = t.replace(/[^\d.,]/g, '');
  if (/^[0.,]+$/.test(digits)) return 0;
  // Only "is it zero" matters for the watcher; keep a rough number for logs.
  const n = Number(digits.replace(/[.,](?=\d{3}\b)/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

// groups: [{ href: '/store/slug', texts: ['', 'Title', '$8.99'] }]
// Returns one entry per product slug that showed a price:
//   { id, name, url, price, free }
export function parseHumbleCards(groups, base = 'https://www.humblebundle.com') {
  const bySlug = new Map();
  for (const g of groups || []) {
    const m = /^\/store\/([a-z0-9][a-z0-9-]*)\/?$/i.exec(g?.href || '');
    if (!m || m[1] === 'promo') continue;
    const id = m[1].toLowerCase();
    const cur = bySlug.get(id) || { id, name: '', price: null };
    for (const raw of g.texts || []) {
      const t = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const p = priceFromText(t);
      if (p != null) {
        // Free wins over any paid label for the same slug (a card that
        // shows "Free" is the signal we're watching for).
        if (cur.price == null || p < cur.price) cur.price = p;
        continue;
      }
      if (RX_DISCOUNT.test(t)) continue;
      if (t.length > cur.name.length && t.length <= 200) cur.name = t;
    }
    bySlug.set(id, cur);
  }
  const out = [];
  for (const p of bySlug.values()) {
    if (p.price == null) continue;
    out.push({ id: p.id, name: p.name || p.id, url: `${base}/store/${p.id}`, price: p.price, free: p.price === 0 });
  }
  return out;
}
