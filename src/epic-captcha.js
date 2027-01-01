// Spotting hCaptcha during an Epic claim, and recording what it did (#226).
import { RX } from '#src/locales/epic.js';

const oneLine = e => String(e?.message || e).split('\n')[0];
// Host + path only: checkout URLs carry a purchase token in the query.
const shortUrl = u => {
  try {
    const { host, pathname } = new URL(u);
    return host + pathname;
  } catch { return 'blank'; }
};

/**
 * What says a captcha is on screen, or null if nothing does.
 *
 * Epic shows hCaptcha inside the checkout iframe, but also as a "One more
 * step / Please complete a security check" wall BEFORE that iframe loads
 * (2026-11-02, Dark Mystery), so every frame is checked. Invisible pre-loaded
 * hCaptcha frames are parked off-screen/hidden; the size/position check skips them.
 */
export async function captchaSignal(page, iframe) {
  if (page.isClosed()) return null;
  try {
    if (iframe && await iframe.locator('#h_captcha_challenge_checkout_free_prod iframe').count().catch(() => 0) > 0) return 'captcha box in the checkout';
    for (const f of page.frames()) {
      if (/hcaptcha\.com/i.test(f.url()) && /frame=challenge/i.test(f.url())) {
        const el = await f.frameElement().catch(() => null);
        const box = el && await el.isVisible().catch(() => false) ? await el.boundingBox().catch(() => null) : null;
        if (box && box.width > 50 && box.height > 50 && box.x > -1000 && box.y > -1000) {
          return `hCaptcha challenge frame ${Math.round(box.width)}x${Math.round(box.height)} at ${Math.round(box.x)},${Math.round(box.y)}`;
        }
      }
      const wall = f.getByText(RX.captchaWall).first();
      if (await wall.isVisible().catch(() => false)) {
        const text = (await wall.innerText({ timeout: 1000 }).catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 80);
        return `text "${text}" on ${shortUrl(f.url())}`;
      }
    }
  } catch { /* probe is best-effort */ }
  return null;
}

/**
 * Log what triggered a captcha warning, keep a screenshot, and log when the
 * captcha goes away. Some captchas cleared with nobody solving them and
 * nothing recorded why. Never throws; run it without awaiting.
 *
 * @param {import('patchright').Page} page
 * @param {object} opts
 * @param {string} opts.title
 * @param {(stage: string) => string} opts.file     screenshot path per stage
 * @param {() => any} [opts.iframe]                  checkout frame locator, once there is one
 * @param {() => boolean} opts.settled               true once the claim attempt ended
 * @param {(msg: string) => void} opts.info          log line writer
 * @param {number} [opts.pollMs]
 */
export async function traceCaptcha(page, { title, file, iframe = () => undefined, settled, info, pollMs = 2000 }) {
  const started = Date.now();
  const secs = () => Math.round((Date.now() - started) / 1000);
  const shoot = async stage => {
    const path = file(stage);
    await page.screenshot({ path, fullPage: false, timeout: 15000 })
      .then(() => info(`Captcha screenshot (${stage}): ${path}`), e => info(`Captcha screenshot (${stage}) failed: ${oneLine(e)}`));
  };
  try {
    info(`Captcha seen for ${title}: ${await captchaSignal(page, iframe()) || 'gone again before it could be checked'}`);
    const frames = page.frames().slice(1).map(f => shortUrl(f.url())).filter(u => u !== 'blank');
    info(`Captcha page: ${shortUrl(page.url())}, frames: ${[...new Set(frames)].join(', ') || 'none'}`);
    await shoot('shown');
    // Two misses in a row: a reloading frame is briefly unreadable.
    let misses = 0;
    while (!settled() && !page.isClosed()) {
      misses = await captchaSignal(page, iframe()) ? 0 : misses + 1;
      if (misses >= 2) {
        info(`Captcha for ${title} gone after about ${secs()}s`);
        await shoot('cleared');
        return;
      }
      await new Promise(r => setTimeout(r, pollMs));
    }
    info(`Captcha for ${title}: not seen clearing before the claim attempt ended (${secs()}s)`);
  } catch (e) {
    info(`Captcha trace failed: ${oneLine(e)}`);
  }
}
