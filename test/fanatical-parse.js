// Fanatical /api/all-promotions parsing (v0.3 watcher).
// Run with: node test/fanatical-parse.js
import assert from 'node:assert/strict';
import { parseFanaticalPromotions } from '../src/fanatical-parse.js';

let passed = 0;
const t = (title, fn) => { fn(); console.log(`✓ [PASS] ${title}`); passed++; };

const drm = over => ({ steam: false, voucher: false, drm_free: false, ...over });

// Shape captured live 2026-12-14 (trimmed): spend-tier bonuses plus one
// no-spend tier that is a coupon (type book, voucher drm).
const live = {
  saleRecords: [],
  freeProducts: [
    { min_spend: { USD: 1500 }, products: [{ name: 'WINTER SALE - POSTCARD', slug: 'winter-sale-postcard', type: 'game', drm: drm({ steam: true }) }] },
    { min_spend: { USD: 0 }, products: [{ name: 'Dark Horse 40th Anniversary - 10% off coupon', slug: 'dark-horse-40th-anniversary-10-off-coupon', type: 'book', drm: drm({ voucher: true }) }] },
    { min_spend: { USD: 1592 }, products: [{ name: 'Store Credit', slug: 'store-credit', type: 'audio', drm: drm() }] },
    { min_spend: { USD: 500 }, products: [{ name: 'Mystery Game Giveaway', slug: 'mystery-game-giveaway-omen', type: 'game', drm: drm({ steam: true }) }] },
  ],
};

t('live 2026-12-14 shape: spend tiers and a no-spend coupon yield no games', () => {
  const r = parseFanaticalPromotions(live);
  assert.equal(r.promos, 4);
  assert.equal(r.noSpendPromos, 1);
  assert.deepEqual(r.games, []);
});

t('no-spend game listed directly in products[]', () => {
  const r = parseFanaticalPromotions({ freeProducts: [
    ...live.freeProducts,
    { min_spend: { USD: 0, GBP: 0 }, products: [{ name: 'Free Game', slug: 'free-game', type: 'game', drm: drm({ steam: true }) }] },
  ] });
  assert.equal(r.noSpendPromos, 2);
  assert.deepEqual(r.games, [{ id: 'free-game', name: 'Free Game', url: 'https://www.fanatical.com/en/game/free-game', note: 'steam' }]);
});

t('legacy nested freegames[] still read', () => {
  const r = parseFanaticalPromotions({ freeProducts: [
    { min_spend: { USD: 0 }, products: [{ name: 'Promo', slug: 'promo', type: 'bundle', freegames: [
      { name: 'Old Free', slug: 'old-free', type: 'game', drm: ['steam'] },
      { name: 'Free Comic', slug: 'free-comic', type: 'comic' },
    ] }] },
  ] });
  assert.deepEqual(r.games.map(g => [g.id, g.note]), [['old-free', 'steam']]);
});

t('voucher-type game, missing min_spend and duplicates skipped', () => {
  const r = parseFanaticalPromotions({ freeProducts: [
    { min_spend: { USD: 0 }, products: [
      { name: 'Coupon', slug: 'coupon', type: 'game', drm: drm({ voucher: true }) },
      { name: 'Dup', slug: 'dup', type: 'game', drm: drm({ steam: true }) },
      { name: 'Dup', slug: 'dup', type: 'game', drm: drm({ steam: true }) },
    ] },
    { products: [{ name: 'No spend info', slug: 'x', type: 'game' }] },
  ] });
  assert.deepEqual(r.games.map(g => g.id), ['dup']);
});

t('garbage input', () => {
  assert.deepEqual(parseFanaticalPromotions(null), { promos: 0, noSpendPromos: 0, games: [] });
  assert.deepEqual(parseFanaticalPromotions({ freeProducts: 'x' }), { promos: 0, noSpendPromos: 0, games: [] });
});

console.log(`\n${passed} passed`);
