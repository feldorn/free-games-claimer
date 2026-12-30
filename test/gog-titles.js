// Prime title vs. GOG library title matching.
// Run with: node test/gog-titles.js
import assert from 'node:assert/strict';
import { inGogLibrary, usedCodeInGogLibrary } from '../src/gog-titles.js';
import { normalizeTitle, isUserSetupErrorMessage } from '../src/util.js';

let passed = 0;
const t = (title, fn) => {
  fn(); console.log(`✓ [PASS] ${title}`); passed++;
};
const lib = (...titles) => new Set(titles.map(normalizeTitle));

t('used code: year and edition suffixes match', () => {
  assert.equal(usedCodeInGogLibrary(lib('Construction Simulator 3 - Pocket Edition'), 'Construction Simulator 3'), true);
  assert.equal(usedCodeInGogLibrary(lib('DOOM (2016)'), 'DOOM'), true);
  assert.equal(usedCodeInGogLibrary(lib('Fallout: New Vegas'), 'Fallout: New Vegas Ultimate Edition'), true);
});

t('used code: sequels and other games do not match', () => {
  assert.equal(usedCodeInGogLibrary(lib('Space Grunts 2', 'Space Grunts 2 Deluxe Edition'), 'Space Grunts'), false);
  assert.equal(usedCodeInGogLibrary(lib('DOOM + DOOM II', 'DOOM 3', 'DOOM Eternal'), 'DOOM'), false);
  assert.equal(usedCodeInGogLibrary(lib('Stray Gods: The Roleplaying Musical'), 'Stray Gods: Orpheus'), false);
  assert.equal(usedCodeInGogLibrary(lib('Anything'), ''), false);
});

t('unused code: only the exact title or GOG\'s own title', () => {
  const l = lib('Construction Simulator 3 - Pocket Edition');
  assert.equal(inGogLibrary(l, 'Construction Simulator 3'), false);
  assert.equal(inGogLibrary(l, 'Construction Simulator 3', 'Construction Simulator 3 - Pocket Edition'), true);
  assert.equal(inGogLibrary(l, 'Construction Simulator 3 Pocket Edition'), true);
});

t('logged-out AliExpress is a setup error, a page that never loads is not', () => {
  assert.equal(isUserSetupErrorMessage('AliExpress shows the logged-out coin page and no AE_EMAIL is configured. Log in once'), true);
  assert.equal(isUserSetupErrorMessage('Command failed: apprise -i html'), true);
  assert.equal(isUserSetupErrorMessage('AliExpress page never finished loading (login button / logged-in marker never appeared)'), false);
});

console.log(`${passed} passed`);
