// Humble store card parsing (v0.3 page-read watcher).
// Run with: node test/humble-parse.js
import assert from 'node:assert/strict';
import { priceFromText, parseHumbleCards } from '../src/humble-parse.js';

let passed = 0;
const t = (title, fn) => { fn(); console.log(`✓ [PASS] ${title}`); passed++; };

t('price labels', () => {
  assert.equal(priceFromText('$8.99'), 8.99);
  assert.equal(priceFromText('$0.00'), 0);
  assert.equal(priceFromText('Free'), 0);
  assert.equal(priceFromText('FREE'), 0);
  assert.equal(priceFromText('0,00 €'), 0);
  assert.equal(priceFromText('8,99 €'), 8.99);
  assert.equal(priceFromText('$1,299.99'), 1299.99);
  assert.equal(priceFromText('-90%'), null);
  assert.equal(priceFromText('+2'), null);
  assert.equal(priceFromText('Killing Floor 2'), null);
  assert.equal(priceFromText('Free to Play Pack'), null);
  assert.equal(priceFromText(''), null);
});

// Shape captured from the live store 2026-12-11: three links per card
// (image, title, price), promo links and duplicate carousel copies.
const groups = [
  { href: '/store/killing-floor', texts: [''] },
  { href: '/store/killing-floor', texts: ['Killing Floor', '+2'] },
  { href: '/store/killing-floor', texts: ['-90%', '$2.00'] },
  { href: '/store/some-freebie', texts: [''] },
  { href: '/store/some-freebie', texts: ['Some Freebie'] },
  { href: '/store/some-freebie', texts: ['-100%', 'Free'] },
  { href: '/store/zero-priced', texts: ['Zero Priced', '$0.00'] },
  { href: '/store/no-price-yet', texts: ['Carousel Copy'] },
  { href: '/store/promo/capcom-december-sale-2026', texts: ['Capcom Sale', 'Free'] },
  { href: '/store', texts: ['Store'] },
];

t('cards grouped by slug, promo and bare /store ignored, unpriced dropped', () => {
  const cards = parseHumbleCards(groups);
  assert.deepEqual(cards.map(c => c.id), ['killing-floor', 'some-freebie', 'zero-priced']);
  assert.deepEqual(cards.map(c => c.free), [false, true, true]);
  assert.equal(cards[0].name, 'Killing Floor');
  assert.equal(cards[1].url, 'https://www.humblebundle.com/store/some-freebie');
});

t('free label wins over a paid label on another copy of the card', () => {
  const cards = parseHumbleCards([
    { href: '/store/x', texts: ['X', '$9.99'] },
    { href: '/store/x', texts: ['Free'] },
  ]);
  assert.equal(cards[0].free, true);
});

console.log(`\n${passed} passed`);
