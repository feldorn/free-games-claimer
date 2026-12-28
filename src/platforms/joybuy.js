// Opt-in service — the panel's runner only invokes this script when
// services.joybuy.active === true (Settings → Per-service → Joybuy).
// If you run it standalone on the CLI, it always executes; the activation
// gate lives in src/panel/panel.js.
import { datetime, prompt, jsonDb, awaitUserCaptchaSolve, getOrCreateFingerprint, isNetworkErrorMessage, log, notify, resolve, filenamify } from '#src/util.js';
import { mkdirSync } from 'node:fs';
import { launchContext, gotoWithRetry } from '#src/browser.js';
import { cfg } from '#src/config.js';
import { siteVersion } from '#src/sites.js';
import { FingerprintInjector } from 'fingerprint-injector';
import { FingerprintGenerator } from 'fingerprint-generator';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Daily check-in button, both Joybuy layouts: the original DailyCheckin card
// and the CheckInCard / CalenderCard redesign (late Nov 2026, #192) whose
// button reads "Pointer". Don't add a bare `[class*="CheckInCard"] button`:
// the card also holds the "Me rappeler" reminder toggle, which comes first.
export const CHECKIN_BTN_SEL = [
  'button[data-exp*="Daily_checkin_btn"]',
  '[class*="DailyCheckin_checkinBtn"]',
  'div[class*="DailyCheckin"] button',
  '[class*="CalenderCard_checkinBtn"]',
  '[class*="CalendarCard_checkinBtn"]',
  '[class*="CheckInCard"] button:has-text("Pointer")',
].join(', ');
// Plain-CSS subset for document.querySelector (no :has-text).
export const CHECKIN_BTN_CSS = 'button[data-exp*="Daily_checkin_btn"], [class*="DailyCheckin_checkinBtn"], [class*="CalenderCard_checkinBtn"], [class*="CalendarCard_checkinBtn"]';
// Button text meaning "already checked in today" (fr). "Pointer" (check in)
// must not match, "Pointé" (checked in) must.
export const SIGNED_TEXT_RX = /demain|déjà|revenir|revenez|\bpointé/i;
// Whole-card text check for the redesigned page, where "Revenez demain pour
// plus de récompenses" can sit outside the button. Exact phrases only: the
// card may also show tomorrow's reward ("Demain …") while today is still
// claimable, so SIGNED_TEXT_RX's bare "demain" must not be used on card text.
// No trailing \b after "pointé": JS \b is ASCII-only, so it never matches after é.
export const CARD_SIGNED_RX = /\brevenez demain\b|\bdéjà pointé|\balready checked in\b/i;

// A container-wide DNS outage (net::ERR_NAME_NOT_RESOLVED on every host,
// 2026-12-15 18:00 run) failed the whole Joybuy script at the first goto.
// Recoverable navigation errors get one delayed retry so a transient blip
// doesn't kill the run — same policy as EPIC_NAV / GOG_NAV, but only the
// transport family: a genuine DOM/login error must throw at once so real
// bugs aren't masked. Modelled on epic-games.js#isRecoverableEpicPageError.
const isRecoverableJoybuyNavError = err => {
  const msg = String(err?.message || err);
  return (/Target (page, context or browser|page|context|browser) has been closed/i).test(msg)
    || (/Target crashed/i).test(msg)
    || (/interrupted by another navigation/i).test(msg)
    || (/net::ERR_/i).test(msg)
    || isNetworkErrorMessage(msg);
};

// Retry policy shared by this site's top-level navigations (auth + coins).
// Joybuy is a single-page portal, so both gotos get the same treatment.
const JOYBUY_NAV = { attempts: 2, backoffMs: 30000, isRecoverable: isRecoverableJoybuyNavError, siteId: 'joybuy' };

/**
 * Robust HTML / Next.js SSR hydration parser for Joybuy JoyPoints portal.
 * Extracts point balance, euro equivalence, check-in state, streak and tomorrow rewards.
 */
