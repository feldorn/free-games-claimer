// Remembered GamerPower store links (#226).
// Run with: node test/gamerpower-links.js
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveGamerPowerHref } from '../src/gamerpower.js';
import { getLink, saveLink, LINK_TTL_MS } from '../src/gamerpower-links.js';

const dir = mkdtempSync(join(tmpdir(), 'gp-links-'));
const OPEN = 'https://www.gamerpower.com/open/some-game';
const EPIC = 'https://store.epicgames.com/p/some-game';
// Browser context whose tabs land on `url`, counting the tabs.
const fakeContext = url => {
  const ctx = {
    tabs: 0,
    newPage: async () => {
      ctx.tabs++;
      return { goto: async () => {}, url: () => url, evaluate: async () => [], waitForTimeout: () => new Promise(r => setTimeout(r, 5)), close: async () => {} };
    },
  };
  return ctx;
};
let n = 0, passed = 0;
const test = async (title, fn) => {
  await fn(join(dir, `${n++}.json`));
  console.log(`✓ [PASS] ${title}`);
  passed++;
};

await test('second resolve opens no tab', async linksFile => {
  const ctx = fakeContext(EPIC);
  assert.equal(await resolveGamerPowerHref(ctx, OPEN, 'epic-games', { linksFile }), EPIC);
  assert.equal(await resolveGamerPowerHref(ctx, OPEN, 'epic-games', { linksFile }), EPIC);
  assert.equal(ctx.tabs, 1);
});
await test('links are kept per store', async linksFile => {
  saveLink(OPEN, 'epic-games', EPIC, { file: linksFile });
  assert.equal(getLink(OPEN, 'steam', { file: linksFile }), null);
});
await test('a failed resolve is not remembered', async linksFile => {
  const ctx = fakeContext('https://www.gamerpower.com/open/some-game');
  for (let i = 0; i < 2; i++) assert.equal(await resolveGamerPowerHref(ctx, OPEN, 'epic-games', { linksFile, timeoutMs: 20 }), null);
  assert.equal(ctx.tabs, 2);
});
await test('a link expires after a week and is dropped on the next save', async file => {
  saveLink(OPEN, 'epic-games', EPIC, { file, now: Date.now() - LINK_TTL_MS - 1 });
  assert.equal(getLink(OPEN, 'epic-games', { file }), null);
  saveLink('other', 'epic-games', EPIC, { file });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))), ['epic-games other']);
});
await test('a saved link to another site is not used', async linksFile => {
  saveLink(OPEN, 'epic-games', 'https://evil.example/p/x', { file: linksFile });
  const ctx = fakeContext(EPIC);
  assert.equal(await resolveGamerPowerHref(ctx, OPEN, 'epic-games', { linksFile }), EPIC);
  assert.equal(ctx.tabs, 1);
});
await test('broken or unwritable file falls back to resolving', async linksFile => {
  writeFileSync(linksFile, '{oops');
  assert.equal(await resolveGamerPowerHref(fakeContext(EPIC), OPEN, 'epic-games', { linksFile }), EPIC);
  assert.equal(await resolveGamerPowerHref(fakeContext(EPIC), OPEN, 'epic-games', { linksFile: join(linksFile, 'x') }), EPIC);
});
console.log(`${passed} passed`);
