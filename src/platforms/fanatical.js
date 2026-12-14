import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { datetime, notify, log, dataDir, handleSIGINT } from '#src/util.js';
import { launchContext, gotoWithRetry } from '#src/browser.js';
import { cfg } from '#src/config.js';
import { siteVersion } from '#src/sites.js';
import { parseFanaticalPromotions } from '#src/fanatical-parse.js';

// Watch-only Fanatical free-game tracker. No login, no auto-claim.
// Loads a fanatical.com page in a real browser (their /api/* endpoints
// reject bare HTTP clients with 403), reads the /api/all-promotions
// response the page fires, and notifies on new no-purchase free games.
// Spend-tier bonuses ("spend $15, get a free game") and coupons are not
// reported. Parsing lives in src/fanatical-parse.js.
//
// Why watch-only: Fanatical's claim flow requires login + filling a
// form per giveaway. The Steam key reveal lands in different DOM
// positions across promo formats. Watching and pushing a notification
// is the cheaper-to-maintain default; upgrade to claim+redeem (writing
// entries with code + store: 'steampowered.com' so the panel's Steam
// batch redeemer picks them up) once the flow has been observed stable
// across multiple events.

handleSIGINT();
log.section(`Fanatical (v${siteVersion('fanatical')})`);

let _summaryStats = { siteId: 'fanatical', claimed: 0, skipped: 0, display: 'onPage', onPage: 0, new: 0 };
process.on('exit', code => {
  if (!code) log.summary(_summaryStats);
});

// The old /en/free-games-keys page now shows Fanatical's not-found view.
// The promotions API the watcher reads fires on every page, so the
// homepage is the default; FANATICAL_PAGE_URL still overrides it.
const URL_PAGE = cfg.fanatical_page_url || 'https://www.fanatical.com/en/';

// Retry policy shared by this site's top-level navigations.
const FANATICAL_NAV = { attempts: 2, backoffMs: 5000, gotoOpts: { waitUntil: 'domcontentloaded', timeout: 30000 }, siteId: 'fanatical' };
const STATE_FILE = dataDir('fanatical-watch.json');

function loadState() {
  if (!existsSync(STATE_FILE)) return { products: {} };
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); }
  catch { return { products: {} }; }
}

function saveState(state) {
  try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }
  catch (e) { log.warn(`Failed to save Fanatical watch state: ${e.message.split('\n')[0]}`); }
}

let context, page;
let promoJson = null; // last /api/all-promotions/* response body
let pageNotFound = false; // the visited page rendered Fanatical's not-found view
try {
  // headless:false — the container only ships full chrome, not the separate
  // chrome-headless-shell. Page renders into the unused VNC surface; we close
  // the context as soon as the API response has been captured.
  ({ context, page } = await launchContext('fanatical', {
    record: false,
    sigint: false, // handleSIGINT() already registered above
    contextOptions: { headless: false },
  }));
  context.setDefaultTimeout(30000);

  // /api/all-promotions/<lang> carries the promo tiers (free game or
  // coupon at a minimum spend). Bare HTTP clients get 403, so it is read
  // from the page's own request. Parsing lives in src/fanatical-parse.js.
  page.on('response', async (resp) => {
    try {
      if (!/\/api\/all-promotions\//i.test(resp.url())) return;
      if (!resp.ok()) return;
      promoJson = await resp.json();
    } catch { /* swallow per-response parse errors */ }
  });

  await gotoWithRetry(page, URL_PAGE, FANATICAL_NAV);
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(2000);
  pageNotFound = await page.getByText(/Page not found/i).first().isVisible().catch(() => false);
} catch (e) {
  log.warn(`Fanatical watch fetch failed: ${e.message.split('\n')[0]}`);
  try { if (context) await context.close(); } catch {}
  process.exit(0);
} finally {
  try { if (context) await context.close(); } catch {}
}

if (pageNotFound) log.warn(`Fanatical shows "Page not found" for ${URL_PAGE}${cfg.fanatical_page_url ? ' (FANATICAL_PAGE_URL), remove the override' : ''}`);

if (!promoJson) {
  log.warn('Fanatical promotions API (/api/all-promotions) not observed, the site may have changed where it loads promotions from');
  process.exit(0);
}

const parsed = parseFanaticalPromotions(promoJson);
log.status('Free games found', parsed.games.length);
if (parsed.games.length === 0) {
  if (parsed.promos === 0) log.info('No Fanatical promotions active right now');
  else log.info(`Fanatical has ${parsed.promos} promotion${parsed.promos === 1 ? '' : 's'} active, no free game without a purchase`);
}

const products = new Map(parsed.games.map(g => [g.id, { name: g.name, url: g.url, note: g.note }]));


const stateExisted = existsSync(STATE_FILE);
const prev = loadState();
const newEntries = [];
const current = {};

for (const [id, info] of products) {
  current[id] = { ...info, firstSeen: prev.products?.[id]?.firstSeen || datetime() };
  if (!prev.products?.[id]) newEntries.push({ id, ...info });
}

// Baseline (no notification) only the very first time. An existing
// state file with no products means earlier runs found nothing free, so
// the first free game must notify (it was silently baselined before
// v0.3). `baselined` keeps that explicit for later runs.
const isFirstRun = !stateExisted && !prev.baselined && Object.keys(prev.products || {}).length === 0;
saveState({ baselined: true, products: current });

_summaryStats = {
  siteId: 'fanatical',
  claimed: 0,
  skipped: 0,
  display: 'onPage',
  onPage: products.size,
  new: newEntries.length,
};

if (newEntries.length === 0) {
  log.info('No new Fanatical free items since last check');
  process.exit(0);
}

if (isFirstRun) {
  log.info(`Baseline established with ${newEntries.length} entr${newEntries.length === 1 ? 'y' : 'ies'} (no notification on first run)`);
  for (const e of newEntries) log.game(e.name, String(e.note));
  process.exit(0);
}

for (const e of newEntries) log.game(e.name, `new — ${e.note}`);

// Plain-text body. Pushover strips HTML but auto-linkifies bare URLs;
// keep one URL per line so they remain tappable on a phone.
const subject = `Fanatical has ${newEntries.length} new free game${newEntries.length === 1 ? '' : 's'}, claim manually`;
log.info(subject);
const lines = [subject];
for (const e of newEntries) lines.push(`- ${e.name}: ${e.url}`);
const body = lines.join('<br>');
await notify(body).catch(err => log.warn(`Notify failed: ${err.message.split('\n')[0]}`));