export function parseJoybuyHtml(html) {
  const res = {
    userPointsNum: null,
    totalEuro: null,
    checkInState: null,
    buttonText: null,
    streakDays: null,
    streak7: null,
    streak3: null,
    tomorrowPoints: null,
    isAlreadyDone: false,
    isClaimable: false,
  };

  if (!html || typeof html !== 'string') return res;

  // 1. Parse Next.js SSR hydration chunks (self.__next_f.push(...))
  const chunks = html.split('self.__next_f.push(');
  for (let i = 1; i < chunks.length; i++) {
    const raw = chunks[i];
    if (!raw.includes('currentPoints') && !raw.includes('checkInState') && !raw.includes('DailyCheckin') && !raw.includes('progress') && !raw.includes('jours')) continue;
    const unescaped = raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\');

    // currentPoints (e.g. 315)
    const ptsMatch = unescaped.match(/"currentPoints":\s*(\d+)/);
    if (ptsMatch && res.userPointsNum == null) {
      res.userPointsNum = Number(ptsMatch[1]);
    }

    // shoppingValue (e.g. "3,15 €")
    const shopMatch = unescaped.match(/"shoppingValue":\s*"([^"]*€[^"]*)"/) ||
                      unescaped.match(/"shoppingValue":\s*"([0-9\s,.]+\s*€?)"/);
    if (shopMatch && (!res.totalEuro || !res.totalEuro.includes('€'))) {
      res.totalEuro = shopMatch[1].trim();
    }

    // buttonText (e.g. "Demain connexion +23 points")
    const btnMatch = unescaped.match(/"buttonText":\s*"([^"]+)"/);
    if (btnMatch && !res.buttonText) {
      res.buttonText = btnMatch[1].trim();
    }

    // checkInState: 1 = UNSIGNED (pending), 5 = SIGNED (already done)
    const stateMatch = unescaped.match(/"checkInState":\s*(\d+)/);
    if (stateMatch && res.checkInState == null) {
      res.checkInState = Number(stateMatch[1]);
      if (res.checkInState === 5) {
        res.isAlreadyDone = true;
      } else if (res.checkInState === 1) {
        res.isClaimable = true;
      }
    }

    // 7-day streak progress (e.g. "Série de 7 jours", pointsNum: 20, currentProgress: 7, totalProgress: 7)
    const streak7Match = unescaped.match(/"title":\s*(?:"S\\u00e9rie de 7 jours"|"Série de 7 jours")[^}]*"currentProgress":\s*(\d+)[^}]*"totalProgress":\s*(\d+)/);
    if (streak7Match) {
      res.streak7 = `${streak7Match[1]}/${streak7Match[2]}`;
      res.streakDays = Number(streak7Match[1]);
    }

    // 3-day series progress (e.g. "Total sur 3 jours", pointsNum: 10, currentProgress: 3, totalProgress: 3)
    const streak3Match = unescaped.match(/"title":\s*(?:"Total sur 3 jours")[^}]*"currentProgress":\s*(\d+)[^}]*"totalProgress":\s*(\d+)/);
    if (streak3Match) {
      res.streak3 = `${streak3Match[1]}/${streak3Match[2]}`;
    }

    // Tomorrow reward points
    const tmrwMatch = (res.buttonText || '').match(/Demain.*?\+\s*(\d+)/i) ||
                      unescaped.match(/"buttonText":\s*"Demain\s+connexion\s*\+\s*(\d+)/i);
    if (tmrwMatch && res.tomorrowPoints == null) {
      res.tomorrowPoints = Number(tmrwMatch[1]);
    }
  }

  // 2. DOM / Static HTML fallback regex in case SSR chunks are absent
  if (res.userPointsNum == null) {
    const ptsDomMatch = html.match(/class="[^"]*pointsValue[^"]*"[^>]*>\s*(\d+)/i) ||
                        html.match(/(\d+)\s*<span[^>]*class="[^"]*pointsUnit[^"]*"[^>]*>Pts/i);
    if (ptsDomMatch) res.userPointsNum = Number(ptsDomMatch[1]);
  }

  if (!res.totalEuro) {
    const euroDomMatch = html.match(/class="[^"]*value[^"]*"[^>]*>([0-9\s,.]+)\s*€/i) ||
                         html.match(/Équivalence[^<]*<\/span>\s*<span[^>]*>([0-9\s,.]+\s*€)/i);
    if (euroDomMatch) res.totalEuro = euroDomMatch[1].trim();
  }

  if (res.streakDays == null) {
    const streakDomMatch = html.match(/class="[^"]*progressText[^"]*"[^>]*>(\d+)\/(\d+)<\/span>/i);
    if (streakDomMatch) res.streakDays = Number(streakDomMatch[1]);
  }

  if ((!res.totalEuro || !res.totalEuro.includes('€')) && res.userPointsNum != null) {
    res.totalEuro = (res.userPointsNum / 100).toFixed(2).replace('.', ',') + ' €';
  }

  return res;
}

/**
 * Parse points or check-in data from targeted API JSON responses.
 */
export function extractFromApiJson(url = '', obj) {
  if (!obj || typeof obj !== 'object') return {};
  const res = {};

  // 1. Account info endpoint: color-api with functionId=user_account_get
  if (url.includes('user_account_get') || url.includes('user_account_info')) {
    const list = obj?.data?.accountList || obj?.accountList;
    if (Array.isArray(list)) {
      // type: 1 is JoyPoints balance
      const joyAccount = list.find(a => a && a.type === 1);
      if (joyAccount && typeof joyAccount.count === 'number') {
        res.userPointsNum = joyAccount.count;
      }
    }
  }

  // 2. Daily check-in submission endpoint: user_mission_daily_checkin
  if (url.includes('user_mission_daily_checkin')) {
    if ((obj?.code === '200' || obj?.code === 200) && (obj?.data?.result || obj?.result)) {
      res.collected = true;
    }
  }

  // 3. Missions overview endpoint
  if (url.includes('user_mission')) {
    if (obj?.data?.checkInState != null) {
      res.checkInState = Number(obj.data.checkInState);
    }
    if (obj?.data?.currentPoints != null) {
      res.userPointsNum = Number(obj.data.currentPoints);
    }
    if (obj?.data?.buttonText) {
      res.buttonText = String(obj.data.buttonText);
    }
  }

  // 4. Targeted fallback fields (avoiding generic "score: 0" from unrelated endpoints)
  const target = obj?.data || obj;
  if (target && typeof target === 'object') {
    if (target.currentPoints != null) res.userPointsNum = Number(target.currentPoints);
    else if (target.totalPoints != null) res.userPointsNum = Number(target.totalPoints);
    else if (target.pointBalance != null) res.userPointsNum = Number(target.pointBalance);
    else if (target.joyPoints != null) res.userPointsNum = Number(target.joyPoints);

    if (target.checkInState != null) res.checkInState = Number(target.checkInState);
    if (target.streakDays != null) res.streakDays = Number(target.streakDays);
    else if (target.continuousDays != null) res.streakDays = Number(target.continuousDays);
    if (target.tomorrowPoints != null) res.tomorrowPoints = Number(target.tomorrowPoints);
  }

  return res;
}

