// The "About <section>" box of the redesigned MS Rewards dashboard (#213).
// Run with: node test/ms-dom.js   (needs patchright's Chromium, e.g. inside the image)
import assert from 'node:assert/strict';
import { chromium } from 'patchright';
import { toggleClickPosition, closeNewUiDialog } from '../src/ms-dom.js';

// A model of the collapsed Daily set section from the pages saved in #213:
// the toggle is the whole header row; expanding it can open an "About" box
// (section[role=dialog] with a Close button) a moment later. While the box
// is open the rest of the page is inert, like on the real page, so a card
// click fails with "<body> intercepts pointer events".
const PAGE = `<!doctype html><meta charset="utf-8">
<style>
  body { margin: 0; font: 14px sans-serif; }
  #dailyset { width: 400px; margin: 20px; }
  button[slot="trigger"] { display: flex; justify-content: space-between; width: 100%; height: 48px; }
</style>
<section id="dailyset">
  <button slot="trigger" aria-expanded="false" aria-controls="panel"><h2>Daily set</h2><p>+5</p></button>
  <div class="react-aria-DisclosurePanel" id="panel" role="group" hidden="until-found">
    <a href="#card1">Card one</a><a href="#card2">Card two</a>
  </div>
</section>
<script>(() => {
  const panel = document.getElementById('panel');
  addEventListener('pointerdown', e => { document.documentElement.dataset.px = e.clientX; }, true);
  const closeAbout = () => {
    document.querySelector('[data-trigger]')?.remove();
    for (const el of document.body.children) el.removeAttribute('inert');
  };
  const openAbout = (withClose = true) => {
    if (document.querySelector('[data-trigger]')) return;
    const box = document.createElement('div');
    box.setAttribute('data-trigger', 'SubmenuTrigger');
    box.innerHTML = '<section role="dialog" tabindex="-1"><h2 slot="title">Daily set</h2><p>About this section.</p>' +
      (withClose ? '<button slot="close">Close</button>' : '') + '</section>';
    for (const el of document.body.children) el.setAttribute('inert', '');
    document.body.append(box);
    box.querySelector('[slot="close"]')?.addEventListener('click', closeAbout);
    box.addEventListener('keydown', e => { if (e.key === 'Escape') closeAbout(); });
    box.firstChild.focus();
  };
  document.querySelector('[slot="trigger"]').addEventListener('click', e => {
    e.currentTarget.setAttribute('aria-expanded', 'true');
    panel.removeAttribute('hidden');
    setTimeout(() => openAbout(), 400); // the box opens a moment after the expand
  });
  document.addEventListener('open-about', () => openAbout());
  document.addEventListener('open-about-without-close', () => openAbout(false));
})();</script>`;

const browser = await chromium.launch({ headless: true, channel: 'chromium' });
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
let passed = 0;
const test = async (title, fn) => {
  try {
    await page.setContent(PAGE);
    await fn();
    console.log(`✓ [PASS] ${title}`);
    passed++;
  } catch (e) {
    console.error(`✗ [FAIL] ${title}: ${e.message}`);
    process.exitCode = 1;
  }
};
const card = () => page.locator('#panel a').first();
const boxes = () => page.locator('section[role="dialog"]').count();
const hash = () => page.evaluate(() => location.hash);
const expand = () => page.locator('#dailyset button[slot="trigger"]').click();
const boxOpens = () => page.locator('section[role="dialog"]:visible').waitFor({ state: 'visible', timeout: 2000 });

await test('toggleClickPosition: right edge of a wide toggle, default for a small or unknown one', () => {
  assert.deepEqual(toggleClickPosition({ width: 400, height: 48 }), { x: 376, y: 24 });
  assert.equal(toggleClickPosition({ width: 120, height: 32 }), undefined);
  assert.equal(toggleClickPosition(null), undefined);
});

await test('a click at toggleClickPosition expands the section from the toggle\'s right edge', async () => {
  const toggle = page.locator('#dailyset button[slot="trigger"]');
  const box = await toggle.boundingBox();
  await toggle.click({ position: toggleClickPosition(box) });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const x = Number(await page.evaluate(() => document.documentElement.dataset.px));
  const right = box.x + box.width;
  assert.ok(x > right - 40 && x < right, `pointer at x=${x}, toggle spans ${box.x}..${right}`);
});

// The #213 failure, as modelled: the box opens and every card click is blocked.
await test('without closing it, the box blocks the card clicks', async () => {
  await expand();
  await boxOpens();
  await assert.rejects(card().click({ timeout: 1000 }), /intercepts pointer events/);
});

await test('closeNewUiDialog closes the box with its Close button and frees the clicks', async () => {
  await expand();
  await boxOpens();
  assert.equal(await closeNewUiDialog(page), true);
  assert.equal(await boxes(), 0);
  await card().click({ timeout: 2000 });
  assert.equal(await hash(), '#card1');
});

await test('closeNewUiDialog presses Escape when the box has no Close button', async () => {
  await page.locator('#dailyset button[slot="trigger"]').evaluate(el => el.remove()); // no timed box here
  await page.evaluate(() => {
    document.getElementById('panel').removeAttribute('hidden');
    document.dispatchEvent(new Event('open-about-without-close'));
  });
  assert.equal(await closeNewUiDialog(page), true);
  assert.equal(await boxes(), 0);
  await card().click({ timeout: 2000 });
  assert.equal(await hash(), '#card1');
});

await test('closeNewUiDialog waits for a box that opens a moment after the expand', async () => {
  await expand();
  assert.equal(await boxes(), 0, 'not open yet');
  assert.equal(await closeNewUiDialog(page, 2000), true);
  assert.equal(await boxes(), 0);
  await card().click({ timeout: 2000 });
  assert.equal(await hash(), '#card1');
});

await test('closeNewUiDialog does nothing when no box is open', async () => {
  const t0 = Date.now();
  assert.equal(await closeNewUiDialog(page), false);
  assert.ok(Date.now() - t0 < 500, 'should return at once');
});

await test('closeNewUiDialog leaves a hidden dialog alone', async () => {
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<section role="dialog" hidden>x</section>'));
  assert.equal(await closeNewUiDialog(page), false);
});

await test('closeNewUiDialog closes the open box when a hidden dialog comes first', async () => {
  await page.evaluate(() => document.body.insertAdjacentHTML('afterbegin', '<section role="dialog" hidden>x</section>'));
  await expand();
  await boxOpens();
  assert.equal(await closeNewUiDialog(page), true);
  assert.equal(await page.locator('section[role="dialog"]:visible').count(), 0);
  await card().click({ timeout: 2000 });
  assert.equal(await hash(), '#card1');
});

await browser.close();
console.log(`\n${passed} passed`);
