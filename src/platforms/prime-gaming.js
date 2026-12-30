import { launchContext, gotoWithRetry } from '#src/browser.js';
import { authenticator } from 'otplib';
import { resolve, jsonDb, datetime, filenamify, prompt, confirm, notify, html_game_list, log } from '#src/util.js';
import { cfg } from '#src/config.js';
import { siteVersion } from '#src/sites.js';
import { enqueueSteamKey } from '#src/pending-steam-keys.js';
import { checkQualityGate, newQualityTally, recordQualityResult, formatQualityTally } from '#src/quality-lookup.js';

const screenshot = (...a) => resolve(cfg.dir.screenshots, 'prime-gaming', ...a);

// const URL_LOGIN = 'https://www.amazon.de/ap/signin'; // wrong. needs some session args to be valid?
// Defaults to US Luna; override via PG_BASE_URL (e.g.
// https://luna.amazon.com.be) when Amazon redirects you to a country-
// specific host. cfg.pg_base_url strips any trailing slash at parse
// time so this concatenation stays clean. See issue #52.
const BASE_URL = cfg.pg_base_url;
const URL_CLAIM = `${BASE_URL}/claims/home`;

// "Your code: XXXX" — the label is localized (#160), so drop whatever
// precedes the first colon. Codes themselves never contain one.
const stripCodeLabel = s => s.replace(/^[^:]*:\s*/, '').trim();

log.section(`Prime Gaming (v${siteVersion('prime-gaming')})`);

const db = await jsonDb('prime-gaming.json', {});

// One-time backfill for the internal-Prime status-missing bug. Pre-2.8.20
// the internal-store claim path wrote DB rows without a `status` field
// (only external paths set it), so every pure-Prime claim was invisible
// to readAllClaims (which filters on status.startsWith('claimed')) and
// silently missing from the Stats tab — possibly for the lifetime of
// the account. The DB row's existence at all means the click landed
// (line 229's row creation only runs after a successful click), so
// backfilling status='claimed' on internal-store rows that lack one is
// safe. Idempotent: already-set status is left alone.
for (const userRecords of Object.values(db.data || {})) {
  if (!userRecords || typeof userRecords !== 'object') continue;
  for (const entry of Object.values(userRecords)) {
    if (entry && typeof entry === 'object' && entry.store === 'internal' && !entry.status) {
      entry.status = 'claimed';
    }
  }
}

// https://playwright.dev/docs/auth#multi-factor-authentication
const { context, page } = await launchContext('prime-gaming', { recordPrefix: 'pg' });

if (!cfg.debug) context.setDefaultTimeout(cfg.timeout);

await page.setViewportSize({ width: cfg.width, height: cfg.height }); // TODO workaround for https://github.com/vogler/free-games-claimer/issues/277 until Playwright fixes it
// console.debug('userAgent:', await page.evaluate(() => navigator.userAgent));

// Amazon tarpits Luna navigations intermittently, holding the document past
// 60s while an immediate re-navigation loads in ~1.5s. Fail fast per attempt
// and retry without backoff rather than sit out the stall. (#134)
const PRIME_NAV = {
  attempts: 4,
  gotoOpts: { waitUntil: 'domcontentloaded', timeout: 30000 }, // default 'load' takes forever
  siteId: 'prime-gaming',
  label: 'Luna', // Amazon's name for the host; the registry only knows "Prime Gaming"
};

// Luna loaded without its header twice (#218): save what the page did show, so
// a report tells a blocked/error page from changed markup. These lines end up
// in public issue reports: no URL query (session tokens), emails masked.
async function dumpHeaderMissing() {
  try {
    const file = screenshot('failed', `no-header_${filenamify(datetime())}.png`);
    await page.screenshot({ path: file, timeout: 15000 });
    log.info(`Screenshot: ${file}`);
  } catch (e) {
    log.info(`Screenshot failed: ${String(e?.message || e).split('\n')[0]}`);
  }
  try {
    // evaluate() has no timeout of its own; don't let a wedged page hang the run.
    const info = await Promise.race([
      page.evaluate(() => {
        const clean = s => (s || '').replace(/\s+/g, ' ').trim().replace(/\S+@\S+/g, '<email>');
        // Links too: #218's reporter saw a "Sign in" at the top that our button
        // selector never matched as visible. Tag and aria-label show what would.
        const visible = sel => Array.from(document.querySelectorAll(sel))
          .filter(el => el.getClientRects().length > 0)
          .map(el => {
            const text = clean(el.textContent).slice(0, 40);
            const aria = clean(el.getAttribute('aria-label')).slice(0, 40);
            return text || aria ? `<${el.tagName.toLowerCase()}> "${text}"${aria && aria !== text ? ` (aria-label "${aria}")` : ''}` : '';
          })
          .filter(Boolean)
          .slice(0, 12);
        return {
          title: clean(document.title).slice(0, 80),
          h1: clean(document.querySelector('h1')?.textContent).slice(0, 80),
          buttons: visible('button, [role=button]'),
          links: visible('a:not([role=button])'),
          hiddenSignIn: Array.from(document.querySelectorAll('button'))
            .filter(b => /sign in/i.test(b.textContent) && b.getClientRects().length === 0).length,
          body: clean(document.body?.innerText).slice(0, 200),
        };
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('page did not respond within 10s')), 10000).unref()),
    ]);
    const { origin, pathname } = new URL(page.url());
    log.info(`Page: ${origin}${pathname}, title "${info.title}", h1 "${info.h1}"`);
    log.info(`Visible buttons (${info.buttons.length}): ${info.buttons.join(', ') || 'none'}`);
    log.info(`Visible links (${info.links.length}): ${info.links.join(', ') || 'none'}`);
    if (info.hiddenSignIn) log.info(`Hidden "Sign in" buttons: ${info.hiddenSignIn}`);
    log.info(`Page text: "${info.body}"`);
  } catch (e) {
    log.info(`Page dump failed: ${String(e?.message || e).split('\n')[0]}`);
  }
}

const notify_games = [];
const qualityTally = newQualityTally(); // v2.12.0 (#148)
const notify_pending = []; // separate list — sent in chunks to avoid Pushover body truncation
let user;