export function calcEuroEquivalent(points) {
  if (typeof points !== 'number' || Number.isNaN(points)) return null;
  return (points / 100).toFixed(2).replace('.', ',') + ' €';
}

export function calcEarnedPoints(currentBalance, previousBalance) {
  if (typeof currentBalance !== 'number' || typeof previousBalance !== 'number') return 0;
  return Math.max(0, currentBalance - previousBalance);
}

/**
 * Dismiss overlays, cookie consents, location switch modals and app download prompts.
 */
export const dismissModals = async (p) => {
  if (!p) return;
  // Cookie banner accept
  const cookieSelectors = [
    '#onetrust-accept-btn-handler',
    'button:has-text("Accepter")',
    'button:has-text("Tout accepter")',
    'button:has-text("Accept all")',
    'button:has-text("J\'accepte")',
    '[class*="cookie" i] button:has-text("Accepter")',
  ];
  for (const sel of cookieSelectors) {
    try {
      const btn = p.locator(sel).first();
      if (await btn.isVisible({ timeout: 500 })) {
        await btn.click({ force: true });
        log.info('Accepted cookies banner');
        break;
      }
    } catch {}
  }

  // Location / region switcher or app prompts
  const overlaySelectors = [
    'button:has-text("Continuer sur le site")',
    'button:has-text("Rester")',
    'button:has-text("Non merci")',
    'button:has-text("Continuer")',
    '[aria-label="close" i]',
    '[aria-label="Fermer" i]',
    '[class*="close" i][role="button"]',
    'div[class*="dialog" i] [class*="close" i]',
    'div[class*="modal" i] [class*="close" i]',
  ];
  for (const sel of overlaySelectors) {
    try {
      const btn = p.locator(sel).first();
      if (await btn.isVisible({ timeout: 500 })) {
        await btn.click({ force: true });
        log.info(`Dismissed modal overlay (${sel})`);
      }
    } catch {}
  }
};

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  log.section(`Joybuy (v${siteVersion('joybuy')})`);

  const db = await jsonDb('joybuy.json', { runs: [] });
  let userPointsNum = null;
  let balanceBefore = null;
  let earned = 0;
  let streakDays = null;
  let streak7 = null;
  let streak3 = null;
  let tomorrowPoints = null;
  let collected = false;
  let totalEuro = null;
  let checkInState = null;
  let buttonText = null;

  const profileDir = cfg.dir.browser + '-joybuy';
  const { fingerprint, headers, _persisted } = getOrCreateFingerprint(profileDir, () =>
    new FingerprintGenerator().getFingerprint({
      devices: ['mobile'],
      operatingSystems: ['android'],
    })
  );
  log.status('Fingerprint', _persisted ? 'loaded from cache' : 'fresh (saved for next run)');

  const { context, page } = await launchContext('joybuy', {
    profileDir,
    contextOptions: {
      userAgent: fingerprint.navigator.userAgent,
      viewport: {
        width: fingerprint.screen.width,
        height: fingerprint.screen.height,
      },
      extraHTTPHeaders: {
        'accept-language': headers['accept-language'] || 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
      },
    },
  });
  await new FingerprintInjector().attachFingerprintToPlaywright(context, { fingerprint, headers });

  context.setDefaultTimeout(cfg.debug ? 0 : cfg.timeout);

  // Intercept responses for points and check-in
  page.on('response', async res => {
    const url = res.url();
    if (!url.includes('joybuy') && !url.includes('joy-sourcing') && !url.includes('jd.com')) return;
    try {
      const contentType = res.headers()['content-type'] || '';
      if (contentType.includes('application/json') || contentType.includes('text/plain') || url.includes('color-api')) {
        const json = await res.json().catch(() => null);
        if (json) {
          const parsedApi = extractFromApiJson(url, json);
          if (parsedApi.userPointsNum != null) userPointsNum = parsedApi.userPointsNum;
          if (parsedApi.collected) collected = true;
          if (parsedApi.checkInState != null) checkInState = parsedApi.checkInState;
          if (parsedApi.buttonText) buttonText = parsedApi.buttonText;
          if (parsedApi.streakDays != null) streakDays = parsedApi.streakDays;
          if (parsedApi.tomorrowPoints != null) tomorrowPoints = parsedApi.tomorrowPoints;
        }
      }
    } catch {}
  });

  const urls = {
    coins: cfg.joybuy_page_url || 'https://m.joybuy.fr/joypoints-h5?hideTitle=true&compatInput=true',
  };

  const auth = async url => {
    const QUICK_WAIT_MS = 8000;
    const MAX_RELOADS = 2;
    let alreadyLoggedIn = false;

    for (let attempt = 0; attempt <= MAX_RELOADS; attempt++) {
      if (attempt === 0) {
        await gotoWithRetry(page, url, JOYBUY_NAV);
      } else {
        log.info(`Page stuck loading; reloading (attempt ${attempt}/${MAX_RELOADS})`);
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
      }

      await dismissModals(page);

      if (page.url().includes('/login') || page.url().includes('/signin')) {
        alreadyLoggedIn = false;
        break;
      }

      const pageState = await page.evaluate(CHECKIN_BTN_CSS => {
        const streamId = document.querySelector('meta[name="stream-page-id"]')?.getAttribute('content');
        const title = document.title || '';
        const hasPasswordInput = !!document.querySelector('input[type="password"]');
        const isLoginPage = /connectez-vous|sign[\s-]*in|log[\s-]*in/i.test(title) ||
                            streamId === 'NewLogin' ||
                            streamId === 'Login' ||
                            hasPasswordInput;

        const hasDailyBtn = !!document.querySelector(CHECKIN_BTN_CSS + ', [class*="DailyCheckin"] button');
        const hasCheckedContent = !!document.querySelector('[class*="DailyCheckin_checkedContent"], [class*="checkedContent"]');
        const hasPointsValue = !!document.querySelector('[class*="pointsValue"], [class*="pointsUnit"]');

        let checkInState = null;
        const scripts = Array.from(document.querySelectorAll('script'));
        for (const s of scripts) {
          const text = s.textContent || '';
          if (text.includes('checkInState')) {
            const m = text.match(/"checkInState":\s*(\d+)/);
            if (m) { checkInState = Number(m[1]); break; }
          }
        }

        return { isLoginPage, hasDailyBtn, hasCheckedContent, hasPointsValue, checkInState };
      }, CHECKIN_BTN_CSS).catch(() => null);

      if (pageState?.isLoginPage) {
        alreadyLoggedIn = false;
        break;
      }

      if (
        pageState?.checkInState === 1 ||
        pageState?.checkInState === 5 ||
        pageState?.hasDailyBtn ||
        pageState?.hasCheckedContent ||
        pageState?.hasPointsValue
      ) {
        alreadyLoggedIn = true;
        break;
      }

      const loginLocator = page.locator('input[type="password"], a[href*="/login"], a[href*="/signin"], button:has-text("Se connecter"), button:has-text("Connectez-vous")');
      const authLocator = page.locator(CHECKIN_BTN_SEL + ', [class*="DailyCheckin_checkedContent"], [class*="pointsValue"], [class*="pointsUnit"]');

      const which = await Promise.any([
        loginLocator.first().waitFor({ state: 'visible', timeout: QUICK_WAIT_MS }).then(() => 'login'),
        authLocator.first().waitFor({ state: 'visible', timeout: QUICK_WAIT_MS }).then(() => 'auth'),
      ]).catch(() => null);

      if (which === 'auth') {
        alreadyLoggedIn = true;
        break;
      }
      if (which === 'login') {
        alreadyLoggedIn = false;
        break;
      }

      if (attempt === MAX_RELOADS) {
        alreadyLoggedIn = false;
        break;
      }
    }

    if (!alreadyLoggedIn) {
      log.warn('Not logged in to Joybuy! Will wait up to 120s for authentication in browser/terminal...');
      context.setDefaultTimeout(120 * 1000);

      const email = cfg.joybuy_email || cfg.email || await prompt({ message: 'Enter Joybuy email' });
      if (!email) {
        throw new Error(
          'Joybuy session expired and no JOYBUY_EMAIL configured. Either log in interactively via the Sessions card in the panel (or noVNC), or set JOYBUY_EMAIL + JOYBUY_PASSWORD in data/config.env.'
        );
      }

      // Joybuy tags these buttons with a tracking id in data-exp that is the same
      // on every country site ("….continue" on the first step, "….login" on the
      // password step), so that comes first and the label is only a fallback.
      const clickLoginBtn = (spm, label) => page.evaluate(([id, rx]) => {
        const btns = Array.from(document.querySelectorAll('button')).filter(x => x.offsetParent !== null);
        const b = btns.find(x => new RegExp(`"spm":"[^"]*\\.${id}"`).test(x.getAttribute('data-exp') || ''))
          || btns.find(x => new RegExp(rx, 'i').test((x.innerText || '').trim()));
        if (!b) return false;
        b.click();
        return true;
      }, [spm, label]).catch(() => false);

      // Joybuy's redesigned login (stream-page-id=NewLogin) has no email input —
      // just a single text field labelled "E-mail/Téléphone". Fill it, then click
      // "Continuer" to advance to the password step. The locator click does not
      // trigger the SPA transition; a native click via page.evaluate does.
      const emailInput = page.locator('input[placeholder*="mail" i], input[placeholder*="téléphone" i], input[type="email"], input[name*="email" i], input[id*="email" i]').first();
      if (await emailInput.isVisible({ timeout: 5000 }).catch(() => false)) {
        await emailInput.fill(email);
        await emailInput.blur();
        // Click "Continuer" via a native click so the SPA actually advances.
        // Whole-label match, so "Continuer avec Google" and other social-login
        // buttons can never be picked by mistake.
        const advanced = await clickLoginBtn('continue', '^(continuer|suivant|next|continue)$');
        if (!advanced) {
          const nextBtn = page.locator('button:has-text("Continuer"), button:has-text("Suivant"), button:has-text("Next"), button:has-text("Continue")').first();
          if (await nextBtn.isVisible({ timeout: 2000 }).catch(() => false)) await nextBtn.click({ force: true });
        }
        await page.waitForTimeout(1500);
      }

      const password = cfg.joybuy_password || cfg.password || await prompt({ type: 'password', message: 'Enter Joybuy password' });
      if (password) {
        const pwdInput = page.locator('input[type="password"]').first();
        if (await pwdInput.isVisible({ timeout: 5000 }).catch(() => false)) {
          await pwdInput.fill(password);
          // Native click so the SPA submits.
          const submitted = await clickLoginBtn('login', '^(se connecter|sign in|log in)$');
          if (!submitted) {
            const submitBtn = page.locator('button:has-text("Se connecter"), button:has-text("Sign in"), button:has-text("Log in"), button[type="submit"]').first();
            if (await submitBtn.isVisible({ timeout: 2000 }).catch(() => false)) await submitBtn.click({ force: true });
          }
        }
      }

      const captchaCheck = async () => {
        const hasFrame = page.frames().some(f => /captcha|security|verify|slider|punish/i.test(f.url() || ''));
        if (hasFrame) return true;
        return page.locator('text=/slide.*verify|drag.*slider|glisser.*vérifier/i').first().isVisible().catch(() => false);
      };

      // The login page's returnUrl also contains "joypoints", so look at the path.
      const onPointsPage = () => {
        try {
          return new URL(page.url()).pathname.includes('joypoints');
        } catch {
          return false;
        }
      };
      // Signing in takes a few seconds: wait until it lands or a captcha shows.
      for (let i = 0; i < 30 && !onPointsPage() && !await captchaCheck(); i++) await page.waitForTimeout(500);

      if (await captchaCheck()) {
        const solved = await awaitUserCaptchaSolve(page, {
          service: 'joybuy',
          label: 'slider after login',
          captchaCheck,
        });
        if (!solved) {
          const e = new Error('Joybuy verification slider not completed within timeout');
          e.code = 'CAPTCHA_BLOCKED';
          throw e;
        }
      }

      if (!onPointsPage()) {
        await gotoWithRetry(page, url, JOYBUY_NAV);
      }
      // The check-in card renders after navigation; coins() reads it right away.
      await page.locator(CHECKIN_BTN_SEL + ', [class*="checkedContent"], [class*="pointsValue"]').first()
        .waitFor({ state: 'visible', timeout: QUICK_WAIT_MS }).catch(() => {});

      context.setDefaultTimeout(cfg.debug ? 0 : cfg.timeout);
      // Only report success once we actually landed on the JoyPoints page; the
      // old code logged this unconditionally, hiding a failed login behind a
      // false "Logged in!" (the unknown-state dump then followed anyway).
      if (onPointsPage()) {
        log.ok('Logged in to Joybuy!');
      } else {
        log.warn('Joybuy login may not have completed — not on the JoyPoints page yet.');
      }
    }
  };

  let failureScreenshot = null;
  const dumpUnknownState = async ({ checkInState, parsed, isBtnVisible, currentBtnText, hasCheckedContent }) => {
    try {
      const dir = resolve(cfg.dir.screenshots, 'joybuy');
      if (dir) {
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `state-unknown_${filenamify(datetime())}.png`);
        await page.screenshot({ path: file, fullPage: true, timeout: 15000 });
        failureScreenshot = file;
        log.info(`Screenshot: ${file}`);
      }
    } catch (e) {
      log.info(`Screenshot failed: ${String(e?.message || e).split('\n')[0]}`);
    }
    let host = '';
    try { host = new URL(page.url()).host; } catch {}
    log.info(`Page: ${host || 'unknown'}, title "${(await page.title().catch(() => '')).slice(0, 80)}"`);
    log.info(`State: checkInState=${checkInState ?? 'none'} (SSR ${parsed?.checkInState ?? 'none'}), buttonText="${(parsed?.buttonText || '').slice(0, 80)}", button visible=${isBtnVisible} "${String(currentBtnText || '').slice(0, 80)}", checked marker=${hasCheckedContent}`);
    const buttons = await page.evaluate(() => Array.from(document.querySelectorAll('button, [role=button]'))
      .filter(b => b.offsetParent !== null)
      .map(b => (b.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60))
      .filter(Boolean)
      .slice(0, 12)).catch(() => []);
    log.info(`Visible buttons (${buttons.length}): ${buttons.map(t => `"${t}"`).join(', ') || 'none'}`);
    const checkinClasses = await page.evaluate(() => Array.from(new Set(
      Array.from(document.querySelectorAll('[class*="heck"]'))
        .flatMap(el => String(el.className || '').split(/\s+/))
        .filter(c => /check/i.test(c))
    )).slice(0, 15)).catch(() => []);
    log.info(`Check-in classes: ${checkinClasses.join(' ') || 'none'}`);
  };

  const coins = async () => {
    log.info('Collecting JoyPoints...');
    await dismissModals(page);

    // 1. Initial parse from SSR hydration / DOM
    let pageHtml = await page.content().catch(() => '');
    let parsed = parseJoybuyHtml(pageHtml);

    if (parsed.userPointsNum != null) {
      userPointsNum = parsed.userPointsNum;
      if (balanceBefore == null) balanceBefore = parsed.userPointsNum;
    }
    if (parsed.totalEuro) totalEuro = parsed.totalEuro;
    if (parsed.streakDays != null) streakDays = parsed.streakDays;
    if (parsed.streak7) streak7 = parsed.streak7;
    if (parsed.streak3) streak3 = parsed.streak3;
    if (parsed.tomorrowPoints != null) tomorrowPoints = parsed.tomorrowPoints;
    if (parsed.checkInState != null) checkInState = parsed.checkInState;
    if (parsed.buttonText) buttonText = parsed.buttonText;

    // 2. Locate the specific daily check-in button (old DailyCheckin card or
    // the CheckInCard redesign, see CHECKIN_BTN_SEL)
    const checkInBtn = page.locator([
      CHECKIN_BTN_SEL,
      'button:has-text("connexion")',
      'button:has-text("Pointage")',
    ].join(', ')).first();

    // Live DOM reads of the button + balance. The redesign carries no
    // checkInState / buttonText in the page source, so these are the only
    // signals it gives. `disabled` is read PRE-click (state signal) or after a
    // reload (fresh render), never in a post-click race.
    const readBtn = async () => {
      const visible = await checkInBtn.isVisible({ timeout: 5000 }).catch(() => false);
      if (!visible) return { visible: false, text: '', disabled: false };
      const info = await checkInBtn.evaluate(el => {
        const b = el.matches('button') ? el : (el.querySelector('button') || el);
        return {
          text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
          disabled: !!(b.disabled || b.getAttribute('aria-disabled') === 'true' || /disabled/i.test(String(b.className || ''))),
        };
      }).catch(() => ({ text: '', disabled: false }));
      return { visible: true, ...info };
    };
    const readDomPoints = () => page.evaluate(() => {
      const el = document.querySelector('[class*="pointsValue"]');
      const num = el ? el.textContent.replace(/[^0-9]/g, '') : '';
      return num ? Number(num) : null;
    }).catch(() => null);

    let btn = await readBtn();
    // The button can render disabled until React hydration finishes.
    if (btn.visible && btn.disabled) {
      await page.waitForTimeout(4000);
      btn = await readBtn();
    }
    const isBtnVisible = btn.visible;
    let currentBtnText = btn.text || buttonText || '';

    if (balanceBefore == null) {
      const domPts = await readDomPoints();
      if (domPts != null) {
        balanceBefore = domPts;
        if (userPointsNum == null) userPointsNum = domPts;
      }
    }

    // Check if the checkmark icon is rendered inside the button (rendered only when SIGNED)
    const hasCheckedContent = await page.locator('[class*="DailyCheckin_checkedContent"], [class*="checkedContent"]').first().isVisible({ timeout: 500 }).catch(() => false);
    // The redesigned page can render "Revenez demain pour plus de récompenses"
    // (already checked in) on a non-button element when the check-in button is
    // absent. Scan the check-in card's text so that state is recognised without
    // a visible button. Card only, never the whole page: a false "signed" here
    // silently skips the day's check-in. (Ported from #206, Blackbol.)
    const cardText = await page.locator('[class*="CheckInCard"], [class*="CalenderCard"], [class*="DailyCheckin"]').first()
      .textContent({ timeout: 1000 }).catch(() => '');
    const cardSignedText = CARD_SIGNED_RX.test(String(cardText || '').replace(/\s+/g, ' '));
    const hasTomorrowText = SIGNED_TEXT_RX.test(currentBtnText) || cardSignedText;
    const isSignedState = checkInState === 5 || parsed.isAlreadyDone;
    // Only trusted when the page gives no checkInState (redesign); the old
    // layout's state 1 means claimable even if the button renders disabled.
    const btnDisabled = isBtnVisible && btn.disabled && checkInState == null && !parsed.isClaimable;

    // Already signed if SSR state is SIGNED (5), button text says "Demain..." /
    // "Pointé", the checkmark icon is present, or the button stays disabled.
    const alreadySigned = isSignedState || hasTomorrowText || hasCheckedContent || btnDisabled;

    if (alreadySigned) {
      collected = false;
      log.info(`Already checked in today! (${currentBtnText || 'Already checked in'}${btnDisabled && !hasTomorrowText ? ', button disabled' : ''})`);
    } else if (isBtnVisible || checkInState === 1 || parsed.isClaimable) {
      log.info(`Found claimable check-in button (${currentBtnText || 'Daily check-in'}), clicking...`);
      const textBefore = currentBtnText;

      // Record check-in-looking API calls so an unconfirmed click shows which
      // endpoint the redesigned page uses.
      const checkinCalls = [];
      const onCheckinResponse = res => {
        const u = res.url();
        if (/check_?in|sign/i.test(u) && !/\.(js|css|png|jpe?g|svg|webp|woff2?)(\?|$)/i.test(u)) {
          try { const x = new URL(u); checkinCalls.push(`${x.host}${x.pathname}${x.searchParams.get('functionId') ? '?functionId=' + x.searchParams.get('functionId') : ''} ${res.status()}`); } catch {}
        }
      };
      page.on('response', onCheckinResponse);

      const checkinResponsePromise = page.waitForResponse(
        res => res.url().includes('user_mission_daily_checkin') && res.status() === 200,
        { timeout: 8000 }
      ).catch(() => null);

      try {
        await checkInBtn.click({ timeout: 5000 });
      } catch (clickErr) {
        log.warn(`Direct click warning: ${clickErr.message}, trying force click...`);
        await checkInBtn.click({ force: true }).catch(() => {});
      }

      const checkinRes = await checkinResponsePromise;
      if (checkinRes) {
        const checkinJson = await checkinRes.json().catch(() => null);
        if ((checkinJson?.code === '200' || checkinJson?.code === 200) && (checkinJson?.data?.result || checkinJson?.result)) {
          collected = true;
          log.ok('Daily check-in API returned success!');
        }
      }

      log.info('Refreshing page to update balance & streak counters...');
      // Small pause to allow backend database to commit the check-in transaction
      await page.waitForTimeout(2000);
      page.off('response', onCheckinResponse);

      // Reload page to obtain fresh SSR state (updated points, streak counters, tomorrow reward)
      try {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 15000 });
        await dismissModals(page);
        await page.waitForTimeout(1000);
      } catch (reloadErr) {
        log.warn(`Page reload notice: ${reloadErr.message}; falling back to DOM/API extraction`);
      }

      // Re-read page content from the freshly loaded SSR payload
      pageHtml = await page.content().catch(() => '');
      parsed = parseJoybuyHtml(pageHtml);
      if (parsed.userPointsNum != null) userPointsNum = parsed.userPointsNum;
      else {
        const domPts = await readDomPoints();
        if (domPts != null) userPointsNum = domPts;
      }
      if (parsed.totalEuro) totalEuro = parsed.totalEuro;
      if (parsed.streakDays != null) streakDays = parsed.streakDays;
      if (parsed.streak7) streak7 = parsed.streak7;
      if (parsed.streak3) streak3 = parsed.streak3;
      if (parsed.tomorrowPoints != null) tomorrowPoints = parsed.tomorrowPoints;
      if (parsed.checkInState === 5 || parsed.isAlreadyDone) {
        collected = true;
      }

      // Redesigned page: confirm from the balance or the re-rendered button.
      if (!collected) {
        const after = await readBtn();
        const balanceUp = typeof balanceBefore === 'number' && typeof userPointsNum === 'number' && userPointsNum > balanceBefore;
        const btnChanged = after.visible && (after.disabled || SIGNED_TEXT_RX.test(after.text) || (!!textBefore && !!after.text && after.text !== textBefore));
        if (balanceUp || btnChanged) {
          collected = true;
          log.ok(`Check-in confirmed by ${balanceUp ? `balance ${balanceBefore} → ${userPointsNum}` : `button now "${after.text}"${after.disabled ? ' (disabled)' : ''}`}`);
        }
      }

      // Check-in success must be confirmed by API response, signed state, balance or button change after reload
      if (!collected) {
        log.info(`Check-in API calls seen: ${checkinCalls.slice(0, 6).join(', ') || 'none'}`);
        await dumpUnknownState({ checkInState, parsed, isBtnVisible, currentBtnText, hasCheckedContent });
        throw new Error('Joybuy daily check-in was not confirmed after clicking check-in button (API did not return success and reloaded page is not in signed state)');
      }
      log.ok('Joybuy daily check-in confirmed!');
    } else {
      // Log what the page actually showed BEFORE throwing, so the panel's
      // diagnostic capture (25 lines of pre-context) carries it into the
      // GitHub report, and keep a screenshot for the failure notification.
      // The detection above was built against joybuy.fr only (#192/#193).
      await dumpUnknownState({ checkInState, parsed, isBtnVisible, currentBtnText, hasCheckedContent });
      throw new Error('Joybuy check-in state could not be determined: neither claimable button nor signed state found');
    }

    // DOM fallbacks if values are still null
    if (userPointsNum == null) {
      try {
        const domPoints = await page.evaluate(() => {
          const el = document.querySelector('[class*="pointsValue"]');
          if (el) {
            const num = el.textContent.replace(/[^0-9]/g, '');
            if (num) return Number(num);
          }
          return null;
        });
        if (domPoints != null) userPointsNum = domPoints;
      } catch {}
    }

    // DOM fallbacks for streaks if missing
    if (streak7 == null || streak3 == null) {
      try {
        const domStreaks = await page.evaluate(() => {
          const blocks = Array.from(document.querySelectorAll('[class*="statBlock"], [class*="StatBlock"]'));
          const found = {};
          for (const b of blocks) {
            const title = b.querySelector('[class*="statTitle"], [class*="StatTitle"]')?.textContent || '';
            const progress = b.querySelector('[class*="progressText"], [class*="ProgressText"]')?.textContent || '';
            if (/7\s*jours/i.test(title) && progress) found.s7 = progress.trim();
            if (/3\s*jours/i.test(title) && progress) found.s3 = progress.trim();
          }
          return found;
        });
        if (domStreaks.s7 && !streak7) streak7 = domStreaks.s7;
        if (domStreaks.s3 && !streak3) streak3 = domStreaks.s3;
      } catch {}
    }

    if (streakDays == null && streak7) {
      const m = streak7.match(/(\d+)/);
      if (m) streakDays = Number(m[1]);
    } else if (streakDays == null && streak3) {
      const m = streak3.match(/(\d+)/);
      if (m) streakDays = Number(m[1]);
    }

    // DOM fallback for tomorrow reward if missing
    if (tomorrowPoints == null) {
      try {
        const domTmrw = await page.evaluate(CHECKIN_BTN_CSS => {
          const btn = document.querySelector(CHECKIN_BTN_CSS);
          if (btn) {
            const m = btn.textContent.match(/Demain.*?\+\s*(\d+)/i);
            if (m) return Number(m[1]);
          }
          return null;
        }, CHECKIN_BTN_CSS);
        if (domTmrw != null) tomorrowPoints = domTmrw;
      } catch {}
    }

    if ((!totalEuro || !totalEuro.includes('€')) && userPointsNum != null) {
      totalEuro = calcEuroEquivalent(userPointsNum);
    }

    log.status('JoyPoints balance', userPointsNum != null ? userPointsNum : 'N/A');
    if (streakDays != null) {
      const streakDetails = [
        streak7 ? `7d: ${streak7}` : null,
        streak3 ? `3d: ${streak3}` : null,
      ].filter(Boolean).join(', ');
      log.status('Streak', `${streakDays} days${streakDetails ? ` (${streakDetails})` : ''}`);
    }
    if (tomorrowPoints != null) log.status('Tomorrow reward', `${tomorrowPoints} points`);
    if (totalEuro) log.status('Euro value', totalEuro);
  };

  async function recordRun() {
    if (userPointsNum == null && streakDays == null && !collected) return;
    const entry = {
      at: datetime(),
      balance: userPointsNum,
      streak: streakDays,
      streak7,
      streak3,
      tomorrow: tomorrowPoints,
      collected,
      totalEuro,
      earned,
    };

    db.data.runs.push(entry);
    if (db.data.runs.length > 500) db.data.runs = db.data.runs.slice(-500);

    try {
      await db.write();
    } catch (e) {
      log.warn(`joybuy: db.write failed: ${e.message}`);
    }
  }

  try {
    await auth(urls.coins);
    await coins();
    console.log();

    const prevRun = (db.data.runs || []).filter(r => typeof r.balance === 'number').slice(-1)[0];
    if (collected) {
      if (typeof balanceBefore === 'number' && typeof userPointsNum === 'number') {
        earned = calcEarnedPoints(userPointsNum, balanceBefore);
      } else if (prevRun && typeof userPointsNum === 'number' && typeof prevRun.balance === 'number') {
        earned = calcEarnedPoints(userPointsNum, prevRun.balance);
      } else {
        earned = 0;
      }
    } else {
      earned = 0;
    }

    log.summary({
      siteId: 'joybuy',
      claimed: 0,
      skipped: 0,
      display: 'pointsEarned',
      pointsEarned: earned,
      coins: userPointsNum || 0,
    });
  } catch (error) {
    process.exitCode ||= 1;
    log.exception(error);
    const msg = error && error.message ? error.message.split('\n')[0] : String(error);
    await notify(`Joybuy failed: ${msg}`, { kind: 'error', ...(failureScreenshot ? { screenshot: failureScreenshot } : {}) }).catch(() => {});
  }

  await recordRun();

  // End-of-run notification
  {
    const fmt = n => Number(n).toLocaleString('en-US');
    const parts = [];
    if (earned > 0) parts.push(`+${fmt(earned)} JoyPoints`);
    else if (collected) parts.push('daily JoyPoints collected');
    else if (typeof userPointsNum === 'number') parts.push('already collected today');

    if (typeof userPointsNum === 'number') parts.push(`balance: ${fmt(userPointsNum)} (${totalEuro || ''})`.trim());
    if (typeof streakDays === 'number') {
      const details = [streak7 ? `7d: ${streak7}` : null, streak3 ? `3d: ${streak3}` : null].filter(Boolean).join(' / ');
      parts.push(`streak: ${fmt(streakDays)} days${details ? ` [${details}]` : ''}`);
    }

    if (parts.length) {
      const tail = (typeof tomorrowPoints === 'number') ? ` (+${fmt(tomorrowPoints)} tomorrow)` : '';
      await notify(`Joybuy: ${parts.join(', ')}${tail}`, { kind: 'summary' })
        .catch(e => log.warn(`joybuy notify failed: ${e.message.split('\n')[0]}`));
    }
  }

  if (page.video()) log.info(`Recorded video: ${await page.video().path()}`);
  await context.close();
}
