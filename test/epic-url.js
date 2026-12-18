// Epic product-URL check for GamerPower-resolved links (#210).
// Run with: node test/epic-url.js
import assert from 'node:assert/strict';
import { isEpicProductUrl } from '../src/epic-url.js';

let passed = 0;
const t = (title, fn) => {
  fn(); console.log(`✓ [PASS] ${title}`); passed++;
};

t('product and bundle pages', () => {
  assert.equal(isEpicProductUrl('https://store.epicgames.com/p/courier-of-the-dead-a4dcd9'), true);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/en-US/p/bunnyhop-a179fb'), true);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/p/wondering-heart-411758?lang=en-US'), true);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/de/p/some-game/'), true);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/bundles/some-bundle'), true);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/p/the-dark-meadow-android-a2569a'), true);
});

t('landing pages are not products (#210)', () => {
  assert.equal(isEpicProductUrl('https://store.epicgames.com/mobile?lang=en-US'), false);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/en-US/mobile'), false);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/en-US/free-games'), false);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/'), false);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/p/'), false);
  assert.equal(isEpicProductUrl('https://store.epicgames.com/p/game/achievements'), false);
});

t('garbage input', () => {
  assert.equal(isEpicProductUrl(''), false);
  assert.equal(isEpicProductUrl('http://['), false);
});

console.log(`\n${passed} passed`);
