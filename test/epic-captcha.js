// Epic captcha detection and trace (#226).
// Run with: node test/epic-captcha.js   (needs patchright's Chromium, e.g. inside the image)
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'patchright';
import { captchaSignal, traceCaptcha } from '../src/epic-captcha.js';

const dir = mkdtempSync(join(tmpdir(), 'epic-captcha-'));
const browser = await chromium.launch({ headless: true, channel: 'chromium' });
const page = await browser.newPage();
await page.route(/hcaptcha\.com/, r => r.fulfill({ contentType: 'text/html', body: '<p>Pick the cats</p>' }));
await page.route(/store\.epicgames\.com/, r => r.fulfill({ contentType: 'text/html', body: '<h1>Some Game</h1>' }));

let passed = 0;
const test = async (title, fn) => {
  await page.goto('https://store.epicgames.com/en-US/p/some-game?purchaseToken=SECRET');
  try {
    await fn();
    console.log(`✓ [PASS] ${title}`);
    passed++;
  } catch (e) {
    console.error(`✗ [FAIL] ${title}: ${e.message}`);
    process.exitCode = 1;
  }
};
const addFrame = async style => {
  await page.evaluate(s => {
    const f = document.createElement('iframe');
    f.src = 'https://newassets.hcaptcha.com/captcha/v1/x/hcaptcha.html?token=SECRET#frame=challenge&id=1';
    f.style.cssText = s;
    document.body.append(f);
    return new Promise(r => f.addEventListener('load', r));
  }, style);
};
const addWall = () => page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div id="wall"><h2>One more step</h2></div>'));

await test('plain store page has no captcha', async () => assert.equal(await captchaSignal(page), null));
await test('parked hCaptcha frame is ignored', async () => {
  await addFrame('position:absolute;top:-10000px;width:400px;height:600px');
  assert.equal(await captchaSignal(page), null);
});
await test('visible challenge frame is detected', async () => {
  await addFrame('width:400px;height:600px');
  assert.match(await captchaSignal(page), /^hCaptcha challenge frame 4\d\dx6\d\d/);
});
await test('"One more step" page is detected', async () => {
  await addWall();
  assert.equal(await captchaSignal(page), 'text "One more step" on store.epicgames.com/en-US/p/some-game');
});
await test('trace logs the captcha clearing, with both screenshots and no tokens', async () => {
  const lines = [];
  await addFrame('width:400px;height:600px');
  await addWall();
  setTimeout(() => page.evaluate(() => document.querySelectorAll('#wall, iframe').forEach(e => e.remove())), 1500);
  await traceCaptcha(page, { title: 'Some Game', file: s => join(dir, `a_${s}.png`), settled: () => false, info: l => lines.push(l), pollMs: 100 });
  const log = lines.join('\n');
  assert.match(log, /Captcha for Some Game gone after about \ds/);
  assert.match(log, /newassets\.hcaptcha\.com/);
  assert.ok(!log.includes('SECRET'));
  assert.ok(existsSync(join(dir, 'a_shown.png')) && existsSync(join(dir, 'a_cleared.png')));
});
await test('trace ends with the claim attempt when the captcha stays', async () => {
  const lines = [];
  let settled = false;
  await addWall();
  setTimeout(() => {
    settled = true;
  }, 800);
  await traceCaptcha(page, { title: 'Some Game', file: s => join(dir, `b_${s}.png`), settled: () => settled, info: l => lines.push(l), pollMs: 100 });
  assert.match(lines.at(-1), /not seen clearing before the claim attempt ended/);
  assert.ok(!existsSync(join(dir, 'b_cleared.png')));
});
await test('a failing screenshot does not throw', async () => {
  const lines = [];
  await addWall();
  await traceCaptcha(page, { title: 'Some Game', file: () => join(dir, 'a_shown.png', 'x.png'), settled: () => true, info: l => lines.push(l) });
  assert.match(lines.join('\n'), /screenshot \(shown\) failed/);
});

await browser.close();
console.log(`${passed} passed`);