try {
  await gotoWithRetry(page, URL_CLAIM, PRIME_NAV);
  // need to wait for some elements to exist before checking if signed in or accepting cookies:
  // One combined locator; if Luna got tarpitted after DOMContentLoaded and
  // renders neither, reload once instead of failing the run.
  const signInOrUser = page.locator('button:has-text("Sign in")').or(page.locator('[data-a-target="user-dropdown-first-name-text"]')).first();
  try {
    await signInOrUser.waitFor({ timeout: 30000 });
  } catch {
    log.warn('Luna header did not render within 30s — reloading once');
    await gotoWithRetry(page, URL_CLAIM, PRIME_NAV);
    try {
      await signInOrUser.waitFor({ timeout: 30000 });
    } catch (e) {
      if (page.isClosed() || e.name !== 'TimeoutError') throw e;
      await dumpHeaderMissing();
      throw new Error('Luna page never showed a sign-in button or account name, even after a reload', { cause: e });
    }
  }
  page.click('[aria-label="Cookies usage disclaimer banner"] button:has-text("Accept Cookies")').catch(_ => { }); // to not waste screen space when non-headless, TODO does not work reliably, need to wait for something else first?
  while (await page.locator('button:has-text("Sign in")').count() > 0) {
    log.warn('Not signed in');
    if (cfg.nowait) process.exit(1);
    await page.click('button:has-text("Sign in")');
    if (!cfg.debug) context.setDefaultTimeout(cfg.login_timeout); // give user some extra time to log in
    log.status('Login timeout', `${cfg.login_timeout / 1000}s`);
    if (cfg.pg_email && cfg.pg_password) log.info('Using email and password from environment');
    else log.info('Press ESC to skip the prompts if you want to login in the browser (not possible in headless mode)');
    const email = cfg.pg_email || await prompt({ message: 'Enter email' });
    const password = email && (cfg.pg_password || await prompt({ type: 'password', message: 'Enter password' }));
    if (email && password) {
      // Amazon's account-chooser can skip the email step on a remembered
      // account — don't fail the fill when the input isn't there.
      const emailInput = page.locator('[name=email]');
      if (await emailInput.isVisible()) {
        await emailInput.fill(email);
        await page.click('input[type="submit"]');
      }
      await page.fill('[name=password]', password);
      // await page.check('[name=rememberMe]'); // no longer exists
      await page.click('input[type="submit"]');
      // Wait for the alert ELEMENT to be visible (vs. gating on
      // waitForURL('**/ap/signin**') which fires on first nav too, when
      // the alert isn't rendered yet — .first().innerText() then threw
      // on an empty match set).
      const loginError = page.locator('.a-alert-content').first();
      loginError.waitFor({ state: 'visible' }).then(async () => {
        const error = await loginError.innerText();
        if (!error.trim().length) return;
        log.fail(`Login error — ${error}`);
        await notify(`prime-gaming: login: ${error}`, { attachLatestScreenshot: true });
        await context.close(); // finishes potential recording
        process.exit(1);
      }).catch(_ => { });
      // handle MFA, but don't await it
      page.waitForURL('**/ap/mfa**').then(async () => {
        log.info('Two-Step Verification — enter the OTP from your Authenticator App');
        await page.check('[name=rememberDevice]');
        const otp = cfg.pg_otpkey && authenticator.generate(cfg.pg_otpkey) || await prompt({ type: 'text', message: 'Enter two-factor sign in code', validate: n => n.toString().length == 6 || 'The code must be 6 digits!' }); // can't use type: 'number' since it strips away leading zeros and codes sometimes have them
        await page.locator('input[name=otpCode]').pressSequentially(otp.toString());
        await page.click('input[type="submit"]');
      }).catch(_ => { });
    } else {
      log.info('Waiting for you to login in the browser');
      await notify('prime-gaming: no longer signed in and not enough options set for automatic login.');
      if (cfg.headless) {
        log.info('Run `SHOW=1 node prime-gaming` to login in the opened browser');
        await context.close(); // finishes potential recording
        process.exit(1);
      }
    }
    await page.waitForURL(`${BASE_URL}/claims/home?signedIn=true`);
    if (!cfg.debug) context.setDefaultTimeout(cfg.timeout);
  }
  // This is the Amazon account holder's first name (e.g. "Christopher"), not
  // a Luna gamertag. Luna's claims page only exposes the Amazon account
  // identity in its top-right user dropdown — the per-game gamertag (visible
  // in-game / on amazon.com profile pages) is on a different surface that
  // the claims page doesn't link to. We use this as the per-user DB key
  // because it cleanly separates multi-account setups; the bare gamertag
  // wouldn't be reachable here without launching a game.
  user = await page.locator('[data-a-target="user-dropdown-first-name-text"]').first().innerText();
  log.status('User', user);
  // await page.click('button[aria-label="User dropdown and more options"]');
  // const twitch = await page.locator('[data-a-target="TwitchDisplayName"]').first().innerText();
  // console.log(`Twitch user name is ${twitch}`);
  db.data[user] ||= {};

  if (await page.getByRole('button', { name: 'Try Prime' }).count()) {
    log.fail('Not an Amazon Prime member — no games to claim');
    await context.close();
    process.exit(1);
  }

  // Surface codes that were claimed on Prime but never confirmed redeemed on the key-store.
  // Prime won't show these again (code already delivered), so the only way to keep them
  // visible is to re-include them in every run's notification until status flips to
  // "redeemed" / "expired" / "invalid". Reconciliation against the actual GOG library
  // happens in gog.js (it has the authenticated session).
  // v2.12.3 (feldorn 2026-09-27, #155 followup): MS Store redemption
  // helper. Extracted so both the main "Prime just got a new code" flow
  // AND the PG_RETRY_PENDING retry loop can share one implementation.
  //
  // The MS Store UI moved from `store-web.dynamics.com/v1.0/Redeem/*` API
  // calls to a fully client-side React app served from
  // `www.microsoft.com/store/purchase/buynowui/*`. There are no network
  // endpoints to hook — the redemption state is signalled entirely by
  // the iframe URL transitioning between:
  //     redeemnow        → input page (tokenString + disabled Next)
  //     redeem-confirm   → product info + Cancel / Confirm buttons
  //     redeem-success   → "You're good to go" + "X is ready for you"
  //     redeem-error/    → error state (label unobserved, defensive)
  //     redeem-fail/     → ditto
  //
  // Investigated 2026-09-27 by driving the full flow with feldorn's
  // DOOM Eternal code — full network + UI capture in
  // data/mstore-investigate-report.txt. Success confirmed live.
  //
  // Returns: { action, dbStatus?, logLevel, message }
  //   action     — the redeem_action string surfaced in run summary
  //   dbStatus   — optional new DB status for the entry (only when known)
  //   logLevel   — 'ok' | 'warn'
  //   message    — human-readable outcome, appended to log line
  //
  // Contract: caller has ALREADY navigated page2 to the redemption URL
  // (or a login redirect check has been handled upstream). This function
  // only fills the code + drives the Next → Confirm flow.
  async function attemptMsStoreRedeem(page2, code, { isRetry = false } = {}) {
    try {
      const iframe = page2.frameLocator('#redeem-iframe');
      const input = iframe.locator('[name=tokenString]');
      await input.waitFor({ timeout: 20000 });
      await input.fill(code);
      // Client-side validation runs on fill — Next enables when the code
      // parses as a well-formed key AND MS's cache doesn't know it as
      // already-used. If Next never enables, the code is either malformed
      // or (much more likely) already consumed / expired.
      const nextBtn = iframe.locator('button:has-text("Next"):not([disabled])');
      try {
        await nextBtn.waitFor({ timeout: 10000 });
      } catch {
        // v2.12.4 (feldorn 2026-09-27 DOOM Eternal retry outcome):
        // Scan the iframe body for text hints. MS's client-side
        // validation sometimes surfaces an error message ("already used
        // by another account", "expired", "invalid or already redeemed"
        // etc.); when present, that lets us pick a specific terminal
        // status instead of leaving the entry in perpetual pending limbo.
        //
        // When no hint text is visible AND we're in the retry path
        // (isRetry=true), default to 'claimed and redeemed' — retry-pool
        // codes were valid when Prime captured them, so a later "no"
        // from MS overwhelmingly means the code got consumed in the
        // meantime (self, MS's own re-attempt, or user manual redeem).
        // Fresh-code path stays conservative (no dbStatus change) — a
        // true invalid-code case there deserves the extra caution.
        let bodyText = '';
        try { bodyText = (await iframe.locator('body').innerText({ timeout: 3000 })).toLowerCase(); } catch { /* best-effort */ }
        if (/already\s*(own|redeem|used)|owned by|used by|is already/.test(bodyText)) {
          return { action: 'already redeemed', dbStatus: 'claimed and redeemed', logLevel: 'ok', message: `MS reports already redeemed (via validation error text)` };
        }
        if (/expired|no longer valid/.test(bodyText)) {
          return { action: 'redeem (expired)', dbStatus: 'claimed:token-invalid', logLevel: 'warn', message: `MS reports code expired: ${bodyText.slice(0, 120)}` };
        }
        if (/invalid|not recognized|not a valid|check.*code/.test(bodyText)) {
          return { action: 'redeem (invalid)', dbStatus: 'claimed:token-invalid', logLevel: 'warn', message: `MS reports invalid: ${bodyText.slice(0, 120)}` };
        }
        if (isRetry) {
          return { action: 'already redeemed', dbStatus: 'claimed and redeemed', logLevel: 'ok', message: 'validation refused (retry path — assuming code was consumed since capture)' };
        }
        return { action: 'redeem (validation failed)', logLevel: 'warn', message: `MS Store client-side validation rejected the code within 10s${bodyText ? ' — body: ' + bodyText.slice(0, 80) : ''}` };
      }
      await nextBtn.click();
      // Wait for iframe to transition to a terminal sub-slug.
      const findSub = () => {
        for (const f of page2.frames()) {
          if (f === page2.mainFrame()) continue;
          const u = f.url();
          const m = /\/store\/purchase\/buynowui\/(redeem-[a-z0-9-]+|redeemnow)/i.exec(u);
          if (m) return { frame: f, slug: m[1].toLowerCase() };
        }
        return null;
      };
      // Poll for a slug transition away from redeemnow — up to 20s.
      const t0 = Date.now();
      let phase = null;
      while (Date.now() - t0 < 20000) {
        const s = findSub();
        if (s && s.slug !== 'redeemnow') { phase = s; break; }
        await page2.waitForTimeout(400);
      }
      if (!phase) {
        return { action: 'redeem (stuck at Next)', logLevel: 'warn', message: 'iframe didn\'t transition past redeemnow within 20s after Next click' };
      }
      // Handle each terminal state.
      if (phase.slug === 'redeem-success') {
        // Skipped straight to success — happens for codes MS already
        // knows are consumed / associated with the account (rare).
        return { action: 'already redeemed', dbStatus: 'claimed and redeemed', logLevel: 'ok', message: 'already-redeemed shortcut (Next → redeem-success)' };
      }
      if (/redeem-(err|fail|invalid|expired)/i.test(phase.slug)) {
        // Try to grab any error text for the log.
        let errText = '';
        try { errText = (await iframe.locator('body').innerText({ timeout: 2000 })).slice(0, 120); } catch { /* best-effort */ }
        const lower = errText.toLowerCase();
        if (lower.includes('already') || lower.includes('own')) {
          return { action: 'already redeemed', dbStatus: 'claimed and redeemed', logLevel: 'ok', message: `already owned (${phase.slug})` };
        }
        return { action: 'redeem (rejected)', dbStatus: 'claimed:token-invalid', logLevel: 'warn', message: `MS Store rejected the code at ${phase.slug}: ${errText || '(no error text)'}` };
      }
      if (phase.slug === 'redeem-confirm') {
        // Standard path — click Confirm to finalize.
        const confirmBtn = iframe.locator('button:has-text("Confirm"):not([disabled])').first();
        try {
          await confirmBtn.waitFor({ timeout: 8000 });
        } catch {
          return { action: 'redeem (Confirm missing)', logLevel: 'warn', message: 'reached redeem-confirm but Confirm button never appeared within 8s' };
        }
        await confirmBtn.click();
        // Wait for final slug transition. Success = redeem-success.
        const t1 = Date.now();
        let final = null;
        while (Date.now() - t1 < 30000) {
          const s = findSub();
          if (s && s.slug !== 'redeem-confirm') { final = s; break; }
          await page2.waitForTimeout(400);
        }
        if (!final) {
          return { action: 'redeem', dbStatus: 'claimed and redeemed?', logLevel: 'warn', message: 'submitted Confirm but iframe didn\'t transition to a terminal slug within 30s' };
        }
        if (final.slug === 'redeem-success') {
          return { action: 'redeemed', dbStatus: 'claimed and redeemed', logLevel: 'ok', message: 'claimed and redeemed' };
        }
        // Post-Confirm error slug.
        let errText = '';
        try { errText = (await iframe.locator('body').innerText({ timeout: 2000 })).slice(0, 120); } catch { /* best-effort */ }
        return { action: 'redeem (post-confirm error)', dbStatus: 'claimed and redeemed?', logLevel: 'warn', message: `post-Confirm state ${final.slug}: ${errText || '(no error text)'}` };
      }
      // Unrecognized slug — leave for manual verification.
      return { action: 'redeem (unknown slug)', dbStatus: 'claimed and redeemed?', logLevel: 'warn', message: `iframe transitioned to unrecognized slug ${phase.slug}` };
    } catch (e) {
      if (cfg.debug) console.debug(`  attemptMsStoreRedeem exception: ${String(e.message || e).split('\n')[0]}`);
      return { action: 'redeem', logLevel: 'warn', message: 'exception during MS Store flow — redeem manually' };
    }
  }

  const keyStores = new Set(['gog.com', 'microsoft store', 'xbox']);
  const redeemBaseUrls = {
    'gog.com': 'https://www.gog.com/redeem',
    'microsoft store': 'https://account.microsoft.com/billing/redeem',
    xbox: 'https://account.microsoft.com/billing/redeem',
  };
  const terminalRx = /redeemed|expired|invalid|dismissed/i;
  // GOG codes mid-retry-loop (gog.js cross-run redeem retry, 2.8.29+) are
  // skipped from the pending reminder — they're being handled automatically
  // and surfacing them in the notification every day creates noise. Only
  // GOG codes that have exhausted their retry budget OR are non-GOG stores
  // (Microsoft, Legacy Games — not yet covered by the cross-run loop)
  // still need user attention.
  const isAutoRetryingGogCode = (entry) =>
    entry.store === 'gog.com' &&
    (entry.redeemAttempts || 0) < (cfg.pg_redeem_max_attempts || 3) &&
    !/retries exhausted/i.test(String(entry.status || ''));
  // Optional age cutoff for the pending-redeem notification. NaN when unset,
  // which makes the comparison below always false so every non-terminal entry
  // surfaces (old behavior). Hidden entries stay in the DB unmodified.
  const cutoffMs = Number.isFinite(cfg.pg_pending_max_age_days) && cfg.pg_pending_max_age_days > 0
    ? Date.now() - cfg.pg_pending_max_age_days * 86400 * 1000
    : null;
  const pending = [];
  let hiddenByAge = 0;
  let hiddenByRetry = 0;
  for (const [dbTitle, entry] of Object.entries(db.data[user])) {
    if (!entry || typeof entry !== 'object') continue;
    if (!entry.code) continue;
    if (!keyStores.has(entry.store)) continue;
    if (terminalRx.test(String(entry.status || ''))) continue;
    if (cutoffMs && entry.time && Date.parse(entry.time) < cutoffMs) { hiddenByAge++; continue; }
    if (isAutoRetryingGogCode(entry)) { hiddenByRetry++; continue; }
    pending.push({ dbTitle, entry });
  }
  // v2.12.3 (feldorn 2026-09-27): PG_RETRY_PENDING self-heal. When set,
  // MS Store / Xbox pending entries in the DB — codes fgc captured from
  // Prime but never confirmed redeemed externally — get re-attempted via
  // the new attemptMsStoreRedeem helper on THIS run. Successful retries
  // flip status to 'claimed and redeemed' (terminal, drops from pending
  // notify list). Rejected codes get 'claimed:token-invalid' (also
  // terminal). Anything ambiguous stays 'claimed' and shows up in the
  // next daily reminder.
  //
  // GOG entries are already handled by gog.js's cross-run retry loop
  // (via redeemAttempts counter) — skip them here.
  //
  // Runs BEFORE the notify_pending push below so successful retries don't
  // fire a "pending" notification when they're actually done.
  if (cfg.pg_retry_pending && pending.length) {
    log.status('PG_RETRY_PENDING', `${pending.length} pending code(s) — re-attempting external redemption`);
    let retried = 0, healed = 0, stillPending = 0;
    // Iterate in-place; each retry may update entry.status → the terminalRx
    // check at line 285 already excluded terminal, so no double-processing.
    for (let i = pending.length - 1; i >= 0; i--) {
      const { dbTitle, entry } = pending[i];
      if (entry.store !== 'microsoft store' && entry.store !== 'xbox') continue;
      retried++;
      const base = redeemBaseUrls[entry.store];
      log.info(`  retrying ${dbTitle} on ${entry.store}...`);
      const page2 = await context.newPage();
      try {
        await page2.goto(base, { waitUntil: 'domcontentloaded' });
        if (page2.url().startsWith('https://login.')) {
          log.warn(`  ${dbTitle} — login redirect during retry, skipping`);
          continue;
        }
        const out = await attemptMsStoreRedeem(page2, entry.code, { isRetry: true });
        if (out.dbStatus) {
          db.data[user][dbTitle].status = out.dbStatus;
          // Terminal statuses (contain 'redeemed' or 'invalid') will be
          // filtered out of pending on next iteration + next run.
          if (terminalRx.test(out.dbStatus)) {
            healed++;
            log.ok(`  ${dbTitle} — ${out.message}`);
            pending.splice(i, 1); // drop from THIS run's notify list too
            continue;
          }
        }
        stillPending++;
        log.warn(`  ${dbTitle} — retry didn't resolve: ${out.message}`);
      } catch (e) {
        stillPending++;
        log.warn(`  ${dbTitle} — retry error: ${String(e.message || e).split('\n')[0]}`);
      } finally {
        await page2.close().catch(() => {});
      }
    }
    log.status('PG_RETRY_PENDING', `${retried} retried, ${healed} healed, ${stillPending} still pending`);
    await db.write().catch(() => {});
  }
  if (pending.length) {
    const filterNotes = [];
    if (hiddenByAge) filterNotes.push(`${hiddenByAge} hidden by age filter`);
    if (hiddenByRetry) filterNotes.push(`${hiddenByRetry} auto-retrying`);
    log.status('Pending manual redeem', `${pending.length} code(s)${filterNotes.length ? ` (${filterNotes.join(', ')})` : ''}`);
    for (const { dbTitle, entry } of pending) {
      const base = redeemBaseUrls[entry.store];
      const redeem_url = entry.store === 'gog.com' ? `${base}/${entry.code}` : base;
      log.warn(`${dbTitle} — pending manual redeem on ${entry.store}`);
      // Include the code so the notification is self-sufficient — the
      // MS Store / Xbox redeem URL is generic (no code prefill), so
      // without this the notification tells the user WHERE to redeem
      // but not WHAT to enter. Reported by timothe in #101 (recurring
      // Telegram pings for DOOM Eternal / Fallout 76 MS Store codes,
      // no way to look up what the codes actually are without opening
      // data/prime-gaming.json). For GOG the code is already embedded
      // in the URL but including it as a copy-target is still useful.
      notify_pending.push({ title: dbTitle, url: redeem_url, code: entry.code });
    }
  } else if (hiddenByAge || hiddenByRetry) {
    const notes = [];
    if (hiddenByAge) notes.push(`${hiddenByAge} hidden by age filter`);
    if (hiddenByRetry) notes.push(`${hiddenByRetry} auto-retrying on next GOG run`);
    log.status('Pending manual redeem', `0 visible (${notes.join(', ')})`);
  }

  // Capped: Luna is an SPA with constant telemetry, so the page may never
  // reach 'networkidle'. Uncapped, that wait ran into the full cfg.timeout
  // and threw — killing the whole Prime run before a single claim. Same for
  // the loop itself: a value that keeps changing (lazy images, ads) must not
  // scroll forever.
  const SCROLL_MAX_ROUNDS = 15;
  const waitUntilStable = async (f, act) => {
    let v;
    for (let round = 0; round < SCROLL_MAX_ROUNDS; round++) {
      const v2 = await f();
      if (cfg.debug) console.log('waitUntilStable', v2);
      if (v == v2) return;
      v = v2;
      await act();
    }
    log.warn(`List did not settle after ${SCROLL_MAX_ROUNDS} scroll rounds — continuing with what is loaded`);
  };
  const scrollUntilStable = async f => await waitUntilStable(f, async () => {
    // await page.keyboard.press('End'); // scroll to bottom to show all games
    // loading all games became flaky; see https://github.com/vogler/free-games-claimer/issues/357
    await page.keyboard.press('PageDown'); // scrolling to straight to the bottom started to skip loading some games
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => { }); // best-effort, see above
    await page.waitForTimeout(1500);
    // do it again since once wasn't enough...
    await page.keyboard.press('PageDown');
    await page.waitForTimeout(1500);
  });

  await page.click('button[data-type="Game"]');
  const games = page.locator('div[data-a-target="offer-list-FGWP_FULL"]');
  await games.waitFor();
  // await scrollUntilStable(() => games.locator('.item-card__action').count()); // number of games
  await scrollUntilStable(() => page.evaluate(() => document.querySelector('.tw-full-width').scrollHeight)); // height may change during loading while number of games is still the same?
  const alreadyClaimed = await games.locator('p:has-text("Collected")').count();
  log.status('Already claimed', alreadyClaimed);
  // can't use .all() since the list of elements via locator will change after click while we iterate over it
  const internal = await games.locator('.item-card__action:has(button[data-a-target="FGWPOffer"])').all();
  const external = await games.locator('.item-card__action:has(a[data-a-target="FGWPOffer"])').all();
  let claimedCount = 0;
  let needsActionCount = 0;
  let failedCount = 0;
  // Tracks games skipped pre-claim via PG_TIMELEFT / DRYRUN / INTERACTIVE
  // bailouts so the run summary's "skipped" column reflects them. Was
  // previously hardcoded 0 in log.summary, which silently undercounted
  // any run with those flags active.
  let skippedCount = 0;
  // bottom to top: oldest to newest games
  internal.reverse();
  external.reverse();
  const sameOrNewPage = async url => {
    const isNew = page.url() != url;
    let p = page;
    if (isNew) {
      p = await context.newPage();
      await gotoWithRetry(p, url, PRIME_NAV); // same tarpit as URL_CLAIM (#134)
    }
    return { p, isNew };
  };
  const skipBasedOnTime = async url => {
    // console.log('  Checking time left for game:', url);
    const { p, isNew } = await sameOrNewPage(url);
    try {
      const dueDateOrg = await p.locator('.availability-date .tw-bold').innerText({ timeout: 15000 });
      const dueDate = new Date(Date.parse(dueDateOrg + ' 17:00'));
      const daysLeft = (dueDate.getTime() - Date.now()) / 1000 / 60 / 60 / 24;
      if (cfg.debug) console.log(' ', dueDateOrg, '->', daysLeft.toFixed(2));
      return daysLeft > cfg.pg_timeLeft;
    } catch {
      return false; // no date shown -> don't skip, just claim
    } finally {
      if (isNew) await p.close().catch(() => { });
    }
  };
  log.status('Found', `${internal.length} Prime / ${external.length} external`);
  // claim games in internal store
  for (const card of internal) {
    await card.scrollIntoViewIfNeeded();
    const title = await (await card.locator('.item-card-details__body__primary')).innerText();
    const slug = await (await card.locator('a')).getAttribute('href');
    const url = BASE_URL + slug.split('?')[0];
    // v2.12.0 (#148 @DoSpamu): quality gate for internal Prime games.
    {
      const qResult = await checkQualityGate('prime-gaming', title);
      recordQualityResult(qualityTally, qResult);
      if (!qResult.pass) {
        log.skip(title, `quality gate — ${qResult.reason}`);
        db.data[user][title] = { title, time: datetime(), url, store: 'Prime Gaming', status: `filtered:quality:${qResult.badge?.split(':')[1] || 'other'}`, qualityInfo: qResult.info };
        skippedCount++;
        continue;
      }
    }
    log.game(title, 'Prime Gaming');
    if (cfg.pg_timeLeft && await skipBasedOnTime(url)) { skippedCount++; continue; }
    if (cfg.dryrun) { skippedCount++; continue; }
    if (cfg.interactive && !await confirm()) { skippedCount++; continue; }
    try {
      await card.locator('button[data-a-target="FGWPOffer"]').click({ timeout: 30000 });
    } catch (e) {
      log.fail(`${title} — claim button not clickable (${String(e.message || e).split('\n')[0]}) — skipping`);
      failedCount++;
      notify_games.push({ title, status: 'failed', url });
      continue;
    }
    db.data[user][title] ||= { title, time: datetime(), url, store: 'internal' };
    // External-store paths set status='claimed' (or '...and redeemed')
    // after their click; this internal path historically didn't, so
    // readAllClaims filtered every pure-Prime claim out of Stats.
    // Mirror the external pattern: set status after the click landed.
    db.data[user][title].status = 'claimed';
    log.ok(`${title} — claimed!`);
    claimedCount++;
    notify_games.push({ title, status: 'claimed', url });
    // const img = await card.locator('img.tw-image').getAttribute('src');
    // console.log('Image:', img);
    await card.screenshot({ path: screenshot('internal', `${filenamify(title)}.png`), timeout: 10000 }).catch(() => { }); // best-effort
  }
  // claim games in external/linked stores. Linked: origin.com, epicgames.com; Redeem-key: gog.com, legacygames.com, microsoft
  const external_info = [];
  for (const card of external) { // need to get data incl. URLs in this loop and then navigate in another, otherwise .all() would update after coming back and .elementHandles() like above would lead to error due to page navigation: elementHandle.$: Protocol error (Page.adoptNode)
    const title = await card.locator('.item-card-details__body__primary').innerText();
    const slug = await card.locator('a[data-a-target="FGWPOffer"]').first().getAttribute('href');
    const url = BASE_URL + slug.split('?')[0];
    external_info.push({ title, url });
  }
  for (const { title, url } of external_info) {
    try {
      await gotoWithRetry(page, url, PRIME_NAV); // per-game pages are tarpitted just like URL_CLAIM (#134)
      if (cfg.debug) await page.pause();
      const item_text = await page.innerText('[data-a-target="DescriptionItemDetails"]', { timeout: 20000 });
      // "… for PC or Mac on GOG.com." — the preposition is localized
      // ("… auf GOG.com." on luna.amazon.de, #160), so accept the common ones.
      const store = item_text.toLowerCase().replace(/.* (?:on|auf|sur|en|su|em|no|op|na) /, '').replace(/\.$/, '');
      log.game(title, store);
      // v2.12.0 (#148): quality gate for external Prime games (Epic/GOG/
      // Steam/MS Store keys forwarded from Prime). Same shape as internal.
      {
        const qResult = await checkQualityGate('prime-gaming', title);
        recordQualityResult(qualityTally, qResult);
        if (!qResult.pass) {
          log.skip(title, `quality gate — ${qResult.reason}`);
          db.data[user][title] = { title, time: datetime(), url, store, status: `filtered:quality:${qResult.badge?.split(':')[1] || 'other'}`, qualityInfo: qResult.info };
          skippedCount++;
          continue;
        }
      }
      if (cfg.pg_timeLeft && await skipBasedOnTime(url)) { skippedCount++; continue; }
      if (cfg.dryrun) { skippedCount++; continue; }
      if (cfg.interactive && !await confirm()) { skippedCount++; continue; }
      // buy-box_call-to-action-text is the button label's own target, so it
      // works in any locale ("Spiel holen" on luna.amazon.de, #160); the
      // has-text() pair stays as a fallback for older page shapes.
      //
      // Was a Promise.any over 4 page.click + 2 waitForSelector: when nothing
      // matched, all six burned the full 60s and the AggregateError ended the
      // whole run; when one matched, the five losers kept running in the
      // background for 60s and could click buttons on the NEXT game's page.
      // Now: one combined locator, one bounded wait, at most one click.
      const ctaBtn = page.locator('[data-a-target="buy-box_call-to-action-text"]')
        .or(page.locator('[data-a-target="buy-box"] .tw-button:has-text("Get game")'))
        .or(page.locator('[data-a-target="buy-box"] .tw-button:has-text("Claim")'))
        .or(page.locator('.tw-button:has-text("Complete Claim")'))
        .first();
      // States where there is nothing to click (anymore): linking modal,
      // success screen, or the code is already shown (claimed on an earlier
      // run whose DB write got lost). Structural markers only — a page-wide
      // text match on "Success" could skip the click and record a false claim.
      const settledState = page.locator('[data-a-target="LinkAccountModal"]')
        .or(page.locator('.thank-you-title'))
        .or(page.locator('[data-a-target="ClaimStateClaimCodeContent"]'))
        .first();
      await ctaBtn.or(settledState).first().waitFor({ state: 'visible', timeout: 30000 });
      if (!await settledState.isVisible().catch(() => false)) {
        await ctaBtn.click({ timeout: 15000 });
      }
      // Instead of a blind 2s sleep: wait (bounded) until the page shows a
      // result — code, success, or the linking prompt. Codes sometimes took
      // longer than 2s, which then logged "code not found".
      await settledState.or(page.locator('[data-a-target="LinkAccountButton"]')).first()
        .waitFor({ state: 'visible', timeout: 15000 }).catch(() => { });
      db.data[user][title] ||= { title, time: datetime(), url, store };
      const notify_game = { title, url };
      notify_games.push(notify_game); // status is updated below
      const isSuccess = await page.locator('text=/You collected this|Success/').count() > 0;
      if (!isSuccess && (await page.locator('[data-a-target="LinkAccountModal"]').count() > 0
         || await page.locator('[data-a-target="LinkAccountButton"]').count() > 0)) {
        log.warn(`${title} — account linking required for ${store}`);
        failedCount++;
        notify_game.status = `account linking required for ${store}`;
        notify_game.details = `👉 <a href="https://gaming.amazon.com/settings/connections"><b>Link your ${store} account</b></a>`;
        await notify(`prime-gaming: ${title} requires account linking for ${store}.\nLink your account: https://gaming.amazon.com/settings/connections`);
        db.data[user][title].status = 'failed: need account linking';
      } else {
        db.data[user][title].status = 'claimed';
        const redeem = {
          'gog.com': 'https://www.gog.com/redeem',
          'microsoft store': 'https://account.microsoft.com/billing/redeem',
          xbox: 'https://account.microsoft.com/billing/redeem',
          'legacy games': 'https://www.legacygames.com/primedeal',
          // Steam intentionally NOT here — inline redeem would need the
          // Steam session, which prime-gaming's browser context doesn't
          // carry. Steam keys go through the queue handoff in the special
          // branch below so steam.js can drain them via its own session.
          steam: 'https://store.steampowered.com/account/registerkey',
        };
        // Steam handoff branch (v2.11.0 / 2A). We still extract the code
        // here — same selectors as the inline-redeem branch below — but
        // instead of trying to redeem via prime-gaming's browser (no
        // Steam session), we queue the code to data/pending-steam-keys.json
        // for steam.js to drain later in the same daily loop (Prime
        // claimOrder 2 → Steam claimOrder 4). When PG_STEAM_AUTOREDEEM
        // is off, the notification stays the manual-redeem link as before.
        if (store === 'steam' || store === 'steampowered.com') {
          let code = null;
          try {
            code = await Promise.any([
              page.inputValue('input[type="text"]', { timeout: 10000 }),
              page.textContent('[data-a-target="ClaimStateClaimCodeContent"]', { timeout: 10000 }).then(stripCodeLabel),
            ]);
          } catch { /* code selectors missed — fall through to the standard 'not implemented' path */ }
          if (code) {
            db.data[user][title].code = code;
            const redeem_url = 'https://store.steampowered.com/account/registerkey?key=' + encodeURIComponent(code);
            if (cfg.pg_steam_autoredeem) {
              const enqueued = enqueueSteamKey({ title, code });
              const status = enqueued ? 'queued for steam.js auto-redeem' : 'already in queue';
              log.ok(`${title} — ${status}`);
              db.data[user][title].status = 'claimed, queued for Steam';
              claimedCount++;
              notify_game.status = `${status} — steam.js will redeem next`;
              notify_game.url = redeem_url;
              notify_game.details = `${redeem_url} (code: ${code})`;
            } else {
              log.ok(`${title} — claimed on Steam (manual redeem — set PG_STEAM_AUTOREDEEM=1 for auto)`);
              db.data[user][title].status = 'claimed';
              needsActionCount++;
              notify_game.status = 'redeem on Steam';
              notify_game.url = redeem_url;
              notify_game.details = `${redeem_url} (code: ${code})`;
            }
            await page.screenshot({ path: screenshot('external', `${filenamify(title)}.png`), fullPage: true });
            continue; // don't fall into the generic redeem branch below
          }
          // fall through if code extraction failed → generic 'not implemented' path
        }
        if (store in redeem) {
          // If neither code element shows up, Promise.any rejects with an
          // AggregateError ("All promises were rejected"), which used to end
          // the whole Prime run on that one game (#174). Record it, point the
          // user at the claim page, and carry on with the rest of the list.
          const code = await Promise.any([page.inputValue('input[type="text"]', { timeout: 10000 }), page.textContent('[data-a-target="ClaimStateClaimCodeContent"]', { timeout: 10000 }).then(stripCodeLabel)]).catch(() => null); // input: Legacy Games; text: gog.com
          if (!code) {
            log.warn(`${title} — claimed on ${store}, but no code was found on the claim page; copy it from ${url}`);
            db.data[user][title].status = 'claimed, code not found';
            needsActionCount++;
            notify_game.status = `code not found on ${store === 'gog.com' ? 'GOG' : store}, copy it from the claim page`;
            notify_game.details = url;
            await page.screenshot({ path: screenshot('external', `${filenamify(title)}.png`), fullPage: true });
            continue;
          }
          // Persist the code FIRST: the game is already collected on Amazon and
          // won't be offered again, so anything that throws below must not
          // lose it.
          db.data[user][title].code = code;
          if (store == 'legacy games') { // may be different URL like https://legacygames.com/primeday/puzzleoftheyear/
            // Was li:has-text("Click here") — English only, so on luna.amazon.de
            // ("Hier klicken …") it waited 60s and threw. Match the link by its
            // target instead; keep the generic primedeal URL as fallback.
            const lgHref = await page.locator('a[href*="legacygames.com"]').first().getAttribute('href', { timeout: 5000 }).catch(() => null);
            if (lgHref) redeem[store] = lgHref;
            else log.info(`${title} — no Legacy Games link on the claim page, using ${redeem[store]}`);
          }
          let redeem_url = redeem[store];
          if (store == 'gog.com') redeem_url += '/' + code; // to log and notify, but can't use for goto below (captcha)
          let redeem_action = 'redeem';
          if (cfg.pg_redeem) { // try to redeem keys on external stores
            const page2 = await context.newPage();
            await page2.goto(redeem[store], { waitUntil: 'domcontentloaded' });
            if (store == 'gog.com') {
              await page2.fill('#codeInput', code);
              const r1 = page2.waitForResponse(r => r.request().method() == 'GET' && r.url().startsWith('https://redeem.gog.com/'));
              await page2.click('[type="submit"]');
              const r1t = await (await r1).text();
              const r1j = JSON.parse(r1t);
              const reason = r1j.reason;
              // Responses: {"reason":"Invalid or no captcha"} | {"reason":"code_used"} | {"reason":"code_not_found"}
              if (reason?.includes('captcha')) {
                // GOG's /v1/bonusCodes "captcha" reason is a rate-limit signal,
                // not a user-solvable challenge. gog.js's cross-run redeem loop
                // (2.8.29+) auto-retries this code on each daily GOG run with a
                // 90 s in-script cooldown, up to cfg.pg_redeem_max_attempts
                // retries. The user can accelerate via the panel's Batch Redeem
                // button if they don't want to wait for the next scheduled run.
                redeem_action = 'queued for next run';
                log.warn(`${title} — GOG rate-limited the redeem (their "captcha" reason); will retry on next daily GOG run`);
              } else if (reason == 'code_used') {
                redeem_action = 'already redeemed';
                log.ok(`${title} — already redeemed on ${store}`);
              } else if (reason == 'code_not_found') {
                redeem_action = 'redeem (not found)';
                log.warn(`${title} — code not found on ${store}`);
              } else { // TODO not logged in? need valid unused code to test.
                if (cfg.debug) console.debug(`  Redeeming ${r1j.products?.[0]?.title}`);
                // GOG's own name for the game, for gog.js's library check.
                if (r1j.products?.[0]?.title) db.data[user][title].gogTitle = r1j.products[0].title;
                const r2 = page2.waitForResponse(r => r.request().method() == 'POST' && r.url().startsWith('https://redeem.gog.com/'));
                await page2.click('[type="submit"]');
                const r2t = await (await r2).text();
                const r2j = JSON.parse(r2t);
                if (r2j?.type == 'async_processing') {
                  await page2.locator('h1:has-text("Code redeemed successfully!")').waitFor();
                  redeem_action = 'redeemed';
                  db.data[user][title].status = 'claimed and redeemed';
                  log.ok(`${title} — claimed and redeemed on ${store}`);
                } else if (r2j?.reason2?.includes('captcha')) {
                  redeem_action = 'redeem (got captcha)';
                  log.warn(`${title} — captcha on ${store}, redeem manually`);
                } else if (await page2.locator('h1:has-text("Code redeemed successfully!")').waitFor({ timeout: 10000 }).then(() => true, () => false)) {
                  // Unfamiliar response body, but the page confirms it.
                  redeem_action = 'redeemed';
                  db.data[user][title].status = 'claimed and redeemed';
                  log.ok(`${title} — claimed and redeemed on ${store}`);
                } else {
                  redeem_action = 'unknown';
                  log.warn(`${title} — unknown redeem response on ${store}; the GOG run checks it against your library`);
                  // The code is a secret until it's redeemed, keep it out of the log.
                  log.info(`GOG response: ${r2t.replaceAll(code, '<code>').replace(/\s+/g, ' ').slice(0, 300)}`);
                  if (cfg.debug) console.debug(`  Response 1: ${r1t}`);
                }
              }
            } else if (store == 'microsoft store' || store == 'xbox') {
              if (page2.url().startsWith('https://login.')) {
                redeem_action = 'redeem (login)';
                log.warn(`${title} — login required on ${store}, redeem manually`);
                await page2.waitForTimeout(60 * 1000); // give user chance to log in
              } else {
                const out = await attemptMsStoreRedeem(page2, code);
                redeem_action = out.action;
                if (out.dbStatus) db.data[user][title].status = out.dbStatus;
                if (out.logLevel === 'ok')   log.ok(`${title} — ${out.message} on ${store}`);
                if (out.logLevel === 'warn') log.warn(`${title} — ${out.message} on ${store}${out.message.includes('manually') ? '' : ' — verify manually at ' + redeem_url}`);
              }
            } else if (store == 'legacy games') {
              // Legacy Games' redeem form requires an email. cfg.lg_email
              // falls back through LG_EMAIL → PG_EMAIL → EMAIL; if none
              // are set it's undefined, and page.fill(selector, undefined)
              // throws "expected string, got undefined" — silently failing
              // the redemption with a cryptic error (#63 — bgiesing).
              // Bail with a clear, actionable status instead.
              if (!cfg.lg_email) {
                redeem_action = 'redeem (LG_EMAIL not set)';
                db.data[user][title].status = 'failed:LG_EMAIL not set';
                log.warn(`${title} — needs LG_EMAIL (or PG_EMAIL / EMAIL) env var to redeem on Legacy Games`);
                await page2.close();
                notify_game.status = 'needs LG_EMAIL';
                notify_game.details = `Set LG_EMAIL (or PG_EMAIL / EMAIL) and re-run to redeem this code on Legacy Games.`;
                continue;
              }
              await page2.fill('[name=coupon_code]', code);
              await page2.fill('[name=email]', cfg.lg_email);
              await page2.fill('[name=email_validate]', cfg.lg_email);
              await page2.uncheck('[name=newsletter_sub]');
              await page2.click('[type="submit"]');
              try {
                await page2.waitForSelector('h2:has-text("Thanks for redeeming")');
                redeem_action = 'redeemed';
                db.data[user][title].status = 'claimed and redeemed';
                log.ok(`${title} — claimed and redeemed on ${store}`);
              } catch (error) {
                log.fail(`${title} — redeem error on ${store}: ${error.message || error}`);
                if (cfg.debug) console.error(error);
                redeem_action = 'redeemed?';
                db.data[user][title].status = 'claimed and redeemed?';
              }
            } else {
              log.warn(`${title} — redeem on ${store} not yet implemented`);
            }
            if (cfg.debug) await page2.pause();
            await page2.close();
          } else {
            log.ok(`${title} — claimed on ${store} (manual redeem)`);
          }
          // Tally & notification
          // 'queued for next run' is deliberately NOT in this list — gog.js's
          // cross-run loop is handling it; the user doesn't need a redeem URL
          // or sense of urgency. If it later exhausts the retry budget,
          // gog.js flips the entry to 'claimed, redeem retries exhausted',
          // which the pending-redeem reminder loop above surfaces normally.
          const needsManual = ['redeem', 'redeem (not found)', 'redeem (login)', 'unknown'].includes(redeem_action);
          if (redeem_action == 'redeemed' || redeem_action == 'redeemed?' || redeem_action == 'already redeemed') claimedCount++;
          else if (needsManual) needsActionCount++;
          // Pushover strips HTML tags, so <a> anchors don't survive. We avoid the bare
          // "gog.com" token (iOS would auto-linkify it to the homepage) by using "GOG"
          // and putting the full redeem URL as plain text so auto-linkify grabs the
          // tappable full URL instead.
          const storeLabel = store === 'gog.com' ? 'GOG' : store;
          notify_game.status = `${redeem_action} on ${storeLabel}`;
          if (needsManual) {
            notify_game.url = redeem_url;
            notify_game.details = `${redeem_url} (code: ${code})`;
          }
        } else {
          log.ok(`${title} — claimed on ${store}`);
          claimedCount++;
          notify_game.status = `claimed on ${store}`;
          db.data[user][title].status = 'claimed';
        }
        await page.screenshot({ path: screenshot('external', `${filenamify(title)}.png`), fullPage: true });
      }
    } catch (e) {
      // One stuck game page (tarpitted nav, changed buy-box, unexpected modal)
      // used to throw out of the whole Prime run and lose every game after it.
      const msg = e instanceof AggregateError ? e.errors.map(x => String(x?.message || x).split('\n')[0]).join(' | ') : String(e.message || e).split('\n')[0];
      if (cfg.debug) console.error(e);
      const row = db.data[user]?.[title];
      if (row && String(row.status || '').startsWith('claimed')) {
        // Claim went through on Amazon; only the follow-up (code/redeem)
        // broke. Amazon won't list the game again, so "retry next run"
        // would be a lie — surface it as a manual action instead.
        log.warn(`${title} — claimed, but follow-up failed (${msg})${row.code ? ` — code: ${row.code}` : ` — copy the code from ${url}`}`);
        needsActionCount++;
        const existing = notify_games.find(g => g.title === title);
        const entry = existing || { title, url };
        entry.status = 'claimed, redeem manually';
        entry.details = row.code ? `code: ${row.code} — ${url}` : url;
        if (!existing) notify_games.push(entry);
      } else {
        log.fail(`${title} — ${msg} — skipping, will retry next run`);
        failedCount++;
        notify_games.push({ title, url, status: 'failed', details: `Claim manually: ${url}` });
      }
      await page.screenshot({ path: screenshot('failed', `${filenamify(title)}_${filenamify(datetime())}.png`), fullPage: true, timeout: 10000 }).catch(() => { });
    }
  }
  // Everything below is cosmetic (overview screenshot) or the optional DLC
  // pass. A timeout here used to mark an otherwise successful run as failed.
  let backOnClaims = false;
  try {
    await gotoWithRetry(page, URL_CLAIM, PRIME_NAV);
    await page.click('button[data-type="Game"]', { timeout: 20000 });
    backOnClaims = true;
  } catch (e) {
    log.warn(`Could not reload the claims page after claiming (${String(e.message || e).split('\n')[0]}) — skipping overview screenshot${cfg.pg_claimdlc ? ' and DLC' : ''}`);
  }

  if (backOnClaims && notify_games.length) { // make screenshot of all games if something was claimed
    try {
      const p = screenshot(`${filenamify(datetime())}.png`);
      // await page.screenshot({ path: p, fullPage: true }); // fullPage does not make a difference since scroll not on body but on some element
      await scrollUntilStable(() => games.locator('.item-card__action').count());
      const viewportSize = page.viewportSize(); // current viewport size
      await page.setViewportSize({ ...viewportSize, height: 3000 }); // increase height, otherwise element screenshot is cut off at the top and bottom
      await games.screenshot({ path: p, timeout: 15000 }); // screenshot of all claimed games
    } catch (e) {
      log.warn(`Overview screenshot skipped — ${String(e.message || e).split('\n')[0]}`);
    }
  }

  // https://github.com/vogler/free-games-claimer/issues/55
  if (backOnClaims && cfg.pg_claimdlc) {
    log.info('Checking in-game content (DLC)');
    // Amazon removed the in-game content tab from the Prime Gaming claims
    // page some time in 2026 — the page now serves only a "Claim Games"
    // list with no InGameLoot data-type anywhere in the markup. Probe for
    // the tab briefly and skip cleanly instead of blocking on a 60s
    // timeout. If Amazon brings the section back the existing flow
    // downstream still works.
    const lootTab = page.locator('button[data-type="InGameLoot"]');
    if (await lootTab.count() === 0) {
      log.warn('In-game content tab not present on the current Prime Gaming page — Amazon appears to have removed this section. Skipping.');
      // fall through to the summary at the bottom of this block
    } else {
    await lootTab.click();
    const loot = page.locator('div[data-a-target="offer-list-IN_GAME_LOOT"]');
    await loot.waitFor();

    log.status('DLC', 'loading all on page...');
    await scrollUntilStable(() => loot.locator('[data-a-target="item-card"]').count());

    log.status('DLC already claimed', await loot.locator('p:has-text("Collected")').count());

    const cards = await loot.locator('[data-a-target="item-card"]:has(p:text-is("Claim"))').all();
    log.status('DLC unclaimed', cards.length);
    const dlcs = await Promise.all(cards.map(async card => ({
      game: await card.locator('.item-card-details__body p').innerText(),
      title: await card.locator('.item-card-details__body__primary').innerText(),
      url: BASE_URL + await card.locator('a').first().getAttribute('href'),
    })));
    // console.log(dlcs);

    const dlc_unlinked = {};
    for (const dlc of dlcs) {
      const title = `${dlc.game} - ${dlc.title}`;
      const url = dlc.url;
      log.game(title, 'DLC');
      if (cfg.debug) await page.pause();
      if (cfg.dryrun) { skippedCount++; continue; }
      if (cfg.interactive && !await confirm()) { skippedCount++; continue; }
      db.data[user][title] ||= { title, time: datetime(), store: 'DLC', status: 'failed: need account linking' };
      const notify_game = { title, url };
      notify_games.push(notify_game); // status is updated below
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        // most games have a button 'Get in-game content'
        // epic-games: Fall Guys: Claim -> Continue -> Go to Epic Games (despite account linked and logged into epic-games) -> not tied to account but via some cookie?
        // Single bounded wait instead of three parallel 60s clicks (see the
        // external-claim comment above for why Promise.any over clicks hurts).
        const dlcBtn = page.locator('.tw-button:has-text("Get in-game content")')
          .or(page.locator('.tw-button:has-text("Claim your gift")'))
          .or(page.locator('.tw-button:has-text("Claim")'))
          .first();
        await dlcBtn.click({ timeout: 30000 });
        await page.locator('button:has-text("Continue")').first().click({ timeout: 5000 }).catch(() => { });
        const linkAccountButton = page.locator('[data-a-target="LinkAccountButton"]');
        let unlinked_store;
        if (await linkAccountButton.count()) {
          unlinked_store = await linkAccountButton.first().getAttribute('aria-label');
          if (cfg.debug) console.debug('  LinkAccountButton label:', unlinked_store);
          const match = unlinked_store.match(/Link (.*) account/);
          if (match && match.length == 2) unlinked_store = match[1];
        } else if (await page.locator('text=Link game account').count()) { // epic-games only?
          if (cfg.debug) console.error('  Missing account linking (epic-games specific button?):', await page.locator('button[data-a-target="gms-cta"]').innerText()); // TODO needed?
          unlinked_store = 'epic-games';
        }
        if (unlinked_store) {
          log.warn(`${title} — account linking required for ${unlinked_store}`);
          dlc_unlinked[unlinked_store] ??= [];
          dlc_unlinked[unlinked_store].push(title);
          failedCount++;
        } else {
          const code = await page.inputValue('input[type="text"]', { timeout: 10000 }).catch(_ => undefined);
          log.ok(`${title} — claimed (DLC)`);
          db.data[user][title].code = code;
          db.data[user][title].status = 'claimed';
          claimedCount++;
        }
      } catch (error) {
        log.fail(`${title} — DLC error: ${error.message || error}`);
        if (cfg.debug) console.error(error);
        failedCount++;
      } finally {
        await gotoWithRetry(page, URL_CLAIM, PRIME_NAV).catch(e => log.warn(`Reload after DLC failed — ${String(e.message || e).split('\n')[0]}`));
        await page.click('button[data-type="InGameLoot"]', { timeout: 20000 }).catch(() => { });
      }
    }
    if (Object.keys(dlc_unlinked).length) {
      log.warn(`DLC — unlinked accounts: ${Object.entries(dlc_unlinked).map(([k, v]) => `${k} (${v.length})`).join(', ')}`);
    }
    } // end of "lootTab exists" branch
  }
  log.summary({
    siteId: 'prime-gaming',
    claimed: claimedCount,
    skipped: skippedCount,
    display: 'alreadyOwned',
    alreadyOwned: alreadyClaimed,
    failed: failedCount,
    needsAction: needsActionCount,
  });
  // v2.12.0 (#148): quality gate aggregate — silent no-op when disabled.
  { const qLine = formatQualityTally(qualityTally); if (qLine) log.info(qLine); }
} catch (error) {
  process.exitCode ||= 1;
  log.exception(error);
  if (cfg.debug) console.error(error);
  if (error.message && process.exitCode != 130) await notify(`prime-gaming failed: ${error.message.split('\n')[0]}`, { attachLatestScreenshot: true });
} finally {
  await db.write();
  if (notify_games.length) {
    // Tag as 'summary' only when nothing in the list needs user action —
    // failures and account-linking entries promote it back to 'action'
    // so xh43k's "actions only" mode still surfaces them. (#31)
    const hasActionable = notify_games.some(g => g.status === 'failed' || g.status === 'action');
    await notify(`prime-gaming (${user}):<br>${html_game_list(notify_games)}`, { kind: hasActionable ? 'action' : 'summary' });
  }
  // Pending redeems sent as their own notifications, chunked to stay under Pushover's
  // ~1024-char body limit. Plain-text format with bare redeem URLs — Pushover strips
  // any <a> tags, so the URL must be literal text for the mobile OS to auto-linkify it.
  // When PUBLIC_URL is set (panel reachable from mobile), the first chunk also
  // includes a ?batch=gog deep-link so the user can run all codes through the
  // panel's batch-redeem flow with a single tap instead of per-code.
  if (notify_pending.length) {
    const panelUrl = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
    const batchLink = panelUrl ? `Batch redeem all: ${panelUrl}/?batch=gog` : null;
    const chunkSize = 10;
    const total = notify_pending.length;
    const chunks = [];
    for (let i = 0; i < total; i += chunkSize) chunks.push(notify_pending.slice(i, i + chunkSize));
    for (let i = 0; i < chunks.length; i++) {
      const partLabel = chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : '';
      const header = `prime-gaming (${user}) — ${total} pending redeem${total === 1 ? '' : 's'}${partLabel}:`;
      const lines = chunks[i].map(g => `- ${g.title} → ${g.url}${g.code ? ` (code: ${g.code})` : ''}`);
      const parts = [header];
      if (i === 0 && batchLink) parts.push(batchLink);
      parts.push(lines.join('<br>'));
      await notify(parts.join('<br>'));
    }
  }
}
if (page.video()) log.info(`Recorded video — ${await page.video().path()}`);
await context.close();
