// Pure parser for Fanatical's /api/all-promotions/<lang> response.
//
// The response's `freeProducts` array lists promo tiers: each has a
// `min_spend` per currency and a `products` list of what you get at that
// tier. Since late 2026 the free item sits directly in `products[]` with a
// `type` ('game', 'book', 'audio', ...); earlier responses nested the games
// one level deeper in `products[].freegames[]`, which is still read as a
// fallback. Only no-purchase tiers (min_spend.USD == 0) count, and only
// games: coupons/vouchers, comics and books rotate often and aren't what
// this watcher is for.

/**
 * @param {any} json parsed /api/all-promotions response
 * @returns {{ promos: number, noSpendPromos: number, games: Array<{id: string, name: string, url: string, note: string}> }}
 */
export function parseFanaticalPromotions(json) {
  const tiers = Array.isArray(json?.freeProducts) ? json.freeProducts : [];
  const games = new Map();
  let noSpendPromos = 0;
  for (const tier of tiers) {
    const minUsd = Number(tier?.min_spend?.USD);
    if (!Number.isFinite(minUsd) || minUsd > 0) continue;
    noSpendPromos++;
    const items = [];
    for (const p of Array.isArray(tier?.products) ? tier.products : []) {
      const nested = Array.isArray(p?.freegames) ? p.freegames : [];
      if (nested.length) items.push(...nested);
      else items.push(p);
    }
    for (const r of items) {
      if (!r || typeof r !== 'object') continue;
      if (r.type !== 'game') continue;
      if (r.drm?.voucher) continue;
      const id = r.slug || r.sku || r._id || r.id;
      const name = r.name || r.title || id;
      if (!id || !name || games.has(id)) continue;
      const url = r.slug ? `https://www.fanatical.com/en/game/${r.slug}` : 'https://www.fanatical.com/en/';
      const drm = Array.isArray(r.drm)
        ? r.drm.join(',')
        : Object.entries(r.drm || {}).filter(([, v]) => v === true).map(([k]) => k).join(',') || 'unknown';
      games.set(id, { id, name, url, note: drm });
    }
  }
  return { promos: tiers.length, noSpendPromos, games: [...games.values()] };
}
