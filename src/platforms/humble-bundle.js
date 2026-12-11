import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { datetime, notify, log, dataDir, handleSIGINT } from '#src/util.js';
import { launchContext, gotoWithRetry } from '#src/browser.js';
import { cfg } from '#src/config.js';
import { siteVersion } from '#src/sites.js';
import { parseHumbleCards } from '#src/humble-parse.js';

// Watch-only Humble Bundle free-items tracker. No login, no auto-claim —
// loads the Humble store in a real browser, reads the product cards off the
// page, and notifies when a card priced Free / 0 appears that wasn't there
// on the previous run.
//
// v0.3: Humble rebuilt the store on Next.js (seen 2026-12-11). /store/search
// and the category URLs redirect to /store, /store/api/search is a 404, and
// the page no longer fetches any product JSON, so the old response
// interceptor captured nothing ("API responses captured: 0" every run).
// Free giveaways are featured on the store front, so that's the page we
// read; HUMBLE_PAGE_URL can point at a promo page instead.
//
// Why watch-only: Humble's actual claim flow varies across promo
// formats (community freebie vs Choice unlock vs Trove drop), often
// requires captcha, and the resulting Steam-key reveal is unstable
// across UI refreshes.

handleSIGINT();
log.section(`Humble Bundle (v${siteVersion('humble-bundle')})`);

let _summaryStats = { siteId: 'humble-bundle', claimed: 0, skipped: 0, display: 'onPage', onPage: 0, new: 0 };
process.on('exit', code => {
  if (!code) log.summary(_summaryStats);
});

const URL_PAGE = cfg.humble_page_url || 'https://www.humblebundle.com/store'; // HUMBLE_PAGE_URL override

// Retry policy shared by this site's top-level navigations.
const HUMBLE_NAV = { attempts: 2, backoffMs: 5000, gotoOpts: { waitUntil: 'domcontentloaded', timeout: 30000 }, siteId: 'humble-bundle' };
const STATE_FILE = dataDir('humble-bundle-watch.json');

function loadState() {
  if (!existsSync(STATE_FILE)) return { products: {} };
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); }
  catch { return { products: {} }; }
}

function saveState(state) {
  try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }
  catch (e) { log.warn(`Failed to save Humble watch state: ${e.message.split('\n')[0]}`); }
}

let context, page;
let groups = []; // [{ href, texts }] per /store/<slug> link on the page
try {
  // headless:false — the container only ships the full chrome binary, not
  // the separate chrome-headless-shell. The page renders into VNC; we close
  // the context once the cards have been read.
  ({ context, page } = await launchContext('humble-bundle', {
    record: false,
    sigint: false, // handleSIGINT() already registered above
    contextOptions: { headless: false },
  }));
  context.setDefaultTimeout(30000);

  await gotoWithRetry(page, URL_PAGE, HUMBLE_NAV);
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(2000);
  // Card classnames are Tailwind utility soup, so key on the product links.
  // Text comes from leaf elements (textContent: off-screen carousel cards
  // have empty innerText) so a link wrapping title + price yields separate
  // tokens instead of one "Title$8.99" string.
  groups = await page.evaluate(() => Array.from(document.querySelectorAll('a[href*="/store/"]')).map(a => {
    let href = a.getAttribute('href') || '';
    try { href = new URL(href, location.origin).pathname; } catch {}
    const leaves = a.children.length ? Array.from(a.querySelectorAll('*')).filter(el => !el.children.length) : [a];
    return { href, texts: leaves.map(el => el.textContent || '') };
  }));
} catch (e) {
  log.warn(`Humble watch fetch failed: ${e.message.split('\n')[0]}`);
  try { if (context) await context.close(); } catch {}
  process.exit(0);
} finally {
  // Close even if we got here through a logical exit so the next
  // claim script can take the profile.
  try { if (context) await context.close(); } catch {}
}

const cards = parseHumbleCards(groups);
log.status('Products on page', cards.length);
if (cards.length === 0) {
  log.warn(`Humble store showed no priced product cards at ${URL_PAGE} — page layout or URL may need updating`);
  process.exit(0);
}

const products = new Map();
for (const c of cards) if (c.free) products.set(c.id, { name: c.name, url: c.url, note: 'free' });

log.status('Free products on page', products.size);

const prev = loadState();
const newEntries = [];
const current = {};

for (const [id, info] of products) {
  current[id] = { ...info, firstSeen: prev.products?.[id]?.firstSeen || datetime() };
  if (!prev.products?.[id]) newEntries.push({ id, ...info });
}

// Baseline is an explicit flag: free items are rare, so "no products in the
// state file" is the normal steady state, and treating it as a first run
// meant the first free item ever seen became the silent baseline.
const isFirstRun = !prev.baselined && Object.keys(prev.products || {}).length === 0;
saveState({ baselined: true, products: current });

_summaryStats = {
  siteId: 'humble-bundle',
  claimed: 0,
  skipped: 0,
  display: 'onPage',
  onPage: cards.length, // all priced products read, like Ubisoft; free count is its own line
  new: newEntries.length,
};

if (newEntries.length === 0) {
  log.info('No new Humble Bundle free items since last check');
  process.exit(0);
}

if (isFirstRun) {
  log.info(`Baseline established with ${newEntries.length} entr${newEntries.length === 1 ? 'y' : 'ies'} (no notification on first run)`);
  for (const e of newEntries) log.game(e.name, e.note);
  process.exit(0);
}

for (const e of newEntries) log.game(e.name, `new — ${e.note}`);

// Plain-text body. Pushover strips HTML but auto-linkifies bare URLs;
// keep one URL per line so they remain tappable on a phone.
const subject = `Humble Bundle has ${newEntries.length} new free item${newEntries.length === 1 ? '' : 's'} — claim manually`;
log.info(subject);
const lines = [subject];
for (const e of newEntries) lines.push(`- ${e.name}: ${e.url}`);
const body = lines.join('<br>');
await notify(body).catch(err => log.warn(`Notify failed: ${err.message.split('\n')[0]}`));
