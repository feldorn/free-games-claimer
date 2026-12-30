import http from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { watch, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { datetime, notify, jsonDb, normalizeTitle, cleanProfileLocks, readDigestBuffer, markDigestFlushed, stripGpTail, dataDir, rootDir, isNetworkErrorMessage, isUserSetupErrorMessage } from '#src/util.js';
import { usedCodeInGogLibrary, GOG_USED_NOT_FOUND } from '#src/gog-titles.js';
import { launchContext } from '#src/browser.js';
import { epicImportMissingSessionReason } from '#src/epic-session.js';
import { cfg } from '#src/config.js';
import { describeConfig, patchConfig, describeEnv, getSchedulerConfig, CONFIG_FILE_PATH, readConfigFile, writeConfigFile, setByPath as cfgSetByPath, deleteByPath as cfgDeleteByPath } from '#src/app-config.js';
import { SITES as SITE_REGISTRY, getLoginSitesById, getClaimScriptOrder, getLinkedActiveMap, getClaimDbFiles, getServiceRows, normalizeClaimCommand } from '#src/sites.js';
import { fetchGamerPowerGiveaways, filterFor as filterGpFor, COLLECTOR_PATTERNS as GP_COLLECTOR_PATTERNS, GP_TITLE_HINTS } from '#src/gamerpower.js';
import { fetchFGFPosts, filterFor as filterFgfFor, cleanTitle as fgfCleanTitle, COLLECTOR_TITLE_PATTERNS as FGF_COLLECTOR_PATTERNS } from '#src/freegamefindings.js';
import { WATCHER_SOURCES, SOURCE_PRIORITY, loadAllWatcherProducts } from '#src/discoveries.js';
import { themeRootCss } from '#src/panel/theme-tokens.js';
import { listThemes, getTheme, themeCss, saveTheme, saveCssTheme, deleteTheme, THEME_ID_RE } from '#src/panel/theme-store.js';
import { pollGithubReplies, getWatchState as getGithubWatchState, markIssueRead as markGithubIssueRead } from '#src/github-watch.js';

const PANEL_PORT = Number(process.env.PANEL_PORT) || 7080;
const NOVNC_PORT = process.env.NOVNC_PORT || 6080;
// Optional explicit override for the noVNC iframe URL — needed when noVNC
// lives behind a reverse proxy at a different hostname/path than the panel
// (e.g. Traefik routing /panel to fgc.example.com and /novnc to
// browser.example.com — the default `<panel-host>:6080` construction
// can't reach it). When set, buildNovncUrl() returns this verbatim and
// skips host/port assembly. Issue #20.
const NOVNC_URL = (process.env.NOVNC_URL || '').replace(/\/+$/, '');

// v2.12.2 (jcubby86 #155): shared filter for Prime pending-redeem entries.
// Extracted from three previously-duplicated copies in this file so drift
// stops happening (v2.12.2 fixed a bug where all three copies included
// `claimed`, hiding DOOM Eternal + similar from the Alerts tab / HA
// sensors while the daily Prime run kept notifying about them). Must stay
// in sync with prime-gaming.js + gog.js `/redeemed|expired|invalid|dismissed/i`.
// v2.12.36 (#188/#155): this used to also match `retries exhausted`, but
// prime-gaming.js keeps notifying about those GOG codes every day, so the
// Alerts tab hid exactly the entries the user had no other way to silence.
// `claimed, redeem retries exhausted` is NOT terminal here.
//
// Filed under feedback_no_local_shadow_of_shared_helper — regex drift
// across duplicated logic. Also see feedback_check_both_code_paths.
const PRIME_PENDING_TERMINAL_RX = /redeemed|expired|invalid|dismissed/i;
// v2.11.12: legacy env-plaintext still supported. The panel bcrypt-hashes
// it at boot into a memory-only variable; Settings-configured hash in
// config.json takes precedence when both are set. `VNC_PASSWORD` fallback
// preserved for the historical composed-together deployment.
const ENV_PANEL_PASSWORD = process.env.PANEL_PASSWORD || process.env.VNC_PASSWORD || '';
const BASE_PATH = cfg.base_path; // e.g. "/free-games" when behind a subfolder proxy, or ""
const PUBLIC_URL = cfg.public_url || `http://localhost:${PANEL_PORT}${BASE_PATH}`;
const APP_VERSION = (() => {
  try { return JSON.parse(readFileSync(rootDir('package.json'), 'utf8')).version || ''; }
  catch { return ''; }
})();

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

// ─── Web-UI auth (v2.11.12) ────────────────────────────────────────────
// Precedence: config.json panel.passwordHash > env PANEL_PASSWORD > off.
// Env plaintext is hashed at boot into `runtimeEnvHash` — never stored on
// disk. Live `activeHash` is a getter that re-reads config each call so
// the panel picks up Settings-tab changes without a restart (per landmine
// `feedback_stale_cfg_use_describeconfig`).
const SESSIONS_FILE = dataDir('panel-sessions.json');
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;      // 24h
const SESSION_SLIDE_MS = 60 * 60 * 1000;          // renew if lastUsed > 1h ago
const AUTH_MAX_FAILS = 5;
const AUTH_LOCKOUT_MS = 15 * 60 * 1000;

let runtimeEnvHash = '';
if (ENV_PANEL_PASSWORD) {
  try { runtimeEnvHash = bcrypt.hashSync(ENV_PANEL_PASSWORD, 10); }
  catch (e) { console.error(`[${datetime()}] Failed to hash env PANEL_PASSWORD: ${e.message}`); }
}

// Read the config-layer hash live. Returns '' when unset.
function configHash() {
  try { return describeConfig().effective?.panel?.passwordHash ? _readConfigHashRaw() : ''; }
  catch { return ''; }
}
// describeConfig redacts panel.passwordHash to a boolean; go to disk for
// the real hash. Cache is lightweight — bcrypt.compare dominates.
function _readConfigHashRaw() {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_FILE_PATH, 'utf8'));
    return String(raw?.panel?.passwordHash || '');
  } catch { return ''; }
}

// The hash actually used to gate the panel this instant. config > env > ''.
function activeHash() {
  const c = _readConfigHashRaw();
  if (c) return c;
  return runtimeEnvHash;
}
function authIsActive() { return !!activeHash(); }
function authSource() {
  if (_readConfigHashRaw()) return 'config';
  if (runtimeEnvHash) return 'env';
  return 'none';
}

// Session store — persisted so container restarts don't invalidate
// browser cookies. Shape: { <token>: {createdAt, lastUsed} }.
let sessions = {};
try {
  if (existsSync(SESSIONS_FILE)) {
    const parsed = JSON.parse(readFileSync(SESSIONS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const now = Date.now();
      for (const [tok, meta] of Object.entries(parsed)) {
        if (meta && typeof meta === 'object' && (now - (meta.lastUsed || 0)) < SESSION_TTL_MS) {
          sessions[tok] = { createdAt: meta.createdAt || now, lastUsed: meta.lastUsed || now };
        }
      }
    }
  }
} catch (e) { console.error(`[${datetime()}] Sessions load failed: ${e.message}`); }

let sessionsDirty = false;
function persistSessionsSoon() { sessionsDirty = true; }
setInterval(() => {
  if (!sessionsDirty) return;
  sessionsDirty = false;
  try {
    const dir = path.dirname(SESSIONS_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(SESSIONS_FILE, JSON.stringify(sessions), { mode: 0o600 });
  } catch (e) { console.error(`[${datetime()}] Sessions flush failed: ${e.message}`); }
}, 5 * 60 * 1000).unref();

function generateToken() {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  sessions[token] = { createdAt: now, lastUsed: now };
  persistSessionsSoon();
  return token;
}

function invalidateAllSessions() {
  sessions = {};
  persistSessionsSoon();
}

function invalidateToken(token) {
  if (sessions[token]) { delete sessions[token]; persistSessionsSoon(); }
}

function tokenValid(token) {
  const meta = sessions[token];
  if (!meta) return false;
  if (Date.now() - meta.lastUsed > SESSION_TTL_MS) { invalidateToken(token); return false; }
  return true;
}

// Called from every authenticated request path. Returns whether the token
// should be re-issued (Set-Cookie again) with a fresh Max-Age, i.e. sliding
// renewal — we only rewrite the cookie when the last-used stamp has drifted
// past SESSION_SLIDE_MS to avoid Set-Cookie on every request.
function touchToken(token) {
  const meta = sessions[token];
  if (!meta) return false;
  const now = Date.now();
  if (now - meta.lastUsed < SESSION_SLIDE_MS) { meta.lastUsed = now; return false; }
  meta.lastUsed = now;
  persistSessionsSoon();
  return true;
}

// Rate limit on /api/auth by client IP. Simple in-memory Map, hour-purged.
const authFailMap = new Map(); // ip → { fails, blockedUntil }
function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}
function authLockoutRemainingMs(ip) {
  const rec = authFailMap.get(ip);
  if (!rec) return 0;
  const remain = rec.blockedUntil - Date.now();
  return remain > 0 ? remain : 0;
}
function recordAuthFail(ip) {
  const rec = authFailMap.get(ip) || { fails: 0, blockedUntil: 0 };
  rec.fails += 1;
  if (rec.fails >= AUTH_MAX_FAILS) rec.blockedUntil = Date.now() + AUTH_LOCKOUT_MS;
  authFailMap.set(ip, rec);
}
function recordAuthSuccess(ip) { authFailMap.delete(ip); }
setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of authFailMap.entries()) {
    if (rec.blockedUntil && rec.blockedUntil < now) authFailMap.delete(ip);
  }
}, 60 * 60 * 1000).unref();

// Should the Secure cookie flag be set? True when the request or the
// configured PUBLIC_URL says HTTPS. Best-effort — reverse proxies must set
// X-Forwarded-Proto (documented in docs/PANEL.md).
function shouldMarkSecure(req) {
  const xfp = req?.headers?.['x-forwarded-proto'];
  if (xfp && String(xfp).toLowerCase().includes('https')) return true;
  if (typeof PUBLIC_URL === 'string' && PUBLIC_URL.toLowerCase().startsWith('https://')) return true;
  return false;
}
function sessionCookie(token, req, { clear = false } = {}) {
  const parts = [`fgc_token=${clear ? '' : token}`, `Path=/`, `HttpOnly`, `SameSite=Strict`];
  parts.push(clear ? 'Max-Age=0' : `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
  if (shouldMarkSecure(req)) parts.push('Secure');
  return parts.join('; ');
}

// Extract token from cookie or Authorization: Bearer header.
function extractToken(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/fgc_token=([a-f0-9]+)/);
  if (match) return match[1];
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) return auth.slice(7);
  return '';
}

// NOTE on CSRF: cookie is `SameSite=Strict`, which fully blocks
// cross-site POST/GET from third-party origins. That covers the CSRF
// threat model for this single-user tool. Explicit CSRF tokens deferred.
function isAuthenticated(req) {
  if (!authIsActive()) return true;
  const token = extractToken(req);
  if (!token) return false;
  return tokenValid(token);
}

// Active panel theme id, live-read so a Settings change applies without a
// restart. Falls back to 'default' when the configured theme is missing.
function activeThemeId() {
  try {
    const id = describeConfig().effective?.panel?.theme || 'default';
    return getTheme(id) ? id : 'default';
  } catch { return 'default'; }
}

// Default theme tokens, injected at the top of both stylesheets.
const THEME_ROOT_CSS = themeRootCss();

const LOGIN_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Sign in — Feldorn's Free Games Claimer</title>
<link rel="icon" type="image/x-icon" href="${BASE_PATH}/favicon.ico">
<link rel="icon" type="image/png" sizes="32x32" href="${BASE_PATH}/assets/icon-32.png">
<style>
${THEME_ROOT_CSS}
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: var(--font-ui); background: var(--surface-8); color: var(--text-25); height: 100vh; display: flex; align-items: center; justify-content: center; }
  .login-box { background: var(--surface-16); padding: 40px; border-radius: var(--radius-2xl); border: 1px solid var(--border-5); width: 360px; text-align: center; }
  .login-box h1 { color: var(--brand); margin-bottom: 8px; font-size: calc(22px * var(--font-scale)); }
  .login-box p { color: var(--text-8); margin-bottom: 24px; font-size: calc(14px * var(--font-scale)); }
  .login-box input { width: 100%; padding: 10px 14px; border-radius: var(--radius-md); border: 1px solid var(--border-5); background: var(--surface-8); color: var(--text-25); font-size: calc(14px * var(--font-scale)); margin-bottom: 16px; }
  .login-box input:disabled { opacity: 0.6; }
  .login-box button { width: 100%; padding: 10px; border-radius: var(--radius-md); border: none; background: var(--danger-12); color: var(--on-danger); font-size: calc(14px * var(--font-scale)); font-weight: 600; cursor: pointer; }
  .login-box button:hover:not(:disabled) { background: var(--danger-11); }
  .login-box button:disabled { opacity: 0.6; cursor: not-allowed; }
  .error { color: var(--danger-12); font-size: calc(13px * var(--font-scale)); margin-bottom: 12px; min-height: 18px; }
</style>
<link rel="stylesheet" id="themeCss" href="${BASE_PATH}/theme.css">
<script>
  // ?theme=default skips the custom theme: the escape hatch when a theme
  // makes the panel unreadable. No regex here (PANEL_HTML template escapes).
  try {
    if (new URLSearchParams(location.search).get('theme') === 'default') {
      var tl = document.getElementById('themeCss');
      if (tl) tl.remove();
      document.documentElement.dataset.themeBypass = '1';
    }
  } catch (e) {}
</script></head><body>
<div class="login-box">
  <h1>Free Games Claimer</h1>
  <p>Enter the panel password to continue.</p>
  <div class="error" id="error"></div>
  <input type="password" id="pw" placeholder="Password" autofocus>
  <button id="btn" onclick="login()">Login</button>
</div>
<script>
var basePath = ${JSON.stringify(BASE_PATH || '')};
var errEl = document.getElementById('error');
var pwEl  = document.getElementById('pw');
var btn   = document.getElementById('btn');
pwEl.addEventListener('keydown', function(e){ if (e.key === 'Enter') login(); });
function nextTarget() {
  var m = location.search.match(/[?&]next=([^&]*)/);
  if (!m) return basePath + '/';
  var raw = decodeURIComponent(m[1]);
  // Only allow same-origin, absolute paths starting with basePath so a
  // crafted ?next=https://evil/ or ?next=//evil.com can't bounce a user
  // there after login.
  if (raw.startsWith(basePath + '/') && !raw.startsWith('//')) return raw;
  return basePath + '/';
}
async function login() {
  var pw = pwEl.value;
  btn.disabled = true; pwEl.disabled = true; errEl.textContent = '';
  try {
    var r = await fetch(basePath + '/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw }),
    });
    var j = await r.json().catch(function(){ return {}; });
    if (r.ok && j.success) { location.href = nextTarget(); return; }
    if (r.status === 429) {
      errEl.textContent = j.error || 'Too many attempts — try again later.';
    } else {
      errEl.textContent = 'Incorrect password.';
    }
  } catch (e) {
    errEl.textContent = 'Network error — try again.';
  } finally {
    btn.disabled = false; pwEl.disabled = false; pwEl.focus(); pwEl.select();
  }
}
</script></body></html>`;

// SITES is sourced from src/sites.js (Phase 0 of the engine refactor —
// issue #11). The local binding is the login-capable subset, matching the
// previous shape (id-keyed object containing only services with a
// checkLogin function). Future commits migrate CLAIM_SCRIPT_ORDER,
// activeServices(), CONFIG_SCHEMA, SERVICE_ROWS, etc. to derive from the
// full registry too.
const SITES = getLoginSitesById();

let activeBrowser = null;
const siteStatus = {};
for (const id of Object.keys(SITES)) {
  siteStatus[id] = { status: 'unknown', user: null, checkedAt: null };
}

async function launchSite(siteId) {
  // launchSite may legitimately replace an existing activeBrowser, so we allow
  // that case and closeBrowser() below. Any other busy reason is a hard error.
  const busy = browserBusy({ allowActiveBrowser: true });
  if (busy) throw new Error(`Cannot launch browser — ${busy}.`);
  // If the *same* site is already open, treat the request as idempotent and
  // re-use the existing context. Mobile push clients (Pushover, Apple Mail,
  // etc.) commonly re-fire a tap as two HTTP requests; without this guard
  // the second request closed the first browser and opened a fresh one,
  // orphaning the verify the user was about to do — observed 2026-05-25
  // when two ?login=epic-games hits 2 s apart left the second context
  // dangling and blocked MS for the rest of the morning.
  if (activeBrowser && activeBrowser.siteId === siteId) {
    const site = SITES[siteId];
    console.log(`[${datetime()}] Browser already open for ${site.name} — reusing existing session.`);
    return { success: true, site: siteId, name: site.name, reused: true };
  }
  if (activeBrowser) {
    await closeBrowser();
  }
  const site = SITES[siteId];
  if (!site) throw new Error(`Unknown site: ${siteId}`);
  syncLiveSiteUrls();

  console.log(`[${datetime()}] Launching browser for ${site.name}...`);

  const { context, page } = await launchContext(siteId, {
    profileDir: site.browserDir,
    record: false,
    sigint: false, // panel owns the browser lifecycle (activeBrowser / closeBrowser)
    contextOptions: { headless: false, ...(site.contextOptions || {}) },
  });

  context.setDefaultTimeout(0);

  if (!site.contextOptions?.viewport) await page.setViewportSize({ width: cfg.width, height: cfg.height });
  await page.goto(site.loginUrl, { waitUntil: 'domcontentloaded' });

  activeBrowser = { siteId, context, page, openedAt: Date.now() };
  console.log(`[${datetime()}] Browser launched for ${site.name}. User can now log in via VNC.`);
  return { success: true, site: siteId, name: site.name };
}

// How long an interactive browser session can sit before we assume the
// user forgot it open. Anything > 30 min is well beyond any normal
// login flow (typically <5 min, captcha solves <10 min). Without this
// timeout a forgotten Login session blocks the MS scheduler (and
// everything else that needs the profile) indefinitely — observed
// 2026-05-25 when Epic's session was held the full morning and the
// MS slot rolled to tomorrow.
const ACTIVE_BROWSER_STALE_MS = 30 * 60 * 1000;
async function expireStaleActiveBrowser() {
  if (!activeBrowser) return false;
  const age = Date.now() - (activeBrowser.openedAt || 0);
  if (age < ACTIVE_BROWSER_STALE_MS) return false;
  const name = SITES[activeBrowser.siteId]?.name || activeBrowser.siteId;
  console.log(`[${datetime()}] Auto-closing stale ${name} login session — open ${Math.round(age / 60000)} min, exceeded ${ACTIVE_BROWSER_STALE_MS / 60000}-min idle threshold.`);
  await closeBrowser();
  return true;
}

async function verifyAndClose() {
  if (!activeBrowser) {
    return { success: false, error: 'No browser is currently open.' };
  }
  const { siteId, context, page } = activeBrowser;
  const site = SITES[siteId];

  console.log(`[${datetime()}] Verifying login for ${site.name}...`);

  const result = await site.checkLogin(page);

  if (result.loggedIn) {
    console.log(`[${datetime()}] Login verified for ${site.name} as ${result.user}. Saving session.${result.warning ? ` Warning: ${result.warning}` : ''}`);
    siteStatus[siteId] = { status: 'logged_in', user: result.user, checkedAt: datetime() };
    await context.close();
    activeBrowser = null;
    return { success: true, loggedIn: true, user: result.user, site: siteId, warning: result.warning || null };
  } else {
    console.log(`[${datetime()}] Login NOT detected for ${site.name}. Browser remains open.${result.reason ? ` ${result.reason}` : ''}`);
    return { success: true, loggedIn: false, site: siteId, message: result.reason ? `Login not complete: ${result.reason}` : 'Login not detected. Please complete the login process and try again.' };
  }
}

async function closeBrowser() {
  if (!activeBrowser) return;
  console.log(`[${datetime()}] Closing browser for ${SITES[activeBrowser.siteId].name}.`);
  try {
    await activeBrowser.context.close();
  } catch {}
  activeBrowser = null;
}

let checkInProgress = false;

async function checkSiteStatus(siteId) {
  const site = SITES[siteId];
  if (!site) return { loggedIn: false, error: 'Unknown site' };

  const busy = browserBusy();
  if (busy) return { error: `Browser profile busy — ${busy}.` };

  checkInProgress = true;
  syncLiveSiteUrls();
  console.log(`[${datetime()}] Checking session status for ${site.name} (headless)...`);

  let context;
  try {
    let page;
    ({ context, page } = await launchContext(siteId, {
      profileDir: site.browserDir,
      record: false,
      sigint: false,
      contextOptions: { headless: false, ...(site.contextOptions || {}) },
      extraArgs: ['--no-sandbox', '--disable-gpu'],
    }));
    const result = await site.checkLogin(page);
    siteStatus[siteId] = {
      status: result.loggedIn ? 'logged_in' : 'not_logged_in',
      user: result.user || null,
      checkedAt: datetime(),
    };
    console.log(`[${datetime()}] ${site.name}: ${result.loggedIn ? `logged in as ${result.user}` : 'not logged in'}${result.reason || result.warning ? ` — ${result.reason || result.warning}` : ''}`);
    return { ...result, site: siteId };
  } catch (e) {
    console.error(`[${datetime()}] Check failed for ${site.name}:`, e.message);
    siteStatus[siteId] = { status: 'error', user: null, checkedAt: datetime() };
    return { loggedIn: false, site: siteId, error: e.message };
  } finally {
    if (context) {
      try { await context.close(); } catch {}
    }
    checkInProgress = false;
  }
}

// Cookie import — accepts a JSON-array cookie export (EditThisCookie /
// Cookie-Editor browser extensions both produce this shape with minor
// field-name variation), normalizes to Playwright's addCookies signature,
// validates that at least one cookie's domain matches the target site,
// applies them via a fresh persistent context against the site's
// browserDir, then re-runs checkSiteStatus to confirm the session was
// activated. Used by the Sessions-tab "↑ Cookie" button on each card.
const COOKIE_MAX_COUNT = 500;

// Prime's loginUrl getter reads cfg.pg_base_url, and cfg is a module-load
// snapshot. Without this a Luna base URL saved in Settings (e.g.
// https://luna.amazon.co.uk) never reached the panel's cookie import, Check
// or login browser until a restart, so the import kept rejecting .amazon.co.uk
// cookies as "no cookies for luna.amazon.com" (#211). Same normalization as
// src/config.js. Called before every panel use of a site's loginUrl.
function syncLiveSiteUrls() {
  try {
    const base = describeConfig().effective?.services?.['prime-gaming']?.baseUrl;
    cfg.pg_base_url = String(base || 'https://luna.amazon.com').replace(/\/+$/, '');
  } catch (e) {
    console.error(`[${datetime()}] could not read Luna base URL from config: ${e.message}`);
  }
}
const COOKIE_MAX_BYTES = 256 * 1024;

function normalizeCookieEntry(c) {
  if (!c || typeof c !== 'object') return null;
  if (!c.name || c.value == null || !c.domain) return null;
  const out = {
    name: String(c.name),
    value: String(c.value),
    domain: String(c.domain),
    path: c.path ? String(c.path) : '/',
  };
  // EditThisCookie uses expirationDate (seconds since epoch as float);
  // Playwright wants `expires` as a number (-1 means session cookie).
  const expRaw = c.expires != null ? c.expires : c.expirationDate;
  if (expRaw != null) {
    const n = Number(expRaw);
    if (Number.isFinite(n)) out.expires = Math.floor(n);
  }
  if (c.httpOnly) out.httpOnly = true;
  if (c.secure)   out.secure = true;
  if (c.sameSite) {
    const s = String(c.sameSite).toLowerCase();
    // Cookie-Editor writes SameSite=None as "no_restriction".
    out.sameSite = s === 'strict' ? 'Strict' : s === 'none' || s === 'no_restriction' ? 'None' : 'Lax';
  }
  return out;
}

async function importSiteCookies(siteId, rawCookies) {
  const site = SITES[siteId];
  if (!site) throw new Error(`Unknown site: ${siteId}`);
  syncLiveSiteUrls();
  if (!site.loginUrl) throw new Error(`${site.name} has no login flow — cookie import doesn't apply`);

  const busy = browserBusy({ allowActiveBrowser: true });
  if (busy) throw new Error(`Cannot import cookies — ${busy}.`);
  if (activeBrowser) await closeBrowser();

  // Coerce single-cookie object into a one-element array; reject anything
  // that isn't object-or-array.
  let arr = rawCookies;
  if (!Array.isArray(arr)) {
    if (arr && typeof arr === 'object') arr = [arr];
    else throw new Error('cookies must be a JSON array of cookie objects');
  }
  if (arr.length === 0) throw new Error('no cookies in upload');
  if (arr.length > COOKIE_MAX_COUNT) throw new Error(`too many cookies (${arr.length} > ${COOKIE_MAX_COUNT})`);

  // Approximate byte cap to prevent runaway uploads. JSON-stringify is
  // the cheapest way to count without storing payloads server-side.
  const approxBytes = JSON.stringify(arr).length;
  if (approxBytes > COOKIE_MAX_BYTES) throw new Error(`cookie payload too large (${approxBytes} > ${COOKIE_MAX_BYTES} bytes)`);

  const normalized = arr.map(normalizeCookieEntry).filter(Boolean);
  if (!normalized.length) throw new Error('no valid cookies (each cookie needs name, value, and domain)');

  // Domain match: cookie domain (with or without leading dot) must be
  // a suffix of the site's loginUrl host. Catches the common foot-gun
  // of pasting cookies for the wrong site into the wrong card.
  const targetHost = new URL(site.loginUrl).hostname;
  const matches = normalized.filter(c => {
    const cd = c.domain.replace(/^\./, '');
    return targetHost === cd || targetHost.endsWith('.' + cd);
  });
  if (!matches.length) {
    const sample = normalized[0].domain;
    // Prime on a country Amazon (amazon.co.uk, amazon.de, ...): point the
    // user at the Luna base URL setting instead of a bare mismatch (#211).
    const amazonRx = /(?:^|\.)(amazon\.[a-z.]+)$/i;
    const amazonCookie = siteId === 'prime-gaming' ? normalized.find(c => amazonRx.test(c.domain.replace(/^\./, ''))) : null;
    const amazon = amazonCookie && amazonRx.exec(amazonCookie.domain.replace(/^\./, ''))[1].toLowerCase();
    const hint = amazon ? ` — your cookies are for ${amazon}: set Settings → Prime Gaming → Luna base URL to the Luna address your browser uses (likely https://luna.${amazon}), save, and import again` : '';
    throw new Error(`no cookies for ${targetHost} (uploaded cookies appear to be for ${sample})${hint}`);
  }

  console.log(`[${datetime()}] Importing ${normalized.length} cookie(s) into ${site.name} profile (${matches.length} match host ${targetHost})`);
  let context;
  try {
    ({ context } = await launchContext(siteId, {
      profileDir: site.browserDir,
      record: false,
      sigint: false,
      contextOptions: { headless: false, ...(site.contextOptions || {}) },
    }));
    await context.addCookies(normalized);
  } finally {
    if (context) { try { await context.close(); } catch {} }
  }

  // Re-check the session so the Sessions card flips to "logged in" if
  // the cookies actually activated a session, or stays at "not logged
  // in" if they didn't (expired, missing the auth cookie, etc.).
  const checkResult = await checkSiteStatus(siteId);
  const hint = siteId === 'epic-games' && !checkResult.loggedIn ? epicImportMissingSessionReason(normalized) : null;
  return {
    applied: normalized.length,
    matchedDomain: matches.length,
    targetHost,
    loggedIn: !!checkResult.loggedIn,
    user: checkResult.user || null,
    reason: hint || checkResult.reason || null,
    warning: checkResult.warning || null,
  };
}

let runProcess = null;
let runDone = null; // Promise that resolves when runProcess finishes (for scheduler to await)
let runLog = [];
let runStatus = 'idle';

// Per-run history persistence — issue #29. Each completed run gets one
// entry in data/runs.json (lowdb). The Logs tab can browse past runs
// via a dropdown that calls /api/runs (list) and /api/runs/:at (full
// log). Cap is read dynamically at persist time via describeConfig()
// so Settings → Advanced edits take effect on the next run without
// requiring a panel restart.
let runHistoryDb = null;

// Persisted scheduler state — issue #32. Without this, the LOOP-without-
// anchor mode (bare LOOP, no START_TIME) resets its wake clock to
// "24h from now" on every panel restart. That silently skips daily
// runs when a user restarts the container at all (image pulls, host
// reboots, panel updates). We persist the last successful main-chain
// completion timestamp and use it as the wake anchor on boot so the
// scheduler honors "24h from last completion" across restarts —
// firing immediately when past-due, sleeping the remainder when not.
let schedulerStateDb = null;

// Pause/resume helpers (v2.11.0 — long-promised in docs/PANEL.md:126).
// Persisted on `scheduler-state.json` under `paused` + `pausedAt` so the
// setting survives panel restart. `fireScheduledRun` checks the flag on
// every wake and skips-and-logs when paused; missed scheduled fires do
// NOT retro-run on resume (per feedback_missed_runs_manual_recovery —
// user manually triggers via the per-service Run buttons for whatever
// they want to catch up on). Panel UI shows a toggle in the Sessions
// tab; scheduler status line reads "paused" instead of a next-wake time.
function isSchedulerPaused() {
  return !!(schedulerStateDb && schedulerStateDb.data && schedulerStateDb.data.paused);
}
function schedulerPausedAt() {
  return schedulerStateDb && schedulerStateDb.data && schedulerStateDb.data.pausedAt || null;
}
async function setSchedulerPaused(paused, note) {
  if (!schedulerStateDb) return;
  schedulerStateDb.data.paused = !!paused;
  schedulerStateDb.data.pausedAt = paused ? new Date().toISOString() : null;
  try { await schedulerStateDb.write(); }
  catch (e) { console.error(`[${datetime()}] failed to persist scheduler pause state: ${e.message}`); }
  console.log(`[${datetime()}] Scheduler ${paused ? 'paused' : 'resumed'}${note ? ' — ' + note : ''}`);
  // Kick the wakeup barrier so both scheduler loops re-evaluate at once —
  // otherwise a pause during a long sleep waits out the sleep before
  // taking effect, and a resume waits out the pause-fallthrough sleep
  // before restoring cadence.
  fireSchedulerWakeups();
}

// Persisted user-state for the Discoveries tab — per-item "ignored" or
// "manually-claimed" markers the user applies via row actions. Keyed by
// `${collectorKey}::${normalizedTitle}` so the same game discovered by
// both GamerPower and FGF dedupes to one state entry. Entries auto-prune
// 14d after their `at` timestamp when the corresponding game has dropped
// out of the active aggregator feeds (so the state file doesn't grow
// unbounded). Loaded lazily in the /api/discoveries endpoint.
let discoveriesStateDb = null;

// In-memory cache of the /api/discoveries response body. Aggregator
// fetches (GamerPower + Reddit) total ~800ms — too slow to fire on
// every panel render. With this cache, repeat visits within the TTL
// window return in <5ms; the user only pays the aggregator latency
// once per TTL or when they hit Refresh (force=1 bypasses cache).
const DISC_CACHE_TTL_MS = 5 * 60 * 1000;
let discResponseCache = null; // { body, builtAt (ms) }

// Update check (issue #39). Periodic poll of GitHub releases to detect
// when a newer image is published; surfaces in the panel header as a
// small pill linking to the changelog. Manual pull / restart still
// required — we never call docker.sock (would need the host's socket
// mounted, security smell). Disabled by env UPDATE_CHECK=0 for offline
// / air-gapped deployments. Cached in JS memory + persisted to
// data/update-check.json so we don't hammer GitHub on every panel
// reload. Check cadence: once every 6 hours.
const UPDATE_CHECK_INTERVAL_MS = 6 * 3600 * 1000;
const UPDATE_CHECK_DISABLED = (() => {
  const v = String(process.env.UPDATE_CHECK || '').toLowerCase().trim();
  return v === '0' || v === 'false' || v === 'no' || v === 'off';
})();
let updateCheckCache = null; // { latest, current, behind, checkedAt, releaseUrl }
let updateCheckDb = null;
let updateCheckTimer = null;
async function loadUpdateCheckCache() {
  if (updateCheckDb) return;
  try { updateCheckDb = await jsonDb('update-check.json', {}); }
  catch { updateCheckDb = { data: {}, write: async () => {} }; }
  if (updateCheckDb.data && updateCheckDb.data.checkedAt) updateCheckCache = updateCheckDb.data;
}
// Compare semver-ish strings ("2.7.0" vs "2.8.0"). Returns true when
// `latest` is strictly newer than `current`. Tolerant of trailing -beta
// / -rc / + build metadata — those get sorted lexically after the bare
// version, so 2.7.0 < 2.7.0-rc1 (a release candidate published after
// the stable would be considered newer, which is correct).
function isNewerVersion(latest, current) {
  if (!latest || !current) return false;
  const norm = s => String(s).replace(/^v/i, '').split(/[.\-+]/).map(p => /^\d+$/.test(p) ? p.padStart(8, '0') : p);
  const a = norm(latest);
  const b = norm(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const ai = a[i] || '';
    const bi = b[i] || '';
    if (ai > bi) return true;
    if (ai < bi) return false;
  }
  return false;
}
async function fetchLatestRelease() {
  // Primary: /releases/latest. Returns a real release if one is published.
  // Falls back to /tags when no releases exist on the repo — covers the
  // case where the maintainer pushes a version-shaped git tag (v2.7.0)
  // without going through GitHub's "create release" workflow. /tags is
  // always available as long as any tag is pushed.
  const headers = { 'Accept': 'application/vnd.github+json', 'User-Agent': `free-games-claimer/${APP_VERSION || '0.0.0'}` };
  try {
    const r = await fetch('https://api.github.com/repos/feldorn/free-games-claimer/releases/latest', {
      headers, signal: AbortSignal.timeout(10000),
    });
    if (r.ok) {
      const j = await r.json();
      if (j.tag_name) return { tag: j.tag_name, url: j.html_url || '' };
    } else if (r.status !== 404) {
      console.warn(`[${datetime()}] update check: /releases/latest returned ${r.status}`);
      return null;
    }
    // 404 → fall through to /tags
  } catch (e) {
    console.warn(`[${datetime()}] update check: /releases fetch failed — ${e.message}`);
    return null;
  }
  // Tags fallback. Returns array of tags newest-first by commit date.
  // Pick the first one that parses as a version (vN.N.N or N.N.N).
  try {
    const r = await fetch('https://api.github.com/repos/feldorn/free-games-claimer/tags?per_page=20', {
      headers, signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      console.warn(`[${datetime()}] update check: /tags returned ${r.status}`);
      return null;
    }
    const tags = await r.json();
    if (!Array.isArray(tags)) return null;
    // GitHub's /tags ordering isn't strictly by version — pick the
    // highest semver-shaped tag explicitly to avoid latching onto an
    // old back-tagged hotfix as "newest".
    const versioned = tags.filter(t => /^v?\d+(\.\d+)+/.test(t.name || ''));
    if (!versioned.length) return null;
    versioned.sort((a, b) => isNewerVersion(a.name, b.name) ? -1 : 1);
    const top = versioned[0];
    // Link directly to the CHANGELOG section so users see *what's in*
    // the new release, not just the bare tag commit. GitHub's anchor
    // formula for "## What's new in 2.8.1" is `#whats-new-in-281`
    // (lowercase, apostrophes/dots stripped, spaces to hyphens).
    const ver = String(top.name).replace(/^v/, '').replace(/\./g, '');
    return { tag: top.name, url: `https://github.com/feldorn/free-games-claimer/blob/main/CHANGELOG.md#whats-new-in-${ver}` };
  } catch (e) {
    console.warn(`[${datetime()}] update check: /tags fetch failed — ${e.message}`);
    return null;
  }
}
async function runUpdateCheck() {
  if (UPDATE_CHECK_DISABLED) return;
  await loadUpdateCheckCache();
  const latest = await fetchLatestRelease();
  if (!latest) return;
  const current = APP_VERSION || '0.0.0';
  const behind = isNewerVersion(latest.tag, current);
  updateCheckCache = { latest: latest.tag, current, behind, checkedAt: new Date().toISOString(), releaseUrl: latest.url };
  if (updateCheckDb) {
    updateCheckDb.data = updateCheckCache;
    try { await updateCheckDb.write(); } catch {}
  }
}
function startUpdateCheckLoop() {
  if (UPDATE_CHECK_DISABLED) return;
  if (updateCheckTimer) return;
  // Initial check after panel boot (delayed 30s so first-paint isn't
  // gated on a network round-trip), then every UPDATE_CHECK_INTERVAL_MS.
  setTimeout(() => { runUpdateCheck().catch(() => {}); }, 30000);
  updateCheckTimer = setInterval(() => { runUpdateCheck().catch(() => {}); }, UPDATE_CHECK_INTERVAL_MS);
}
function getRunHistoryMax() {
  try {
    const eff = describeConfig().effective;
    const v = eff && eff.advanced && eff.advanced.runHistoryMax;
    return Math.max(1, Number(v) || 200);
  } catch { return 200; }
}
let runSource = null; // 'panel' | 'scheduler'
let lastRun = null; // { at, source, exitCode, status, startedAt, durationSec }
let runStartedAt = null;
// Set when a runner script emits [CAPTCHA-START] on stdout, cleared on
// [CAPTCHA-END] or run process exit. Drives the captcha banner + the
// ?focus=captcha deep link target. { service, label, since } when active.
let captchaPending = null;

// --- Diagnostics / error reporting (phase 1 — detection + DB) -------------
// Stream-side detection of crashes and uncaught exceptions from spawned
// claim scripts. The stdout/stderr handlers below scan each chunk for
// known error signatures; on a match we fingerprint the error and store
// it in data/diagnostics-state.json with dedup + occurrence counts.
//
// Phase 2 surfaces these via a header banner with three actions: Share
// (opens prefilled GitHub issues/new URL), Don't Share (per-fingerprint
// dismissal — same error never re-prompts), Never Share (global opt-out,
// flips diagnostics.enabled=false). Phase 3 ships a Diagnostics tab with
// full history. Env DIAGNOSTICS_BANNER=0 disables before any UI shows.
//
// Default = enabled. Per user discussion 2026-05-19: first error IS the
// prompt; the banner's Never Share button is the discoverable opt-out
// path. Existing-deploys see banner on next pull when they hit any
// error — first banner explains the feature.
const DIAGNOSTICS_BANNER_DISABLED_ENV = (() => {
  const v = String(process.env.DIAGNOSTICS_BANNER || '').toLowerCase().trim();
  return v === '0' || v === 'false' || v === 'no' || v === 'off';
})();
let diagnosticsDb = null;
// Tracks the most-recent ─── Section ─── header seen so subsequent
// error matches are attributed to the right script.
let _currentSection = null;
// Token-bucket guard: when an error pattern matches multiple lines of
// one stack (uncommon but possible), avoid recording duplicate hits
// for the same fingerprint within a 5-second window.
const _recentFingerprintHits = new Map();
async function loadDiagnosticsDb() {
  if (diagnosticsDb) return;
  try { diagnosticsDb = await jsonDb('diagnostics-state.json', { enabled: true, version: 1, errors: {} }); }
  catch { diagnosticsDb = { data: { enabled: true, version: 1, errors: {} }, write: async () => {} }; }
  if (!diagnosticsDb.data) diagnosticsDb.data = { enabled: true, version: 1, errors: {} };
  if (typeof diagnosticsDb.data.enabled !== 'boolean') diagnosticsDb.data.enabled = true;
  if (!diagnosticsDb.data.errors) diagnosticsDb.data.errors = {};
}
function _fingerprintError(script, errorClass, message, stackLines) {
  // Strip volatile bits — line:col refs, hex/numeric IDs, ISO timestamps
  // — so the SAME bug across runs and minor edits hashes to one entry
  // instead of fragmenting per-occurrence.
  const normalize = (s) => String(s || '')
    .replace(/:\d+:\d+\b/g, '')                              // file:LINE:COL → file:
    .replace(/\b0x[0-9a-f]+\b/gi, '0x…')                     // hex addresses
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.Z+-]+\b/g, '<ts>')    // ISO timestamps
    .replace(/\b\d{10,}\b/g, '<num>')                        // long numbers (epoch ms, IDs)
    .trim();
  let key = `${script}::${errorClass}::${normalize(message)}`;
  // AggregateError ("All promises were rejected") on its own under-
  // specifies the failure — two different Promise.any sites in the same
  // script would dedup to one fingerprint, so the user shares one and
  // future hits on the OTHER site go silent. Mix in the first cause's
  // first line when present (the log.exception helper emits `cause[0]:`)
  // so distinct Promise.any sites get distinct fingerprints.
  if (Array.isArray(stackLines)) {
    const causeIdx = stackLines.findIndex(l => /cause\[0\]:/.test(String(l || '')));
    if (causeIdx >= 0) {
      const causeLine = String(stackLines[causeIdx]).replace(/^.*cause\[0\]:\s*/, '');
      // Include the next line too if it's an indented continuation —
      // log.exception splits Playwright's "locator.waitFor: Timeout …"
      // onto line 1 and the actual selector (`waiting for locator(…)`)
      // onto line 2, and the selector is what distinguishes two
      // Promise.any sites in the same script (both timeouts look
      // identical on line 1). Without this, a Prime Gaming login race
      // and a claim-button race fingerprint identically.
      const next = stackLines[causeIdx + 1];
      const continuation = next && /^\s/.test(String(next)) && !/cause\[/.test(String(next))
        ? String(next).replace(/^>>\s+|^\s+/, '').trim()
        : '';
      key += `::${normalize(causeLine)}`;
      if (continuation) key += `::${normalize(continuation)}`;
    }
  }
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
}
// Redact credentials and webhook URLs from captured diagnostic text
// before we persist or surface it. Apprise notifier URLs in particular
// embed bot tokens / webhook secrets directly (discord://<webhook>,
// pover://<apptoken>@<usertoken>, tgram://<bot-id>:<token>@<chat-id>,
// mailto://user:password@host, slack://<token>, etc.) — without this,
// any apprise CLI failure pulls the live credential into
// diagnostics-state.json and into the Share-to-GitHub flow. Reported
// as #66 — bgiesing had to manually redact a discord webhook before
// posting their auto-generated issue body.
const APPRISE_SCHEMES = [
  'discord', 'pover', 'tgram', 'slack', 'mailto', 'mailtos', 'msteams',
  'ntfy', 'ntfys', 'pushbullet', 'pushover', 'gotify', 'matrix', 'matrixs',
  'twilio', 'signal', 'rocket', 'rockets', 'xmpp', 'xmpps', 'wxteams',
  'wxteamsapi', 'webex', 'webexapi', 'mattermost', 'mattermosts',
];
const APPRISE_URL_RE = new RegExp('\\b(' + APPRISE_SCHEMES.join('|') + ')://[^\\s\'"]+', 'gi');
function _redactCredentials(s) {
  if (typeof s !== 'string' || !s) return s;
  return s
    // Apprise / webhook URLs — scheme://everything-until-whitespace
    .replace(APPRISE_URL_RE, '$1://<redacted>')
    // The notify URL argv of a failed apprise call, whatever the scheme
    // (apprise://, json://, a plain https:// webhook, ...). The scheme list
    // above is an allowlist and missed apprise-api URLs (#194-#196).
    .replace(/(Command failed: apprise )(.*?)(?= -[a-zA-Z]\b|$)/gm, '$1<redacted>')
    // URL-embedded credentials in any scheme: foo://user:password@host
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s'"@/]*:[^\s'"@/]*@/gi, '$1<credentials-redacted>@')
    // Bearer tokens / generic API-key patterns the apprise libs sometimes emit
    .replace(/\b(Bearer\s+|api[_-]?key=|token=)[A-Za-z0-9._-]{8,}/gi, '$1<redacted>');
}

// Snapshot of config + run-state at error time. Goes into the issue body
// the panel pre-fills for diagnostics submissions, eliminating the rounds
// of "what's your scheduler config? which services are active? did you
// have PG_REDEEM on?" follow-ups that 6+ recent issues all needed. Pulls
// only from non-sensitive fields — no notification creds, no auth secrets,
// no DB contents beyond a per-service "credentials present? yes/no" flag.
// Failures here must not block diagnostics recording, so the entire body
// is wrapped in try/catch and falls back to {}.
function _captureErrorContext() {
  try {
    const sched = getSchedulerConfig();
    const active = activeServices();
    const combined = legacyCombinedMode(sched, active);
    const has = (k) => Boolean(process.env[k] || cfg[k.toLowerCase()]);
    // Recent runs from data/runs.json — last 3, status only.
    let recentRuns = [];
    try {
      const runs = (runHistoryDb && runHistoryDb.data && runHistoryDb.data.runs) || [];
      recentRuns = runs.slice(-3).map(r => ({
        at: r.startedAt || r.at || '',
        status: r.status || (r.exitCode === 0 ? 'success' : 'error'),
        claimed: r.summary && typeof r.summary.claimed === 'number' ? r.summary.claimed : undefined,
        exit: r.exitCode,
      }));
    } catch {}
    return {
      scheduler: {
        mode: combined ? 'legacy-combined' : (sched.dailyStartTime ? 'decoupled' : (sched.loop ? 'loop-only' : 'manual')),
        dailyStartTime: sched.dailyStartTime || null,
        loopSeconds: sched.loop || 0,
        runOnStartup: cfg.run_on_startup || 0,
        msWindow: sched.msHours > 0
          ? { startHour: (sched.msScheduleStart != null ? sched.msScheduleStart : 8), hours: sched.msHours, runWithMainChain: !!cfg.ms_run_with_main_chain }
          : { off: true, runWithMainChain: !!cfg.ms_run_with_main_chain },
      },
      activeServices: Array.from(active).sort(),
      // Per-service flags that have shaped recent triage. "credsSet" is
      // a boolean — never the value itself.
      flags: {
        pg_redeem: !!cfg.pg_redeem,
        pg_redeem_max_attempts: cfg.pg_redeem_max_attempts,
        pg_baseUrl: cfg.pg_base_url,
        steam_skip_unrated: !!cfg.steam_skip_unrated,
        steam_min_price: cfg.steam_min_price,
        steam_min_rating: cfg.steam_min_rating,
        ms_search_delay_max: cfg.ms_search_delay_max,
        ms_redeem_threshold: cfg.ms_redeem_threshold,
        ms_run_with_main_chain: !!cfg.ms_run_with_main_chain,
        ae_credsSet: has('AE_EMAIL') && has('AE_PASSWORD'),
        joybuy_credsSet: (has('JOYBUY_EMAIL') || has('EMAIL')) && (has('JOYBUY_PASSWORD') || has('PASSWORD')),
        pg_credsSet: has('PG_EMAIL') || has('EMAIL'),
        eg_credsSet: has('EG_EMAIL') || has('EMAIL'),
        steam_credsSet: has('STEAM_EMAIL') || has('EMAIL'),
        gog_credsSet: has('GOG_EMAIL') || has('EMAIL'),
        ms_credsSet: has('MS_EMAIL') || has('EMAIL'),
        notify_level: cfg.notify_level,
        base_path_set: !!cfg.base_path,
        public_url_set: !!cfg.public_url,
        novnc_url_set: !!process.env.NOVNC_URL,
      },
      recentRuns,
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        lang: process.env.LANG || process.env.LC_ALL || null,
        tz: process.env.TZ || null,
      },
    };
  } catch (e) {
    return { _captureError: String(e && e.message || e).slice(0, 200) };
  }
}

// The scanner pulls `script` from the ─── Section (v2.x) ─── log header,
// which is the display name ("Epic Games", "Prime Gaming"). lastRunSuccess
// and the sites.js registry key on the site id ("epic-games"). Resolve one
// to the other so Tier-2 auto-dismiss actually matches. Legacy entries
// stored the display name in `script` with no `siteId` — the resolver
// covers those by walking the registry once per call (registry is <20 rows,
// cost is negligible). Returns null if nothing matches; callers must
// tolerate that (services with idiosyncratic headers, or entries recorded
// before their site existed in the registry).
// Runner sub-section headers that aren't a registry name (log.section()
// inside a runner). Without these the entry has no siteId, so neither
// success sweep can ever clear it (#199: MS summary apprise failure filed
// under "Mobile").
const SECTION_SITE_ALIASES = {
  'desktop': 'microsoft',
  'mobile': 'microsoft-mobile',
  'steam points shop (weekly item)': 'steam',
};
function _resolveSiteIdFromScript(script) {
  if (!script) return null;
  const key = String(script).trim().toLowerCase();
  if (SECTION_SITE_ALIASES[key]) return SECTION_SITE_ALIASES[key];
  for (const s of SITE_REGISTRY) {
    if (String(s.name || '').toLowerCase() === key) return s.id;
    if (String(s.id || '').toLowerCase() === key) return s.id;
  }
  return null;
}

function _recordDiagnosticError(script, errorClass, message, stackLines) {
  if (!diagnosticsDb || !diagnosticsDb.data) return; // not loaded yet
  if (!diagnosticsDb.data.enabled) return;            // user opted out via Never Share
  // Redact before fingerprinting AND storing — the fingerprint should
  // stably collapse the same error across token rotations, and the
  // stored row must not contain live credentials.
  message = _redactCredentials(String(message || ''));
  const redactedStack = Array.isArray(stackLines) ? stackLines.map(_redactCredentials) : stackLines;
  const fp = _fingerprintError(script, errorClass, message, redactedStack);
  const now = Date.now();
  const recent = _recentFingerprintHits.get(fp);
  if (recent && (now - recent) < 5000) return;       // within 5s of last hit → skip
  _recentFingerprintHits.set(fp, now);
  const nowIso = new Date(now).toISOString();
  const errors = diagnosticsDb.data.errors;
  // Transient-likely heuristic (Tier 2, 2026-07-21): fresh fingerprints
  // (count=1) where the SAME service has ANY prior successful run in
  // last-runs.json are auto-tagged as "watching, don't nag yet." The
  // banner state builder skips these; the Diagnostics/Alerts tab still
  // lists them tagged with a "watching" pill so users retain visibility.
  // Two ways an entry loses the tag: (a) it recurs (count >= 2) — see
  // else branch below, which promotes it to a real error; (b) the same
  // service runs successfully again — swept in recordLastRunSuccess.
  const siteId = _resolveSiteIdFromScript(script);
  const priorSuccess = siteId && lastRunSuccess && lastRunSuccess[siteId];
  // Network-layer failures (DNS, link down — see NETWORK_ERROR_RE) are
  // always transient, even on recurrence: intermittent host DNS recurs by
  // nature and there's nothing in the code to report (#158). They stay
  // listed with the "watching" pill and clear on the service's next success.
  // Failed apprise deliveries get the same treatment (#194-#196): the cause
  // is the user's notification setup, there's nothing to report upstream.
  // So does AliExpress not being logged in (#212, #225).
  const networkClass = isNetworkErrorMessage(message) || isUserSetupErrorMessage(message);
  if (!errors[fp]) {
    errors[fp] = {
      script: script || 'unknown',
      siteId: siteId || null,
      errorClass: errorClass || 'Error',
      message: message.slice(0, 500),
      stack: Array.isArray(redactedStack) ? redactedStack.slice(0, 50).join('\n').slice(0, 6000) : '',
      context: _captureErrorContext(),
      firstSeen: nowIso,
      lastSeen: nowIso,
      count: 1,
      decided: null,
      transientLikely: !!priorSuccess || networkClass,
    };
  } else {
    errors[fp].lastSeen = nowIso;
    errors[fp].count = (errors[fp].count || 0) + 1;
    if (siteId && !errors[fp].siteId) errors[fp].siteId = siteId; // backfill legacy
    if (Array.isArray(redactedStack) && redactedStack.length) {
      errors[fp].stack = redactedStack.slice(0, 50).join('\n').slice(0, 6000);
    }
    // Refresh context on each occurrence — config can change between
    // first-seen and last-seen, and the reporter cares about the state
    // at the point they shared the banner (now), not the original.
    errors[fp].context = _captureErrorContext();
    // Recurrence promotes it out of transient-likely — this fingerprint
    // has now been seen more than once, so treat as a real actionable error.
    // Network-class errors are the exception (re-tagged here so entries
    // recorded before #158 get picked up on their next hit).
    errors[fp].transientLikely = networkClass && !errors[fp].decided;
  }
  // Best-effort persist; failures here don't block the run.
  diagnosticsDb.write().catch(e => console.warn(`[${datetime()}] diagnostics-state write failed: ${e.message}`));
}
// Patterns: each entry produces (errorClass, message) pairs from a buffer.
// stdout/stderr chunks pass through these — first match wins per line.
// Lines are pre-stripped of ANSI codes and leading log markers
// ("  ✗ ", "  ! ", " ✓ ") so the patterns can stay anchored.
const DIAG_PATTERNS = [
  // Standard JS exception classes (the most actionable signal). Includes
  // bare `Error:` to catch the very common `throw new Error('...')`
  // shape that wasn't covered before — codebase has ~10 of those.
  /^(?<cls>ReferenceError|TypeError|SyntaxError|RangeError|EvalError|URIError|Error):\s+(?<msg>.+)$/,
  // Node's child_process error wrapper (apprise CLI failures, etc.)
  /^error:\s+(?<msg>Command failed:.*)$/,
  // Playwright / patchright protocol errors — common across the codebase.
  /^(?<cls>browserType\.\w+|page\.\w+|locator\.\w+):\s+(?<msg>.+)$/,
  // log.fail(`Exception: ${error.message || error}`) pattern used in
  // every claim script's top-level catch. After marker stripping, the
  // line reads "Exception: <message>" where <message> often contains
  // an inner Playwright/Node error — capture the whole thing as msg.
  /^Exception:\s+(?<msg>.+)$/,
];
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const LEADING_MARKERS_RE = /^\s*[✓✗!✅❌–•]\s+/;
// Per-stream rolling tail of recent cleaned lines. Each invocation of
// _scanForErrors prepends the tail of the matching stream to the new
// chunk before scanning so the pre-error context window can reach
// across stderr `data` event boundaries. Without this, a script that
// prints a multi-line diagnostic dump and then throws on the next
// event-loop tick lands the dump in one chunk and the throw in
// another — the per-chunk 25-line window then captures only the throw
// stack with no preceding context (HelpMePleasepls's #78 AliExpress
// page-snapshot diagnostic dump was lost this way under v2.8.33).
// Bounded at TAIL_KEEP lines per stream so a long-running run can't
// accumulate unbounded memory. Reset between child processes via
// resetScanState().
const TAIL_KEEP = 60;
const _scanTails = new Map(); // streamKey → string[] of cleaned lines
function resetScanState() {
  _scanTails.clear();
  _currentSection = null;
}
function _scanForErrors(buffer, streamKey = 'default') {
  if (DIAGNOSTICS_BANNER_DISABLED_ENV) return;
  // Update the current section tracker from ─── headers.
  const sectionRe = /^─{3,}\s+(.+?)\s+(?:\(v[^)]+\))?\s*─{3,}\s*$/;
  const rawLines = String(buffer || '').split('\n');
  // Pre-clean each line: strip ANSI escape codes (chalk wraps the
  // status markers even when stdout isn't a TTY in some configs), then
  // strip the leading log marker so pattern anchors hold.
  const newLines = rawLines.map(l => l.replace(ANSI_RE, ''));
  const prevTail = _scanTails.get(streamKey) || [];
  // `lines` = prior tail concatenated with the just-arrived chunk. We
  // ONLY iterate i in [tailStart, lines.length) so old tail lines don't
  // re-trigger matches (the scanner deduplicates on fingerprint anyway,
  // but skipping re-scan is cheaper and avoids re-updating
  // _currentSection from stale section headers).
  const tailStart = prevTail.length;
  const lines = prevTail.concat(newLines);
  for (let i = tailStart; i < lines.length; i++) {
    const raw = lines[i];
    const sec = sectionRe.exec(raw);
    if (sec) { _currentSection = sec[1].trim(); continue; }
    const line = raw.replace(LEADING_MARKERS_RE, '');
    for (const pat of DIAG_PATTERNS) {
      const m = pat.exec(line);
      if (!m) continue;
      const cls = (m.groups && m.groups.cls) || 'Error';
      const msg = (m.groups && m.groups.msg) || '';
      // Capture 25 lines BEFORE + the match + 15 lines AFTER (cleaned)
      // for stack context. Now `lines` includes the prior chunk's tail,
      // so the window can reach into earlier stderr events for the
      // diagnostic-dump-then-throw pattern. Leading context carries
      // the most triage signal — flipside101's #50 single-line "All
      // promises were rejected" had no surrounding context at all, and
      // HelpMePleasepls's #78 AliExpress page-snapshot dump was lost
      // under v2.8.33 because the dump arrived in a separate stderr
      // chunk from the throw. Marker `>>` flags the match line so the
      // reader can find it. Final length is also capped at 6000 chars
      // in _recordDiagnosticError so an extra-noisy stack can't blow
      // out the diagnostics-state DB.
      const startIdx = Math.max(0, i - 25);
      const endIdx   = Math.min(lines.length, i + 16);
      const stack = lines.slice(startIdx, endIdx).map((l, idx) => {
        const cleaned = l.replace(/^\s*\d+:\d+:\d+\s+/, '');
        return (startIdx + idx === i) ? '>> ' + cleaned : '   ' + cleaned;
      });
      _recordDiagnosticError(_currentSection || 'unknown', cls, msg, stack);
      break;
    }
  }
  // Persist the last TAIL_KEEP lines as the new tail. Use the freshly-
  // appended `lines` (combined buffer) so the next event sees the most
  // recent context regardless of whether it came from the tail or the
  // current chunk.
  _scanTails.set(streamKey, lines.slice(-TAIL_KEEP));
}
// --- end diagnostics phase 1 ----------------------------------------------
let startupAutoCheck = null; // { current, total, siteName } while auto-check is walking sites

// gog.js runs first so its Prime-Gaming-code reconcile (library + redeem-endpoint
// probe) updates prime-gaming.json BEFORE prime-gaming.js fires its pending-redeem
// notification. Otherwise the notification goes out with a stale pending count.
// Two command sets so "Run Now" finishes in ~5 min instead of hanging until the
// next morning: microsoft.js has an internal MS_SCHEDULE_HOURS sleep that can
// hold the subprocess open for up to 20 hours, which is correct for the
// scheduled-daily path but wrong for interactive "run these now".
//   CLAIM_CMD         — full set, used by the scheduler at its anchored wake.
//   CLAIM_CMD_MANUAL  — subset (no microsoft.js), used by the "Run Now" button.
// Claim script order is derived from src/sites.js (Phase 0 of the engine
// refactor — issue #11). Each registry entry carries a claimOrder integer;
// getClaimScriptOrder() filters to entries with a script and sorts by it.
// microsoft.js is intentionally last (claimOrder 7) — it has an internal
// wait-until-window that blocks the process; running it after everything
// else lets the rest finish promptly. microsoft.js is shared between the
// 'microsoft' (desktop) and 'microsoft-mobile' site cards — invoked once
// via the linkedWith pointer and runs both sessions internally.
const CLAIM_SCRIPT_ORDER = getClaimScriptOrder();

// The valid-service enum and opt-in defaults are sourced from the registry
// (src/sites.js — Phase 0 of #11). Each entry's defaultActive flag drives
// the fallback when no config or env value is present: false means opt-in
// (aliexpress, ubisoft today), true means default-on (the rest).
function activeServices() {
  const svc = describeConfig().effective.services || {};
  const isActive = entry => {
    const s = svc[entry.id];
    if (s && typeof s.active === 'boolean') return s.active;
    return entry.defaultActive;
  };
  return new Set(SITE_REGISTRY.filter(isActive).map(s => s.id));
}

// Build the shell command for a claim run.
//   opts.manual=true → drop microsoft.js (it has an internal wait-until-window
//                      that a "Run Now" press shouldn't trigger).
//   opts.sites=[...] → explicit list of service IDs to run, bypasses the
//                      active-set filter and the manual=true MS exclusion.
//                      Used by per-card "Run" buttons for single-service
//                      test runs.
// If nothing matches, returns null so the caller can report it.
function buildClaimCommand({ manual = false, sites = null } = {}) {
  const targetSet = sites ? new Set(sites) : activeServices();
  const parts = [];
  for (const entry of CLAIM_SCRIPT_ORDER) {
    if (!sites && manual && entry.id === 'microsoft') continue;
    // microsoft.js covers both desktop + mobile — invoke once if either ID
    // is in the target set.
    const ids = [entry.id].concat(entry.linkedWith ? [entry.linkedWith] : []);
    if (ids.some(id => targetSet.has(id))) parts.push('node ' + entry.script);
  }
  if (!parts.length) return null;
  if (parts.length === 1) return parts[0];
  // A plain `a; b; c` chain exits with the LAST script's code, so an Epic
  // exception mid-chain still finished the run as success/exit 0 (#163).
  // Keep running every script, but remember the last non-zero exit.
  return 'rc=0; ' + parts.map(p => p + ' || rc=$?').join('; ') + '; exit $rc';
}

// Env overrides let people keep the original hard-coded pipelines if they
// want (e.g. adding a custom pre/post step). Bypassed when sites is set —
// per-card Run runs exactly the requested service.
function resolveClaimCommand({ manual, sites = null }) {
  if (!sites) {
    const envKey = manual ? 'CLAIM_CMD_MANUAL' : 'CLAIM_CMD';
    const raw = process.env[envKey];
    if (raw) {
      const cmd = normalizeClaimCommand(raw);
      // Running something other than what the user wrote should be visible.
      if (cmd !== raw) console.log(`[${datetime()}] ${envKey}: resolved runner paths — running \`${cmd}\``);
      return cmd;
    }
  }
  return buildClaimCommand({ manual, sites });
}

// Unified profile-busy check. The chromium user-data-dir only supports one
// process at a time — four distinct code paths can hold it: session-checks
// (checkSiteStatus), interactive login sessions (activeBrowser), scheduled
// or manual claim runs (runProcess), and batch redeem (batchRedeem). Any
// entry point that wants the profile must check this first. Returns a human
// description of what's busy, or null.
// Aliveness check via signal-0 — costs nothing (no actual signal sent),
// just probes whether the kernel still has the pid. Used by browserBusy
// to detect stale runProcess state after a child died without firing
// 'close' or 'error' (host OOM-kill, signal swallowed by an exotic
// runtime, etc.). Reported as #62 (dabziuebu4egh2): panel showed
// "claim run in progress (panel:microsoft)" forever, but no MS process
// was actually running.
function _processAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }   // exists
  catch (e) {
    if (e.code === 'EPERM') return true;       // exists but unsignalable — still alive
    return false;                              // ESRCH or anything else — gone
  }
}

function browserBusy({ allowActiveBrowser = false } = {}) {
  if (checkInProgress) return 'auto-checking session status';
  if (runProcess) {
    // Defensive: verify the child is actually alive. If runProcess is
    // set but the underlying pid is gone, the close/error handlers
    // didn't fire and the scheduler would otherwise treat the panel
    // as permanently busy.
    if (!_processAlive(runProcess.pid)) {
      console.warn(`[${datetime()}] Detected stale runProcess (pid=${runProcess.pid}, source=${runSource}) — resetting state.`);
      runProcess = null;
      runSource = null;
      runStartedAt = null;
    } else {
      return `claim run in progress${runSource ? ' (' + runSource + ')' : ''}`;
    }
  }
  if (!allowActiveBrowser && activeBrowser) {
    const name = SITES[activeBrowser.siteId]?.name || activeBrowser.siteId;
    return `interactive browser session active for ${name}`;
  }
  if (batchRedeem && batchRedeem.phase !== 'done' && batchRedeem.phase !== 'stopped' && batchRedeem.phase !== 'error') {
    return 'batch redeem in progress';
  }
  if (steamRedeem && steamRedeem.phase !== 'done' && steamRedeem.phase !== 'stopped' && steamRedeem.phase !== 'error') {
    return 'Steam batch redeem in progress';
  }
  return null;
}

// ----- Batch redeem -----
// Drives the GOG /redeem page programmatically for each entry in
// prime-gaming.json that's store=gog.com, has a code, and hasn't been
// marked redeemed. Auto-clicks Continue → Redeem for each code. When
// GOG demands a captcha, pauses and lets the user solve it via noVNC;
// polls the page DOM for completion then moves on.
let batchRedeem = null;

function collectPendingGogCodes(pgDb) {
  const pending = [];
  for (const games of Object.values(pgDb.data || {})) {
    if (!games || typeof games !== 'object') continue;
    for (const [title, entry] of Object.entries(games)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.store !== 'gog.com' || !entry.code) continue;
      if (/redeemed|expired|invalid/i.test(String(entry.status || ''))) continue;
      pending.push({ title, entry });
    }
  }
  return pending;
}

async function countPendingGogCodes() {
  try {
    const pgDb = await jsonDb('prime-gaming.json', {});
    return collectPendingGogCodes(pgDb).length;
  } catch {
    return 0;
  }
}

async function processOneRedeemCode(page, code) {
  // /en keeps the success heading English regardless of context locale
  await page.goto(`https://www.gog.com/en/redeem/${encodeURIComponent(code)}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2000);
  // URL-based pre-fill usually works; fall back to filling #codeInput explicitly.
  try { await page.fill('#codeInput', code); } catch {}
  // Click Continue — GOG fires GET /v1/bonusCodes/<code> in response.
  const r1Promise = page.waitForResponse(
    r => r.request().method() === 'GET' && r.url().startsWith('https://redeem.gog.com/v1/bonusCodes/'),
    { timeout: 20000 },
  );
  await page.click('[type="submit"]');
  const r1 = await r1Promise;
  const r1t = await r1.text();
  let r1j = {}; try { r1j = JSON.parse(r1t); } catch {}
  const reason1 = String(r1j.reason || '').toLowerCase();
  if (reason1 === 'code_used') return { outcome: 'used' };
  if (reason1 === 'code_not_found') return { outcome: 'not-found' };
  if (reason1.includes('captcha')) return { outcome: 'captcha', productTitle: null };
  // Valid — click Redeem; GOG fires POST /v1/bonusCodes/<code>.
  const r2Promise = page.waitForResponse(
    r => r.request().method() === 'POST' && r.url().startsWith('https://redeem.gog.com/v1/bonusCodes/'),
    { timeout: 20000 },
  );
  await page.click('[type="submit"]');
  const r2 = await r2Promise;
  const r2t = await r2.text();
  let r2j = {}; try { r2j = JSON.parse(r2t); } catch {}
  const reason2 = String(r2j.reason2 || r2j.reason || '').toLowerCase();
  if (r2j.type === 'async_processing') {
    await page.locator('h1:has-text("Code redeemed successfully!")').waitFor({ timeout: 15000 }).catch(() => {});
    return { outcome: 'redeemed', productTitle: r1j.products?.[0]?.title };
  }
  if (reason2.includes('captcha')) return { outcome: 'captcha', productTitle: r1j.products?.[0]?.title };
  return { outcome: 'unknown', raw: r2j };
}

async function waitForCaptchaResolution(page) {
  // User solves captcha + clicks Redeem themselves. Poll DOM for result.
  const deadline = Date.now() + 10 * 60 * 1000; // 10 min max per code
  while (Date.now() < deadline) {
    if (!batchRedeem || batchRedeem.phase === 'stopped') return 'stopped';
    try {
      if (await page.locator('h1:has-text("Code redeemed successfully!")').count() > 0) return 'redeemed';
      if (await page.locator('text=/already redeemed|already used|code was used|code used/i').count() > 0) return 'used';
      if (await page.locator('text=/not found|invalid code|doesn.t exist|incorrect/i').count() > 0) return 'not-found';
    } catch {}
    await new Promise(r => setTimeout(r, 2000));
  }
  return 'timeout';
}

async function fetchGogLibraryTitles(page) {
  const titles = new Set();
  let pageNum = 1, totalPages = 1;
  do {
    const body = await page.evaluate(async p => {
      const r = await fetch(`https://www.gog.com/account/getFilteredProducts?mediaType=1&page=${p}&sortBy=title`, { credentials: 'include' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    }, pageNum);
    const j = JSON.parse(body);
    totalPages = j.totalPages || 1;
    for (const product of j.products || []) {
      if (product?.title) titles.add(normalizeTitle(product.title));
    }
    pageNum++;
  } while (pageNum <= totalPages && pageNum <= 30);
  return titles;
}

async function runBatchRedeemLoop() {
  // Load library once up front. When GOG returns code_used, we cross-check
  // against the library — "code_used" at GOG is the same response whether
  // the code actually added the game to your account or was consumed without
  // crediting (expired / old-account / GOG weirdness). The library is the
  // ground truth for whether you actually own it.
  let libraryTitles = new Set();
  try {
    batchRedeem.message = 'Loading GOG library…';
    batchRedeem.updatedAt = datetime();
    libraryTitles = await fetchGogLibraryTitles(batchRedeem.page);
    console.log(`[${datetime()}] Batch redeem: library has ${libraryTitles.size} titles`);
  } catch (e) {
    console.log(`[${datetime()}] Batch redeem: library fetch failed, can't verify code_used against ownership — ${e.message}`);
  }

  while (batchRedeem && batchRedeem.index < batchRedeem.pending.length && batchRedeem.phase !== 'stopped') {
    const { title, entry } = batchRedeem.pending[batchRedeem.index];
    batchRedeem.currentTitle = title;
    batchRedeem.currentCode = entry.code;
    batchRedeem.message = `Processing ${title}…`;
    batchRedeem.updatedAt = datetime();

    let result;
    try {
      result = await processOneRedeemCode(batchRedeem.page, entry.code);
    } catch (e) {
      console.error(`[${datetime()}] Batch redeem: ${title} — ${e.message}`);
      result = { outcome: 'error', error: e.message };
    }

    let finalOutcome = result.outcome;
    if (result.outcome === 'captcha') {
      batchRedeem.phase = 'awaiting-captcha';
      batchRedeem.message = `Solve captcha + click Redeem for "${title}" in the browser — auto-continuing when done.`;
      batchRedeem.updatedAt = datetime();
      finalOutcome = await waitForCaptchaResolution(batchRedeem.page);
      if (finalOutcome === 'stopped') break;
      batchRedeem.phase = 'running';
    }

    if (finalOutcome === 'redeemed') {
      entry.status = 'claimed and redeemed (batch)';
      batchRedeem.stats.redeemed++;
    } else if (finalOutcome === 'used') {
      // GOG says the code is consumed. Cross-check the library to distinguish
      // truly-redeemed (game in library) from consumed-but-lost (expired).
      if (usedCodeInGogLibrary(libraryTitles, title, entry.gogTitle || result.productTitle)) {
        entry.status = 'claimed and redeemed (verified via GOG)';
        batchRedeem.stats.used++;
      } else {
        entry.status = GOG_USED_NOT_FOUND;
        batchRedeem.stats.notFound++; // count under "invalid" since it's not redeemable
        console.log(`[${datetime()}] Batch redeem: ${title} — GOG says code_used but title not in library; marking as expired`);
      }
    } else if (finalOutcome === 'not-found') {
      entry.status = 'claimed, code expired or invalid';
      batchRedeem.stats.notFound++;
    } else if (finalOutcome === 'timeout') {
      batchRedeem.stats.timeouts++;
      console.log(`[${datetime()}] Batch redeem: ${title} — timed out, moving on`);
    } else if (finalOutcome === 'error') {
      batchRedeem.stats.errors++;
    } else {
      batchRedeem.stats.unknown++;
    }
    try { await batchRedeem.pgDb.write(); } catch {}

    batchRedeem.index++;
  }

  if (batchRedeem) {
    batchRedeem.phase = batchRedeem.phase === 'stopped' ? 'stopped' : 'done';
    const s = batchRedeem.stats;
    batchRedeem.message = `Batch ${batchRedeem.phase} — ${s.redeemed} redeemed, ${s.used} already, ${s.notFound} invalid${s.errors ? `, ${s.errors} errors` : ''}`;
    batchRedeem.updatedAt = datetime();
    try { await batchRedeem.context.close(); } catch {}
    batchRedeem.context = null;
    batchRedeem.page = null;
    console.log(`[${datetime()}] Batch redeem ${batchRedeem.phase}: ${batchRedeem.message}`);
  }
}

async function startBatchRedeem() {
  const busy = browserBusy({ allowActiveBrowser: true });
  if (busy) throw new Error(`Cannot start batch redeem — ${busy}.`);
  if (activeBrowser) await closeBrowser();

  const pgDb = await jsonDb('prime-gaming.json', {});
  const pending = collectPendingGogCodes(pgDb);
  if (!pending.length) throw new Error('No pending GOG codes to redeem.');

  console.log(`[${datetime()}] Starting batch redeem for ${pending.length} GOG code(s)...`);
  const { context, page } = await launchContext('gog', {
    record: false,
    sigint: false,
    contextOptions: { headless: false },
  });
  try { await page.setViewportSize({ width: cfg.width, height: cfg.height }); } catch {}
  context.setDefaultTimeout(0); // batch-redeem drives its own timeouts

  batchRedeem = {
    context, page, pgDb, pending,
    index: 0,
    stats: { redeemed: 0, used: 0, notFound: 0, unknown: 0, errors: 0, timeouts: 0 },
    phase: 'running',
    currentTitle: null, currentCode: null,
    message: `Starting — ${pending.length} code(s) queued`,
    startedAt: datetime(), updatedAt: datetime(),
  };

  runBatchRedeemLoop().catch(e => {
    console.error(`[${datetime()}] Batch redeem loop crashed:`, e);
    if (batchRedeem) {
      batchRedeem.phase = 'error';
      batchRedeem.message = `Error: ${e.message}`;
    }
  });

  return { success: true, total: pending.length };
}

async function stopBatchRedeem() {
  if (!batchRedeem) return { success: false, error: 'No batch redeem active.' };
  batchRedeem.phase = 'stopped';
  batchRedeem.message = 'Stopped by user';
  batchRedeem.updatedAt = datetime();
  try { if (batchRedeem.context) await batchRedeem.context.close(); } catch {}
  return { success: true, stats: batchRedeem.stats };
}

function clearFinishedBatchRedeem() {
  if (batchRedeem && (batchRedeem.phase === 'done' || batchRedeem.phase === 'stopped' || batchRedeem.phase === 'error')) {
    batchRedeem = null;
  }
}

// ----- Steam batch redeem -----
// Drives store.steampowered.com/account/registerkey for each pending Steam
// key found across any service's claim DB (CLAIM_DB_FILES). An entry is
// "pending" when it has store=steampowered.com, a code, and the status
// hasn't already been marked redeemed/expired/invalid/locked. Steam's
// activation page returns a structured AJAX JSON response we intercept
// to determine outcome; we cross-check ambiguous "already_owned" cases
// only via response text since Steam responses are usually unambiguous
// (no library cross-check, unlike GOG where code_used is overloaded).
//
// Anti-bot: Steam occasionally serves a captcha mid-batch and rate-limits
// after ~10 failed attempts in a short window. Captcha → pause and let
// the user solve via VNC, same pattern as GOG. Rate-limit → bail the
// batch so we don't burn through more keys than necessary.
let steamRedeem = null;

// ?l=english keeps the page English regardless of context locale (as steam.js does)
const STEAM_REDEEM_URL = 'https://store.steampowered.com/account/registerkey?l=english';
const STEAM_AJAX_URL = 'https://store.steampowered.com/account/ajaxregisterkey/';

function collectPendingSteamCodes(dbs) {
  const pending = [];
  for (const [dbFile, db] of Object.entries(dbs)) {
    for (const [user, games] of Object.entries(db.data || {})) {
      if (!games || typeof games !== 'object') continue;
      for (const [title, entry] of Object.entries(games)) {
        if (!entry || typeof entry !== 'object') continue;
        if (entry.store !== 'steampowered.com' || !entry.code) continue;
        if (/redeemed|expired|invalid|locked|not available/i.test(String(entry.status || ''))) continue;
        pending.push({ db, dbFile, user, title, entry });
      }
    }
  }
  return pending;
}

async function countPendingSteamCodes() {
  try {
    const dbs = {};
    for (const file of Object.values(getClaimDbFiles())) {
      try { dbs[file] = await jsonDb(file, {}); } catch { /* DB doesn't exist yet */ }
    }
    return collectPendingSteamCodes(dbs).length;
  } catch {
    return 0;
  }
}

// Parse Steam's ajaxregisterkey JSON response into a normalized outcome.
// The actual discriminator is `purchase_result_details` (Steam's enum)
// — not `success`, which is just 1 (any success) / 2 (any failure).
// `error_text` is reliably populated only for a small subset of failures;
// most go through the numeric detail code with empty error_text. Codes
// observed in this account's test run plus documented values:
//   0   NoDetail (paired with success=1 → genuine activation)
//   5   InvalidKey
//   9   AlreadyOwned by this account
//   14  alternate already-owned bucket some packages return
//   15  AlreadyActivatedDifferentAccount
//   24  RegionLocked / not available in this country
//   36  ItemAlreadyClaimed
//   50  ExpiredCdKey
//   53  RateLimitExceeded
//   71  RestrictedCountry
function classifySteamResponse(json) {
  if (!json || typeof json !== 'object') return { outcome: 'unknown', raw: json };
  const success = Number(json.success);
  const detail = Number(
    json.purchase_result_details ??
    json.purchase_receipt_info?.result_detail,
  );
  const productTitle = json.purchase_receipt_info?.line_items?.[0]?.line_item_description || null;
  const errText = String(json.error_text || json.errorText || '').toLowerCase();

  // Genuine new activation: success=1 with no failure detail.
  if (success === 1 && (!Number.isFinite(detail) || detail === 0)) {
    return { outcome: 'redeemed', productTitle };
  }

  switch (detail) {
    case 5:  return { outcome: 'invalid',        productTitle };
    case 9:  return { outcome: 'already-owned',  productTitle };
    case 14: return { outcome: 'already-owned',  productTitle };
    case 15: return { outcome: 'used-elsewhere', productTitle };
    case 24: return { outcome: 'region-locked',  productTitle };
    case 36: return { outcome: 'used-elsewhere', productTitle };
    case 50: return { outcome: 'invalid',        productTitle };
    case 53: return { outcome: 'rate-limited',   productTitle };
    case 71: return { outcome: 'region-locked',  productTitle };
  }

  // Fall back to error_text matching for any code not enumerated above.
  if (errText.includes('already activated by a different steam account')) return { outcome: 'used-elsewhere', productTitle };
  if (errText.includes('already owns') || errText.includes('already in your steam library')) return { outcome: 'already-owned', productTitle };
  if (errText.includes('not valid') || errText.includes('does not appear to be valid') || errText.includes('expired')) return { outcome: 'invalid', productTitle };
  if (errText.includes('not available') || errText.includes('region')) return { outcome: 'region-locked', productTitle };
  if (errText.includes('too many') || errText.includes('try again later')) return { outcome: 'rate-limited', productTitle };
  if (errText.includes('captcha')) return { outcome: 'captcha', productTitle };

  return { outcome: 'unknown', raw: json };
}

async function processOneSteamKey(page, key) {
  await page.goto(STEAM_REDEEM_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(1500);
  // The activation form is straightforward: product_key input, agreement
  // checkbox (not always present on every account), and #register_btn.
  try { await page.fill('#product_key', key); } catch (e) {
    return { outcome: 'error', error: 'product_key input not found: ' + e.message };
  }
  try { await page.check('#accept_ssa'); } catch { /* checkbox not always present */ }
  const respPromise = page.waitForResponse(
    r => r.request().method() === 'POST' && r.url().startsWith(STEAM_AJAX_URL),
    { timeout: 30000 },
  ).catch(() => null);
  try {
    if (await page.locator('#register_btn').count() > 0) await page.click('#register_btn');
    else if (await page.locator('button:has-text("Continue")').count() > 0) await page.click('button:has-text("Continue")');
    else await page.click('button[type="submit"], a.btnv6_blue_hoverfade');
  } catch (e) {
    return { outcome: 'error', error: 'register button click failed: ' + e.message };
  }
  const resp = await respPromise;
  if (!resp) return await scrapeDomOutcome(page);
  let json = {};
  try { json = await resp.json(); } catch { json = {}; }
  const result = classifySteamResponse(json);
  if (result.outcome === 'unknown') {
    // Augment with DOM scrape — covers any future success=2 case where
    // the JSON shape changes but Steam still renders a recognizable
    // error in the page text.
    const dom = await scrapeDomOutcome(page);
    if (dom.outcome !== 'unknown') return dom;
    // Log just enough to diagnose if we ever miss a code in the wild —
    // not the full body since that includes packageids and timestamps.
    console.log(`[${datetime()}] Steam redeem: unknown response — success=${json.success} detail=${json.purchase_result_details ?? json.purchase_receipt_info?.result_detail} errText="${(json.error_text || '').slice(0, 100)}"`);
  }
  return result;
}

async function scrapeDomOutcome(page) {
  try {
    if (await page.locator('text=/Welcome to your new game|Your transaction is complete/i').count() > 0) {
      return { outcome: 'redeemed', productTitle: null };
    }
    if (await page.locator('text=/already owns this product|already in your Steam library/i').count() > 0) {
      return { outcome: 'already-owned' };
    }
    if (await page.locator('text=/already activated by a different/i').count() > 0) {
      return { outcome: 'used-elsewhere' };
    }
    if (await page.locator('text=/not valid|expired|incorrect/i').count() > 0) {
      return { outcome: 'invalid' };
    }
    if (await page.locator('text=/not available .* country|region/i').count() > 0) {
      return { outcome: 'region-locked' };
    }
    if (await page.locator('text=/too many .* attempts|try again later/i').count() > 0) {
      return { outcome: 'rate-limited' };
    }
  } catch { /* selector errors fall through */ }
  return { outcome: 'unknown' };
}

async function waitForSteamCaptchaResolution(page) {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    if (!steamRedeem || steamRedeem.phase === 'stopped') return 'stopped';
    const dom = await scrapeDomOutcome(page).catch(() => ({ outcome: 'unknown' }));
    if (dom.outcome !== 'unknown' && dom.outcome !== 'captcha') return dom.outcome;
    await new Promise(r => setTimeout(r, 2000));
  }
  return 'timeout';
}

async function runSteamRedeemLoop() {
  while (steamRedeem && steamRedeem.index < steamRedeem.pending.length && steamRedeem.phase !== 'stopped') {
    const { db, title, entry } = steamRedeem.pending[steamRedeem.index];
    steamRedeem.currentTitle = title;
    steamRedeem.currentCode = entry.code;
    steamRedeem.message = `Processing ${title}…`;
    steamRedeem.updatedAt = datetime();

    let result;
    try {
      result = await processOneSteamKey(steamRedeem.page, entry.code);
    } catch (e) {
      console.error(`[${datetime()}] Steam redeem: ${title} — ${e.message}`);
      result = { outcome: 'error', error: e.message };
    }

    let finalOutcome = result.outcome;
    if (result.outcome === 'captcha') {
      steamRedeem.phase = 'awaiting-captcha';
      steamRedeem.message = `Solve captcha for "${title}" in the browser — auto-continuing when done.`;
      steamRedeem.updatedAt = datetime();
      finalOutcome = await waitForSteamCaptchaResolution(steamRedeem.page);
      if (finalOutcome === 'stopped') break;
      steamRedeem.phase = 'running';
    }

    if (finalOutcome === 'redeemed') {
      entry.status = 'claimed and redeemed (Steam batch)';
      steamRedeem.stats.redeemed++;
    } else if (finalOutcome === 'already-owned') {
      entry.status = 'claimed and redeemed (Steam: already owned)';
      steamRedeem.stats.alreadyOwned++;
    } else if (finalOutcome === 'used-elsewhere') {
      entry.status = 'claimed, code activated on a different Steam account';
      steamRedeem.stats.usedElsewhere++;
    } else if (finalOutcome === 'invalid') {
      entry.status = 'claimed, code expired or invalid (Steam)';
      steamRedeem.stats.invalid++;
    } else if (finalOutcome === 'region-locked') {
      entry.status = 'claimed, code not available in this region';
      steamRedeem.stats.regionLocked++;
    } else if (finalOutcome === 'rate-limited') {
      // Stop the batch — Steam will start failing every key and we don't
      // want to burn through more attempts.
      steamRedeem.message = `Steam rate-limited at "${title}" — stopping batch to avoid burning more keys. Retry later.`;
      steamRedeem.stats.rateLimited++;
      console.log(`[${datetime()}] Steam redeem: rate-limited at ${title}, halting batch.`);
      try { await db.write(); } catch {}
      steamRedeem.phase = 'stopped';
      break;
    } else if (finalOutcome === 'timeout') {
      steamRedeem.stats.timeouts++;
      console.log(`[${datetime()}] Steam redeem: ${title} — timed out, moving on`);
    } else if (finalOutcome === 'error') {
      steamRedeem.stats.errors++;
    } else {
      steamRedeem.stats.unknown++;
    }
    try { await db.write(); } catch {}
    steamRedeem.index++;
  }

  if (steamRedeem) {
    steamRedeem.phase = steamRedeem.phase === 'stopped' ? 'stopped' : 'done';
    const s = steamRedeem.stats;
    const summaryBits = [];
    if (s.redeemed) summaryBits.push(`${s.redeemed} redeemed`);
    if (s.alreadyOwned) summaryBits.push(`${s.alreadyOwned} already owned`);
    if (s.usedElsewhere) summaryBits.push(`${s.usedElsewhere} used elsewhere`);
    if (s.invalid) summaryBits.push(`${s.invalid} invalid`);
    if (s.regionLocked) summaryBits.push(`${s.regionLocked} region-locked`);
    if (s.rateLimited) summaryBits.push(`rate-limited`);
    if (s.errors) summaryBits.push(`${s.errors} errors`);
    steamRedeem.message = `Steam batch ${steamRedeem.phase} — ${summaryBits.join(', ') || 'no results'}`;
    steamRedeem.updatedAt = datetime();
    try { await steamRedeem.context.close(); } catch {}
    steamRedeem.context = null;
    steamRedeem.page = null;
    console.log(`[${datetime()}] Steam redeem ${steamRedeem.phase}: ${steamRedeem.message}`);
  }
}

async function startSteamRedeem() {
  const busy = browserBusy({ allowActiveBrowser: true });
  if (busy) throw new Error(`Cannot start Steam batch redeem — ${busy}.`);
  if (activeBrowser) await closeBrowser();

  // Open every claim DB that the registry knows about. Pending keys can
  // come from any of them — today only prime-gaming.json carries Steam
  // entries (rare), but Humble/Fanatical collectors will write into their
  // own DBs and this loop picks those up automatically.
  const dbs = {};
  for (const file of Object.values(getClaimDbFiles())) {
    try { dbs[file] = await jsonDb(file, {}); }
    catch (e) { console.warn(`[${datetime()}] Steam redeem: couldn't open ${file}: ${e.message}`); }
  }
  const pending = collectPendingSteamCodes(dbs);
  if (!pending.length) throw new Error('No pending Steam keys to redeem.');

  console.log(`[${datetime()}] Starting Steam batch redeem for ${pending.length} key(s)...`);
  const { context, page } = await launchContext('steam', {
    record: false,
    sigint: false,
    contextOptions: { headless: false },
  });
  try { await page.setViewportSize({ width: cfg.width, height: cfg.height }); } catch {}
  context.setDefaultTimeout(0);

  steamRedeem = {
    context, page, pending,
    index: 0,
    stats: {
      redeemed: 0, alreadyOwned: 0, usedElsewhere: 0,
      invalid: 0, regionLocked: 0, rateLimited: 0,
      errors: 0, timeouts: 0, unknown: 0,
    },
    phase: 'running',
    currentTitle: null, currentCode: null,
    message: `Starting — ${pending.length} key(s) queued`,
    startedAt: datetime(), updatedAt: datetime(),
  };

  runSteamRedeemLoop().catch(e => {
    console.error(`[${datetime()}] Steam redeem loop crashed:`, e);
    if (steamRedeem) {
      steamRedeem.phase = 'error';
      steamRedeem.message = `Error: ${e.message}`;
    }
  });

  return { success: true, total: pending.length };
}

async function stopSteamRedeem() {
  if (!steamRedeem) return { success: false, error: 'No Steam batch redeem active.' };
  steamRedeem.phase = 'stopped';
  steamRedeem.message = 'Stopped by user';
  steamRedeem.updatedAt = datetime();
  try { if (steamRedeem.context) await steamRedeem.context.close(); } catch {}
  return { success: true, stats: steamRedeem.stats };
}

function clearFinishedSteamRedeem() {
  if (steamRedeem && (steamRedeem.phase === 'done' || steamRedeem.phase === 'stopped' || steamRedeem.phase === 'error')) {
    steamRedeem = null;
  }
}

async function checkAllSites() {
  const results = {};
  const active = activeServices();
  for (const siteId of Object.keys(SITES)) {
    if (!active.has(siteId)) continue; // skip deactivated services
    if (activeBrowser) {
      results[siteId] = { error: 'Browser session active, close it first.' };
      continue;
    }
    results[siteId] = await checkSiteStatus(siteId);
  }
  return results;
}

// A manual run can sign in by itself (saved credentials, or the user logging in
// via noVNC during the login wait), but only checkSiteStatus() and Verify
// update the Sessions card. Without this the card keeps saying "Not logged in"
// until the next scheduled run. Only services that finished fine while their
// card says otherwise are checked, so a normal run opens no extra browser.
async function recheckAfterManualRun(okIds) {
  for (const id of okIds) {
    if (!SITES[id] || siteStatus[id].status === 'logged_in') continue;
    await checkSiteStatus(id);
  }
}

function runAllScripts({ source = 'panel', sites = null, extraEnv = null } = {}) {
  const busy = browserBusy();
  if (busy) return { success: false, error: `Cannot start run — ${busy}.` };

  runLog = [];
  runStatus = 'running';
  runSource = sites ? source + ':' + sites.join('+') : source;
  runStartedAt = Date.now();
  const label = sites ? sites.join('+') : 'all';
  console.log(`[${datetime()}] Starting claim scripts (${source}/${label})...`);

  // For scheduled runs, set NOWAIT=1 so scripts exit fast on stale sessions
  // instead of waiting for interactive login. We follow up with a session
  // re-check to notify the user about any sites that now need manual action.
  const isScheduler = source.startsWith('scheduler');
  const childEnv = isScheduler
    ? { ...process.env, NOWAIT: '1' }
    : { ...process.env };
  if (extraEnv) Object.assign(childEnv, extraEnv);
  // Single-service / explicit Run bypasses the MS internal window so a test
  // click at 3 PM doesn't sleep 17 hours until the 8 AM window opens.
  // Can't just set MS_SCHEDULE_HOURS=0 here — the in-app config layer
  // (data/config.json) overrides env, so if the user has saved a value via
  // Settings the env change is ignored. MS_SKIP_WINDOW is read by
  // microsoft.js directly, outside the cfg-merge path, so it always wins.
  if (sites && (sites.includes('microsoft') || sites.includes('microsoft-mobile'))) {
    childEnv.MS_SKIP_WINDOW = '1';
  }

  // Manual "Run Now" uses the subset without microsoft.js so it actually ends.
  // Both paths build dynamically from the current active-service set so
  // deactivating a site takes effect on the next run without a restart.
  // Scheduler sources ('scheduler', 'scheduler-main', 'scheduler-ms') all
  // count as non-manual so a user's CLAIM_CMD env override still applies in
  // legacy combined mode (sites=null).
  const cmd = resolveClaimCommand({ manual: !isScheduler, sites });
  if (!cmd) {
    console.log(`[${datetime()}] Run (${source}): no matching services — skipping.`);
    runStatus = 'idle';
    return { success: false, error: sites
      ? 'Service "' + sites.join(', ') + '" not recognized or inactive.'
      : 'No active services configured. Enable at least one in Settings → Services.' };
  }

  // Run header — one line per claim run with the date, so the docker
  // logs / Logs tab clearly delimit one day's run from the next. The
  // runLog entry sets time:null so the Logs tab renders the header
  // without a redundant timestamp prefix (`=== Free Games Run — … ===`
  // is meant to be a clean visual delimiter, not another data row).
  const runDate = new Date().toISOString().slice(0, 10);
  // Include the panel's APP_VERSION inline so a glance at the run-log
  // header (in docker logs or the Past Runs picker) tells you which
  // version of the fork produced this run — important when triaging
  // "did this bug land before or after I upgraded" kinds of questions.
  const versionTag = APP_VERSION ? ` v${APP_VERSION}` : '';
  const runHeader = `=== Free Games Run${versionTag} — ${runDate} ===`;
  process.stdout.write(`\n${runHeader}\n\n`);
  runLog.push({ type: 'system', text: runHeader, time: null });

  // Aggregator for the run-level footer. Each service emits one [run]
  // marker on clean exit; the runner sums the metrics across all of
  // them into a single run-complete line.
  const runAgg = { services: 0, claimed: 0, skipped: 0, failed: 0, alreadyOwned: 0, tracked: 0, new: 0, pointsEarned: 0, onPage: 0, coins: 0 };
  // microsoft.js reached its end-of-session summary. Decides whether to mark
  // today's MS schedule fired now that the chain exit code also reflects
  // failures in earlier scripts.
  let msReportedOk = false;
  // Services whose [run] marker reported success in this run.
  const reportedOk = new Set();

  // detached:true makes bash the leader of a new process group so the
  // Stop endpoint can SIGTERM the whole group (bash + node children +
  // their patchright Chromium descendants) via `process.kill(-child.pid)`.
  // Without this, signalling the immediate child only reaches bash, which
  // doesn't forward signals mid-pipeline, so SIGTERM was effectively a
  // no-op — children kept running while runProcess was cleared, causing
  // overlapping pipelines to fight over /fgc/data/browser (2026-05-14).
  const child = spawn('bash', ['-c', cmd], {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });

  runProcess = child;
  // Reset the diagnostics scanner's per-stream tail buffers so the
  // previous run's tail can't bleed into this run's first-event window
  // (would re-trigger fingerprints we already recorded). Also clears
  // the section-header pointer so this run starts in `unknown` until
  // it actually hits its first ─── header.
  resetScanState();
  // Per-stream keys for _scanForErrors's tail buffer — keeps stdout
  // and stderr lookback independent. Including child.pid so two child
  // processes can't collide if their lifetimes overlap (shouldn't
  // happen in normal scheduler flow, but cheap insurance).
  const scanStdoutKey = `stdout:${child.pid}`;
  const scanStderrKey = `stderr:${child.pid}`;

  runDone = new Promise(resolve => {
    child.stdout.on('data', data => {
      process.stdout.write(data); // keep `docker logs` useful
      const text = data.toString();
      // Diagnostics detection — pattern-match for crashes/uncaught
      // exceptions and dedupe-record them to data/diagnostics-state.json.
      // Banner UI in phase 2 reads from there. No-op when env disables
      // the feature or the DB hasn't loaded yet.
      _scanForErrors(text, scanStdoutKey);
      // Captcha markers from src/util.js#awaitUserCaptchaSolve. Parsed here
      // (not in the per-line forEach below) so multi-line buffers still match.
      const startMatch = text.match(/\[CAPTCHA-START\] service=(\S+)\s+label=(.*?)(?:\r?\n|$)/);
      if (startMatch) {
        captchaPending = { service: startMatch[1], label: startMatch[2].trim(), since: datetime() };
      }
      const endMatch = text.match(/\[CAPTCHA-END\] service=(\S+)/);
      if (endMatch && captchaPending && captchaPending.service === endMatch[1]) {
        captchaPending = null;
      }
      // [run] markers from src/util.js#log.summary — combined success +
      // metrics signal, replacing the prior separate [RUN-SUCCESS] +
      // [RUN-SUMMARY] pair. Shape:
      //   [run] service=<id> ok claimed=<n> skipped=<n> <key>=<v> ...
      // The `ok` keyword carries success — `recordLastRunSuccess` only
      // fires when present. matchAll because microsoft.js emits two
      // markers (microsoft + microsoft-mobile) at the end of the run.
      for (const m of text.matchAll(/\[run\] service=(\S+) ok((?:\s+\w+=\d+)*)/g)) {
        recordLastRunSuccess(m[1]);
        reportedOk.add(m[1]);
        if (m[1] === 'microsoft' || m[1] === 'microsoft-mobile') msReportedOk = true;
        runAgg.services++;
        for (const f of m[2].matchAll(/(\w+)=(\d+)/g)) {
          if (runAgg[f[1]] != null) runAgg[f[1]] += Number(f[2]);
        }
      }
      const lines = text.split('\n').filter(l => l.length);
      lines.forEach(l => {
        // [run] markers are the parser-only sibling of the human "summary:"
        // line — same data, twice. Hide them from the panel's Logs tab
        // (they still show up in `docker logs` for developer debugging,
        // and the matchAll above has already extracted what the runner
        // needs for lastSuccessfulRun + footer aggregation).
        if (/^\s*\[run\]\s/.test(l)) return;
        // Structural lines (─── section headers, === run delimiters) render
        // without a per-line timestamp prefix — they're visual delimiters,
        // not log events. ─── headers also get a synthetic blank line above
        // them so per-service blocks read as discrete chunks.
        const isSection = /^───/.test(l);
        const isHeader  = /^===/.test(l);
        if (isSection) {
          const last = runLog[runLog.length - 1];
          if (last && last.text !== '') runLog.push({ type: 'stdout', text: '', time: null });
        }
        runLog.push({ type: 'stdout', text: l, time: (isSection || isHeader) ? null : datetime() });
        if (runLog.length > 500) runLog.shift();
      });
    });

    child.stderr.on('data', data => {
      process.stderr.write(data);
      const text = data.toString();
      // Diagnostics: uncaught exceptions land on stderr (node:internal/
      // modules/run_main:NN preamble), so scan stderr too. Same dedup +
      // fingerprint path as stdout — pattern set isn't stream-specific.
      _scanForErrors(text, scanStderrKey);
      const lines = text.split('\n').filter(l => l.length);
      lines.forEach(l => {
        runLog.push({ type: 'stderr', text: l, time: datetime() });
        if (runLog.length > 500) runLog.shift();
      });
    });

    // Persist the scheduler-main wake anchor (issue #32). Updated from
    // the close handler whenever a scheduler-main run finishes; used by
    // computeMainWakeMs on boot so a panel restart doesn't reset the
    // bare-LOOP wake clock. Persist regardless of exit code — partial
    // failure still counts as "we fired today, don't fire again on
    // restart." Best-effort; write failures fall back to the original
    // sleep-from-now behavior.
    const persistMainCompletion = async () => {
      if (!schedulerStateDb) return;
      try {
        schedulerStateDb.data.lastMainCompletedAt = new Date().toISOString();
        await schedulerStateDb.write();
      } catch (e) {
        console.error(`[${datetime()}] failed to persist scheduler state: ${e.message}`);
      }
    };

    // Persist a finished run to data/runs.json so the Logs tab can
    // surface history. Called from both close and error handlers below.
    // Captures runLog at this exact moment (before runAllScripts resets
    // it on the next run) plus a snapshot of runAgg's aggregate counters
    // and metadata. Best-effort — DB write failures don't break the run.
    const persistRunHistory = async (exitCode, errorMsg) => {
      if (!runHistoryDb) return;
      try {
        runHistoryDb.data.runs.push({
          at: runStartedAt ? datetime(new Date(runStartedAt)) : datetime(),
          source: runSource,
          exitCode,
          status: runStatus,
          durationSec: runStartedAt ? Math.round((Date.now() - runStartedAt) / 1000) : null,
          summary: { ...runAgg },
          error: errorMsg || null,
          log: runLog.slice(),
        });
        const cap = getRunHistoryMax();
        if (runHistoryDb.data.runs.length > cap) {
          runHistoryDb.data.runs = runHistoryDb.data.runs.slice(-cap);
        }
        await runHistoryDb.write();
      } catch (e) {
        console.error(`[${datetime()}] failed to persist run history: ${e.message}`);
      }
    };

    child.on('close', code => {
      // 'finished' = "last run had errors" (Sessions strip, Logs ✗, HA
      // last_run_status). Per-item failures count too: a service can exit
      // 0 after a claim failed (e.g. Epic's page-closed early exit).
      runStatus = code === 0 && !runAgg.failed ? 'success' : 'finished';
      // Run-level footer summarises the aggregated [run] markers. claimed
      // and skipped always show (even when zero) so users can scan
      // vertically for the headline counts. Other fields appear only when
      // non-zero to avoid clutter. Footer skipped entirely if no service
      // reported in (config error, all services skipped).
      if (runAgg.services > 0) {
        const footerParts = [
          `${runAgg.services} services`,
          `${runAgg.claimed} claimed`,
          `${runAgg.skipped} skipped`,
        ];
        if (runAgg.failed) footerParts.push(`${runAgg.failed} failed`);
        if (runAgg.alreadyOwned) footerParts.push(`${runAgg.alreadyOwned} already owned`);
        if (runAgg.new) footerParts.push(`${runAgg.new} new tracked`);
        if (runAgg.pointsEarned) footerParts.push(`${runAgg.pointsEarned} points earned`);
        const footer = `=== Run complete: ${footerParts.join(', ')}, exit ${code} ===`;
        process.stdout.write(`\n${footer}\n`);
        // time:null suppresses the Logs tab's per-line timestamp prefix —
        // the "===" delimiter reads cleaner without it.
        runLog.push({ type: 'system', text: footer, time: null });
      }
      // "Scripts finished with exit code N" runLog push removed —
      // the run-complete footer above carries the exit code, and
      // duplicating it in two consecutive lines was redundant.
      lastRun = {
        at: datetime(),
        atIso: new Date().toISOString(),
        source: runSource,
        exitCode: code,
        status: runStatus,
        durationSec: runStartedAt ? Math.round((Date.now() - runStartedAt) / 1000) : null,
      };
      // If this run included microsoft.js (any source — scheduled, manual,
      // per-card test), mark today's MS schedule fired so the decoupled MS
      // loop won't re-fire later the same day. Without this, a manual
      // 09:00 click + scheduled 10:48 fire would double-run MS.
      // Basename, not `node <path>`: the registry owns the path, and it moves.
      // A non-zero chain exit can now come from an earlier script, so also
      // accept microsoft.js's own [run] marker as proof that it ran.
      if ((code === 0 || msReportedOk) && /\bmicrosoft\.js\b/.test(cmd)) {
        try { markMsRunFiredToday(); } catch {}
      }
      // Persist the scheduler-main completion timestamp so a panel
      // restart doesn't reset the bare-LOOP wake clock (issue #32).
      // We persist regardless of exit code — the intent is "scheduler
      // woke up and fired today", a partial-failure shouldn't cause us
      // to fire again immediately on next restart.
      if (runSource && runSource.startsWith('scheduler-main')) {
        void persistMainCompletion();
      }
      // Persist before clearing the closure-captured runSource/runStartedAt
      // so the history entry has the right metadata.
      void persistRunHistory(code, null);
      runProcess = null;
      runSource = null;
      runStartedAt = null;
      captchaPending = null; // safety-net in case END marker was missed
      console.log(`[${datetime()}] All scripts finished (exit code ${code}).`);
      resolve(code);
      // Scheduled runs re-check every session in postRun. A stopped run has
      // code null.
      if (source === 'panel' && code !== null) void recheckAfterManualRun(reportedOk);
    });

    child.on('error', err => {
      runStatus = 'error';
      runLog.push({ type: 'system', text: `Error: ${err.message}`, time: datetime() });
      lastRun = {
        at: datetime(),
        atIso: new Date().toISOString(),
        source: runSource,
        exitCode: -1,
        status: 'error',
        durationSec: runStartedAt ? Math.round((Date.now() - runStartedAt) / 1000) : null,
        error: err.message,
      };
      void persistRunHistory(-1, err.message);
      runProcess = null;
      runSource = null;
      runStartedAt = null;
      captchaPending = null;
      resolve(-1);
    });
  });

  return { success: true };
}

// ----- Scheduler -----
// Two independent schedules:
//   * Main schedule — fires non-MS active services. Driven by START_TIME
//     (anchor + LOOP interval) or bare LOOP (sleep N seconds after last run).
//   * MS schedule  — fires microsoft.js alone, at MS_SCHEDULE_START + a
//     random offset within MS_SCHEDULE_HOURS. Today's pick is persisted to
//     data/ms-schedule-today.json so config saves don't reshuffle the
//     visible "next MS run" timestamp.
//
// Legacy combined mode (back-compat for pre-#10 deploys): when the user has
// neither START_TIME nor LOOP set but does have MS_SCHEDULE_HOURS, the main
// loop wakes 30min before the MS window and fires the FULL chain (including
// microsoft.js, which sleeps internally until its random pick). The MS loop
// is suspended in this mode. Setting START_TIME or LOOP opts into decoupled.
const LOOP_SECONDS = cfg.loop;
const MS_SCHEDULE_HOURS = cfg.ms_schedule_hours;
const MS_SCHEDULE_START = cfg.ms_schedule_start;

let nextMainRun = null;       // Date | null — main chain wake
let nextMsRun = null;         // Date | null — MS-only wake (decoupled mode)
let msTodayState = null;      // last-read MS schedule state, for getState()

const MS_SCHEDULE_FILE = dataDir('ms-schedule-today.json');

function todayKey(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function nextDayKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + 1);
  return todayKey(dt);
}

function readMsScheduleToday() {
  try {
    if (!existsSync(MS_SCHEDULE_FILE)) return null;
    const raw = readFileSync(MS_SCHEDULE_FILE, 'utf8');
    if (!raw.trim()) return null;
    const p = JSON.parse(raw);
    if (!p || !p.date || !p.target || !p.status) return null;
    return p;
  } catch { return null; }
}
function writeMsScheduleToday(state) {
  try {
    mkdirSync(path.dirname(MS_SCHEDULE_FILE), { recursive: true });
    writeFileSync(MS_SCHEDULE_FILE, JSON.stringify(state, null, 2) + '\n');
  } catch (e) {
    console.error(`[${datetime()}] Scheduler (MS): failed to persist schedule: ${e.message}`);
  }
}
function pickMsTargetFor(dateKey, c) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const target = new Date(y, m - 1, d);
  const startHour = c.msStart;
  // When picking for today and we're already inside the window, constrain
  // the random offset to the *remaining* window — otherwise a uniform pick
  // can land in the past on first boot mid-window, and the immediate
  // pending+past check marks it missed before it ever ran (issue #47).
  // For a future day, the full window is fair game as before.
  const now = Date.now();
  const windowStart = new Date(y, m - 1, d, startHour, 0, 0, 0).getTime();
  const windowEnd = windowStart + c.msHours * 3600 * 1000;
  let minOffsetMin = 0;
  let maxOffsetMin = c.msHours * 60;
  if (dateKey === todayKey() && now > windowStart && now < windowEnd) {
    // 60s floor so the very first wake isn't a no-op tight-loop.
    minOffsetMin = Math.ceil((now - windowStart) / 60000) + 1;
    // If the floor sits at or past the ceiling, leave it equal — the
    // boot-time recovery in computeMsWakeMs will still reschedule the
    // remaining-window pick (sub-case 2) or mark missed (sub-case 3).
    if (minOffsetMin >= maxOffsetMin) minOffsetMin = maxOffsetMin - 1;
  }
  const span = Math.max(1, maxOffsetMin - minOffsetMin);
  const offsetMinutes = minOffsetMin + Math.floor(Math.random() * span);
  target.setHours(startHour, offsetMinutes, 0, 0);
  return { date: dateKey, target: target.toISOString(), status: 'pending' };
}

// Per-service last-success-run timestamps. Updated when service scripts
// emit their `[RUN-SUCCESS] service=<id>` marker (parsed in the stdout
// handler), persisted to data/last-runs.json so the Sessions tab can show
// "Last Successful Run …" on each card across panel restarts.
const LAST_RUNS_FILE = dataDir('last-runs.json');
let lastRunSuccess = {};
function loadLastRuns() {
  try {
    if (!existsSync(LAST_RUNS_FILE)) return;
    const raw = readFileSync(LAST_RUNS_FILE, 'utf8');
    if (!raw.trim()) return;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') lastRunSuccess = parsed;
  } catch (e) {
    console.error(`[${datetime()}] last-runs: failed to load: ${e.message}`);
  }
}
function saveLastRuns() {
  try {
    mkdirSync(path.dirname(LAST_RUNS_FILE), { recursive: true });
    writeFileSync(LAST_RUNS_FILE, JSON.stringify(lastRunSuccess, null, 2) + '\n');
  } catch (e) {
    console.error(`[${datetime()}] last-runs: failed to persist: ${e.message}`);
  }
}
function recordLastRunSuccess(siteId, ts = datetime()) {
  if (!siteId) return;
  // Trim millisecond suffix so cards render "2026-05-06 09:13:43" not
  // "…09:13:43.137" — the user-visible value is to-the-second precision.
  lastRunSuccess[siteId] = String(ts).slice(0, 19);
  saveLastRuns();
  // Transient-diagnostic auto-dismiss (Tier 2, 2026-07-21): a successful
  // run of this service after a transient-likely fingerprint means the
  // error self-healed. Silently delete any transientLikely=true entries
  // whose `script` matches — cleans up the Diagnostics/Alerts errors
  // list without user intervention. Skips entries that have been
  // decided (shared/dismissed/etc.) — user acted on them, respect that.
  _sweepTransientDiagnostics(siteId);
}
function _sweepTransientDiagnostics(siteId) {
  if (!diagnosticsDb || !diagnosticsDb.data || !diagnosticsDb.data.errors) return;
  const target = String(siteId || '').toLowerCase();
  const errs = diagnosticsDb.data.errors;
  let removed = 0;
  for (const fp of Object.keys(errs)) {
    const e = errs[fp];
    if (!e || !e.transientLikely) continue;
    if (e.decided) continue; // user acted — leave it
    const entrySiteId = e.siteId || _resolveSiteIdFromScript(e.script);
    if (String(entrySiteId || '').toLowerCase() !== target) continue;
    delete errs[fp];
    removed++;
  }
  if (removed) {
    diagnosticsDb.write().catch(err => console.warn(`[${datetime()}] diagnostics-state sweep write failed: ${err.message}`));
    console.log(`[${datetime()}] Diagnostics: auto-dismissed ${removed} transient-likely error${removed === 1 ? '' : 's'} after ${siteId} success.`);
  }
}

// v2.12.5 one-time cleanup for entries that accumulated while the Tier-2
// name-to-id resolution bug was live (v2.8.78 → v2.12.4). Any undecided
// count-1 entry whose resolved site has a successful run recorded AFTER
// firstSeen was a "would-have-been transient" entry — sweep it now so the
// Alerts / Diagnostics list is not permanently polluted. Skips entries the
// user has acted on (decided) and entries with count >= 2 (real recurring).
function _sweepStaleUndecidedDiagnostics() {
  if (!diagnosticsDb || !diagnosticsDb.data || !diagnosticsDb.data.errors) return;
  const errs = diagnosticsDb.data.errors;
  const swept = [];
  let retagged = 0;
  for (const fp of Object.keys(errs)) {
    const e = errs[fp];
    if (!e || e.decided) continue;
    // Backfill (#199): network / apprise entries recorded before v2.12.38
    // never got transientLikely, so they showed as real errors (banner,
    // no "notify" pill) until they happened again.
    if (!e.transientLikely && (isNetworkErrorMessage(e.message) || isUserSetupErrorMessage(e.message))) {
      e.transientLikely = true;
      retagged++;
    }
    // Network-class entries (#158) are swept at any count — recurrence of
    // a DNS blip isn't a signal that something in the code is wrong.
    if ((e.count || 0) !== 1 && !isNetworkErrorMessage(e.message) && !isUserSetupErrorMessage(e.message)) continue;
    const entrySiteId = e.siteId || _resolveSiteIdFromScript(e.script);
    if (!entrySiteId) continue;
    const successAt = lastRunSuccess && lastRunSuccess[entrySiteId];
    if (!successAt) continue;
    // lastSeen, not firstSeen: a multi-count network entry must be
    // superseded by a success AFTER its latest hit (identical for count 1).
    const firstSeenMs = Date.parse(e.lastSeen || e.firstSeen);
    // lastRunSuccess is "YYYY-MM-DD HH:MM:SS" (local slice) — replace the
    // space with T so Date.parse treats it as ISO-ish. Fall through on
    // any non-finite conversion (defensive).
    const successMs = Date.parse(String(successAt).replace(' ', 'T'));
    if (!isFinite(firstSeenMs) || !isFinite(successMs)) continue;
    if (successMs <= firstSeenMs) continue;
    delete errs[fp];
    swept.push(`${e.script || entrySiteId} (fp=${fp.slice(0, 8)})`);
  }
  if (swept.length || retagged) {
    diagnosticsDb.write().catch(err => console.warn(`[${datetime()}] diagnostics-state stale-sweep write failed: ${err.message}`));
  }
  if (swept.length) {
    console.log(`[${datetime()}] Diagnostics: swept ${swept.length} stale undecided error${swept.length === 1 ? '' : 's'} superseded by later success (${swept.join(', ')}).`);
  }
}
loadLastRuns();

// Called from runAllScripts close handler when any successful run included
// microsoft.js. Flips today's MS schedule to fired so the msSchedulerLoop
// won't re-fire the same day. Idempotent — writes a synthetic fired entry
// for today if no file exists yet (per-card Run before any scheduled day).
function markMsRunFiredToday() {
  const today = todayKey();
  const cur = readMsScheduleToday();
  if (cur && cur.date === today) {
    if (cur.status === 'fired') return; // already fired
    cur.status = 'fired';
    writeMsScheduleToday(cur);
    return;
  }
  // No file or stale file — synthesize a fired record for today using "now"
  // as the target. Tomorrow's pick happens on the next computeMsWakeMs call.
  writeMsScheduleToday({ date: today, target: new Date().toISOString(), status: 'fired' });
}

// True when the user has neither START_TIME nor LOOP set but does have an
// MS window — preserves pre-#10 single-chain-anchored-on-MS behavior. Also
// true when MS_RUN_WITH_MAIN_CHAIN is on, which lets users opt MS into the
// main daily run even when they have dailyStartTime/loop set (workaround
// for #69: decoupled scheduler quietly not firing in some environments).
function legacyCombinedMode(sched = getSchedulerConfig(), active = activeServices()) {
  // Parent-gate semantic (v2.11.9): only the 'microsoft' toggle controls
  // whether MS Rewards runs. microsoft-mobile is a SUB-toggle inside the
  // MS session (whether to run the mobile pass in addition to desktop),
  // handled inside microsoft.js at runtime. It doesn't run independently.
  // Previously this was an OR — which meant microsoft-mobile's default-on
  // (registry defaultActive:true, no explicit false in config.json for
  // users who never touched it) kept MS running even when parent was
  // toggled off. Reported live 2026-08-08.
  const msActive = active.has('microsoft');
  if (!msActive) return false;
  if (sched.msRunWithMainChain) return true;
  return !sched.dailyStartTime && !sched.loop && sched.msHours > 0;
}

// MS_RUN_WITH_MAIN_CHAIN with the user's own START_TIME / LOOP: the chain
// follows that schedule and microsoft.js runs inline without waiting for
// its window. Before #189 the 30m-before-MS-window wake below took over
// whenever MS_RUN_WITH_MAIN_CHAIN was on, so a LOOP interval was ignored
// and the chain fired daily at 07:30 (default window 8:00).
function msInlineWithOwnSchedule(sched = getSchedulerConfig(), active = activeServices()) {
  return legacyCombinedMode(sched, active) && (!!sched.dailyStartTime || sched.loop > 0);
}

// Random start delay (START_JITTER, #189). One pick per (base wake, max)
// so repeated computeMainWakeMs() calls (state polls, config reloads)
// agree. Keyed map, not a single slot: the anchored path probes several
// bases per call (today's past anchor, then tomorrow's).
const _mainJitter = new Map();
function mainJitterMs(baseMs, maxMin) {
  if (!(maxMin > 0)) return 0;
  const key = baseMs + ':' + maxMin;
  let j = _mainJitter.get(key);
  if (j === undefined) {
    j = Math.floor(Math.random() * (maxMin * 60 + 1)) * 1000;
    _mainJitter.set(key, j);
    while (_mainJitter.size > 32) _mainJitter.delete(_mainJitter.keys().next().value);
  }
  return j;
}

function computeMainWakeMs() {
  const c = getSchedulerConfig();
  const active = activeServices();

  // START_TIME anchor + interval (default 24h). Step forward in interval-ms
  // chunks from today's anchor until we land past now. e.g. 08:00 + 4h with
  // restart at 11:00 → wake at 12:00.
  //
  // Day-of-week mask (#108): after computing the candidate wake, if the
  // wake's local day-of-week is not in dailyStartDays, advance one day at
  // a time until we land on a masked day. Capped at 7 iterations — a
  // valid mask always contains at least one day, so we'll always find a
  // match within a week. Only applied in anchored mode (below) — the
  // interval-only path below has no wall-clock anchor where "day of
  // week" is meaningful.
  if (c.dailyStartTime) {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(c.dailyStartTime);
    if (m) {
      const hh = Number(m[1]);
      const mm = Number(m[2]);
      const intervalMs = (c.loop > 0 ? c.loop : 86400) * 1000;
      const daySet = new Set(c.dailyStartDays);
      // With a day mask, step at most one day at a time and let the mask
      // pick the day. Stepping the full interval first (e.g. 7d with a
      // Thursday-only mask) skipped a week after any restart that came
      // after the anchor time on a non-masked day: Wed + 7d = next Wed →
      // mask → Thu +8d (#184).
      const stepMs = daySet.size < 7 ? Math.min(intervalMs, 86400 * 1000) : intervalMs;
      const wake = new Date();
      wake.setHours(hh, mm, 0, 0);
      // With START_JITTER, a base anchor that's already past still counts
      // while its picked delay hasn't elapsed (anchor 07:00 + 23m jitter,
      // state poll at 07:10 → still today's 07:23).
      const pastDue = () => wake.getTime() + mainJitterMs(wake.getTime(), c.startJitterMin) <= Date.now();
      while (pastDue()) wake.setTime(wake.getTime() + stepMs);
      if (daySet.size < 7) {
        for (let i = 0; i < 7 && !daySet.has(wake.getDay()); i++) {
          wake.setDate(wake.getDate() + 1);
        }
      }
      const jitter = mainJitterMs(wake.getTime(), c.startJitterMin);
      return Math.max(wake.getTime() + jitter - Date.now(), 60 * 1000);
    }
  }

  // Legacy combined: wake 30min before the MS window, fire full chain.
  // Only when the user has no LOOP of their own (START_TIME returned
  // above) — with MS_RUN_WITH_MAIN_CHAIN + LOOP, LOOP wins (#189).
  // No START_JITTER here: microsoft.js picks its own target inside the
  // window and a start past it would push MS to tomorrow.
  if (!c.loop && legacyCombinedMode(c, active)) {
    const wakeHour = c.msStart > 0 ? c.msStart - 1 : 23;
    const wake = new Date();
    wake.setHours(wakeHour, 30, 0, 0);
    if (wake.getTime() <= Date.now()) wake.setDate(wake.getDate() + 1);
    return Math.max(wake.getTime() - Date.now(), 60 * 1000);
  }

  // Bare LOOP (no anchor) — anchor on the last persisted main-chain
  // completion so a panel restart doesn't push the next-wake forward
  // by however long the container was down (issue #32). Without
  // persistence, "every 24h" silently became "every 24h from boot"
  // and skipped days whenever the panel restarted.
  if (c.loop > 0) {
    const intervalMs = c.loop * 1000;
    const lastAt = schedulerStateDb && schedulerStateDb.data && schedulerStateDb.data.lastMainCompletedAt;
    if (lastAt) {
      const last = new Date(lastAt).getTime();
      if (Number.isFinite(last)) {
        // Past-due → fire immediately (caller's sleepUntilWakeup floors
        // negative values). The +60s floor below avoids tight loops on
        // a clock-skew or last-completion-in-the-future edge case.
        const base = last + intervalMs;
        return Math.max(60 * 1000, base + mainJitterMs(base, c.startJitterMin) - Date.now());
      }
    }
    // No persisted state — first boot after upgrade, or first run ever.
    // Sleep the full interval from now; once that fires and completes,
    // the state file is populated and future restarts honor the anchor.
    // No jitter: the base moves with every call, so a pick couldn't stick.
    return intervalMs;
  }

  return 0; // disabled
}

// Compute the next MS-only wake. Walks forward through the persisted state:
// if today is fired/missed or the pending target is past, eagerly picks
// tomorrow so getState() can always show a real upcoming timestamp.
// True when a persisted MS target falls within the active window bounds
// per the current config. Used by computeMsWakeMs to detect config-drift
// — when the user changes MS_SCHEDULE_HOURS or MS_SCHEDULE_START via the
// Settings UI, the previously-picked target may now lie completely
// outside the new window. Before this check the stale pick was honored,
// firing MS at the old time (Dr4w's #88). Validating against the live
// config invalidates the pick the next time computeMsWakeMs runs (which
// fireSchedulerWakeups already triggers on every config write), so no
// extra plumbing needed in watchConfigForScheduler.
function msTargetInWindow(st, c) {
  if (!st || !st.target || !st.date) return false;
  const target = new Date(st.target).getTime();
  if (!Number.isFinite(target)) return false;
  const [y, mo, d] = String(st.date).split('-').map(Number);
  if (!y || !mo || !d) return false;
  const windowStartMs = new Date(y, mo - 1, d, c.msStart, 0, 0, 0).getTime();
  const windowEndMs = windowStartMs + c.msHours * 3600 * 1000;
  return target >= windowStartMs && target < windowEndMs;
}

function computeMsWakeMs() {
  const c = getSchedulerConfig();
  const active = activeServices();
  // Parent-gate semantic (v2.11.9): only the 'microsoft' toggle controls
  // whether MS Rewards runs. microsoft-mobile is a SUB-toggle inside the
  // MS session (whether to run the mobile pass in addition to desktop),
  // handled inside microsoft.js at runtime. It doesn't run independently.
  // Previously this was an OR — which meant microsoft-mobile's default-on
  // (registry defaultActive:true, no explicit false in config.json for
  // users who never touched it) kept MS running even when parent was
  // toggled off. Reported live 2026-08-08.
  const msActive = active.has('microsoft');
  if (!msActive || c.msHours <= 0) { msTodayState = null; return 0; }
  if (legacyCombinedMode(c, active)) { msTodayState = null; return 0; }

  const now = Date.now();
  for (let safety = 0; safety < 14; safety++) {
    let st = readMsScheduleToday();
    const today = todayKey();
    // Persisted pick is stale if: file missing, date rolled forward, today
    // already fired/missed, OR the stored target now falls outside the
    // window bounds (Dr4w's #88 — config change after pick wasn't
    // invalidating the persisted target).
    const outOfWindow = st && st.date === today && st.status === 'pending'
      && !msTargetInWindow(st, c);
    if (outOfWindow) {
      console.log(`[${datetime()}] Scheduler (MS): persisted target ${st.target} is outside the current ${c.msStart}:00 + ${c.msHours}h window — repicking.`);
    }
    const needsFresh = !st
      || st.date < today
      || (st.date === today && (st.status === 'fired' || st.status === 'missed'))
      || outOfWindow;
    if (needsFresh) {
      let day = (!st || st.date < today) ? today : nextDayKey(today);
      // A window change that moves the pick out of bounds should still use
      // today's (new) window when it hasn't ended yet, instead of skipping to
      // tomorrow (#184). pickMsTargetFor clamps to the remaining window when
      // we're already inside it.
      if (outOfWindow) {
        const todayWindowEnd = new Date(); todayWindowEnd.setHours(c.msStart, 0, 0, 0);
        todayWindowEnd.setTime(todayWindowEnd.getTime() + c.msHours * 3600 * 1000);
        if (todayWindowEnd.getTime() - now >= 90 * 1000) day = today;
      }
      st = pickMsTargetFor(day, c);
      writeMsScheduleToday(st);
    }
    msTodayState = st;
    const target = new Date(st.target).getTime();
    if (!Number.isFinite(target)) {
      // Corrupted target — repick and loop.
      st = pickMsTargetFor(todayKey(), c);
      writeMsScheduleToday(st);
      msTodayState = st;
      continue;
    }
    if (st.status === 'pending' && target <= now) {
      // Picked time is in the past. Three sub-cases handled in order:
      //
      //   1. A successful MS run happened between target and now —
      //      run completed before the restart, status just wasn't
      //      persisted. Promote to fired (no re-fire) and move on.
      //
      //   2. We're still inside today's MS window. Most common cause
      //      is a fresh container boot inside the window where
      //      pickMsTargetFor randomly chose an offset that's already
      //      past, OR a watchtower restart that consumed the pick.
      //      Repick a fresh target in the remaining window so today's
      //      slot still fires (60s minimum delay so we don't tight-loop;
      //      randomized so anti-detection variance is preserved).
      //      Distinct from "auto-fire late" (memory: missed-runs-need-
      //      manual-recovery) — that was about wake drift, not boot.
      //
      //   3. Past today's window end. Mark missed as before; user can
      //      manually fire via the per-card Run button.
      const [y, mo, d] = String(st.date).split('-').map(Number);
      const windowStartMs = new Date(y, (mo || 1) - 1, d || 1, c.msStart, 0, 0, 0).getTime();
      const windowEndMs = windowStartMs + c.msHours * 3600 * 1000;
      // Sub-case 1: did MS already run successfully today after target?
      const lastMsIso = lastRunSuccess && lastRunSuccess.microsoft;
      if (lastMsIso) {
        const lastMs = new Date(lastMsIso).getTime();
        if (Number.isFinite(lastMs) && lastMs >= target && lastMs <= now) {
          st.status = 'fired';
          writeMsScheduleToday(st);
          continue;
        }
      }
      // Sub-case 2: still inside today's window — repick remaining slot.
      const remainingMs = windowEndMs - now;
      if (remainingMs >= 90 * 1000) {
        const maxDelay = Math.max(60 * 1000, remainingMs - 30 * 1000);
        const delayMs = 60 * 1000 + Math.floor(Math.random() * (maxDelay - 60 * 1000));
        st.target = new Date(now + delayMs).toISOString();
        writeMsScheduleToday(st);
        continue;
      }
      // Sub-case 3: window has passed.
      st.status = 'missed';
      writeMsScheduleToday(st);
      continue;
    }
    return Math.max(target - now, 60 * 1000);
  }
  console.error(`[${datetime()}] Scheduler (MS): pick loop exhausted, disabling.`);
  msTodayState = null;
  return 0;
}

// Multi-subscriber wakeup set — both schedulerLoops park in sleepUntilWakeup,
// and any of them must re-arm when config changes.
const schedulerWakeups = new Set();

function sleepUntilWakeup(ms) {
  return new Promise(resolve => {
    let entry;
    const t = setTimeout(() => {
      schedulerWakeups.delete(entry);
      resolve('tick');
    }, ms);
    entry = () => {
      clearTimeout(t);
      schedulerWakeups.delete(entry);
      resolve('reload');
    };
    schedulerWakeups.add(entry);
  });
}

function fireSchedulerWakeups() {
  const list = Array.from(schedulerWakeups);
  schedulerWakeups.clear();
  for (const fn of list) { try { fn(); } catch {} }
}

function watchConfigForScheduler() {
  const dir = path.dirname(CONFIG_FILE_PATH);
  const base = path.basename(CONFIG_FILE_PATH);
  let debounce = null;
  try {
    watch(dir, { persistent: false }, (eventType, filename) => {
      if (filename !== base) return;
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        console.log(`[${datetime()}] Scheduler: config changed — recomputing next wakes.`);
        fireSchedulerWakeups();
      }, 150);
    });
  } catch (e) {
    console.error(`[${datetime()}] Scheduler: fs.watch setup failed (${e.message}). Config changes will need a restart to apply.`);
  }
}

async function postRunSessionCheck() {
  // After a scheduled run, probe each site. Any that come back not-logged-in
  // get a single aggregated Pushover notification with per-site deep-links
  // (?login=<siteId>) so tapping the right line lands the user directly in
  // that site's Login flow instead of the dashboard root.
  console.log(`[${datetime()}] Scheduler: verifying session health...`);
  const results = await checkAllSites();
  const stale = [];
  for (const [siteId, r] of Object.entries(results)) {
    if (!r || r.error) continue;
    if (r.loggedIn === false) stale.push(siteId);
  }
  if (!stale.length) {
    console.log(`[${datetime()}] Scheduler: all sessions valid.`);
    return;
  }
  const names = stale.map(id => SITES[id]?.name || id);
  console.log(`[${datetime()}] Scheduler: stale sessions detected — ${names.join(', ')}.`);
  // Plain-text body; Pushover strips HTML but auto-linkifies full URLs, so
  // we put one URL per line per site and keep the text on separate lines.
  const plural = stale.length > 1 ? 's' : '';
  const lines = [`Free Games Claimer — ${stale.length} session${plural} expired. Tap to log in:`];
  for (const siteId of stale) {
    const name = SITES[siteId]?.name || siteId;
    lines.push(`- ${name}: ${PUBLIC_URL}/?login=${encodeURIComponent(siteId)}`);
  }
  const body = lines.join('<br>');
  try {
    await notify(body);
  } catch (e) {
    console.error(`[${datetime()}] Scheduler: notify failed:`, e.message);
  }
}

// Mutex serializing the two scheduler loops through the shared browser-profile
// dir. Two loops can wake at the same instant (e.g. main at 08:00, MS at 08:00
// after a random pick); this lock ensures one fires while the other waits its
// turn instead of both racing on browserBusy.
let scheduleLock = Promise.resolve();
function withScheduleLock(fn) {
  const previous = scheduleLock;
  let release;
  scheduleLock = new Promise(r => { release = r; });
  return previous.then(fn).finally(() => release());
}

async function fireScheduledRun({ label, sites, extraEnv, postRun }) {
  // Pause guard (v2.11.0). Skip-and-log; missed runs do NOT retro-fire
  // on resume — user manually triggers via per-service Run buttons.
  if (isSchedulerPaused()) {
    console.log(`[${datetime()}] Scheduler (${label}): paused — skipping this wake. Resume from the Sessions tab to restart cadence.`);
    return false;
  }
  // Preempt a forgotten/stale interactive Login session before checking
  // for a busy lock. Without this, a Login session left open for hours
  // (e.g. user clicked Login on Epic, then walked away) would block
  // every scheduled run until manually closed — observed 2026-05-25
  // costing the MS slot. Inside the 30-min staleness threshold, the
  // session is assumed live and we still respect the lock.
  await expireStaleActiveBrowser();
  return withScheduleLock(async () => {
    if (sites && sites.length === 0) {
      console.log(`[${datetime()}] Scheduler (${label}): no active services — skipping.`);
      return false;
    }
    const res = runAllScripts({ source: 'scheduler-' + label, sites, extraEnv });
    if (!res.success) {
      console.log(`[${datetime()}] Scheduler (${label}): ${res.error}`);
      return false;
    }
    if (runDone) {
      try { await runDone; } catch (e) { console.error(`[${datetime()}] Scheduler (${label}) run error:`, e); }
    }
    if (postRun) {
      try { await postRun(); } catch (e) { console.error(`[${datetime()}] Scheduler (${label}) post-run error:`, e); }
    }
    return true;
  });
}

function nonMsActiveSiteIds() {
  const active = activeServices();
  active.delete('microsoft');
  active.delete('microsoft-mobile');
  return Array.from(active);
}

// Main loop — drives the non-MS chain (or, in legacy combined mode, the full
// chain including microsoft.js with its internal sleep).
async function mainSchedulerLoop() {
  while (true) {
    const sleepMs = computeMainWakeMs();
    if (sleepMs <= 0) {
      nextMainRun = null;
      console.log(`[${datetime()}] Scheduler (main): disabled — waiting for config change.`);
      await sleepUntilWakeup(2 ** 31 - 1);
      continue;
    }
    nextMainRun = new Date(Date.now() + sleepMs);
    console.log(`[${datetime()}] Scheduler (main): next run at ${datetime(nextMainRun)}.`);
    const how = await sleepUntilWakeup(sleepMs);
    if (how === 'reload') continue;

    const sched = getSchedulerConfig();
    const active = activeServices();
    // Legacy combined mode: sites=null lets a user's CLAIM_CMD env override
    // apply (the same env-override path the original single-loop scheduler
    // used). Decoupled mode: explicit non-MS list, which intentionally
    // bypasses CLAIM_CMD because the override would re-include microsoft.
    const sites = legacyCombinedMode(sched, active) ? null : nonMsActiveSiteIds();
    // Inline MS on the user's own START_TIME / LOOP runs now, as the
    // runWithMainChain hint promises, instead of sleeping in microsoft.js
    // until its window opens (#189).
    const inlineEnv = msInlineWithOwnSchedule(sched, active) ? { MS_SKIP_WINDOW: '1' } : undefined;
    let fired = await fireScheduledRun({
      label: 'main',
      sites,
      extraEnv: inlineEnv,
      postRun: () => postRunSessionCheck(),
    });
    // Blocked-fire handling. Two modes:
    //
    // (1) Anchored mode (dailyStartTime set): if the fire is blocked, we
    //     stay on TODAY'S anchor and retry every 10 min for up to 2h.
    //     Without this, computeMainWakeMs's next-interval math advances to
    //     tomorrow's anchor as soon as today's anchor is past, and the
    //     blocked run gets silently lost. Amphoterism's #142 report:
    //     Thursday 11:10 main chain blocked by MS Rewards 11:11-12:07,
    //     backoff-then-recompute jumped to Friday 11:10, main never fired
    //     Thursday. 2h retry window is generous enough to cover typical
    //     MS runs + batch redeems while not blocking indefinitely.
    // (2) Non-anchored (bare LOOP): a single 10-min backoff before the
    //     outer loop re-computes wake from lastMainCompletedAt. That
    //     path doesn't hit the "advance to tomorrow" trap because its
    //     next-wake anchor is completion-relative, not calendar-clock.
    //     The 10-min backoff still helps against log-spam on a stuck
    //     blocker per @dabziuebu4egh2's #62.
    if (!fired && sched.dailyStartTime) {
      const anchoredAt = Date.now();
      const RETRY_WINDOW_MS = 2 * 3600 * 1000;
      while (Date.now() - anchoredAt < RETRY_WINDOW_MS) {
        const elapsedMin = Math.round((Date.now() - anchoredAt) / 60000);
        const remainMin = Math.round((RETRY_WINDOW_MS - (Date.now() - anchoredAt)) / 60000);
        console.log(`[${datetime()}] Scheduler (main): fire blocked — retrying in 10 min (elapsed ${elapsedMin}m of 120m retry window, ${remainMin}m remaining).`);
        const how2 = await sleepUntilWakeup(10 * 60 * 1000);
        if (how2 === 'reload') break;
        const c2 = getSchedulerConfig();
        // If the schedule was reconfigured mid-retry, drop out and let
        // the outer loop recompute fresh.
        if (c2.dailyStartTime !== sched.dailyStartTime) break;
        const active2 = activeServices();
        const sites2 = legacyCombinedMode(c2, active2) ? null : nonMsActiveSiteIds();
        fired = await fireScheduledRun({
          label: 'main',
          sites: sites2,
          extraEnv: msInlineWithOwnSchedule(c2, active2) ? { MS_SKIP_WINDOW: '1' } : undefined,
          postRun: () => postRunSessionCheck(),
        });
        if (fired) break;
      }
      if (!fired) {
        console.log(`[${datetime()}] Scheduler (main): abandoned today's ${sched.dailyStartTime} anchor after 2h retry window — advancing to next scheduled wake.`);
      }
    } else if (!fired) {
      await sleepUntilWakeup(10 * 60 * 1000);
    }
  }
}

// MS loop — fires microsoft.js alone at today's persisted random pick.
// MS_SKIP_WINDOW=1 bypasses microsoft.js's own internal wait since the
// scheduler has already done the waiting.
async function msSchedulerLoop() {
  while (true) {
    const sleepMs = computeMsWakeMs();
    if (sleepMs <= 0) {
      nextMsRun = null;
      console.log(`[${datetime()}] Scheduler (MS): disabled — waiting for config change.`);
      await sleepUntilWakeup(2 ** 31 - 1);
      continue;
    }
    nextMsRun = new Date(Date.now() + sleepMs);
    console.log(`[${datetime()}] Scheduler (MS): next run at ${datetime(nextMsRun)}.`);
    const how = await sleepUntilWakeup(sleepMs);
    if (how === 'reload') continue;

    // Re-validate after the wake — config may have flipped to legacy mode,
    // MS may have been deactivated, the file may have been edited.
    const c = getSchedulerConfig();
    const active = activeServices();
    // Parent-gate semantic (v2.11.9): only the 'microsoft' toggle controls
  // whether MS Rewards runs. microsoft-mobile is a SUB-toggle inside the
  // MS session (whether to run the mobile pass in addition to desktop),
  // handled inside microsoft.js at runtime. It doesn't run independently.
  // Previously this was an OR — which meant microsoft-mobile's default-on
  // (registry defaultActive:true, no explicit false in config.json for
  // users who never touched it) kept MS running even when parent was
  // toggled off. Reported live 2026-08-08.
  const msActive = active.has('microsoft');
    if (!msActive || c.msHours <= 0 || legacyCombinedMode(c, active)) continue;
    const st = readMsScheduleToday();
    if (!st || st.status !== 'pending') continue;

    // status=fired is written by runAllScripts' close handler whenever a
    // run includes microsoft.js — that path also covers per-card Run, so
    // we don't need to mark fired here too.
    const fired = await fireScheduledRun({
      label: 'ms',
      sites: ['microsoft', 'microsoft-mobile'],
      extraEnv: { MS_SKIP_WINDOW: '1' },
    });
    // If the attempt was blocked (interactive browser session held by
    // another site, a claim run in progress, batch redeem running, …)
    // fireScheduledRun returns false. Without an explicit backoff here,
    // the next loop iteration calls computeMsWakeMs which sees a still-
    // pending past target and runs sub-case 2 (repick remaining window).
    // The remaining-window jitter shrinks as time passes, so retries get
    // tighter and tighter until the window runs out and we mark missed.
    // That's exactly what happened on 2026-05-25 when Epic's interactive
    // browser session was held for the full MS window — 7 retries
    // between 09:58 and 11:59, then rolled to tomorrow.
    //
    // Fix: when blocked, push the target forward by a fixed BLOCKED_BACKOFF
    // (10 minutes) so a typical short-lived blocker can clear without
    // burning multiple cycles. If the backed-off target would land past
    // today's window end, mark missed and roll to tomorrow.
    if (!fired) {
      const BLOCKED_BACKOFF_MS = 10 * 60 * 1000;
      const cNow = getSchedulerConfig();
      const stNow = readMsScheduleToday();
      if (stNow && stNow.status === 'pending') {
        const [y, mo, d] = String(stNow.date).split('-').map(Number);
        const windowStartMs = new Date(y, (mo || 1) - 1, d || 1, cNow.msStart, 0, 0, 0).getTime();
        const windowEndMs = windowStartMs + cNow.msHours * 3600 * 1000;
        const proposed = Date.now() + BLOCKED_BACKOFF_MS;
        if (proposed < windowEndMs) {
          stNow.target = new Date(proposed).toISOString();
          writeMsScheduleToday(stNow);
          console.log(`[${datetime()}] Scheduler (MS): blocked attempt — backed off ${BLOCKED_BACKOFF_MS / 60000} min, next try at ${datetime(new Date(proposed))}.`);
        } else {
          stNow.status = 'missed';
          writeMsScheduleToday(stNow);
          console.log(`[${datetime()}] Scheduler (MS): blocked attempt — backed-off retry would exceed today's window, marked missed.`);
        }
      }
    }
  }
}

// ----- Lenovo Gaming key drops scheduler -----
// Wakes at dynamic per-drop times computed from data/lenovo-gaming-watch.json
// (written by lenovo-gaming.js on each cycle). Three wakes per upcoming drop:
// 1 hour before, 5 minutes before, and at drop-time. Each wake fires a push
// notification and stamps the per-drop notifications.* field so the same wake
// doesn't re-fire on next loop iteration.

const LENOVO_STATE_FILE = dataDir('lenovo-gaming-watch.json');
let nextLenovoWake = null; // { dropId, kind, target } | null

function readLenovoState() {
  try {
    if (!existsSync(LENOVO_STATE_FILE)) return { drops: {} };
    const raw = readFileSync(LENOVO_STATE_FILE, 'utf8');
    if (!raw.trim()) return { drops: {} };
    const p = JSON.parse(raw);
    return p && typeof p === 'object' ? { drops: p.drops || {} } : { drops: {} };
  } catch { return { drops: {} }; }
}

function saveLenovoState(state) {
  try {
    mkdirSync(path.dirname(LENOVO_STATE_FILE), { recursive: true });
    writeFileSync(LENOVO_STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error(`[${datetime()}] Lenovo: failed to persist state: ${e.message}`);
  }
}

// For each upcoming drop, returns the next un-fired wake (kind: '1h-before',
// '5min-before', 'wentLive') across all drops, or null if nothing pending.
// Skips drops the user marked as collected — those suppress pre-claim wakes.
// Restock notifications come from the watcher script directly, not this loop.
function computeNextLenovoWake() {
  const state = readLenovoState();
  const now = Date.now();
  let best = null;
  for (const drop of Object.values(state.drops)) {
    if (drop.userCollected) continue;
    if (!drop.scheduledAt) continue;
    if (drop.status === 'ended' || drop.status === 'expired' || drop.status === 'postponed') continue;
    const scheduledMs = new Date(drop.scheduledAt).getTime();
    if (!Number.isFinite(scheduledMs)) continue;
    const wakes = [
      { kind: '1h-before',   target: scheduledMs - 60 * 60 * 1000 },
      { kind: '5min-before', target: scheduledMs - 5 * 60 * 1000 },
      { kind: 'wentLive',    target: scheduledMs },
    ];
    for (const w of wakes) {
      if (drop.notifications?.[w.kind]) continue; // already fired
      // If wake is more than 5 minutes in the past, treat as missed and
      // mark sent next time we wake — don't pile up backlog notifications.
      const candidate = { kind: w.kind, target: new Date(w.target), dropId: drop.id, drop };
      if (!best || candidate.target.getTime() < best.target.getTime()) best = candidate;
    }
  }
  return best;
}

async function fireLenovoWake(wake) {
  const fresh = readLenovoState();
  const drop = fresh.drops[wake.dropId];
  if (!drop) return; // dropped from state somehow
  if (drop.userCollected) return; // user collected between schedule and fire

  // Past-target safety. Pre-alerts ("drop in 1h / 5min") are worthless
  // once stale — a late one is just confusing — so suppress them beyond
  // 5 min late (system suspended, container restarted across the wake).
  // The at-drop "LIVE NOW" wake is different: a limited-key drop is
  // usually still claimable for a while after it opens, so a late
  // "it's live, hurry" is still actionable. Allow wentLive up to 12h
  // late before suppressing — long enough to cover a same-day restart,
  // bounded so we don't ping about a drop that's days gone. (computeNext-
  // LenovoWake already excludes ended/expired/postponed drops, so a
  // wentLive wake only exists for one we still believe is live.)
  const lateBy = Date.now() - wake.target.getTime();
  const SUPPRESS_LATE_THRESHOLD = wake.kind === 'wentLive' ? 12 * 60 * 60 * 1000 : 5 * 60 * 1000;
  if (lateBy > SUPPRESS_LATE_THRESHOLD) {
    console.log(`[${datetime()}] Lenovo: ${wake.kind} for "${drop.title}" is ${Math.round(lateBy / 60000)}m late — marking sent without notify`);
    drop.notifications = drop.notifications || {};
    drop.notifications[wake.kind] = datetime();
    fresh.drops[wake.dropId] = drop;
    saveLenovoState(fresh);
    return;
  }

  // Compose per-kind notification body
  const localTimeStr = new Date(drop.scheduledAt).toLocaleString('en-US', {
    timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short',
  }) + ' ET';
  let body;
  if (wake.kind === '1h-before') {
    body = `Lenovo Gaming: drop in 1 hour — ${drop.title}<br>Going live: ${localTimeStr}<br>${drop.url}`;
  } else if (wake.kind === '5min-before') {
    body = `Lenovo Gaming: drop in 5 minutes — ${drop.title}<br>Get in queue<br>${drop.url}`;
  } else { // wentLive
    // When we're fired on time the "LIVE NOW" framing is accurate; when
    // we're catching up after a restart, say how long ago it opened so
    // the user knows keys may already be limited rather than expecting a
    // fresh drop.
    const lateMin = Math.round(lateBy / 60000);
    const liveNote = lateBy > 10 * 60 * 1000
      ? `Went live ~${lateMin >= 120 ? Math.round(lateMin / 60) + 'h' : lateMin + 'm'} ago — keys may be limited`
      : 'Claim before keys run out';
    const header = lateBy > 10 * 60 * 1000 ? 'drop is LIVE' : 'drop is LIVE NOW';
    body = `Lenovo Gaming: ${header} — ${drop.title}<br>${liveNote}<br>${drop.url}`;
    drop.status = 'active'; // promote local view; watcher will confirm next cycle
    drop.lastStatusChange = datetime();
  }
  console.log(`[${datetime()}] Lenovo: firing ${wake.kind} for "${drop.title}"`);
  // Read priority via describeConfig() so a Settings tab save takes effect
  // on the next wake without requiring a panel restart — cfg.lenovo_notify_priority
  // is module-scoped from boot and wouldn't see live edits.
  let lenovoPriority = 'normal';
  try {
    const eff = describeConfig().effective;
    lenovoPriority = (eff?.services?.['lenovo-gaming']?.notifyPriority) || 'normal';
  } catch { /* fall back to normal */ }
  await notify(body, { kind: 'action', priority: lenovoPriority })
    .catch(e => console.error(`[${datetime()}] Lenovo notify failed: ${e.message.split('\n')[0]}`));

  drop.notifications = drop.notifications || {};
  drop.notifications[wake.kind] = datetime();
  fresh.drops[wake.dropId] = drop;
  saveLenovoState(fresh);
}

// Compute ms until the next digest fire (next occurrence of the
// configured local hour). Returns 0 when digest mode is off so the
// caller can park until config changes flip it on. Reads via
// describeConfig() rather than the module-scoped cfg so Settings-
// tab changes take effect on the next scheduler wake without a
// panel restart — matches the pattern getSchedulerConfig / activeServices
// use for the other loops.
function computeDigestWakeMs() {
  const notif = describeConfig().effective.notifications || {};
  const level = String(notif.notifyLevel || 'all').toLowerCase();
  if (level !== 'digest') return 0;
  const targetHour = (typeof notif.digestHour === 'number' && notif.digestHour >= 0 && notif.digestHour < 24)
    ? notif.digestHour : 8;
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), targetHour, 0, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target.getTime() - now.getTime();
}

// Build the aggregated digest body from the buffer and hand off to
// the normal apprise notify path (as 'action' kind so it fires
// regardless of notify_level — otherwise the digest itself would be
// swallowed by the digest gate). Returns true on successful dispatch.
async function flushDigest() {
  const db = readDigestBuffer();
  const buffer = Array.isArray(db.buffer) ? db.buffer : [];
  if (!buffer.length) {
    // No content to flush; still update the timestamp so the next
    // computeDigestWakeMs anchors from now (avoids a tight-loop of
    // "flush → nothing to do → immediately re-wake" on a slow day).
    markDigestFlushed();
    return true;
  }
  try {
    const dayLabel = new Date().toISOString().slice(0, 10);
    // Count outstanding alerts to include as a top-line hint so users
    // in digest mode don't miss action items pooling in the Alerts tab.
    let alertCount = 0;
    let alertBreakdown = '';
    try {
      const primeDb = await jsonDb('prime-gaming.json', {});
      const terminalRx = PRIME_PENDING_TERMINAL_RX;
      const manualStores = new Set(['microsoft store', 'xbox', 'microsoft', 'origin', 'ea app', 'gog.com']);
      let primePending = 0;
      for (const user of Object.values(primeDb.data || {})) {
        if (!user || typeof user !== 'object') continue;
        for (const e of Object.values(user)) {
          if (!e || !e.code) continue;
          if (!manualStores.has(String(e.store || '').toLowerCase())) continue;
          if (terminalRx.test(String(e.status || ''))) continue;
          primePending++;
        }
      }
      const steamPending = await countPendingSteamCodes().catch(() => 0);
      const stale = SITE_REGISTRY
        .filter(s => activeServices().has(s.id))
        .filter(s => siteStatus[s.id] && siteStatus[s.id].status === 'not_logged_in').length;
      const parts = [];
      if (primePending) parts.push(`${primePending} pending Prime redeem${primePending === 1 ? '' : 's'}`);
      if (steamPending) parts.push(`${steamPending} pending Steam key${steamPending === 1 ? '' : 's'}`);
      if (stale)        parts.push(`${stale} stale session${stale === 1 ? '' : 's'}`);
      alertCount = primePending + steamPending + stale;
      alertBreakdown = parts.join(' · ');
    } catch {}
    const lines = [
      `Free Games Claimer — daily digest for ${dayLabel}`,
      `${buffer.length} run summary/summaries buffered:`,
    ];
    for (const entry of buffer) {
      lines.push(`— [${entry.at || '?'}] ${entry.title || ''}`);
      if (entry.body) lines.push(entry.body);
      lines.push('');
    }
    if (alertCount) {
      lines.push('');
      lines.push(`⚠ Outstanding: ${alertBreakdown} — check the Alerts tab.`);
      if (cfg.public_url) lines.push(cfg.public_url + '/?focus=diagnostics');
    }
    const body = lines.join('<br>');
    // Fire via a fresh notify() call — but we want it dispatched even
    // though notify_level is 'digest'. Bypass the digest gate by using
    // kind: 'action' and passing a marker attribute the notify() gate
    // doesn't look at. Simpler: temporarily reset the level for this
    // one call by dispatching directly through execFile? Cleanest is
    // to use kind: 'action' which is already excluded from the digest
    // buffer path (only 'summary' buffers).
    await notify(body, { kind: 'action', priority: 'normal' });
    markDigestFlushed();
    console.log(`[${datetime()}] Digest: flushed ${buffer.length} entr${buffer.length === 1 ? 'y' : 'ies'} (${alertCount} outstanding alerts).`);
    return true;
  } catch (e) {
    console.error(`[${datetime()}] Digest flush failed:`, e && e.message || e);
    return false;
  }
}

async function digestSchedulerLoop() {
  while (true) {
    const sleepMs = computeDigestWakeMs();
    if (sleepMs <= 0) {
      // notify_level != 'digest' — park until config change wakes us.
      await sleepUntilWakeup(2 ** 31 - 1);
      continue;
    }
    console.log(`[${datetime()}] Scheduler (digest): next flush at ${new Date(Date.now() + sleepMs).toISOString()}.`);
    const how = await sleepUntilWakeup(sleepMs);
    if (how === 'reload') continue;
    // Guard: if config changed 'digest' → other during sleep,
    // computeDigestWakeMs on next iteration parks us; but we still
    // want to skip firing THIS iteration. Re-check level here via
    // describeConfig() so we see the live value.
    const currentLevel = String(describeConfig().effective.notifications?.notifyLevel || 'all').toLowerCase();
    if (currentLevel !== 'digest') continue;
    await flushDigest();
  }
}

// GitHub-reply poll loop (feldorn 2026-07-16). Silent when
// github.username is unset — the poller itself early-returns and this
// loop just sleeps another day. When set, polls once at startup then
// every 24h. No config-change wake needed: setting the username the
// first time takes effect on the next 24h tick, or immediately via
// the startup poll if the panel restarts (which the compose-restart
// dance for tag pulls does anyway).
async function githubWatchLoop() {
  // Startup fire: users who just enabled the feature see fresh state
  // in ≤ 30 seconds instead of waiting a day. 30-second delay so we
  // don't compete with heavier session-check work at boot.
  await new Promise(resolve => setTimeout(resolve, 30_000));
  while (true) {
    try {
      const result = await pollGithubReplies();
      if (result === null) {
        // Feature disabled (username unset). Sleep 24h and re-check.
      } else if (result && result.pollError) {
        console.warn(`[${datetime()}] github-watch: ${result.pollError}`);
      } else if (result && typeof result.itemsScanned === 'number') {
        console.log(`[${datetime()}] github-watch: polled ${result.itemsScanned} issue(s) for @${result.username}`);
      }
    } catch (e) {
      console.error(`[${datetime()}] github-watch: poll threw`, e);
    }
    // Daily cadence — sleepUntilWakeup rather than raw setTimeout so
    // config-change wakes (someone toggled github.username mid-day)
    // don't have to wait a full 24h to take effect.
    await sleepUntilWakeup(24 * 60 * 60 * 1000);
  }
}

async function lenovoSchedulerLoop() {
  while (true) {
    const wake = computeNextLenovoWake();
    if (!wake) {
      nextLenovoWake = null;
      // No upcoming drops with pending wakes — park until state file
      // changes (watcher writes new drops) or we hit the 1h re-poll fallback.
      await sleepUntilWakeup(60 * 60 * 1000);
      continue;
    }
    nextLenovoWake = { dropId: wake.dropId, kind: wake.kind, target: wake.target };
    const sleepMs = wake.target.getTime() - Date.now();
    if (sleepMs > 0) {
      console.log(`[${datetime()}] Scheduler (Lenovo): next wake at ${datetime(wake.target)} (${wake.kind} for "${wake.drop.title}")`);
      const how = await sleepUntilWakeup(sleepMs);
      if (how === 'reload') continue; // state file changed — recompute
    }
    await fireLenovoWake(wake);
  }
}

// Watches data/lenovo-gaming-watch.json and fires scheduler wakeups when the
// watcher updates it (new drops, collected toggles, etc.). Mirrors the
// existing watchConfigForScheduler() pattern.
function watchLenovoStateForScheduler() {
  const dir = path.dirname(LENOVO_STATE_FILE);
  const base = path.basename(LENOVO_STATE_FILE);
  let debounce = null;
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    watch(dir, { persistent: false }, (eventType, filename) => {
      if (filename !== base) return;
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        console.log(`[${datetime()}] Scheduler (Lenovo): state changed — recomputing next wake.`);
        fireSchedulerWakeups();
      }, 250);
    });
  } catch (e) {
    console.error(`[${datetime()}] Scheduler (Lenovo): fs.watch setup failed (${e.message}).`);
  }
}

async function getState() {
  const active = activeServices();
  // allLoggedIn counts only services the user opted into — an inactive
  // service can't invalidate the "All sessions OK" summary strip.
  const allLoggedIn = Object.entries(siteStatus)
    .filter(([id]) => active.has(id))
    .every(([, s]) => s.status === 'logged_in');
  // Always derive next-run timestamps from config so the UI never sits at
  // "Calculating…" before the loops populate their cached values.
  const sched = getSchedulerConfig();
  // Parent-gate semantic (v2.11.9): only the 'microsoft' toggle controls
  // whether MS Rewards runs. microsoft-mobile is a SUB-toggle inside the
  // MS session (whether to run the mobile pass in addition to desktop),
  // handled inside microsoft.js at runtime. It doesn't run independently.
  // Previously this was an OR — which meant microsoft-mobile's default-on
  // (registry defaultActive:true, no explicit false in config.json for
  // users who never touched it) kept MS running even when parent was
  // toggled off. Reported live 2026-08-08.
  const msActive = active.has('microsoft');
  const legacyMode = legacyCombinedMode(sched, active);
  const msInline = legacyMode && (!!sched.dailyStartTime || sched.loop > 0);
  const dailyAnchored = !!sched.dailyStartTime;
  const mainEnabled = legacyMode || dailyAnchored || sched.loop > 0;
  const msScheduled = !legacyMode && msActive && sched.msHours > 0;
  const schedEnabled = mainEnabled || msScheduled;

  const computedMain = mainEnabled ? new Date(Date.now() + computeMainWakeMs()) : null;
  const computedMs = msScheduled ? new Date(Date.now() + computeMsWakeMs()) : null;
  const effectiveMain = nextMainRun || computedMain;
  const effectiveMs = nextMsRun || computedMs;
  const effectiveNext = [effectiveMain, effectiveMs]
    .filter(Boolean)
    .reduce((a, b) => (!a || b.getTime() < a.getTime() ? b : a), null);

  const msState = msScheduled ? (msTodayState || readMsScheduleToday()) : null;
  syncLiveSiteUrls(); // Sessions card ↗ link for Prime follows the Luna base URL

  return {
    // v2.11.12: Web-UI auth state — the client refreshes AUTH_ENABLED
    // from this on every /api/state poll so buildNovncUrl() routes through
    // /novnc/* when auth is active. envStillActive helps the Settings UI
    // explain the "cleared config but env keeps it on" case.
    authState: { active: authIsActive(), source: authSource() },
    sites: Object.entries(SITES).map(([id, site]) => ({
      id,
      name: site.name,
      version: site.version || null,
      active: active.has(id),
      // scheduleKind exposed so the Run-Now picker (and any other
      // category-aware UI) can group services without re-deriving from
      // hardcoded ID lists. Mirrors the registry value as-is.
      scheduleKind: site.scheduleKind || null,
      lastSuccessfulRun: lastRunSuccess[id] || null,
      // External-link target for the Sessions card "↗" icon. homeUrl
      // (where the user actually wants to land — store landing page,
      // rewards dashboard, etc.) wins; loginUrl is the fallback for
      // sites where it's already a useful destination (Prime, GOG,
      // MS, AliExpress all have homeUrl == loginUrl semantically).
      siteUrl: site.homeUrl || site.loginUrl || null,
      ...siteStatus[id],
    })),
    // Active watch-only collectors (scheduleKind: 'watch-only'). They are
    // not in `sites` because they have no checkLogin / session state, but
    // the Sessions tab renders them as compact "Run" cards next to the
    // login-capable cards. Only active watchers are listed; inactive ones
    // surface in Settings → Services.
    watchers: SITE_REGISTRY
      .filter(s => s.scheduleKind === 'watch-only' && active.has(s.id))
      .map(s => ({ id: s.id, name: s.name, version: s.version || null, siteUrl: s.homeUrl || s.loginUrl || null })),
    activeBrowser: activeBrowser ? { site: activeBrowser.siteId, name: SITES[activeBrowser.siteId].name } : null,
    allLoggedIn,
    runStatus,
    runSource,
    runLogLength: runLog.length,
    // Server-local timestamps (legacy fields — naked strings, no TZ marker).
    // Kept for any external /api/state consumers; the panel now prefers
    // the *Iso fields below for accurate display + countdown across TZs.
    nextScheduledRun: effectiveNext ? datetime(effectiveNext) : null,
    nextMainRun: effectiveMain ? datetime(effectiveMain) : null,
    nextMsRun: effectiveMs ? datetime(effectiveMs) : null,
    // ISO timestamps (UTC with Z) — unambiguous across browser/server TZs.
    // Panel uses these for both display formatting and countdown math so a
    // browser in a different TZ from the server sees the right wall time.
    nextScheduledRunIso: effectiveNext ? effectiveNext.toISOString() : null,
    nextMainRunIso: effectiveMain ? effectiveMain.toISOString() : null,
    nextMsRunIso: effectiveMs ? effectiveMs.toISOString() : null,
    serverTimezone: (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone; }
      catch { return null; }
    })(),
    serverTimeIso: new Date().toISOString(),
    msTodayStatus: msState ? msState.status : null,
    // msInline: MS rides the main chain on the user's own START_TIME/LOOP
    // (#189) — the UI shows the decoupled-style claimer rows, not the
    // "anchored 30m before MS window" legacy view.
    legacyCombinedMode: legacyMode && !msInline,
    msInline,
    startJitterMin: sched.startJitterMin,
    mainEnabled,
    msScheduled,
    loopEnabled: schedEnabled,
    schedulerPaused: isSchedulerPaused(),
    schedulerPausedAt: schedulerPausedAt(),
    loopSeconds: sched.loop,
    dailyStartTime: sched.dailyStartTime,
    dailyStartDays: sched.dailyStartDays,
    dailyAnchored,
    // Whether the in-panel GitHub reply-alert opt-in has been set — the
    // Share-to-GitHub button uses this to decide whether to show the
    // one-time username prompt.
    githubUsername: (describeConfig().effective.github?.username || ''),
    msScheduleHours: sched.msHours,
    msScheduleStart: sched.msStart,
    msAnchored: legacyMode, // legacy alias — UI now reads legacyCombinedMode/msScheduled
    batchRedeem: batchRedeem ? {
      phase: batchRedeem.phase,
      message: batchRedeem.message,
      index: batchRedeem.index,
      total: batchRedeem.pending.length,
      currentTitle: batchRedeem.currentTitle,
      stats: batchRedeem.stats,
      startedAt: batchRedeem.startedAt,
      updatedAt: batchRedeem.updatedAt,
    } : null,
    steamRedeem: steamRedeem ? {
      phase: steamRedeem.phase,
      message: steamRedeem.message,
      index: steamRedeem.index,
      total: steamRedeem.pending.length,
      currentTitle: steamRedeem.currentTitle,
      stats: steamRedeem.stats,
      startedAt: steamRedeem.startedAt,
      updatedAt: steamRedeem.updatedAt,
    } : null,
    startupAutoCheck,
    lastRun,
    captchaPending,
    runOnStartup: cfg.run_on_startup || 0,
    appVersion: APP_VERSION || '',
    // Update-check pill — present only when a newer release is published
    // (issue #39). Null if checks disabled or no newer version found.
    updateAvailable: (updateCheckCache && updateCheckCache.behind)
      ? { current: updateCheckCache.current, latest: updateCheckCache.latest, releaseUrl: updateCheckCache.releaseUrl }
      : null,
    // Diagnostics banner state (phase 2). Surfaces the most-recent
    // undecided error fingerprint so the panel can show the
    // Share / Don't Share / Never Share banner. enabled=false means
    // the user clicked Never Share — banner stays hidden regardless
    // of any pending fingerprints (Settings tab can re-enable).
    diagnostics: (() => {
      if (!diagnosticsDb || !diagnosticsDb.data) return { enabled: true, pending: null };
      const enabled = diagnosticsDb.data.enabled !== false;
      if (!enabled) return { enabled: false, pending: null };
      const errs = diagnosticsDb.data.errors || {};
      // Find the most recently seen undecided fingerprint. Skip
      // transient-likely entries (Tier 2 diagnostic filtering, 2026-07-21):
      // count=1 errors on services with prior successful runs are
      // "watching, don't nag" — the banner stays silent until the
      // fingerprint either recurs (`_recordDiagnosticError` clears the
      // flag on count >= 2) or the next successful run auto-dismisses
      // them (`_sweepTransientDiagnostics`).
      let latest = null;
      for (const [fp, e] of Object.entries(errs)) {
        if (e.decided) continue;
        if (e.transientLikely) continue;
        // Judge by message too: entries stored before v2.12.38 keep
        // transientLikely=false until they recur, so an old failed apprise
        // delivery still raised the banner on 2.12.41 (#199).
        if (isNetworkErrorMessage(e.message) || isUserSetupErrorMessage(e.message)) continue;
        if (!latest || (e.lastSeen || '') > (latest.lastSeen || '')) {
          latest = { fingerprint: fp, ...e };
        }
      }
      if (!latest) return { enabled: true, pending: null };
      // Trim payload — client doesn't need full stack here, just enough
      // for the banner label. Full stack goes in the prefilled GitHub
      // URL constructed client-side.
      return {
        enabled: true,
        pending: {
          fingerprint: latest.fingerprint,
          script: latest.script,
          errorClass: latest.errorClass,
          message: latest.message,
          stack: latest.stack,
          count: latest.count,
          firstSeen: latest.firstSeen,
          lastSeen: latest.lastSeen,
          context: latest.context || null,
        },
      };
    })(),
    externalLinkMode: (() => {
      // Read via describeConfig() so the Settings tab can hot-update
      // this without needing a panel restart (same pattern as the other
      // panel-UI knobs that affect render-time decisions).
      try {
        const eff = describeConfig().effective;
        const v = eff?.panel?.externalLinkMode;
        return (v === 'same-tab' || v === 'new-tab') ? v : 'auto';
      } catch { return 'auto'; }
    })(),
    // Pending batch-redeem counts rolled into the main state response
    // (issue #17). Previously the panel polled /api/pending-gog-count
    // and /api/pending-steam-count separately on every cycle, tripling
    // the request count. Both helpers read small JSON files and are
    // cheap; folding them in here drops the steady-state poll load
    // from 3 requests to 1 per cycle.
    pendingGogCount: await countPendingGogCodes(),
    pendingSteamCount: await countPendingSteamCodes(),
    // Lenovo Gaming key drops state — surfaced for the watcher card UI.
    // The watcher keeps the file fresh; the scheduler fires per-drop wakes.
    lenovoGaming: (() => {
      const s = readLenovoState();
      const drops = Object.values(s.drops || {});
      return {
        drops,
        nextWake: nextLenovoWake ? {
          dropId: nextLenovoWake.dropId,
          kind: nextLenovoWake.kind,
          target: datetime(nextLenovoWake.target),
        } : null,
      };
    })(),
  };
}

// ----- Stats -----
// Aggregates claim history from per-service JSON DBs written by the claim
// scripts. Scripts set entry.status starting with "claimed" (plain,
// "claimed and redeemed", "claimed on gog.com", etc.) once a claim succeeds;
// anything else (existed/failed/skipped) is excluded from game counts.
// Microsoft Rewards is points-based and has no claim DB, so it appears in
// the per-service table as N/A.

// Sourced from the registry's claimDbFile fields (Phase 0 of #11).
const CLAIM_DB_FILES = getClaimDbFiles();

function parseLocalDateTime(s) {
  if (typeof s !== 'string' || !s) return null;
  const d = new Date(s.replace(' ', 'T'));
  return Number.isFinite(d.getTime()) ? d : null;
}

function localDateKey(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function readAllClaims() {
  const raw = [];
  for (const [service, file] of Object.entries(CLAIM_DB_FILES)) {
    let db;
    try { db = await jsonDb(file, {}); }
    catch { continue; }
    const data = db.data || {};
    for (const user of Object.keys(data)) {
      const userRecords = data[user];
      if (!userRecords || typeof userRecords !== 'object') continue;
      for (const [gameId, entry] of Object.entries(userRecords)) {
        if (!entry || typeof entry !== 'object') continue;
        const status = typeof entry.status === 'string' ? entry.status : '';
        // 'manual' is set by Epic when a previously-failed claim is later
        // detected as in-library — the user manually rescued it through
        // Epic's website. The game IS in their library, so it counts
        // toward Stats just like a script-claimed entry. (Same precedent
        // as Discoveries manually-claimed items being included since
        // 2.8.1.) Without this, every rescued Epic claim was silently
        // invisible to Stats — same shape as the pre-2.8.20 Prime bug.
        if (!status.startsWith('claimed') && status !== 'manual') continue;
        const at = parseLocalDateTime(entry.time);
        if (!at) continue;
        raw.push({ service, user, gameId, title: entry.title || gameId, url: entry.url || null, at, status });
      }
    }
  }
  // Manual claims from the Discoveries tab. Each entry's key is
  // `${collectorKey}::${matchKey(title)}` where collectorKey lines up
  // with our service ids for the storefronts we auto-claim (epic-games,
  // steam, gog, prime-gaming, ubisoft) and is a discovery-only label
  // for the rest (indiegala, itch-io, stove, mobile, console, vr, other).
  // Synthesizing claim records here means KPIs, Recent Claims, the daily
  // chart, and the per-service table all pick them up via the same
  // readAllClaims() path — no duplicate plumbing.
  try {
    const discDb = await jsonDb('discoveries-state.json', { items: {} });
    const items = discDb.data && discDb.data.items;
    if (items && typeof items === 'object') {
      for (const [key, entry] of Object.entries(items)) {
        if (!entry || entry.status !== 'manually-claimed') continue;
        // `at` is ISO; parseLocalDateTime expects "YYYY-MM-DD HH:MM:SS"
        // shape, so fall back to native Date parsing for ISO strings.
        let at = parseLocalDateTime(entry.at);
        if (!at) { const d = new Date(entry.at); if (!isNaN(d.getTime())) at = d; }
        if (!at) continue;
        const collectorKey = (String(key).split('::')[0] || 'other').trim() || 'other';
        // Strip GamerPower's "(Storefront) Giveaway" suffix so Recent
        // Claims displays "Carlos the Taco" instead of
        // "Carlos the Taco (IndieGala) Giveaway".
        const title = String(entry.title || key)
          .replace(/\s*\([^)]+\)\s*Giveaway\s*$/i, '')
          .trim() || String(entry.title || key);
        raw.push({
          service: collectorKey,
          user: 'manual',
          gameId: key,
          title,
          url: (typeof entry.url === 'string' && entry.url) ? entry.url : null,
          at,
          status: 'claimed-manual',
        });
      }
    }
  } catch { /* discoveries-state.json missing or unparsable — skip */ }
  // Dedupe platform variants. Epic surfaces some games under multiple
  // URL slugs (iOS / Android / locale-stamped variants), each persisted
  // as its own DB row — without deduping, both the recent-claims list
  // and the KPI counts (gamesThisWeek / gamesAllTime / per-service)
  // double-count the same game. Key on (service, normalized title) so
  // cross-service collisions (e.g. same title free on Epic AND Steam)
  // stay distinct. Keep the most-recent record per key — preserves the
  // latest claim time for recency-sort and matches the user's mental
  // model of "the last time I claimed this game." Reported on
  // 2026-05-17 — Arranger / Teacup appearing twice in Recent Claims.
  const byKey = new Map();
  for (const c of raw) {
    const key = c.service + '::' + normalizeTitle(c.title || c.gameId || '');
    const cur = byKey.get(key);
    if (!cur || c.at > cur.at) byKey.set(key, c);
  }
  return Array.from(byKey.values());
}

// Aggregate MS Rewards point history captured by microsoft.js. Each run
// records { at, session, before, after, earned } in microsoft-rewards.json
// — we can derive: latest visible balance, points earned in a window,
// per-session counts for the stats table.
async function getMsRewards() {
  let db;
  try { db = await jsonDb('microsoft-rewards.json', { runs: [] }); }
  catch { return { latestBalance: null, latestAt: null, weekEarned: 0, monthEarned: 0, bySession: {} }; }
  const runs = (db.data && Array.isArray(db.data.runs)) ? db.data.runs : [];
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
  const toMs = s => { const d = parseLocalDateTime(s); return d ? d.getTime() : 0; };
  let weekEarned = 0, monthEarned = 0;
  let latestBalance = null, latestAt = null, latestMs = 0;
  const bySession = {
    'microsoft':        { thisWeek: 0, thisMonth: 0, allTime: 0, lastClaimAt: null, unit: 'points' },
    'microsoft-mobile': { thisWeek: 0, thisMonth: 0, allTime: 0, lastClaimAt: null, unit: 'points' },
  };
  for (const r of runs) {
    const tMs = toMs(r.at);
    const earned = Number.isFinite(r.earned) ? Math.max(0, r.earned) : 0;
    if (tMs >= weekAgo) weekEarned += earned;
    if (tMs >= monthAgo) monthEarned += earned;
    if (r.after != null && tMs >= latestMs) { latestBalance = r.after; latestAt = r.at; latestMs = tMs; }
    const sKey = r.session === 'mobile' ? 'microsoft-mobile' : 'microsoft';
    const row = bySession[sKey];
    row.allTime += earned;
    if (tMs >= weekAgo) row.thisWeek += earned;
    if (tMs >= monthAgo) row.thisMonth += earned;
    if (!row.lastClaimAt || tMs > toMs(row.lastClaimAt)) row.lastClaimAt = r.at;
  }
  return { latestBalance, latestAt, weekEarned, monthEarned, bySession };
}

// AliExpress tracks a daily coin balance in data/aliexpress.json (written by
// aliexpress.js). Similar shape to MS Rewards — we surface the latest balance
// and per-window "earned" totals in the Stats tab.
async function getAliexpressData() {
  let db;
  try { db = await jsonDb('aliexpress.json', { runs: [] }); }
  catch { return { latestBalance: null, latestAt: null, weekEarned: 0, monthEarned: 0, row: null }; }
  const runs = (db.data && Array.isArray(db.data.runs)) ? db.data.runs : [];
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
  const toMs = s => { const d = parseLocalDateTime(s); return d ? d.getTime() : 0; };
  let latestBalance = null, latestAt = null, latestMs = 0;
  let weekEarned = 0, monthEarned = 0, allTimeEarned = 0;
  for (const r of runs) {
    const tMs = toMs(r.at);
    const earned = Number.isFinite(r.earned) ? Math.max(0, r.earned) : 0;
    allTimeEarned += earned;
    if (tMs >= weekAgo)  weekEarned  += earned;
    if (tMs >= monthAgo) monthEarned += earned;
    if (r.balance != null && tMs >= latestMs) { latestBalance = r.balance; latestAt = r.at; latestMs = tMs; }
  }
  const row = runs.length
    ? { thisWeek: weekEarned, thisMonth: monthEarned, allTime: allTimeEarned, lastClaimAt: latestAt, unit: 'coins' }
    : null;
  return { latestBalance, latestAt, weekEarned, monthEarned, row };
}

// Joybuy tracks a daily point balance in data/joybuy.json (written by
// joybuy.js). Similar shape to AliExpress — we surface the latest balance
// and per-window "earned" totals in the Stats tab.
async function getJoybuyData() {
  let db;
  try { db = await jsonDb('joybuy.json', { runs: [] }); }
  catch { return { latestBalance: null, latestAt: null, weekEarned: 0, monthEarned: 0, row: null }; }
  const runs = (db.data && Array.isArray(db.data.runs)) ? db.data.runs : [];
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
  const toMs = s => { const d = parseLocalDateTime(s); return d ? d.getTime() : 0; };
  let latestBalance = null, latestAt = null, latestMs = 0;
  let weekEarned = 0, monthEarned = 0, allTimeEarned = 0;
  for (const r of runs) {
    const tMs = toMs(r.at);
    const earned = Number.isFinite(r.earned) ? Math.max(0, r.earned) : 0;
    allTimeEarned += earned;
    if (tMs >= weekAgo)  weekEarned  += earned;
    if (tMs >= monthAgo) monthEarned += earned;
    if (r.balance != null && tMs >= latestMs) { latestBalance = r.balance; latestAt = r.at; latestMs = tMs; }
  }
  const row = runs.length
    ? { thisWeek: weekEarned, thisMonth: monthEarned, allTime: allTimeEarned, lastClaimAt: latestAt, unit: 'points' }
    : null;
  return { latestBalance, latestAt, weekEarned, monthEarned, row };
}

async function getStatsSummary() {
  const [claims, ms] = await Promise.all([readAllClaims(), getMsRewards()]);
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
  const thisWeek = claims.filter(c => c.at.getTime() >= weekAgo).length;
  const thisMonth = claims.filter(c => c.at.getTime() >= monthAgo).length;
  claims.sort((a, b) => b.at - a.at);
  const latest = claims[0] || null;
  return {
    gamesThisWeek: thisWeek,
    gamesThisMonth: thisMonth,
    gamesAllTime: claims.length,
    lastClaim: latest ? {
      at: datetime(latest.at),
      service: latest.service,
      serviceName: (SITES[latest.service] && SITES[latest.service].name) || DISCOVERY_DISPLAY_NAMES[latest.service] || latest.service,
      title: latest.title,
      url: latest.url,
    } : null,
    msPointsBalance: ms.latestBalance,
    msPointsBalanceAt: ms.latestAt,
    msPointsThisWeek: ms.weekEarned,
    msPointsThisMonth: ms.monthEarned,
  };
}

async function getStatsByService() {
  const [claims, ms, ae, jb] = await Promise.all([readAllClaims(), getMsRewards(), getAliexpressData(), getJoybuyData()]);
  const rows = {};
  for (const svc of Object.keys(CLAIM_DB_FILES)) {
    rows[svc] = { id: svc, unit: 'games', thisWeek: 0, thisMonth: 0, allTime: 0, lastClaimAt: null };
  }
  // MS rows use real aggregates from the MS runs DB instead of the "N/A" stub.
  rows['microsoft']        = { id: 'microsoft',        ...ms.bySession['microsoft'] };
  rows['microsoft-mobile'] = { id: 'microsoft-mobile', ...ms.bySession['microsoft-mobile'] };
  if (ae.row) {
    rows['aliexpress'] = { id: 'aliexpress', ...ae.row };
  }
  if (jb.row) {
    rows['joybuy'] = { id: 'joybuy', ...jb.row };
  }
  const now = Date.now();
  const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
  const monthAgo = now - 30 * 24 * 60 * 60 * 1000;
  for (const c of claims) {
    let row = rows[c.service];
    if (!row) {
      // Discovery-only storefront (indiegala, itch-io, stove, mobile,
      // console, vr, other) — no claim DB exists, so add a synthetic
      // row only when there's actually a manual claim to attribute.
      row = { id: c.service, unit: 'games', thisWeek: 0, thisMonth: 0, allTime: 0, lastClaimAt: null, discoveryOnly: true };
      rows[c.service] = row;
    }
    if (row.unit !== 'games') continue;
    row.allTime++;
    if (c.at.getTime() >= weekAgo) row.thisWeek++;
    if (c.at.getTime() >= monthAgo) row.thisMonth++;
    const ts = datetime(c.at);
    if (!row.lastClaimAt || ts > row.lastClaimAt) row.lastClaimAt = ts;
  }
  return Object.values(rows).map(r => ({
    ...r,
    name: (SITES[r.id] && SITES[r.id].name) || DISCOVERY_DISPLAY_NAMES[r.id] || r.id,
  }));
}

// Pretty names for the discovery-only storefronts that appear in the
// per-service table when a user manually-claims via the Discoveries tab.
// Kept here rather than src/sites.js because these aren't full sites — no
// login flow, no claim script — just buckets for stats attribution.
const DISCOVERY_DISPLAY_NAMES = {
  'indiegala': 'IndieGala (manual)',
  'itch-io':   'itch.io (manual)',
  'stove':     'STOVE (manual)',
  'mobile':    'Mobile (manual)',
  'console':   'Console (manual)',
  'vr':        'VR (manual)',
  'other':     'Other (manual)',
};

async function getStatsDaily(days = 30) {
  const claims = await readAllClaims();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const buckets = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    buckets.push({ date: localDateKey(d), count: 0, items: [] });
  }
  const byDate = Object.fromEntries(buckets.map(b => [b.date, b]));
  for (const c of claims) {
    const key = localDateKey(c.at);
    if (!byDate[key]) continue;
    byDate[key].count++;
    byDate[key].items.push({
      service: c.service,
      serviceName: (SITES[c.service] && SITES[c.service].name) || DISCOVERY_DISPLAY_NAMES[c.service] || c.service,
      title: c.title,
    });
  }
  return buckets;
}

async function getActivity(limit = 10) {
  const claims = await readAllClaims();
  claims.sort((a, b) => b.at - a.at);
  return claims.slice(0, limit).map(c => ({
    at: datetime(c.at),
    service: c.service,
    serviceName: (SITES[c.service] && SITES[c.service].name) || DISCOVERY_DISPLAY_NAMES[c.service] || c.service,
    title: c.title,
    url: c.url,
    status: c.status,
  }));
}

// v2.11.12: cap body size at 100 KB. No panel endpoint legitimately posts
// larger than this — cookie imports run into the tens of KB, everything
// else is small JSON. Above the cap we abort the connection with 413
// rather than accepting the payload and rejecting it after parse.
const PARSE_BODY_LIMIT = 100 * 1024;
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let aborted = false;
    req.on('data', chunk => {
      if (aborted) return;
      size += chunk.length;
      if (size > PARSE_BODY_LIMIT) {
        aborted = true;
        const err = new Error('request body exceeds 100 KB limit');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (aborted) return;
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

const PANEL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Feldorn's Free Games Claimer</title>
<link rel="icon" type="image/x-icon" href="${BASE_PATH}/favicon.ico">
<link rel="icon" type="image/png" sizes="16x16" href="${BASE_PATH}/assets/icon-16.png">
<link rel="icon" type="image/png" sizes="32x32" href="${BASE_PATH}/assets/icon-32.png">
<link rel="icon" type="image/png" sizes="192x192" href="${BASE_PATH}/assets/icon-192.png">
<link rel="apple-touch-icon" sizes="192x192" href="${BASE_PATH}/assets/icon-192.png">
<style>
${THEME_ROOT_CSS}
  /* Links without their own rule: theme color instead of the browser default blue. */
  a { color: var(--info-2); }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { font-family: var(--font-ui); background: var(--surface-8); color: var(--text-25); height: 100vh; display: flex; flex-direction: column; }

  .header { background: var(--surface-16); padding: 12px 20px 14px; border-bottom: 2px solid var(--border-5); flex-shrink: 0; position: relative; }
  .header h1 { display: flex; align-items: center; gap: 10px; }
  .header h1 img { height: 32px; width: 32px; flex-shrink: 0; }
  .header-collapse { position: absolute; right: 10px; bottom: 2px; background: transparent; border: none; color: var(--text-15); opacity: 0.6; cursor: pointer; padding: 2px 6px; font-size: calc(13px * var(--font-scale)); line-height: 1; font-family: inherit; }
  .header-collapse:hover { opacity: 1; color: var(--text-25); }
  .compact-sessions { display: none; flex-wrap: wrap; gap: 6px; padding: 4px 0 0; }
  body[data-tab="sessions"] .compact-sessions.shown { display: flex; cursor: pointer; }
  .compact-sessions.shown:hover .mini-card { filter: brightness(1.15); }
  .compact-sessions .mini-card { display: inline-flex; align-items: center; gap: 5px; background: var(--surface-23); padding: 3px 9px; border-radius: var(--radius-sm); font-size: calc(12px * var(--font-scale)); color: var(--text-15); }
  .compact-sessions .mini-card .mini-glyph { font-weight: 600; }
  .compact-sessions .mini-card.logged-in     .mini-glyph { color: var(--accent-13); }
  .compact-sessions .mini-card.not-logged-in .mini-glyph { color: var(--danger-12); }
  .compact-sessions .mini-card.error         .mini-glyph { color: var(--warn-12); }
  .compact-sessions .mini-card.unknown       .mini-glyph { color: var(--text-8); }
  .captcha-banner { background: var(--danger-2); border: 1px solid var(--danger-12); color: var(--danger-12); padding: 10px 14px; border-radius: var(--radius-md); margin: 6px 0; display: flex; align-items: center; gap: 12px; cursor: pointer; }
  .captcha-banner:hover { filter: brightness(1.2); }
  .captcha-banner .cb-icon { font-size: calc(18px * var(--font-scale)); flex-shrink: 0; }
  .captcha-banner .cb-text { flex: 1; font-weight: 500; line-height: 1.35; }
  .captcha-banner .cb-cta  { font-weight: 600; opacity: 0.9; white-space: nowrap; }
  .headless-banner { background: var(--warn-2); border: 1px solid var(--warn-14); color: var(--warn-14); padding: 10px 14px; border-radius: var(--radius-md); margin: 6px 0; display: flex; align-items: center; gap: 12px; }
  .headless-banner .hb-icon { font-size: calc(18px * var(--font-scale)); flex-shrink: 0; }
  .headless-banner .hb-text { flex: 1; font-weight: 500; line-height: 1.35; }
  /* Diagnostics / error-report banner — surfaces an undecided crash
     with three actions (Share, Don't Share, Never Share). Visually
     distinct from the captcha-banner (red, urgent) and headless-banner
     (amber, persistent). Diagnostics is informational — slate-blue. */
  .diag-banner { background: var(--warn-4); border: 1px solid var(--warn-10); color: var(--warn-19); padding: 10px 14px; border-radius: var(--radius-md); margin: 6px 0; display: flex; align-items: center; gap: 12px; }
  .diag-banner .db-icon { font-size: calc(18px * var(--font-scale)); flex-shrink: 0; opacity: 0.95; }
  .diag-banner .db-text { flex: 1; font-size: calc(13px * var(--font-scale)); line-height: 1.4; }
  .diag-banner .db-text b { color: var(--warn-20); }
  .diag-banner .db-text small { color: var(--warn-15); font-size: calc(11px * var(--font-scale)); display: block; margin-top: 2px; font-family: var(--font-mono); }
  .diag-banner .db-actions { display: flex; gap: 6px; flex-shrink: 0; }
  .diag-banner button { padding: 5px 11px; font-size: calc(11px * var(--font-scale)); font-weight: 600; border-radius: var(--radius-sm); cursor: pointer; border: 1px solid; white-space: nowrap; font-family: inherit; }
  .diag-banner button.db-share   { background: var(--accent-4); color: var(--accent-15); border-color: var(--accent-8); }
  .diag-banner button.db-share:hover   { background: var(--accent-8); color: var(--accent-17); }
  .diag-banner button.db-skip    { background: var(--surface-25); color: var(--text-15); border-color: var(--border-12); }
  .diag-banner button.db-skip:hover    { background: var(--surface-37); color: var(--text-25); }
  .diag-banner button.db-never   { background: var(--surface-24); color: var(--violet-4); border-color: var(--violet-2); }
  .diag-banner button.db-never:hover   { background: var(--violet-2); color: var(--violet-6); }
  body[data-tab="diagnostics"] .tab-panel[data-panel="diagnostics"] { display: block; overflow-y: auto; padding: 24px 32px; }
  .alerts-head { margin-bottom: 20px; }
  .alerts-head h3 { font-size: calc(18px * var(--font-scale)); color: var(--text-25); margin-bottom: 6px; }
  .alerts-head .alerts-sub { font-size: calc(12px * var(--font-scale)); color: var(--text-15); max-width: 720px; line-height: 1.5; }
  .alerts-section { border: 1px solid var(--border-12); border-radius: var(--radius-md); margin-bottom: 16px; overflow: hidden; }
  .alerts-section-head { background: var(--surface-18); padding: 10px 14px; display: flex; align-items: center; gap: 10px; }
  .alerts-section-head h4 { font-size: calc(14px * var(--font-scale)); color: var(--text-25); font-weight: 600; }
  .alerts-section-head .as-count { background: var(--surface-37); color: var(--warn-16); padding: 2px 10px; border-radius: var(--radius-xl); font-size: calc(11px * var(--font-scale)); font-weight: 700; letter-spacing: 0.03em; }
  .alerts-section-head .as-hint { color: var(--text-12); font-size: calc(11px * var(--font-scale)); margin-left: auto; }
  .alerts-section-body { padding: 4px 0; }
  .alert-row { padding: 10px 14px; border-bottom: 1px solid var(--border-3); display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  .alert-row:last-child { border-bottom: none; }
  .alert-row:hover { background: var(--surface-9); }
  .alert-row .ar-main { flex: 1; min-width: 260px; }
  .alert-row .ar-title { font-size: calc(13px * var(--font-scale)); color: var(--text-23); font-weight: 600; }
  .alert-row .ar-meta { font-size: calc(11px * var(--font-scale)); color: var(--text-12); margin-top: 2px; }
  .alert-row .ar-meta a { color: var(--text-11); text-decoration: none; }
  .alert-row .ar-meta a:hover { text-decoration: underline; }
  .alert-row .ar-code { font-family: var(--font-mono); font-size: calc(12px * var(--font-scale)); color: var(--warn-16); background: var(--warn-1); padding: 2px 8px; border-radius: var(--radius-xs); margin-left: 4px; user-select: all; }
  .alert-row .ar-actions { display: flex; gap: 6px; }
  .alert-row .ar-actions button { padding: 5px 12px; font-size: calc(12px * var(--font-scale)); border-radius: var(--radius-xs); cursor: pointer; border: 1px solid; font-family: inherit; }
  .alert-row .ar-actions button.ar-btn-mark { background: var(--accent-4); color: var(--accent-15); border-color: var(--accent-8); }
  .alert-row .ar-actions button.ar-btn-mark:hover { background: var(--accent-7); }
  .alert-row .ar-actions button.ar-btn-dismiss { background: var(--surface-25); color: var(--text-15); border-color: var(--border-12); }
  .alert-row .ar-actions button.ar-btn-dismiss:hover { background: var(--surface-35); }
  /* Notifications journal — dedicated styling, applied only to rows in the
     Notifications-sent section. Not shared with the other alerts sections
     (redeems / sessions / discoveries / github) so those keep their compact
     one-line-per-item layout. Design goals: strong inter-row separation so
     each entry reads as a distinct message; the expanded body sits inside
     a bordered container with a left accent bar so the message clearly
     belongs to the header above it; tightened header padding vs looser
     body treatment to give a compact-header → spacious-body hierarchy. */
  .notif-row { padding: 14px 16px; border-bottom: 1px solid var(--border-a6); margin-bottom: 4px; }
  .notif-row:last-child { border-bottom: none; margin-bottom: 0; }
  .notif-row:hover { background: var(--surface-6); }
  .notif-header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; cursor: pointer; padding: 2px 0; }
  .notif-header .notif-chevron { width: 14px; color: var(--text-12); font-family: var(--font-mono); font-size: calc(14px * var(--font-scale)); user-select: none; flex-shrink: 0; }
  /* Timestamp lives second in the row (right after the chevron), monospaced so
     digits line up across rows to form a quiet left column. HH:MM only on the
     primary line; hover shows full HH:MM:SS via the title attribute. Extra
     right margin sets the time apart as its own column from the pills. */
  .notif-header .notif-time { font-family: var(--font-mono); font-variant-numeric: tabular-nums; font-size: calc(12.5px * var(--font-scale)); color: var(--text-23); min-width: 48px; flex-shrink: 0; letter-spacing: 0.02em; margin-right: 8px; }
  .notif-header .notif-time .notif-date { display: block; font-size: calc(10.5px * var(--font-scale)); color: var(--text-12); letter-spacing: 0; margin-top: 1px; }
  .notif-header .notif-svc { background: var(--accent-6); color: var(--info-3); }
  /* "Free Games Claimer" appears on every row since that's the fixed
     NOTIFY_TITLE; on this tab the identity is implicit, so render very
     softly — just enough contrast to read if you look, out of the way if
     you don't. */
  .notif-header .notif-title-text { margin-left: 4px; color: var(--text-4); font-size: calc(11px * var(--font-scale)); font-weight: 400; }
  .notif-preview { margin-top: 8px; margin-left: 22px; padding: 8px 14px; background: var(--surface-a60); border-left: 3px solid var(--border-4); border-radius: var(--radius-sm); color: var(--text-16); font-size: calc(12.5px * var(--font-scale)); line-height: 1.45; }
  .notif-body-block { margin-top: 10px; margin-left: 22px; padding: 12px 16px; background: var(--surface-4); border-left: 3px solid var(--border-11); border-radius: var(--radius-sm); font-size: calc(13.5px * var(--font-scale)); line-height: 1.5; color: var(--info-5); word-break: break-word; }
  .notif-body-block a { color: var(--accent-13); text-decoration: none; border-bottom: 1px dotted var(--accent-11); padding-bottom: 1px; }
  .notif-body-block a:hover { color: var(--accent-16); border-bottom-color: var(--accent-13); }
  .notif-body-block br + br { display: block; margin-top: 4px; content: ''; }
  .notif-err { margin-top: 8px; margin-left: 22px; padding: 8px 12px; background: var(--danger-1); border-left: 3px solid var(--danger-12); border-radius: var(--radius-sm); color: var(--danger-12); font-size: calc(12px * var(--font-scale)); line-height: 1.5; }
  .notif-loadmore { margin-top: 16px; text-align: center; padding-bottom: 4px; }
  .notif-loadmore button { padding: 8px 18px; font-size: calc(12.5px * var(--font-scale)); border-radius: var(--radius-sm); cursor: pointer; border: 1px solid var(--border-12); background: var(--surface-18); color: var(--text-15); font-family: inherit; }
  .notif-loadmore button:hover { background: var(--surface-34); color: var(--info-5); }
  .alerts-pointer { padding: 14px 16px; display: flex; align-items: center; gap: 12px; }
  .alerts-pointer button { padding: 6px 14px; font-size: calc(12px * var(--font-scale)); border-radius: var(--radius-xs); cursor: pointer; border: 1px solid var(--accent-8); background: var(--accent-4); color: var(--accent-15); font-family: inherit; }
  .diag-head { display: flex; align-items: center; gap: 16px; margin-bottom: 14px; flex-wrap: wrap; margin-top: 24px; }
  .diag-head h3 { font-size: calc(18px * var(--font-scale)); color: var(--text-25); }
  .diag-head .diag-sub { font-size: calc(12px * var(--font-scale)); color: var(--text-15); max-width: 720px; line-height: 1.5; }
  .diag-status { padding: 4px 12px; border-radius: var(--radius-2xl); font-size: calc(11px * var(--font-scale)); font-weight: 600; letter-spacing: 0.02em; }
  .diag-status.on  { background: var(--accent-4); color: var(--accent-15); border: 1px solid var(--accent-8); }
  .diag-status.off { background: var(--violet-1); color: var(--violet-5); border: 1px solid var(--violet-3); }
  .diag-table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: calc(13px * var(--font-scale)); }
  .diag-table th { text-align: left; padding: 8px 10px; background: var(--surface-18); color: var(--text-15); font-weight: 600; font-size: calc(11px * var(--font-scale)); letter-spacing: 0.05em; text-transform: uppercase; border-bottom: 1px solid var(--border-12); }
  .diag-table td { padding: 10px; border-bottom: 1px solid var(--border-3); vertical-align: top; color: var(--text-23); }
  .diag-table tr:hover td { background: var(--surface-9); }
  .diag-table .col-script { font-family: var(--font-mono); font-size: calc(12px * var(--font-scale)); color: var(--info-4); white-space: nowrap; }
  /* "Watching" pill for transient-likely diagnostic entries — banner
     is suppressed for these, they're auto-dismissed on next success. */
  .diag-transient-pill { display: inline-block; font-size: calc(10px * var(--font-scale)); text-transform: uppercase; letter-spacing: 0.05em; padding: 2px 6px; border-radius: var(--radius-xs); margin-left: 6px; vertical-align: middle; background: var(--surface-30); color: var(--text-12); font-weight: 600; font-family: inherit; }
  .diag-table .col-class  { font-family: var(--font-mono); font-size: calc(12px * var(--font-scale)); color: var(--danger-14); white-space: nowrap; }
  .diag-table .col-msg    { font-family: var(--font-mono); font-size: calc(12px * var(--font-scale)); max-width: 480px; word-break: break-word; }
  .diag-table .col-count  { text-align: center; color: var(--text-24); }
  .diag-table .col-when   { font-size: calc(11px * var(--font-scale)); color: var(--text-12); white-space: nowrap; }
  .diag-table .col-dec    { font-size: calc(11px * var(--font-scale)); font-weight: 600; }
  .diag-table .col-dec.shared    { color: var(--accent-15); }
  .diag-table .col-dec.dismissed { color: var(--text-15); }
  .diag-table .col-dec.pending   { color: var(--warn-16); }
  .diag-table .col-dec.resolved  { color: var(--info-1); }
  .diag-table .col-actions button.dt-resolve { background: var(--surface-26); color: var(--info-1); border-color: var(--border-14); }
  .diag-table .col-actions { white-space: nowrap; }
  .diag-table .col-actions button { padding: 4px 8px; font-size: calc(11px * var(--font-scale)); margin-right: 4px; border-radius: var(--radius-xs); cursor: pointer; border: 1px solid; font-family: inherit; }
  .diag-table .col-actions button.dt-share  { background: var(--accent-4); color: var(--accent-15); border-color: var(--accent-8); }
  .diag-table .col-actions button.dt-skip   { background: var(--surface-25); color: var(--text-15); border-color: var(--border-12); }
  .diag-table .col-actions button.dt-del    { background: var(--danger-5); color: var(--danger-14); border-color: var(--danger-9); }
  .diag-empty { padding: 32px; text-align: center; color: var(--text-12); font-size: calc(13px * var(--font-scale)); border: 1px dashed var(--border-12); border-radius: var(--radius-md); margin-top: 16px; }
  .diag-stack { white-space: pre-wrap; font-family: var(--font-mono); font-size: calc(11px * var(--font-scale)); color: var(--text-12); background: var(--surface-3); padding: 8px 10px; border-radius: var(--radius-sm); margin-top: 6px; max-height: 200px; overflow-y: auto; display: none; }
  .diag-stack.shown { display: block; }
  .diag-table .toggle-stack { background: none; border: none; color: var(--text-11); cursor: pointer; font-size: calc(11px * var(--font-scale)); padding: 0; margin-top: 4px; text-decoration: underline; }
  .diag-toolbar { margin-top: 12px; display: flex; gap: 8px; }
  .diag-toolbar button { padding: 6px 14px; font-size: calc(12px * var(--font-scale)); border-radius: var(--radius-sm); cursor: pointer; border: 1px solid; font-family: inherit; }
  .diag-toolbar button.dt-toggle.on  { background: var(--accent-4); color: var(--accent-15); border-color: var(--accent-8); }
  .diag-toolbar button.dt-toggle.off { background: var(--violet-1); color: var(--violet-5); border-color: var(--violet-3); }
  .diag-toolbar button.dt-clear { background: var(--danger-5); color: var(--danger-14); border-color: var(--danger-9); }
  .headless-banner .hb-text small { display: block; font-weight: 400; opacity: 0.85; margin-top: 2px; }
  .header-top { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
  .header h1 { font-size: calc(18px * var(--font-scale)); color: var(--brand); white-space: nowrap; }
  .header-actions { display: flex; gap: 8px; margin-left: auto; flex-wrap: wrap; justify-content: flex-end; align-items: center; }
  /* Update-available pill (issue #39). Subtle teal chip in the header
     actions area when a newer release is published; clicking opens the
     GitHub release notes. Manual pull still required — we don't auto-
     update. Disabled entirely when UPDATE_CHECK=0 env is set. */
  .update-pill { background: var(--accent-4); color: var(--accent-15); border: 1px solid var(--accent-8); border-radius: var(--radius-2xl); padding: 4px 12px; font-size: calc(11px * var(--font-scale)); font-weight: 600; text-decoration: none; white-space: nowrap; cursor: pointer; letter-spacing: 0.02em; }
  .update-pill:hover { background: var(--accent-8); color: var(--accent-17); border-color: var(--accent-13); }

  .tab-nav { display: flex; gap: 2px; }
  .tab-nav .tab { padding: 5px 12px; background: transparent; color: var(--text-14); font-size: calc(13px * var(--font-scale)); cursor: pointer; border: none; border-radius: var(--radius-md); font-weight: 500; }
  .tab-nav .tab:hover { background: var(--surface-22); color: var(--text-25); }
  .tab-nav .tab.active { background: var(--surface-29); color: var(--text-28); }

  .tab-panel { display: none; }
  .tab-panel.stub { padding: 40px; color: var(--text-12); text-align: center; line-height: 1.7; }
  .tab-panel.stub h2 { color: var(--text-25); margin-bottom: 10px; font-size: calc(18px * var(--font-scale)); }
  .tab-panel.stub p { font-size: calc(14px * var(--font-scale)); max-width: 480px; margin: 0 auto; }
  body[data-tab="sessions"] .tab-panel[data-panel="sessions"] { display: flex; flex: 1; flex-direction: column; }
  body[data-tab="stats"] .tab-panel[data-panel="stats"] { display: block; overflow-y: auto; padding: 24px 32px; }
  body[data-tab="schedule"] .tab-panel[data-panel="schedule"] { display: block; overflow-y: auto; padding: 28px 32px; }
  body[data-tab="logs"] .tab-panel[data-panel="logs"] { display: flex; flex: 1; flex-direction: column; }
  body[data-tab="discoveries"] .tab-panel[data-panel="discoveries"] { display: block; overflow-y: auto; padding: 24px 32px; }
  body[data-tab="settings"] .tab-panel[data-panel="settings"] { display: flex; flex: 1; flex-direction: column; position: relative; }
  body[data-tab="environment"] .tab-panel[data-panel="environment"] { display: flex; flex: 1; flex-direction: column; }

  .settings-layout { flex: 1; display: grid; grid-template-columns: 180px 1fr; min-height: 0; }
  .settings-rail { background: var(--surface-12); border-right: 1px solid var(--border-8); padding: 14px 0; overflow-y: auto; display: flex; flex-direction: column; }
  .settings-rail .rail-btn { display: block; width: 100%; text-align: left; padding: 9px 18px; background: transparent; border: none; border-left: 3px solid transparent; color: var(--text-15); font-size: calc(13px * var(--font-scale)); cursor: pointer; font-family: inherit; }
  .settings-rail .rail-btn:hover { background: var(--surface-21); color: var(--text-25); }
  .settings-rail .rail-btn.active { background: var(--accent-a8); color: var(--text-28); border-left-color: var(--accent-13); font-weight: 600; }
  .settings-rail-version { margin-top: auto; padding: 12px 18px 4px; font-size: calc(13px * var(--font-scale)); color: var(--text-6); font-variant-numeric: tabular-nums; }
  .settings-pane { overflow-y: auto; padding: 24px 32px 24px; }
  /* Cap the settings content to a comfortable form width (Strategy A from the
     UX brief). Stretching label/control pairs across the full 1900px panel
     hurts pairing — eye has to track too far. 720px matches GitHub/Linear/
     Stripe-style settings pages. */
  .settings-pane > * { max-width: 720px; }
  .settings-pane-title { font-size: calc(11px * var(--font-scale)); color: var(--text-12); text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 16px; display: flex; align-items: center; gap: 12px; }
  .settings-pane-title .spacer { flex: 1; }

  /* Keep the old class names working for in-section rendering */
  .settings-view { flex: 1; overflow-y: auto; padding: 24px 32px 16px; }
  .settings-section { margin-bottom: 28px; }
  .settings-section-head { font-size: calc(11px * var(--font-scale)); color: var(--text-12); text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 10px; display: flex; align-items: center; gap: 12px; }
  .settings-section-head .spacer { flex: 1; }

  @media (max-width: 720px) {
    .settings-layout { grid-template-columns: 1fr; grid-template-rows: auto 1fr; }
    .settings-rail { display: flex; flex-direction: row; overflow-x: auto; gap: 4px; padding: 8px 12px; border-right: none; border-bottom: 1px solid var(--border-8); }
    .settings-rail .rail-btn { width: auto; flex-shrink: 0; white-space: nowrap; border-left: none; border-bottom: 3px solid transparent; border-radius: var(--radius-md); padding: 6px 12px; }
    .settings-rail .rail-btn.active { border-left-color: transparent; border-bottom-color: var(--accent-13); }
    .settings-rail-version { margin-top: 0; margin-left: auto; align-self: center; padding: 0 8px; }
    .settings-pane { padding: 16px; }
  }

  .env-view-head { padding: 20px 32px 8px; display: flex; align-items: flex-start; gap: 16px; flex-shrink: 0; }
  .env-view-head .env-view-title { font-size: calc(16px * var(--font-scale)); color: var(--text-25); font-weight: 600; margin: 0 0 4px; }
  .env-view-head .env-view-sub { font-size: calc(12px * var(--font-scale)); color: var(--text-12); line-height: 1.45; max-width: 540px; }
  .env-view-head > button { margin-left: auto; flex-shrink: 0; }
  .env-view-body { flex: 1; overflow-y: auto; padding: 0 32px 24px; }

  /* Field chrome */
  /* Label uses normal text flow; the (i) icon glues to the last word via an
     inline-flex tail (atomic unit, can't break internally). gap handles the
     spacing so the icons null out their own margin-left inside the tail to
     avoid doubled-up spacing. */
  .setting .setting-help-popover { grid-column: 1 / -1; }
  .setting-label-tail { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; vertical-align: baseline; }
  .setting-label-tail .setting-info { flex-shrink: 0; margin-left: 0; }
  .setting-label-tail .setting-dot { flex-shrink: 0; margin-left: 0; }
  /* Currency / unit prefix sits inside the input box (absolute-positioned)
     instead of as a separate flex item — so the $ visually attaches to the
     value rather than floating in its own micro-column. */
  .setting-input .input-with-prefix { position: relative; display: inline-block; flex: 0 0 auto; }
  .setting-input .input-with-prefix .input-prefix { position: absolute; left: 8px; top: 50%; transform: translateY(-50%); color: var(--text-12); font-size: calc(13px * var(--font-scale)); pointer-events: none; }
  .setting-input .input-with-prefix input[type="number"] { padding-left: 22px; }
  .setting-info { background: transparent; border: 1px solid var(--border-8); color: var(--text-12); width: 18px; height: 18px; border-radius: 50%; font-size: calc(11px * var(--font-scale)); cursor: pointer; padding: 0; line-height: 1; margin-left: 6px; display: inline-flex; align-items: center; justify-content: center; vertical-align: middle; }
  .setting-info:hover { background: var(--surface-21); color: var(--text-25); border-color: var(--border-10); }
  .setting-info.open { background: var(--surface-29); color: var(--text-28); border-color: var(--accent-13); }
  .setting-help-popover { margin-top: 4px; padding: 8px 10px; background: var(--surface-5); border: 1px solid var(--border-8); border-radius: var(--radius-md); font-size: calc(12px * var(--font-scale)); color: var(--text-15); line-height: 1.5; display: none; }
  .setting-help-popover.open { display: block; }
  .setting-help-popover .env-tag { font-family: var(--font-mono); font-size: calc(11px * var(--font-scale)); color: var(--text-12); display: block; margin-top: 4px; }

  /* Per-service accordion */
  .svc-row { border-top: 1px solid var(--border-2); }
  .svc-row:first-of-type { border-top: none; }
  /* Section header rows inside Settings → Services. Splits Full Collectors
     from Notify-Only Collectors so the watcher list grows without diluting
     the main collector area. */
  .svc-section-header { padding: 14px 0 6px; font-size: calc(11px * var(--font-scale)); color: var(--text-7); letter-spacing: 0.06em; text-transform: uppercase; font-weight: 600; border-top: 1px solid var(--border-2); margin-top: 4px; }
  .svc-section-header:first-of-type { border-top: none; margin-top: 0; padding-top: 4px; }
  .svc-section-header + .svc-row { border-top: none; }
  /* Strategy A: the expand button sizes to its content (no flex:1) so the
     master toggle lands ~16px after the count pill, not the far-right edge. */
  .svc-head { display: flex; align-items: center; gap: 16px; }
  .svc-expand { display: grid; grid-template-columns: 14px 1fr; grid-template-rows: auto auto; column-gap: 12px; row-gap: 2px; padding: 12px 12px; cursor: pointer; background: transparent; border: none; color: inherit; font-family: inherit; text-align: left; transition: background 0.12s, box-shadow 0.12s; }
  .svc-row.expandable .svc-expand:hover { background: var(--accent-a5); box-shadow: inset 3px 0 0 var(--accent-13); }
  .svc-expand[disabled] { cursor: default; }
  .svc-expand .svc-caret { grid-row: 1 / 3; grid-column: 1; align-self: center; color: var(--text-12); font-size: calc(13px * var(--font-scale)); }
  .svc-expand .svc-caret.svc-caret-disabled { opacity: 0.3; }
  .svc-expand .svc-name-line { grid-row: 1; grid-column: 2; display: flex; align-items: baseline; gap: 10px; }
  .svc-expand .svc-name { font-size: calc(15px * var(--font-scale)); font-weight: 600; color: var(--text-28); letter-spacing: 0.01em; }
  .svc-expand .svc-count { font-size: calc(11px * var(--font-scale)); color: var(--text-7); font-weight: 400; letter-spacing: 0.02em; padding: 2px 7px; border: 1px solid var(--border-8); border-radius: var(--radius-xl); line-height: 1; }
  .svc-row.expandable .svc-expand:hover .svc-count { color: var(--accent-13); border-color: var(--accent-5); }
  .svc-expand .svc-version { font-size: calc(10px * var(--font-scale)); color: var(--text-2); font-weight: 400; letter-spacing: 0.04em; line-height: 1; margin-left: 2px; }
  .svc-expand .svc-summary { grid-row: 2; grid-column: 2; font-size: calc(12.5px * var(--font-scale)); color: var(--text-12); line-height: 1.4; }
  .svc-row.inactive .svc-name { color: var(--text-19); font-weight: 500; }
  .svc-row.inactive .svc-summary { color: var(--text-7); }
  /* Per-service master toggle — a real switch, not a checkbox. Different
     semantic from sub-boolean settings inside the expanded body. */
  .svc-toggle { position: relative; display: inline-flex; align-items: center; cursor: pointer; flex-shrink: 0; }
  .svc-toggle input[type="checkbox"] { position: absolute; opacity: 0; pointer-events: none; }
  .svc-toggle-track { width: 32px; height: 18px; background: var(--surface-31); border-radius: 9px; position: relative; transition: background 0.15s; flex-shrink: 0; }
  .svc-toggle-thumb { width: 14px; height: 14px; background: var(--surface-45); border-radius: 50%; position: absolute; top: 2px; left: 2px; transition: left 0.15s, background 0.15s; }
  .svc-toggle input[type="checkbox"]:checked + .svc-toggle-track { background: var(--accent-13); }
  .svc-toggle input[type="checkbox"]:checked + .svc-toggle-track .svc-toggle-thumb { left: 16px; background: var(--surface-46); }
  .svc-toggle:hover .svc-toggle-track { box-shadow: 0 0 0 3px var(--accent-a12); }
  /* Expanded sub-settings: 2px accent left border + indent so the parent/child
     relationship is visually obvious. Border sits ~under the caret (toggle
     32 + gap 16 + expand-padding 12 + half-caret 7 = 67px), and content
     padding aligns the body with the service name (caret-col 14 + col-gap 12
     past the border = 86px). */
  .svc-body { display: none; margin-left: 66px; padding: 6px 12px 16px 18px; border-left: 2px solid var(--accent-a35); }
  .svc-body.open { display: block; }
  .svc-body .svc-subtitle { font-size: calc(12px * var(--font-scale)); color: var(--text-12); margin: 0 0 12px; font-style: italic; }
  /* Strategy A layout: label takes only the space it needs and the control
     sits ~24px to its right. No more stretched grid pushing controls to a
     far-edge column. flex-wrap allows revert + popover to wrap onto extra
     rows when needed. */
  /* Grid layout (2026-05-15 Settings UX overhaul, feedback item #1). Each
     setting row becomes a three-column grid: fixed-width label · stretch
     control · auto-width trailing tail (revert button). The label column
     is 220px so labels of varying length all start at the same x-offset
     across every Settings sub-page — the eye no longer has to re-anchor
     when switching from Scheduler to Notifications to Advanced. The
     trailing column hosts the Revert button so it stays glued to the
     right edge of the row regardless of control width. Help popover
     spans all three columns (grid-column: 1 / -1, defined earlier). */
  .setting { display: grid; grid-template-columns: 220px 1fr auto; column-gap: 18px; row-gap: 6px; align-items: center; padding: 10px 0; }
  .setting > .setting-label { min-width: 0; }
  .setting > .setting-input { min-width: 0; }
  /* Below 640px: labels wrap onto their own row, controls follow on a
     second row. Boolean variant keeps its checkbox-left inline layout. */
  @media (max-width: 640px) {
    .setting:not(.setting-bool) { grid-template-columns: 1fr; row-gap: 4px; }
    .setting:not(.setting-bool) > .setting-label { white-space: normal; }
  }
  /* Grouped fields: small-caps subheader. Bumped from 10px / 0.08em
     letter-spacing to 12px / 0.12em with a stronger divider rule
     (feedback item #3) so section boundaries stand out from the
     field labels they group. */
  .setting-group { margin-bottom: 28px; }
  .setting-group:last-child { margin-bottom: 0; }
  .setting-group-head { font-size: calc(12px * var(--font-scale)); font-weight: 600; text-transform: uppercase; letter-spacing: 0.12em; color: var(--text-12); margin: 0 0 14px; padding-bottom: 10px; border-bottom: 1px solid var(--border-10); }
  .setting-group .setting { padding: 8px 0; }
  /* Legend at the top of each Settings page explaining the green dot +
     Revert pattern (feedback item #8 — the dot wasn't discoverable). */
  .settings-pane-legend { font-size: calc(11px * var(--font-scale)); color: var(--text-12); margin: 0 0 18px; padding: 8px 10px; background: var(--surface-5); border: 1px solid var(--border-3); border-radius: var(--radius-sm); line-height: 1.5; }
  .settings-pane-legend .setting-dot { vertical-align: middle; }
  .setting-label { font-size: calc(13px * var(--font-scale)); color: var(--text-25); line-height: 1.4; }
  .setting-env { font-size: calc(11px * var(--font-scale)); color: var(--text-12); font-family: var(--font-mono); margin-left: 6px; }
  .setting-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent-13); display: inline-block; margin-left: 6px; vertical-align: middle; }
  .setting-hint { font-size: calc(11px * var(--font-scale)); color: var(--text-12); margin-top: 3px; line-height: 1.4; font-style: italic; }
  .setting-input { display: flex; align-items: center; gap: 8px; }
  .setting-input input[type="number"], .setting-input input[type="text"], .setting-input select, .setting-input textarea {
    background: var(--surface-5); color: var(--text-25); border: 1px solid var(--border-8); border-radius: var(--radius-sm); padding: 6px 8px; font-size: calc(13px * var(--font-scale)); font-family: inherit;
  }
  /* Default widths by control type — Strategy A's flex layout means inputs
     don't auto-fill a stretched column anymore, so each gets a sensible
     content-width that matches the typical input length. */
  .setting-input input[type="text"] { width: 320px; max-width: 100%; }
  .setting-input textarea { width: 480px; max-width: 100%; }
  .setting-input select { min-width: 120px; }
  /* Numeric inputs: cap width and right-align so "60" doesn't share the same
     stretched width as a long Apprise URL. The unit suffix sits to the right. */
  .setting-input input[type="number"] { width: 110px; flex: 0 0 auto; text-align: right; }
  .setting-input .input-suffix { color: var(--text-12); font-size: calc(12px * var(--font-scale)); white-space: nowrap; }
  .setting-input input[type="number"]:focus, .setting-input input[type="text"]:focus, .setting-input select:focus, .setting-input textarea:focus {
    outline: none; border-color: var(--accent-13);
  }
  .setting-input textarea { min-height: 60px; resize: vertical; font-family: var(--font-mono); font-size: calc(12px * var(--font-scale)); }
  /* Variant C: boolean fields render as one inline cluster (checkbox-left + label),
     not the default label/input two-column grid — the whole row is one click target. */
  .setting.setting-bool { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 0; }
  .setting.setting-bool .setting-bool-cluster { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; color: var(--text-25); font-size: calc(13px * var(--font-scale)); line-height: 1.4; }
  .setting.setting-bool .setting-bool-cluster input[type="checkbox"] { width: 16px; height: 16px; cursor: pointer; margin: 0; flex-shrink: 0; }
  .setting.setting-bool .setting-revert { margin-top: 0; margin-left: auto; }
  .setting.setting-bool .setting-help-popover { flex-basis: 100%; }
  .setting-revert { background: transparent; border: 1px solid var(--border-8); border-radius: var(--radius-sm); padding: 5px 10px; color: var(--text-12); cursor: pointer; font-size: calc(11px * var(--font-scale)); white-space: nowrap; margin-top: 3px; }
  .setting-revert:hover:not(:disabled) { background: var(--surface-21); color: var(--text-25); border-color: var(--border-10); }
  .setting-revert:disabled { opacity: 0.25; cursor: not-allowed; }
  /* Settings → Appearance (theme picker + editor, /ui/appearance.js). */
  .ap-loading { color: var(--text-12); font-size: calc(13px * var(--font-scale)); }
  .ap-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 14px; margin-bottom: 18px; }
  .settings-pane > .ap-grid, #appearanceRoot > * { max-width: 760px; }
  .ap-card { background: var(--surface-5); border: 1px solid var(--border-8); border-radius: var(--radius-lg); padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .ap-card.active { border-color: var(--accent-13); }
  .ap-card-name { font-size: calc(13px * var(--font-scale)); color: var(--text-25); font-weight: 600; display: flex; align-items: center; gap: 6px; }
  .ap-card-sub { font-size: calc(11px * var(--font-scale)); color: var(--text-12); line-height: 1.4; min-height: 2.8em; word-break: break-word; }
  .ap-card-actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: auto; }
  .ap-card-actions .btn { padding: 4px 10px; font-size: calc(12px * var(--font-scale)); }
  .ap-badge { font-size: calc(10px * var(--font-scale)); font-weight: 600; color: var(--accent-13); border: 1px solid var(--accent-8); border-radius: var(--radius-xl); padding: 1px 7px; }
  .ap-swatch { height: 78px; border-radius: var(--radius-md); overflow: hidden; position: relative; border: 1px solid var(--border-8); }
  .ap-swatch-css { display: flex; align-items: center; justify-content: center; color: var(--text-12); font-family: var(--font-mono); font-size: calc(13px * var(--font-scale)); background: var(--surface-2); }
  .ap-sw-head { height: 16px; border-bottom: 2px solid transparent; }
  .ap-sw-card { position: absolute; left: 10px; right: 10px; top: 26px; bottom: 10px; border: 1px solid transparent; border-radius: 4px; padding: 7px 8px; display: flex; flex-direction: column; gap: 5px; }
  .ap-sw-line { display: block; height: 4px; width: 70%; border-radius: 2px; }
  .ap-sw-line.short { width: 45%; }
  .ap-sw-dots { display: flex; gap: 4px; margin-top: auto; }
  .ap-sw-dots i { width: 10px; height: 10px; border-radius: 50%; display: block; }
  .ap-note { font-size: calc(12px * var(--font-scale)); color: var(--text-12); line-height: 1.5; margin: 0 0 18px; }
  .ap-note code, .ap-field code, #appearanceRoot .setting-hint code { font-family: var(--font-mono); color: var(--text-21); word-break: break-all; }
  .ap-note-warn { color: var(--warn-12); border: 1px solid var(--warn-8); background: var(--warn-3); padding: 8px 10px; border-radius: var(--radius-sm); }
  .ap-colors { display: flex; flex-direction: column; gap: 6px; }
  .ap-color-row { display: flex; align-items: center; gap: 8px; }
  .ap-color-label { width: 220px; font-size: calc(13px * var(--font-scale)); color: var(--text-25); }
  #appearanceRoot input[type="color"] { width: 38px; height: 28px; padding: 0 2px; border: 1px solid var(--border-8); border-radius: var(--radius-sm); background: var(--surface-5); cursor: pointer; }
  #appearanceRoot .ap-hex { width: 92px; background: var(--surface-5); color: var(--text-25); border: 1px solid var(--border-8); border-radius: var(--radius-sm); padding: 5px 7px; font-family: var(--font-mono); font-size: calc(12px * var(--font-scale)); }
  #appearanceRoot .setting-input input[type="text"] { width: 320px; }
  #appearanceRoot .setting-input select + input[type="text"] { width: 240px; }
  .ap-field { display: flex; align-items: center; gap: 12px; padding: 6px 0; }
  .ap-field > label { width: 220px; flex-shrink: 0; font-size: calc(13px * var(--font-scale)); color: var(--text-25); }
  .ap-field-block { display: block; margin-top: 14px; }
  .ap-field-block > label { display: block; margin-bottom: 6px; }
  #appearanceRoot input[type="range"] { width: 220px; accent-color: var(--accent-13); }
  .ap-css { width: 100%; min-height: 120px; background: var(--surface-5); color: var(--text-25); border: 1px solid var(--border-8); border-radius: var(--radius-sm); padding: 8px 10px; font-family: var(--font-mono); font-size: calc(12px * var(--font-scale)); resize: vertical; }
  .ap-css-full { min-height: 360px; }
  .ap-css:focus, #appearanceRoot .ap-hex:focus { outline: none; border-color: var(--accent-13); }
  .ap-all { margin-top: 12px; display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 4px 18px; }
  .ap-fam { break-inside: avoid; margin-bottom: 10px; }
  .ap-fam-head { font-size: calc(11px * var(--font-scale)); color: var(--text-12); text-transform: uppercase; letter-spacing: 0.06em; margin: 6px 0 4px; }
  .ap-tok { display: flex; align-items: center; gap: 8px; padding: 2px 0; font-size: calc(12px * var(--font-scale)); color: var(--text-14); }
  .ap-tok code { font-family: var(--font-mono); min-width: 96px; }
  .ap-tok.overridden code { color: var(--accent-13); }
  .ap-tok-val { font-family: var(--font-mono); color: var(--text-12); }
  .ap-tok-chip { width: 38px; height: 20px; border-radius: var(--radius-sm); border: 1px solid var(--border-8); display: inline-block; flex-shrink: 0; }
  .ap-tok input[type="color"] { width: 38px !important; height: 22px !important; }
  .ap-tok .setting-revert { margin-top: 0; padding: 2px 8px; }
  @media (max-width: 640px) {
    .ap-color-label, .ap-field > label { width: auto; flex: 1; }
    .ap-field { flex-wrap: wrap; }
    #appearanceRoot .setting-input input[type="text"], #appearanceRoot input[type="range"] { width: 100%; }
  }

  /* Sensitive-field masking (feedback item #10). Apprise URLs embed
     bearer tokens (pover://USER_KEY@APP_KEY, ntfy://...auth/, etc.).
     Plain-text rendering in the Settings panel leaks them on every
     screen-share or screenshot. Masked-by-default with a Reveal toggle
     matches the Environment tab's pattern. -webkit-text-security covers
     multiline textareas (Chromium/Safari/Edge); type="password" works
     for single-line text inputs. */
  .setting-input.sensitive input[type="text"][data-sensitive-state="hidden"],
  .setting-input.sensitive textarea[data-sensitive-state="hidden"] {
    -webkit-text-security: disc;
    text-security: disc;
    font-family: var(--font-mono);
  }
  .setting-reveal { background: transparent; border: 1px solid var(--border-8); border-radius: var(--radius-sm); padding: 5px 10px; color: var(--text-12); cursor: pointer; font-size: calc(11px * var(--font-scale)); white-space: nowrap; margin-left: 4px; }
  .setting-reveal:hover { background: var(--surface-21); color: var(--text-25); border-color: var(--border-10); }

  /* Cross-tab dirty count (feedback item #11) — badge on each sidebar
     rail-btn shows how many fields are dirty inside that section, so a
     user navigating across sections can see at a glance which other
     tabs have pending changes. Visible regardless of which tab is
     currently active. */
  .settings-rail .rail-btn { position: relative; }
  .rail-dirty-badge { display: inline-block; min-width: 18px; padding: 1px 6px; margin-left: 8px; background: var(--warn-12); color: var(--on-2); border-radius: 9px; font-size: calc(10px * var(--font-scale)); font-weight: 700; line-height: 1.4; text-align: center; }

  /* Composite day/hour/minute interval input — narrow number boxes inline with
     unit labels and a live human-readable summary. */
  .setting-interval-grid { flex-wrap: wrap; }
  .setting-interval-grid input[type="number"] { width: 64px !important; }
  .setting-interval-grid .interval-unit { color: var(--text-12); font-size: calc(12px * var(--font-scale)); margin-right: 6px; }
  .setting-interval-grid .interval-summary { color: var(--text-12); font-size: calc(12px * var(--font-scale)); font-style: italic; margin-left: 8px; }
  /* Day-of-week 7-checkbox row on the anchored scheduler (#108). */
  .days-of-week-row { display: flex; gap: 8px; flex-wrap: wrap; }
  .dow-checkbox { display: inline-flex; align-items: center; gap: 4px; padding: 4px 8px; background: var(--surface-4); border: 1px solid var(--border-8); border-radius: var(--radius-sm); color: var(--text-19); font-size: calc(12px * var(--font-scale)); cursor: pointer; user-select: none; }
  .dow-checkbox:hover { border-color: var(--accent-13); }
  .dow-checkbox input[type="checkbox"] { margin: 0; cursor: pointer; }
  .dow-checkbox input[type="checkbox"]:checked + span { color: var(--accent-13); font-weight: 500; }
  .settings-error { color: var(--warn-12); font-size: calc(12px * var(--font-scale)); line-height: 1.5; }
  .setting-help-inline { color: var(--text-12); font-size: calc(12px * var(--font-scale)); line-height: 1.5; max-width: 720px; }
  .setting-input input[type="time"] { width: 110px; padding: 6px 8px; background: var(--surface-4); border: 1px solid var(--border-8); border-radius: var(--radius-sm); color: var(--text-25); font-size: calc(13px * var(--font-scale)); }
  .setting-input input[type="time"]:focus { outline: none; border-color: var(--accent-13); }

  .settings-footer { background: var(--surface-15); border-top: 1px solid var(--border-8); padding: 12px 32px; display: flex; align-items: center; gap: 12px; flex-shrink: 0; position: sticky; bottom: 0; z-index: 10; box-shadow: 0 -8px 16px var(--overlay-a25); }
  .settings-footer .dirty-count { color: var(--warn-12); font-size: calc(13px * var(--font-scale)); margin-right: auto; font-weight: 500; }

  .settings-subhead { font-size: calc(12px * var(--font-scale)); color: var(--text-19); font-weight: 600; margin: 14px 0 4px; padding-top: 10px; border-top: 1px solid var(--border-2); display: flex; align-items: center; gap: 12px; }
  .settings-subhead:first-of-type { border-top: none; padding-top: 0; margin-top: 0; }
  .settings-active-toggle { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; color: var(--text-12); font-size: calc(12px * var(--font-scale)); font-weight: 400; cursor: pointer; text-transform: none; letter-spacing: 0; }
  .settings-active-toggle input { width: 14px; height: 14px; cursor: pointer; }
  .settings-subflag-placeholder { font-size: calc(11px * var(--font-scale)); color: var(--text-12); font-style: italic; padding: 10px 0 6px; margin-left: 4px; }

  .env-table { width: 100%; border-collapse: collapse; font-size: calc(12px * var(--font-scale)); margin-top: 6px; }
  .env-table th, .env-table td { padding: 5px 8px; text-align: left; border-bottom: 1px solid var(--border-2); vertical-align: top; }
  .env-table th { color: var(--text-12); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 500; font-size: calc(10px * var(--font-scale)); }
  .env-table tr.cat-row td { padding-top: 14px; padding-bottom: 4px; border-bottom: none; color: var(--text-12); font-size: calc(10px * var(--font-scale)); text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }
  .env-table tr.cat-row:first-child td { padding-top: 4px; }
  .env-table tr.group-row td { padding: 8px 8px 3px; border-bottom: none; color: var(--text-19); font-size: calc(11px * var(--font-scale)); font-weight: 600; padding-left: 20px; }
  .env-table tr.data-row td { padding-left: 8px; }
  .env-table tr.data-row.grouped td:first-child { padding-left: 28px; }
  .env-note { font-size: calc(10px * var(--font-scale)); color: var(--text-12); font-style: italic; margin-top: 3px; line-height: 1.45; max-width: 420px; }
  .env-name { font-family: var(--font-mono); color: var(--text-19); white-space: nowrap; }
  .env-value { font-family: var(--font-mono); color: var(--accent-13); word-break: break-all; }
  .env-masked { font-family: var(--font-mono); color: var(--warn-12); }
  .env-unset { color: var(--text-3); font-style: italic; }
  .env-set-badge { color: var(--accent-13); font-size: calc(11px * var(--font-scale)); font-style: italic; }
  body:not([data-tab="sessions"]) .sessions-only { display: none !important; }

  .stats-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .kpi { background: var(--surface-15); border: 1px solid var(--border-8); border-radius: var(--radius-lg); padding: 14px 16px; }
  .kpi .kpi-label { font-size: calc(11px * var(--font-scale)); color: var(--text-12); text-transform: uppercase; letter-spacing: 0.06em; }
  .kpi .kpi-value { font-size: calc(28px * var(--font-scale)); font-weight: 500; color: var(--text-28); margin-top: 6px; line-height: 1.15; font-variant-numeric: tabular-nums; letter-spacing: -0.01em; font-synthesis: none; }
  .kpi .kpi-hint { font-size: calc(12px * var(--font-scale)); color: var(--text-12); margin-top: 6px; line-height: 1.4; }

  .stats-section { margin-top: 24px; }
  .stats-section-title { font-size: calc(11px * var(--font-scale)); color: var(--text-12); text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 10px; }

  .stats-table { width: 100%; border-collapse: collapse; font-size: calc(13px * var(--font-scale)); }
  .stats-table th, .stats-table td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--border-8); }
  .stats-table th { font-size: calc(11px * var(--font-scale)); color: var(--text-12); text-transform: uppercase; letter-spacing: 0.05em; font-weight: 500; }
  .stats-table th.num, .stats-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .stats-table th.ts,  .stats-table td.ts  { text-align: left;  font-variant-numeric: tabular-nums; }
  .stats-table td.muted.note { text-align: right; }
  .stats-table .muted { color: var(--text-12); font-style: italic; }

  /* Discoveries tab v2 — sub-tabs by storefront, global filters,
     per-row user actions. */
  .disc-filters { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; padding: 10px 12px; background: var(--surface-5); border: 1px solid var(--border-3); border-radius: var(--radius-md); margin-bottom: 12px; position: sticky; top: 0; z-index: 5; }
  .disc-search { flex: 1; min-width: 180px; max-width: 300px; padding: 6px 10px; background: var(--surface-17); color: var(--text-27); border: 1px solid var(--border-12); border-radius: var(--radius-sm); font-size: calc(13px * var(--font-scale)); }
  .disc-search:focus { outline: none; border-color: var(--border-16); }
  .disc-filter-label { display: flex; align-items: center; gap: 6px; font-size: calc(12px * var(--font-scale)); color: var(--text-15); cursor: pointer; }
  .disc-filter-label select { background: var(--surface-17); color: var(--text-27); border: 1px solid var(--border-12); border-radius: var(--radius-sm); padding: 4px 6px; font-size: calc(12px * var(--font-scale)); cursor: pointer; }
  .disc-filter-label input[type="checkbox"] { cursor: pointer; }
  .disc-filter-spacer { flex: 1; }
  .disc-filter-hint { color: var(--text-9); font-size: calc(11px * var(--font-scale)); }
  .disc-subtabs { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 14px; border-bottom: 1px solid var(--border-3); padding-bottom: 8px; }
  .disc-subtab { padding: 6px 12px; background: var(--surface-5); color: var(--text-15); border: 1px solid var(--border-3); border-radius: 4px 4px 0 0; cursor: pointer; font-size: calc(12px * var(--font-scale)); font-weight: 500; transition: background 0.1s; }
  .disc-subtab:hover { background: var(--surface-17); color: var(--text-27); }
  .disc-subtab.active { background: var(--surface-25); color: var(--text-27); border-color: var(--border-16); }
  .disc-subtab-count { color: var(--text-9); font-weight: 400; margin-left: 4px; }
  .disc-subtab.active .disc-subtab-count { color: var(--text-15); }
  .disc-tab-empty { padding: 32px 16px; text-align: center; color: var(--text-9); font-size: calc(13px * var(--font-scale)); }
  .disc-tab-empty-icon { font-size: calc(32px * var(--font-scale)); display: block; margin-bottom: 8px; opacity: 0.5; }
  /* Per-row action buttons (Ignore, Mark, Undo). */
  .disc-actions { display: flex; gap: 4px; align-items: center; }
  .disc-action-btn { background: var(--surface-17); color: var(--text-15); border: 1px solid var(--border-12); border-radius: var(--radius-sm); cursor: pointer; padding: 4px 8px; font-size: calc(13px * var(--font-scale)); line-height: 1; transition: background 0.1s, color 0.1s; }
  .disc-action-btn:hover { background: var(--surface-37); color: var(--text-27); }
  .disc-action-btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .disc-action-btn.danger:hover { background: var(--danger-7); color: var(--danger-15); border-color: var(--danger-10); }
  .disc-action-btn.ok:hover { background: var(--accent-4); color: var(--accent-15); border-color: var(--accent-8); }
  /* Items the user has marked appear dimmed when shown (i.e. when the
     "Hide ignored" or "Hide claimed" toggle is off). Makes the user-
     marked state obvious without being shouty. */
  .disc-item.user-marked { opacity: 0.55; }
  .disc-item.user-marked:hover { opacity: 0.85; }

  /* Discoveries tab — aggregator listings with coverage badges. */
  .disc-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 8px; }
  .disc-head h3 { margin: 0; }
  .disc-sub { color: var(--text-12); font-size: calc(13px * var(--font-scale)); margin-top: 4px; max-width: 720px; line-height: 1.5; }
  .disc-meta { color: var(--text-12); font-size: calc(12px * var(--font-scale)); margin-bottom: 18px; display: flex; align-items: center; gap: 12px; }
  .disc-section { margin-top: 20px; background: var(--surface-5); border-radius: var(--radius-md); padding: 14px 16px; border: 1px solid var(--border-3); }
  .disc-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
  .disc-section-title { font-size: calc(14px * var(--font-scale)); font-weight: 600; color: var(--text-27); }
  .disc-section-count { font-size: calc(12px * var(--font-scale)); color: var(--text-12); }
  .disc-section-sub { font-size: calc(12px * var(--font-scale)); color: var(--text-12); margin-top: 2px; }
  .disc-error { background: var(--danger-6); border: 1px solid var(--danger-10); color: var(--danger-16); padding: 8px 12px; border-radius: var(--radius-sm); font-size: calc(12px * var(--font-scale)); margin-top: 8px; }
  .disc-empty { color: var(--text-12); font-size: calc(13px * var(--font-scale)); font-style: italic; padding: 8px 0; }
  .disc-list { display: flex; flex-direction: column; gap: 6px; }
  .disc-item { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 12px; padding: 8px 10px; background: var(--surface-17); border-radius: var(--radius-sm); border: 1px solid var(--border-3); }
  .disc-item a { color: var(--info-2); text-decoration: none; font-weight: 500; }
  .disc-item a:hover { text-decoration: underline; }
  .disc-item-meta { color: var(--text-12); font-size: calc(11px * var(--font-scale)); }
  /* min-width + text-align:center: badge widths are uniform regardless
     of label length, so the title column starts at the same x-offset
     on every row. Longest label is CLAIMED (7 chars); 68px covers it
     with breathing room. */
  .disc-badge { font-size: calc(10px * var(--font-scale)); padding: 3px 8px; border-radius: var(--radius-xl); text-transform: uppercase; letter-spacing: 0.04em; font-weight: 600; white-space: nowrap; min-width: 68px; text-align: center; box-sizing: border-box; }
  .disc-badge.auto    { background: var(--accent-4); color: var(--accent-15); border: 1px solid var(--accent-8); }
  .disc-badge.claimed { background: var(--surface-14); color: var(--info-2); border: 1px solid var(--border-12); }
  .disc-badge.notify  { background: var(--warn-7); color: var(--warn-17); border: 1px solid var(--warn-8); }
  .disc-badge.skip    { background: var(--danger-7); color: var(--danger-15); border: 1px solid var(--danger-10); }
  .disc-badge.manual  { background: var(--surface-24); color: var(--violet-4); border: 1px solid var(--violet-2); }
  .disc-badge.ignored { background: var(--surface-20); color: var(--text-10); border: 1px solid var(--border-13); }
  .disc-badge.expired { background: var(--danger-3); color: var(--warn-13); border: 1px solid var(--danger-8); }
  .disc-item.expired-item { opacity: 0.7; }
  .disc-item-meta-bad { color: var(--danger-15); font-weight: 600; }
  .disc-tag { font-size: calc(10px * var(--font-scale)); padding: 3px 6px; border-radius: var(--radius-xs); background: var(--surface-25); color: var(--text-15); font-family: var(--font-mono); }
  .disc-coverage-label { font-size: calc(11px * var(--font-scale)); color: var(--text-12); font-style: italic; }
  .disc-refresh-btn { padding: 6px 14px; background: var(--surface-25); color: var(--text-27); border: 1px solid var(--border-12); border-radius: var(--radius-sm); cursor: pointer; font-size: calc(12px * var(--font-scale)); }
  .disc-refresh-btn:hover { background: var(--surface-37); }
  .disc-refresh-btn:disabled { opacity: 0.5; cursor: not-allowed; }

  /* Project links footer — sits below the main area, always visible.
     Compact so it doesn't compete with tab content for vertical space.
     Discussions is where new aggregator suggestions go (per user ask). */
  .project-links { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 8px 16px; font-size: calc(11px * var(--font-scale)); color: var(--text-9); background: var(--surface-1); border-top: 1px solid var(--border-3); }
  .project-links a { color: var(--info-2); text-decoration: none; }
  .project-links a:hover { text-decoration: underline; }
  .project-links-sep { color: var(--on-3); }

  .stats-chart-wrap { background: var(--surface-5); border-radius: var(--radius-md); padding: 10px 12px; }
  .chart-plot { display: flex; gap: 8px; }
  .chart-y-axis { display: flex; flex-direction: column-reverse; justify-content: space-between; font-size: calc(10px * var(--font-scale)); color: var(--text-12); padding-bottom: 20px; min-width: 18px; text-align: right; font-variant-numeric: tabular-nums; }
  .chart-area { flex: 1; min-width: 0; }
  .chart-bars { display: flex; align-items: flex-end; gap: 2px; height: 120px; border-bottom: 1px solid var(--border-8); }
  .chart-bars .bar { flex: 1; min-width: 0; background: var(--accent-13); min-height: 2px; border-radius: 2px 2px 0 0; }
  .chart-bars .bar.zero { background: var(--surface-44); }
  .chart-x-axis { display: flex; gap: 2px; font-size: calc(10px * var(--font-scale)); color: var(--text-12); margin-top: 4px; font-variant-numeric: tabular-nums; }
  .chart-x-axis .xtick { flex: 1; text-align: center; white-space: nowrap; min-width: 0; }

  .stats-activity { display: flex; flex-direction: column; gap: 4px; }
  .stats-activity .act { display: grid; grid-template-columns: 110px 160px 1fr; gap: 12px; padding: 8px 10px; background: var(--surface-15); border-radius: var(--radius-md); font-size: calc(13px * var(--font-scale)); align-items: center; }
  .stats-activity .act .at { color: var(--text-12); font-size: calc(12px * var(--font-scale)); font-variant-numeric: tabular-nums; }
  .stats-activity .act .svc { color: var(--accent-13); font-weight: 500; }
  .stats-activity .act .title { color: var(--text-25); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .stats-activity .act .title a,
  .stats-activity .act .title a:visited,
  .stats-activity .act .title a:active { color: inherit; text-decoration: none; }
  .stats-activity .act .title a:hover { color: var(--accent-13); text-decoration: underline; }
  .stats-activity .act .title.no-link { color: var(--text-15); font-style: italic; }
  .stats-activity .act .title.no-link::after { content: ' · no link'; color: var(--text-5); font-size: calc(11px * var(--font-scale)); font-style: normal; }
  .stats-empty { color: var(--text-12); font-style: italic; padding: 20px; text-align: center; background: var(--surface-15); border-radius: var(--radius-md); }

  .sched-row { display: flex; gap: 24px; margin-bottom: 22px; align-items: baseline; }
  .sched-label { font-size: calc(11px * var(--font-scale)); color: var(--text-12); text-transform: uppercase; letter-spacing: 0.06em; min-width: 110px; flex-shrink: 0; padding-top: 4px; }
  .sched-value { font-size: calc(15px * var(--font-scale)); color: var(--text-25); line-height: 1.5; }
  .sched-value.big { font-size: calc(26px * var(--font-scale)); font-weight: 600; color: var(--text-28); display: block; margin-bottom: 2px; }
  .sched-value.muted { color: var(--text-12); font-style: italic; }
  .sched-count { font-size: calc(13px * var(--font-scale)); color: var(--accent-13); }
  .sched-tz { font-size: calc(13px * var(--font-scale)); margin-left: 6px; }
  .sched-note { margin-top: 28px; padding-top: 16px; border-top: 1px solid var(--border-8); color: var(--text-12); font-size: calc(13px * var(--font-scale)); line-height: 1.6; }
  .sched-services { list-style: none; margin: 0; padding: 0; font-size: calc(13px * var(--font-scale)); color: var(--text-21); line-height: 1.75; }
  .sched-services li { position: relative; padding-left: 16px; }
  .sched-services li::before { content: '•'; position: absolute; left: 0; color: var(--accent-13); font-weight: 700; }
  .sched-services b { color: var(--text-28); font-weight: 600; }
  .sched-services .muted { color: var(--text-12); font-weight: 400; font-size: calc(12px * var(--font-scale)); }

  .logs-header { padding: 10px 20px; border-bottom: 1px solid var(--border-5); font-size: calc(13px * var(--font-scale)); color: var(--text-12); flex-shrink: 0; display: flex; align-items: center; gap: 12px; }
  .logs-header .logs-count { margin-left: auto; font-size: calc(12px * var(--font-scale)); }
  /* Custom run-history dropdown — replaces native <select> because Firefox/Safari
     don't reliably honor white-space: nowrap on native <option> elements, so
     long entries wrap inside the popup. Custom popup lets us pin to nowrap. */
  .rhp { position: relative; }
  .rhp-trigger { background: var(--surface-8); color: var(--text-19); border: 1px solid var(--border-2); border-radius: var(--radius-sm); padding: 4px 28px 4px 10px; font-size: calc(12px * var(--font-scale)); cursor: pointer; min-width: 260px; max-width: 480px; text-align: left; position: relative; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-family: inherit; }
  .rhp-trigger:hover { border-color: var(--border-9); }
  .rhp-trigger::after { content: '▾'; position: absolute; right: 10px; top: 50%; transform: translateY(-50%); color: var(--text-12); pointer-events: none; }
  .rhp-popup { position: absolute; top: calc(100% + 4px); left: 0; background: var(--surface-8); border: 1px solid var(--border-2); border-radius: var(--radius-sm); max-height: 360px; overflow-y: auto; z-index: 1000; min-width: 100%; box-shadow: 0 4px 12px var(--overlay-a50); }
  .rhp-option { padding: 6px 10px; font-size: calc(12px * var(--font-scale)); color: var(--text-19); cursor: pointer; white-space: nowrap; border-bottom: 1px solid var(--border-1); }
  .rhp-option:last-child { border-bottom: none; }
  .rhp-option:hover, .rhp-option.active { background: var(--surface-33); color: var(--text-28); }
  .rhp-option.live { font-weight: 600; }
  .logs-body { flex: 1; background: var(--surface-2); font-family: var(--font-mono); font-size: calc(13px * var(--font-scale)); padding: 12px 16px; overflow-y: auto; white-space: pre-wrap; word-break: break-word; }
  .logs-body .line { padding: 1px 0; }
  .logs-body .line.stderr { color: var(--danger-12); }
  .logs-body .line.stdout { color: var(--text-18); }
  .logs-body .line.system { color: var(--warn-12); font-weight: 600; }
  .logs-body .time { color: var(--text-1); margin-right: 8px; }
  .logs-empty { color: var(--text-12); font-style: italic; padding: 40px; text-align: center; }

  .steps { display: flex; gap: 4px; align-items: center; font-size: calc(12px * var(--font-scale)); color: var(--text-8); margin-bottom: 10px; flex-wrap: wrap; }
  .step { padding: 4px 10px; border-radius: var(--radius-2xl); background: var(--surface-29); white-space: nowrap; }
  .step.active { background: var(--danger-12); color: var(--on-danger); }
  .step.done { background: var(--accent-13); color: var(--on-1); }
  .step.waiting { background: var(--surface-32); color: var(--warn-12); }
  .step-arrow { color: var(--text-1); }

  .status-strip { display: none; align-items: center; gap: 10px; padding: 6px 12px; font-size: calc(13px * var(--font-scale)); line-height: 1.35; border-radius: var(--radius-md); margin-bottom: 8px; cursor: pointer; }
  .status-strip:hover { filter: brightness(1.1); }
  .status-strip.ok   { background: var(--accent-1); color: var(--accent-13); }
  .status-strip.warn { background: var(--warn-3); color: var(--warn-12); }
  .status-strip.err  { background: var(--danger-2); color: var(--danger-12); }
  .status-strip.info { background: var(--surface-11); color: var(--text-15); }

  /* v2.11.12 Web UI Auth section badges (Status header pill). */
  .webui-badge { display: inline-block; padding: 2px 10px; border-radius: var(--radius-xl); font-size: calc(12px * var(--font-scale)); font-weight: 600; letter-spacing: 0.06em; }
  .webui-badge.ok   { background: var(--accent-1); color: var(--accent-13); }
  .webui-badge.warn { background: var(--warn-3); color: var(--warn-12); }
  .status-strip .strip-primary   { font-weight: 500; }
  .status-strip .strip-secondary { margin-left: auto; opacity: 0.72; font-size: calc(12px * var(--font-scale)); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  .site-cards { display: grid; grid-template-columns: repeat(1, 1fr); gap: 10px; }
  @media (min-width: 640px)  { .site-cards { grid-template-columns: repeat(2, 1fr); } }
  @media (min-width: 960px)  { .site-cards { grid-template-columns: repeat(3, 1fr); } }
  @media (min-width: 1400px) { .site-cards { grid-template-columns: repeat(4, 1fr); } }
  .site-card { background: var(--surface-29); border-radius: var(--radius-lg); padding: 10px 14px; display: flex; flex-direction: column; gap: 6px; min-height: 110px; }
  .site-card.card-inactive { background: var(--surface-12); border: 1px dashed var(--border-10); opacity: 0.85; }
  .site-card.card-inactive .name { color: var(--text-15); }
  .site-card.card-inactive .status { color: var(--text-12); font-style: italic; }
  /* Compact card variant for watch-only collectors. Lower visual weight
     (smaller min-height, muted bg) so they sit alongside the main grid
     without competing for attention. */
  .site-card.watcher { background: var(--surface-10); border: 1px solid var(--border-7); min-height: 78px; gap: 4px; }
  .site-card.watcher .name { font-weight: 600; font-size: calc(14px * var(--font-scale)); }
  .site-card.watcher .status { font-size: calc(11px * var(--font-scale)); color: var(--text-7); flex: 0; }
  .site-card.watcher .card-actions { margin-top: auto; }
  /* Lenovo Gaming watcher card surfaces tracked drops inline. Compact rows
     with status pill, title, countdown, "Got it" + open-link buttons. */
  .lenovo-drops { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; }
  .lenovo-drop { display: flex; align-items: center; gap: 6px; padding: 4px 6px; background: var(--surface-13); border-radius: var(--radius-sm); font-size: calc(11px * var(--font-scale)); }
  .lenovo-drop .lenovo-pill { font-size: calc(10px * var(--font-scale)); font-weight: 600; padding: 1px 6px; border-radius: 999px; white-space: nowrap; }
  .lenovo-drop .lenovo-pill.live  { background: var(--accent-10); color: var(--accent-18); }
  .lenovo-drop .lenovo-pill.soon  { background: var(--surface-38); color: var(--text-17); }
  .lenovo-drop .lenovo-pill.restock { background: var(--warn-9); color: var(--warn-18); }
  .lenovo-drop .lenovo-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-22); text-decoration: none; cursor: pointer; }
  .lenovo-drop .lenovo-title:hover { color: var(--accent-13); }
  .lenovo-drop .lenovo-time { color: var(--text-12); font-size: calc(10px * var(--font-scale)); white-space: nowrap; }
  .lenovo-drop .lenovo-collected { font-size: calc(10px * var(--font-scale)); padding: 2px 8px; background: transparent; border: 1px solid var(--border-10); color: var(--text-15); border-radius: var(--radius-sm); cursor: pointer; }
  .lenovo-drop .lenovo-collected:hover:not(:disabled) { border-color: var(--accent-13); color: var(--accent-13); }
  .lenovo-drop .lenovo-collected:disabled { opacity: 0.4; cursor: not-allowed; }
  .lenovo-drop .lenovo-go { color: var(--text-7); text-decoration: none; padding: 0 4px; font-size: calc(12px * var(--font-scale)); }
  .lenovo-drop .lenovo-go:hover { color: var(--accent-13); }
  .watcher-section { margin-top: 16px; }
  .watcher-section-title { font-size: calc(11px * var(--font-scale)); color: var(--text-7); letter-spacing: 0.06em; text-transform: uppercase; font-weight: 600; margin-bottom: 8px; }
  .watcher-cards { display: grid; grid-template-columns: repeat(1, 1fr); gap: 10px; }
  @media (min-width: 640px)  { .watcher-cards { grid-template-columns: repeat(2, 1fr); } }
  @media (min-width: 960px)  { .watcher-cards { grid-template-columns: repeat(3, 1fr); } }
  @media (min-width: 1400px) { .watcher-cards { grid-template-columns: repeat(4, 1fr); } }

  .available-drawer { margin-top: 12px; background: var(--surface-12); border: 1px solid var(--border-8); border-radius: var(--radius-lg); }
  .available-drawer .drawer-head { width: 100%; text-align: left; padding: 10px 14px; background: transparent; border: none; color: var(--text-15); font-size: calc(13px * var(--font-scale)); cursor: pointer; font-family: inherit; display: flex; align-items: center; gap: 8px; }
  .available-drawer .drawer-head:hover { color: var(--text-25); }
  .available-drawer .drawer-head .caret { display: inline-block; width: 12px; }
  .available-drawer .drawer-body { padding: 0 14px 12px; display: grid; grid-template-columns: repeat(1, 1fr); gap: 10px; }
  /* The .drawer-body rule above sets display:grid, which beats the UA default
     [hidden]{display:none} on specificity — without this override, toggling
     the caret flipped the hidden attribute but the cards stayed visible. */
  .available-drawer .drawer-body[hidden] { display: none; }
  @media (min-width: 640px)  { .available-drawer .drawer-body { grid-template-columns: repeat(2, 1fr); } }
  @media (min-width: 960px)  { .available-drawer .drawer-body { grid-template-columns: repeat(3, 1fr); } }
  @media (min-width: 1400px) { .available-drawer .drawer-body { grid-template-columns: repeat(4, 1fr); } }
  .site-card-header { display: flex; align-items: center; gap: 8px; }
  .site-card .name { font-weight: 600; font-size: calc(14px * var(--font-scale)); }
  .site-card-version { margin-left: auto; font-size: calc(10px * var(--font-scale)); color: var(--text-7); font-weight: 400; letter-spacing: 0.04em; line-height: 1; }
  .site-card .status { font-size: calc(12px * var(--font-scale)); color: var(--text-8); flex: 1; }
  .site-card .status.logged-in { color: var(--ok-text); }
  .site-card .status.not-logged-in { color: var(--danger-12); }
  .site-card .status.checking { color: var(--warn-12); }
  .dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
  .dot.unknown { background: var(--surface-41); }
  .dot.logged-in { background: var(--accent-13); }
  .dot.not-logged-in { background: var(--danger-12); }
  .dot.checking { background: var(--warn-12); animation: pulse 1s infinite; }
  .dot.error { background: var(--danger-13); }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.4; } }
  .card-actions { display: flex; gap: 6px; margin-left: auto; }
  .site-card .card-actions { margin-left: 0; margin-top: auto; }
  .site-card .card-actions > .btn { flex: 1; padding: 7px 10px; }
  .btn { border: none; border-radius: var(--radius-md); padding: 6px 14px; font-size: calc(13px * var(--font-scale)); cursor: pointer; font-weight: 500; transition: background 0.2s, transform 0.1s; }
  .btn:active { transform: scale(0.97); }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn-login { background: var(--danger-12); color: var(--on-danger); }
  .btn-login:hover:not(:disabled) { background: var(--danger-11); }
  .btn-check { background: var(--surface-39); color: var(--text-20); }
  .btn-check:hover:not(:disabled) { background: var(--surface-42); }
  .btn-check-all { background: var(--surface-39); color: var(--text-20); }
  .btn-check-all:hover:not(:disabled) { background: var(--surface-42); }
  .btn-show-browser { background: var(--surface-39); color: var(--text-20); }
  .btn-show-browser:hover:not(:disabled) { background: var(--surface-42); }
  .btn-show-browser.active { background: var(--accent-5); color: var(--accent-13); }
  .btn-popout-browser { background: var(--surface-39); color: var(--text-20); }
  .btn-popout-browser:hover:not(:disabled) { background: var(--surface-42); }
  .btn-run-single { background: var(--accent-5); color: var(--accent-13); }
  .btn-run-single:hover:not(:disabled) { background: var(--accent-9); color: var(--accent-14); }
  .btn-run { background: var(--accent-13); color: var(--on-1); font-weight: 600; }
  .btn-run:hover:not(:disabled) { background: var(--accent-12); }
  .btn-stop { background: var(--danger-12); color: var(--on-danger); }
  .btn-stop:hover:not(:disabled) { background: var(--danger-11); }
  .btn-verify { background: var(--accent-13); color: var(--on-1); font-weight: 600; }
  .btn-verify:hover:not(:disabled) { background: var(--accent-12); }
  .btn-cancel { background: var(--surface-41); color: var(--text-20); }
  .btn-cancel:hover:not(:disabled) { background: var(--surface-43); }

  .active-session { background: var(--accent-2); border: 1px solid var(--accent-13); border-radius: var(--radius-lg); padding: 10px 16px; display: flex; align-items: center; gap: 12px; margin-top: 10px; }
  .active-session .label { color: var(--accent-13); font-weight: 600; font-size: calc(14px * var(--font-scale)); }
  .active-session .site-name { color: var(--text-28); font-size: calc(14px * var(--font-scale)); }

  .main-area { flex: 1; position: relative; display: flex; flex-direction: column; }
  .vnc-container { flex: 1; position: relative; }
  .vnc-container iframe { width: 100%; height: 100%; border: none; }
  .vnc-placeholder { display: flex; align-items: center; justify-content: center; height: 100%; color: var(--text-8); font-size: calc(15px * var(--font-scale)); text-align: center; padding: 40px; line-height: 1.8; }
  .vnc-placeholder b { color: var(--danger-12); }
  .vnc-placeholder .highlight { color: var(--accent-13); }

  .run-log { flex: 1; background: var(--surface-2); font-family: var(--font-mono); font-size: calc(13px * var(--font-scale)); padding: 12px 16px; overflow-y: auto; white-space: pre-wrap; word-break: break-word; }
  .run-log .line { padding: 1px 0; }
  .run-log .line.stderr { color: var(--danger-12); }
  .run-log .line.stdout { color: var(--text-18); }
  .run-log .line.system { color: var(--warn-12); font-weight: 600; }
  .run-log .time { color: var(--text-1); margin-right: 8px; }

  /* Unsaved-changes confirmation modal — gates navigation away from
     Settings while settingsDirty is non-empty. Three actions: stay,
     save and continue, discard and continue. Backdrop click and
     Escape both behave as "stay". */
  .unsaved-modal { position: fixed; inset: 0; background: var(--overlay-a65); z-index: 200; display: flex; align-items: center; justify-content: center; }
  .unsaved-modal-card { background: var(--surface-16); border: 1px solid var(--border-10); border-radius: var(--radius-lg); padding: 22px 24px; max-width: 460px; width: 90%; box-shadow: 0 8px 32px var(--overlay-a50); }
  .unsaved-modal-title { font-size: calc(16px * var(--font-scale)); font-weight: 600; color: var(--text-28); margin-bottom: 10px; }
  .unsaved-modal-body { font-size: calc(14px * var(--font-scale)); color: var(--text-19); line-height: 1.5; margin-bottom: 18px; }
  .unsaved-modal-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
  .unsaved-modal-actions .btn { font-size: calc(13px * var(--font-scale)); padding: 8px 14px; }
  /* GitHub username prompt — shown at first Share-to-GitHub click when
     github.username is not yet set. Save-and-continue records it; Skip
     leaves it empty (feature stays silently off). */
  .ghuser-modal { position: fixed; inset: 0; background: var(--overlay-a65); z-index: 200; display: flex; align-items: center; justify-content: center; }
  .ghuser-modal-card { background: var(--surface-16); border: 1px solid var(--border-10); border-radius: var(--radius-lg); padding: 22px 24px; max-width: 500px; width: 92%; box-shadow: 0 8px 32px var(--overlay-a50); }
  .ghuser-modal-title { font-size: calc(16px * var(--font-scale)); font-weight: 600; color: var(--text-28); margin-bottom: 10px; }
  .ghuser-modal-body { font-size: calc(13.5px * var(--font-scale)); color: var(--text-19); line-height: 1.55; margin-bottom: 16px; }
  .ghuser-modal-body p { margin: 0 0 10px; }
  .ghuser-modal-body code { background: var(--surface-7); padding: 1px 5px; border-radius: var(--radius-xs); font-size: calc(12.5px * var(--font-scale)); color: var(--text-26); }
  .ghuser-modal-help { color: var(--text-12); font-size: calc(12.5px * var(--font-scale)); }
  .ghuser-modal-body input[type="text"] { width: 100%; padding: 8px 10px; background: var(--surface-4); border: 1px solid var(--border-8); border-radius: var(--radius-sm); color: var(--text-25); font-size: calc(14px * var(--font-scale)); font-family: inherit; box-sizing: border-box; }
  .ghuser-modal-body input[type="text"]:focus { outline: none; border-color: var(--accent-13); }
  .ghuser-modal-msg { font-size: calc(12.5px * var(--font-scale)); color: var(--warn-12); margin-top: 6px; min-height: 18px; }
  .ghuser-modal-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
  .ghuser-modal-actions .btn { font-size: calc(13px * var(--font-scale)); padding: 8px 14px; }
  /* Alerts-tab preview text for the GitHub-replies row — small dim
     italics under the meta line. */
  .alert-row .ar-preview { font-size: calc(12px * var(--font-scale)); color: var(--text-12); margin-top: 6px; font-style: italic; line-height: 1.5; }
  .alert-row .ar-state { display: inline-block; font-size: calc(10px * var(--font-scale)); text-transform: uppercase; letter-spacing: 0.05em; padding: 2px 6px; border-radius: var(--radius-xs); margin-left: 6px; vertical-align: middle; font-weight: 600; }
  .alert-row .ar-state-open { background: var(--accent-3); color: var(--accent-13); }
  .alert-row .ar-state-closed { background: var(--danger-4); color: var(--danger-12); }
  .alert-row .ar-meta-author { color: var(--text-12); }
  /* Run-Now picker — appears when user clicks Run Now. Lists all active
     services grouped by category with checkbox per service. Defaults
     match CLAIM_CMD_MANUAL (everything checked except microsoft +
     microsoft-mobile, which add ~30-45 min to a run). */
  .run-picker-modal { position: fixed; inset: 0; background: var(--overlay-a65); z-index: 200; display: flex; align-items: center; justify-content: center; }
  .run-picker-card { background: var(--surface-16); border: 1px solid var(--border-10); border-radius: var(--radius-lg); padding: 22px 24px; max-width: 520px; width: 92%; max-height: 80vh; overflow-y: auto; box-shadow: 0 8px 32px var(--overlay-a50); display: flex; flex-direction: column; }
  .run-picker-title { font-size: calc(16px * var(--font-scale)); font-weight: 600; color: var(--text-28); margin-bottom: 8px; }
  .run-picker-sub { font-size: calc(12.5px * var(--font-scale)); color: var(--text-12); margin-bottom: 14px; line-height: 1.5; }
  .run-picker-body { flex: 1; min-height: 0; overflow-y: auto; margin-bottom: 14px; }
  .rp-group { margin-bottom: 12px; }
  .rp-group-title { font-size: calc(10.5px * var(--font-scale)); text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-12); font-weight: 600; margin-bottom: 6px; padding-bottom: 4px; border-bottom: 1px solid var(--border-6); }
  .rp-row { display: flex; align-items: center; gap: 8px; padding: 6px 4px; font-size: calc(13px * var(--font-scale)); color: var(--text-26); cursor: pointer; border-radius: var(--radius-sm); }
  .rp-row:hover { background: var(--surface-28); }
  .rp-row input[type="checkbox"] { margin: 0; }
  .rp-row .rp-hint { font-size: calc(11.5px * var(--font-scale)); color: var(--text-12); margin-left: auto; }
  .rp-shortcuts { display: flex; gap: 6px; padding-top: 4px; border-top: 1px solid var(--border-6); padding-top: 10px; }
  .rp-shortcuts button { background: var(--surface-19); color: var(--text-19); border: 1px solid var(--border-9); border-radius: var(--radius-sm); padding: 4px 10px; font-size: calc(12px * var(--font-scale)); cursor: pointer; font-family: inherit; }
  .rp-shortcuts button:hover { background: var(--surface-33); }
  .run-picker-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
  .run-picker-actions .btn { font-size: calc(13px * var(--font-scale)); padding: 8px 14px; }
  /* Keep "cookie" out of the ids and classes here: ad blocker cookie-notice
     lists hide elements such as #cookieModal on every site (#219). */
  /* Cookie-import modal — paste-or-upload entry, file input above the
     textarea, with a status line that flips between info / error /
     success below. Reuses the unsaved-modal overlay styling for
     consistency, just larger card to fit the textarea. */
  .import-modal { position: fixed; inset: 0; background: var(--overlay-a65); z-index: 200; display: flex; align-items: center; justify-content: center; }
  .import-modal-card { background: var(--surface-16); border: 1px solid var(--border-10); border-radius: var(--radius-lg); padding: 22px 24px; max-width: 580px; width: 92%; box-shadow: 0 8px 32px var(--overlay-a50); }
  .import-modal-title { font-size: calc(16px * var(--font-scale)); font-weight: 600; color: var(--text-28); margin-bottom: 10px; }
  .import-modal-body { font-size: calc(14px * var(--font-scale)); color: var(--text-19); line-height: 1.5; margin-bottom: 18px; }
  .import-modal-help { font-size: calc(12.5px * var(--font-scale)); color: var(--text-12); margin: 0 0 12px 0; }
  .import-modal-body textarea { width: 100%; box-sizing: border-box; background: var(--surface-4); color: var(--text-25); border: 1px solid var(--border-8); border-radius: var(--radius-sm); padding: 8px 10px; font-family: var(--font-mono); font-size: calc(12px * var(--font-scale)); resize: vertical; margin-top: 8px; }
  .import-modal-body textarea:focus { outline: none; border-color: var(--accent-13); }
  .import-modal-body input[type="file"] { color: var(--text-19); font-size: calc(13px * var(--font-scale)); }
  .import-modal-msg { font-size: calc(12px * var(--font-scale)); margin-top: 10px; min-height: 16px; }
  .import-modal-msg.info  { color: var(--text-12); }
  .import-modal-msg.error { color: var(--danger-12); }
  .import-modal-msg.success { color: var(--ok-text); }
  .import-modal-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
  .import-modal-actions .btn { font-size: calc(13px * var(--font-scale)); padding: 8px 14px; }
  /* Change-accounts confirm — small, two-button modal. */
  .relogin-modal { position: fixed; inset: 0; background: var(--overlay-a65); z-index: 200; display: flex; align-items: center; justify-content: center; }
  .relogin-modal-card { background: var(--surface-16); border: 1px solid var(--border-10); border-radius: var(--radius-lg); padding: 22px 24px; max-width: 460px; width: 90%; box-shadow: 0 8px 32px var(--overlay-a50); }
  .relogin-modal-title { font-size: calc(16px * var(--font-scale)); font-weight: 600; color: var(--text-28); margin-bottom: 10px; }
  .relogin-modal-body { font-size: calc(14px * var(--font-scale)); color: var(--text-19); line-height: 1.5; margin-bottom: 18px; }
  .relogin-modal-actions { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; }
  .relogin-modal-actions .btn { font-size: calc(13px * var(--font-scale)); padding: 8px 14px; }
  /* Bare-icon affordance in the card header (top-right) for force
     re-login. Same subdued color as the version stamp; lights up on
     hover. Not styled like a button — it's metadata-adjacent. */
  .site-card-relogin { background: none; border: none; color: var(--text-7); font-size: calc(14px * var(--font-scale)); cursor: pointer; padding: 0 2px; line-height: 1; margin-left: 4px; }
  .site-card-relogin:hover:not(:disabled) { color: var(--accent-13); }
  .site-card-relogin:disabled { opacity: 0.3; cursor: not-allowed; }
  .site-card-extlink { color: var(--text-7); font-size: calc(14px * var(--font-scale)); padding: 0 2px; line-height: 1; margin-left: 4px; text-decoration: none; cursor: pointer; }
  .site-card-extlink:hover { color: var(--accent-13); }
  /* Cookie-import button in the card-actions row. Styled like the other
     action buttons but in a slightly muted blue so it sits between
     Login (red) and Check (gray) in visual weight. */
  .btn-import { background: var(--surface-36); color: var(--text-19); }
  .btn-import:hover:not(:disabled) { background: var(--surface-40); color: var(--text-28); }
  .toast { position: fixed; bottom: 20px; right: 20px; background: var(--surface-16); border: 1px solid var(--border-5); border-radius: var(--radius-lg); padding: 12px 20px; font-size: calc(14px * var(--font-scale)); z-index: 100; animation: slideIn 0.3s ease; max-width: 400px; }
  .toast.success { border-color: var(--accent-13); }
  .toast.error { border-color: var(--danger-12); }
  .toast.info { border-color: var(--warn-12); }
  @keyframes slideIn { from { transform: translateX(100px); opacity: 0; } to { transform: translateX(0); opacity: 1; } }

  /* Tablet (iPad): header-top wraps, step chips stay on their own row */
  @media (max-width: 900px) {
    .header-top { flex-wrap: wrap; row-gap: 8px; }
    .header-actions { margin-left: auto; }
  }

  /* Landscape tablet / large phone */
  @media (max-width: 700px) {
    .header h1 { font-size: calc(16px * var(--font-scale)); }
    .btn { padding: 6px 10px; font-size: calc(12px * var(--font-scale)); }
  }

  /* Phone portrait */
  @media (max-width: 480px) {
    .header { padding: 10px 14px; }
    .active-session { flex-wrap: wrap; }
    .active-session .card-actions { width: 100%; justify-content: flex-end; }
  }
</style>
<link rel="stylesheet" id="themeCss" href="${BASE_PATH}/theme.css">
<script>
  // ?theme=default skips the custom theme: the escape hatch when a theme
  // makes the panel unreadable. No regex here (PANEL_HTML template escapes).
  try {
    if (new URLSearchParams(location.search).get('theme') === 'default') {
      var tl = document.getElementById('themeCss');
      if (tl) tl.remove();
      document.documentElement.dataset.themeBypass = '1';
    }
  } catch (e) {}
</script>
<script type="module" src="${BASE_PATH}/ui/appearance.js"></script>
</head>
<body data-tab="sessions">
<div class="header">
  <div class="header-top">
    <h1><img src="${BASE_PATH}/assets/icon-64.png" alt=""><span>Feldorn's Free Games Claimer</span></h1>
    <nav class="tab-nav">
      <button class="tab active" data-tab="sessions" onclick="switchTab('sessions')">Sessions</button>
      <button class="tab" data-tab="stats" onclick="switchTab('stats')">Stats</button>
      <button class="tab" data-tab="schedule" onclick="switchTab('schedule')">Schedule</button>
      <button class="tab" data-tab="discoveries" onclick="switchTab('discoveries')" title="Everything fgc has visibility on — direct storefront watchers (IndieGala/PSN/Xbox/Fanatical/Humble/Lenovo/Ubisoft) plus community aggregators (gamerpower.com + r/FreeGameFindings), cross-source deduped">Discoveries</button>
      <button class="tab" data-tab="logs" onclick="switchTab('logs')">Logs</button>
      <button class="tab" data-tab="diagnostics" onclick="switchTab('diagnostics')" title="Outstanding items that need your attention — pending code redemptions, stale sessions, unshared errors, new items to review in Discoveries.">Alerts</button>
      <button class="tab" data-tab="settings" onclick="switchTab('settings')">Settings</button>
      <button class="tab" data-tab="environment" onclick="switchTab('environment')">Environment</button>
    </nav>
    <div class="header-actions">
      <a class="update-pill" id="updatePill" style="display:none" target="_blank" rel="noopener" onclick="return openSiteUrl(this)" title="Click to see the release notes">Update available</a>
      <button class="btn btn-check-all sessions-only" onclick="checkAll()" id="btnCheckAll">Check All Sessions</button>
      <button class="btn btn-show-browser sessions-only" onclick="toggleBrowserView()" id="btnShowBrowser" title="Open the live browser view via noVNC — useful for diagnosing card-click failures or peeking at what a script is doing.">Show browser</button>
      <button class="btn btn-popout-browser sessions-only" onclick="popoutBrowser()" id="btnPopoutBrowser" title="Open the noVNC view in a new tab for full-screen viewing.">Pop out ↗</button>
      <button class="btn btn-run" onclick="runAll()" id="btnRunAll">Run Now</button>
    </div>
  </div>
  <div class="captcha-banner" id="captchaBanner" style="display:none" onclick="focusCaptcha()" title="Open the browser to solve the pending captcha"></div>
  <div class="headless-banner" id="headlessBanner" style="display:none"></div>
  <div class="diag-banner" id="diagBanner" style="display:none"></div>
  <div class="steps sessions-only" id="steps"></div>
  <div class="status-strip sessions-only" id="statusStrip" onclick="toggleSessionsCollapsed()" title="Click to collapse session details"></div>
  <div class="site-cards sessions-only" id="siteCards"></div>
  <div class="watcher-section sessions-only" id="watcherCards" style="display:none"></div>
  <div class="available-drawer sessions-only" id="availableDrawer" style="display:none"></div>
  <div class="sessions-only" id="batchRedeemInfo" style="display:none; margin-top: 10px;"></div>
  <div class="sessions-only" id="steamRedeemInfo" style="display:none; margin-top: 10px;"></div>
  <div class="sessions-only" id="activeSession" style="display:none"></div>
  <div class="compact-sessions sessions-only" id="compactSessions" onclick="toggleSessionsCollapsed()" title="Click to expand session details"></div>
  <button class="header-collapse sessions-only" id="btnHeaderCollapse" onclick="toggleSessionsCollapsed()" title="Collapse session details" aria-label="Collapse session details">▴</button>
</div>
<div class="main-area" id="mainArea">
  <div class="tab-panel" data-panel="sessions">
    <div class="vnc-container" id="vncContainer">
      <div class="vnc-placeholder" id="vncPlaceholder">
        <div style="max-width:520px;font-size:calc(14px * var(--font-scale));line-height:1.7;color:var(--text-15)">Loading…</div>
      </div>
    </div>
  </div>
  <div class="tab-panel" data-panel="stats">
    <div class="stats-kpis" id="statsKpis"></div>
    <div class="stats-section">
      <div class="stats-section-title">Per service</div>
      <table class="stats-table" id="statsTable"></table>
    </div>
    <div class="stats-section">
      <div class="stats-section-title" id="chartSectionTitle">Claims over the last 30 days</div>
      <div class="stats-chart-wrap" id="chartArea"></div>
    </div>
    <div class="stats-section">
      <div class="stats-section-title" id="statsActivityTitle">Recent claims</div>
      <div class="stats-activity" id="statsActivity"></div>
    </div>
  </div>
  <div class="tab-panel" data-panel="schedule">
    <div id="schedView"></div>
  </div>
  <div class="tab-panel" data-panel="logs">
    <div class="logs-header">
      <span>Run output from claim scripts</span>
      <div class="rhp" id="runHistoryPicker">
        <button class="rhp-trigger" id="rhpTrigger" type="button" onclick="toggleRunHistoryPicker(event)" title="Switch between live output and past runs">Live (current run)</button>
        <div class="rhp-popup" id="rhpPopup" style="display:none"></div>
      </div>
      <span class="logs-count" id="logsCount"></span>
    </div>
    <div class="logs-body" id="logsBody">
      <div class="logs-empty">No run activity yet. The log will populate during a manual Run Now or scheduled run.</div>
    </div>
  </div>
  <div class="tab-panel" data-panel="settings">
    <div class="settings-layout">
      <nav class="settings-rail" id="settingsRail">
        <button class="rail-btn active" data-section="scheduler"     onclick="selectSettingsSection('scheduler')">Scheduler</button>
        <button class="rail-btn"        data-section="notifications" onclick="selectSettingsSection('notifications')">Notifications</button>
        <button class="rail-btn"        data-section="services"      onclick="selectSettingsSection('services')">Services</button>
        <button class="rail-btn"        data-section="webui"         onclick="selectSettingsSection('webui')">Web UI Auth</button>
        <button class="rail-btn"        data-section="appearance"    onclick="selectSettingsSection('appearance')">Appearance</button>
        <button class="rail-btn"        data-section="advanced"      onclick="selectSettingsSection('advanced')">Advanced</button>
        <div class="settings-rail-version" title="App version (from package.json)">v${APP_VERSION}</div>
      </nav>
      <div class="settings-pane" id="settingsView">Loading…</div>
    </div>
    <div class="settings-footer" id="settingsFooter" style="display:none">
      <span class="dirty-count" id="dirtyCount">0 unsaved changes</span>
      <button class="btn btn-cancel" onclick="discardSettings()" id="btnDiscardSettings">Discard</button>
      <button class="btn btn-run" onclick="saveSettings()" id="btnSaveSettings">Save</button>
    </div>
  </div>
  <div class="tab-panel" data-panel="discoveries">
    <div class="disc-head">
      <div>
        <h3>Discoveries</h3>
        <div class="disc-sub">Everything fgc has visibility on — direct storefront watchers (IndieGala, PSN, Xbox, Fanatical, Humble, Lenovo, Ubisoft) alongside community aggregators (<a href="https://www.gamerpower.com/" onclick="return openSiteUrl(this)" target="_blank" rel="noopener">gamerpower.com</a>, <a href="https://www.reddit.com/r/FreeGameFindings/" onclick="return openSiteUrl(this)" target="_blank" rel="noopener">r/FreeGameFindings</a>), cross-source deduped so each game appears once with primary-source URL + "+" pills showing where else it was found. <b>AUTO</b>/<b>SKIP</b>/<b>NOTIFY</b>/<b>MANUAL</b>/<b>CLAIMED</b>/<b>EXPIRED</b> badges tell you what the next run will do. Hover a row's 🚫 or ✓ to dismiss or mark as manually-claimed; ↺ undoes.</div>
      </div>
      <button class="disc-refresh-btn" id="btnDiscRefresh" onclick="renderDiscoveriesTab(true)">Refresh</button>
    </div>
    <div class="disc-meta" id="discMeta"></div>
    <div class="disc-filters">
      <input type="text" class="disc-search" id="discSearch" placeholder="Search title..." oninput="onDiscFilterChange()">
      <label class="disc-filter-label">Min price
        <select id="discMinPrice" onchange="onDiscFilterChange()">
          <option value="0">$0 (show all)</option>
          <option value="5">$5</option>
          <option value="10">$10</option>
          <option value="15">$15</option>
          <option value="20">$20</option>
          <option value="25">$25</option>
        </select>
      </label>
      <label class="disc-filter-label"><input type="checkbox" id="discHideClaimed" checked onchange="onDiscFilterChange()"> Hide claimed</label>
      <label class="disc-filter-label" title="Hides both items you dismissed (🚫) and items the SKIP forecast says your settings will filter at run time."><input type="checkbox" id="discHideIgnored" checked onchange="onDiscFilterChange()"> Hide ignored / skipped</label>
      <label class="disc-filter-label" title="Hides in-game cosmetics and DLC (outfits, skins, packs, currency, GPU/points rewards) — these aren't standalone free games. Matches the title against a keyword list."><input type="checkbox" id="discHideRewards" checked onchange="onDiscFilterChange()"> Hide rewards / DLC</label>
      <label class="disc-filter-label" title="Hides items whose end date is in the past. Aggregators sometimes take a day or two to remove ended promos — this checkbox drops them from view without ignoring them permanently."><input type="checkbox" id="discHideExpired" checked onchange="onDiscFilterChange()"> Hide expired</label>
      <span class="disc-filter-spacer"></span>
      <span class="disc-filter-hint" id="discHiddenHint"></span>
    </div>
    <div class="disc-subtabs" id="discSubtabs"></div>
    <div id="discBody">Loading…</div>
  </div>
  <div class="tab-panel" data-panel="environment">
    <div class="env-view-head">
      <div>
        <h3 class="env-view-title">Environment</h3>
        <div class="env-view-sub">Read-only view of env-only variables (panel infrastructure, credentials, debug flags) the app reads. Variables that are also editable at runtime — <code>LOOP</code>, <code>START_TIME</code>, <code>NOTIFY</code>, <code>RUN_ON_STARTUP</code>, the per-service flags, etc. — live on the <b>Settings</b> tab with their env-var name shown beside the field. <b>Reveal credentials</b> shows each secret as <code>••••••XXXX</code> — last 4 chars only — so don't tap it on a shared screen.</div>
      </div>
      <button class="btn btn-check-all" id="btnRevealCreds" onclick="toggleRevealEnv()">Reveal credentials</button>
    </div>
    <div class="env-view-body" id="envView">Loading…</div>
  </div>
  <div class="tab-panel" data-panel="diagnostics">
    <div class="alerts-head">
      <h3>Alerts</h3>
      <div class="alerts-sub">Outstanding items that need your attention. Everything on this tab either surfaces a specific action (redeem a code, log back in, share an error) or points you at where to take one (unread items in Discoveries). Empty sections hide themselves.</div>
    </div>
    <div id="alertsRedeems"></div>
    <div id="alertsSessions"></div>
    <div id="alertsDiscoveries"></div>
    <div id="alertsGithub"></div>
    <div class="alerts-section" id="alertsNotifications">
      <div class="alerts-section-head">
        <h4 style="margin-top:24px">Notifications sent</h4>
        <span class="as-count" id="notifCount">0</span>
        <span class="as-hint">Audit trail of pushes fired by fgc — most recent first. Filter to zero in on a specific service or a failure. Keeps the last 500 entries; older prune automatically.</span>
      </div>
      <div class="notif-toolbar" style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0;align-items:center">
        <label style="display:flex;gap:4px;align-items:center;font-size:0.9em">Service
          <select id="notifFilterService" onchange="renderNotificationsSection()" style="padding:2px 6px">
            <option value="">all</option>
          </select>
        </label>
        <label style="display:flex;gap:4px;align-items:center;font-size:0.9em">Kind
          <select id="notifFilterKind" onchange="renderNotificationsSection()" style="padding:2px 6px">
            <option value="">all</option>
            <option value="action">action</option>
            <option value="summary">summary</option>
            <option value="buffered">buffered (digest)</option>
          </select>
        </label>
        <label style="display:flex;gap:4px;align-items:center;font-size:0.9em">Status
          <select id="notifFilterStatus" onchange="renderNotificationsSection()" style="padding:2px 6px">
            <option value="">all</option>
            <option value="ok">ok</option>
            <option value="error">error</option>
            <option value="buffered">buffered</option>
          </select>
        </label>
        <input type="text" id="notifFilterQ" placeholder="text search body/title" onkeyup="renderNotificationsSection()" style="padding:2px 6px;flex:1;min-width:150px">
        <button type="button" class="btn small" onclick="refreshNotifications()">Refresh</button>
      </div>
      <div id="notifBody">Loading…</div>
    </div>
    <div class="diag-head">
      <div>
        <h3 style="margin-top:24px">Errors</h3>
        <div class="diag-sub">Errors detected during runs (ReferenceError, TypeError, apprise/Playwright failures, …). Each error is fingerprinted so duplicates are counted, not re-stored. Nothing leaves your host without an explicit <b>Share</b> click — Share opens a pre-filled GitHub issue you can review and edit before submitting.</div>
      </div>
      <span class="diag-status" id="diagStatus">…</span>
    </div>
    <div class="diag-toolbar">
      <button id="btnDiagToggle" class="dt-toggle" onclick="toggleDiagnosticsEnabled()">…</button>
      <button class="dt-clear" onclick="clearDiagnosticsHistory()" title="Permanently remove all logged errors. Useful after a release that fixed known issues.">Clear history</button>
    </div>
    <div id="diagBody">Loading…</div>
  </div>
</div>
<div class="project-links">
  <a href="https://github.com/feldorn/free-games-claimer" onclick="return openSiteUrl(this)" target="_blank" rel="noopener" title="Browse the source on GitHub">Repo</a>
  <span class="project-links-sep">·</span>
  <a href="https://github.com/feldorn/free-games-claimer/blob/main/CHANGELOG.md" onclick="return openSiteUrl(this)" target="_blank" rel="noopener" title="Release notes — see what shipped in each version">What's new</a>
  <span class="project-links-sep">·</span>
  <a href="https://github.com/feldorn/free-games-claimer/issues" onclick="return openSiteUrl(this)" target="_blank" rel="noopener" title="Report a bug or request a feature">Issues</a>
  <span class="project-links-sep">·</span>
  <a href="https://github.com/feldorn/free-games-claimer/discussions" onclick="return openSiteUrl(this)" target="_blank" rel="noopener" title="Ask a question or share an idea on Discussions — including new aggregator sources to add">Discussions</a>
</div>
<div class="run-picker-modal" id="runPickerModal" role="dialog" aria-modal="true" aria-labelledby="runPickerTitle" style="display:none" onclick="rpBackdropClick(event)">
  <div class="run-picker-card" onclick="event.stopPropagation()">
    <div class="run-picker-title" id="runPickerTitle">Run Now — pick services</div>
    <div class="run-picker-sub">Defaults match the current Run-Now behavior (everything except Microsoft Rewards, which adds ~30-45 min). Check anything you want included in this run, uncheck anything to skip.</div>
    <div class="run-picker-body" id="runPickerBody"></div>
    <div class="run-picker-actions">
      <button class="btn btn-cancel" onclick="cancelRunPicker()">Cancel</button>
      <button class="btn btn-run" id="btnRunPickerConfirm" onclick="confirmRunPicker()">Run selected</button>
    </div>
  </div>
</div>
<div class="unsaved-modal" id="unsavedModal" role="dialog" aria-modal="true" aria-labelledby="unsavedModalTitle" style="display:none">
  <div class="unsaved-modal-card">
    <div class="unsaved-modal-title" id="unsavedModalTitle">Unsaved changes</div>
    <div class="unsaved-modal-body">You have unsaved settings changes. What would you like to do?</div>
    <div class="unsaved-modal-actions">
      <button class="btn btn-cancel unsaved-stay">Stay on Settings</button>
      <button class="btn btn-stop unsaved-discard">Discard and continue</button>
      <button class="btn btn-run unsaved-save">Save and continue</button>
    </div>
  </div>
</div>
<div class="import-modal" id="importModal" role="dialog" aria-modal="true" aria-labelledby="importModalTitle" style="display:none">
  <div class="import-modal-card">
    <div class="import-modal-title" id="importModalTitle">Import cookies — <span id="importModalSite"></span></div>
    <div class="import-modal-body">
      <p class="import-modal-help">Paste a JSON cookie export below, or upload a file. Compatible with EditThisCookie and Cookie-Editor browser extensions. Cookies whose domain doesn't match this site are rejected.</p>
      <input type="file" id="importFileInput" accept=".json,application/json,.txt" />
      <textarea id="importPasteInput" placeholder="Or paste JSON here..." rows="8"></textarea>
      <div class="import-modal-msg" id="importModalMsg"></div>
    </div>
    <div class="import-modal-actions">
      <button class="btn btn-cancel import-cancel">Cancel</button>
      <button class="btn btn-run import-submit">Import</button>
    </div>
  </div>
</div>
<div class="relogin-modal" id="reloginModal" role="dialog" aria-modal="true" aria-labelledby="reloginModalTitle" style="display:none">
  <div class="relogin-modal-card">
    <div class="relogin-modal-title" id="reloginModalTitle">Change accounts?</div>
    <div class="relogin-modal-body">Open the Login flow for <span id="reloginModalSite"></span>? Use this when you want to switch accounts or force a fresh login despite the current session looking healthy.</div>
    <div class="relogin-modal-actions">
      <button class="btn btn-cancel relogin-cancel">No</button>
      <button class="btn btn-run relogin-confirm">Yes, log in</button>
    </div>
  </div>
</div>
<div class="ghuser-modal" id="ghUserModal" role="dialog" aria-modal="true" aria-labelledby="ghUserModalTitle" style="display:none">
  <div class="ghuser-modal-card">
    <div class="ghuser-modal-title" id="ghUserModalTitle">Get replies in-app? (one-time setup)</div>
    <div class="ghuser-modal-body">
      <p>Enter your GitHub username and this panel will poll your issues in <code>feldorn/free-games-claimer</code> once a day and surface new reply activity in the Alerts tab. No token required — polling is anonymous against a public repo.</p>
      <p class="ghuser-modal-help">Skip to submit anonymously. You can enable this later under Settings → Environment → <code>GH_USERNAME</code>.</p>
      <input type="text" id="ghUserInput" placeholder="your-github-username" maxlength="39" autocomplete="off" spellcheck="false" />
      <div class="ghuser-modal-msg" id="ghUserModalMsg"></div>
    </div>
    <div class="ghuser-modal-actions">
      <button class="btn btn-cancel" onclick="ghUserModalSkip()">Skip and submit</button>
      <button class="btn btn-run" onclick="ghUserModalSaveAndContinue()">Save and continue</button>
    </div>
  </div>
</div>
<script>
const NOVNC_PORT = ${NOVNC_PORT};
const NOVNC_URL = '${NOVNC_URL}';
const BASE_PATH = '${BASE_PATH}';
// v2.11.12: whether the panel is running with Web-UI auth active. Drives
// buildNovncUrl() to route through the same-origin /novnc/* proxy so the
// session cookie gates both HTTP and the WebSocket upgrade. Refreshed on
// every /api/state fetch (see refreshState) — buildNovncUrl is called
// from user-initiated buttons well after the first state fetch resolves.
let AUTH_ENABLED = false;
let state = { sites: [], activeBrowser: null, allLoggedIn: false, runStatus: 'idle' };
let busy = false;
let showingLog = false;
// User-toggled noVNC view via the "Show browser" header button. Independent
// of activeBrowser/showingLog so the user can peek at the live browser
// during a claim run (which normally swaps the iframe for the run log).
let userShowBrowser = false;
let logOffset = 0;
let logPollTimer = null;
let pendingGogCount = 0;
let pendingSteamCount = 0;

// Drawer expand state lives in JS rather than the DOM because render() rebuilds
// availableDrawer.innerHTML on every poll — pre-this fix, clicking the caret
// flipped the DOM but the next render reset it from a stale localStorage flag,
// so the drawer "did nothing" for the user.
let drawerExpanded = localStorage.getItem('drawerSeen') !== '1';

function toggleAvailableDrawer() {
  drawerExpanded = !drawerExpanded;
  localStorage.setItem('drawerSeen', '1');
  render();
}

// User-controlled collapse for the entire sessions strip below the status
// line — hides session cards, the available-services drawer, batch redeem
// info, and the active-session row, leaving just the status strip visible
// as a one-line summary so the VNC iframe / run log gets full vertical
// space below. Persisted across reloads.
let sessionsCollapsed = localStorage.getItem('sessionsCollapsed') === '1';

function toggleSessionsCollapsed() {
  sessionsCollapsed = !sessionsCollapsed;
  localStorage.setItem('sessionsCollapsed', sessionsCollapsed ? '1' : '0');
  render();
}

async function enableService(id) {
  localStorage.setItem('drawerSeen', '1');
  // Honour service → underlying-sites linking (Microsoft desktop + mobile
  // share a setting). The inverse lookup: if the clicked card is one of a
  // linked group, enable all siblings too.
  const sites = new Set([id]);
  for (const [primary, linked] of Object.entries(LINKED_ACTIVE)) {
    if (linked.includes(id)) linked.forEach(x => sites.add(x));
    if (primary === id)       linked.forEach(x => sites.add(x));
  }
  const patch = {};
  for (const s of sites) patch['services.' + s + '.active'] = true;
  try {
    await api('PUT', '/config', patch);
    showToast('Enabled — checking session…', 'success');
    await refreshState();
    // Kick off a session probe for each freshly-enabled card so the status
    // dot flips from gray to red/green without waiting for the next tick.
    for (const s of sites) {
      api('POST', '/check', { site: s }).then(refreshState).catch(() => {});
    }
  } catch (e) {
    showToast('Failed to enable: ' + (e && e.message || 'unknown'), 'error');
  }
}

// Modal helper — returns 'stay' | 'save' | 'discard' based on user
// click, backdrop click, or Escape key. Used by switchTab to gate
// navigation away from Settings while there are unsaved drafts.
function confirmUnsavedChanges() {
  return new Promise(resolve => {
    const modal = document.getElementById('unsavedModal');
    if (!modal) { resolve('stay'); return; }
    const stay = modal.querySelector('.unsaved-stay');
    const save = modal.querySelector('.unsaved-save');
    const discard = modal.querySelector('.unsaved-discard');
    const onKey = (e) => { if (e.key === 'Escape') onChoice('stay'); };
    const onChoice = (choice) => {
      modal.style.display = 'none';
      stay.onclick = save.onclick = discard.onclick = null;
      modal.onclick = null;
      document.removeEventListener('keydown', onKey);
      resolve(choice);
    };
    stay.onclick = () => onChoice('stay');
    save.onclick = () => onChoice('save');
    discard.onclick = () => onChoice('discard');
    modal.onclick = (e) => { if (e.target === modal) onChoice('stay'); };
    document.addEventListener('keydown', onKey);
    modal.style.display = 'flex';
    stay.focus();
  });
}

async function switchTab(tab) {
  // Guard against navigating away from Settings with unsaved drafts.
  // settingsDirty is a flat path → value map; non-empty means the
  // Save / Discard footer is showing, and the user has changes that
  // would be lost on a tab switch.
  const currentTab = document.body.dataset.tab;
  if (currentTab === 'settings' && tab !== 'settings' && Object.keys(settingsDirty).length > 0) {
    const choice = await confirmUnsavedChanges();
    if (choice === 'stay') return;
    if (choice === 'save') {
      await saveSettings();
      // saveSettings clears settingsDirty on success and leaves it
      // populated on validation/network failure. If anything is still
      // dirty, the save didn't fully apply — keep the user on Settings
      // rather than losing their changes silently.
      if (Object.keys(settingsDirty).length > 0) return;
    }
    if (choice === 'discard') discardSettings();
  }
  document.body.dataset.tab = tab;
  document.querySelectorAll('.tab-nav .tab').forEach(t => {
    t.classList.toggle('active', t.dataset.tab === tab);
  });
  // Persist active tab so it survives the iframe-bust → external page
  // → browser back cycle. Originally tried URL hash, but when the panel
  // runs inside an iframe (dashboard like Homepage / Organizr), the
  // hash sits on the *iframe's* URL and the iframe-bust navigates the
  // *top* window — browser back returns to the dashboard URL with no
  // hash to read. localStorage is per-origin and survives the
  // navigation cycle in both iframed and top-level setups. The panel's
  // own origin always sees its own localStorage on next load.
  try { localStorage.setItem('fgc:lastTab', tab); } catch {}
  if (tab === 'logs') startLogsTabPoll();
  else stopLogsTabPoll();
  if (tab === 'schedule') renderScheduleTab();
  if (tab === 'stats') renderStatsTab();
  if (tab === 'settings') renderSettingsTab();
  if (tab === 'environment') renderEnvironmentTab();
  if (tab === 'discoveries') renderDiscoveriesTab();
  if (tab === 'diagnostics') renderDiagnosticsTab();
}

// Restore the active tab from localStorage on initial load. Valid-tab
// whitelist guards against stale or junk values written by an older
// build. Falls through to body's default data-tab="sessions" when no
// stored value or unrecognized.
const VALID_TABS = ['sessions', 'stats', 'schedule', 'discoveries', 'logs', 'diagnostics', 'settings', 'environment'];
function _initTabFromStorage() {
  let tab;
  try { tab = localStorage.getItem('fgc:lastTab'); } catch { return; }
  if (!tab || !VALID_TABS.includes(tab)) return;
  if (document.body.dataset.tab === tab) return; // already on it
  switchTab(tab);
}

// Native browser dialog for tab close / reload while drafts exist.
// Browser shows a generic localized message; can't customise the text.
window.addEventListener('beforeunload', e => {
  if (Object.keys(settingsDirty).length > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// --- Discoveries tab ---
// Live fetch of FGF + GamerPower listings via the panel's /api/discoveries
// endpoint. Items are grouped by storefront into sub-tabs (Epic / Steam /
// GOG / Itch.io / IndieGala / STOVE / Mobile / etc.); the source
// (GamerPower vs FGF) is a small pill on each row. Refresh button does a
// force-refetch; otherwise the tab caches the last response in JS
// memory so re-entering the tab is instant.
//
// Filter state (search / min-price / hide-claimed / hide-ignored) persists
// in localStorage so it survives panel reloads. Per-row actions
// (🚫 Ignore / ✓ Mark claimed / ↺ Undo) POST to /api/discoveries/mark
// and /unmark, then re-render with the cached data + the optimistic
// state update.
let discCache = null;
let discFetching = false;
let discActiveTab = 'all';
const DISC_TAB_ORDER = [
  'epic-games', 'epic-games-mobile', 'steam', 'gog',
  'itch-io', 'indiegala', 'stove', 'mobile', 'console', 'vr',
  'prime-gaming', 'ubisoft', 'other',
];
const DISC_TAB_LABELS = {
  'epic-games': 'Epic',
  'epic-games-mobile': 'Epic Mobile',
  'steam': 'Steam',
  'gog': 'GOG',
  'itch-io': 'Itch.io',
  'indiegala': 'IndieGala',
  'stove': 'STOVE',
  'mobile': 'Mobile',
  'console': 'Console',
  'vr': 'VR',
  'prime-gaming': 'Prime',
  'ubisoft': 'Ubisoft',
  'other': 'Other',
};

function discLoadFilters() {
  try {
    const s = JSON.parse(localStorage.getItem('discFilters') || '{}');
    const search = document.getElementById('discSearch');
    const minPrice = document.getElementById('discMinPrice');
    const hideClaimed = document.getElementById('discHideClaimed');
    const hideIgnored = document.getElementById('discHideIgnored');
    const hideRewards = document.getElementById('discHideRewards');
    const hideExpired = document.getElementById('discHideExpired');
    if (search && typeof s.search === 'string') search.value = s.search;
    if (minPrice && typeof s.minPrice === 'number') minPrice.value = String(s.minPrice);
    if (hideClaimed && typeof s.hideClaimed === 'boolean') hideClaimed.checked = s.hideClaimed;
    if (hideIgnored && typeof s.hideIgnored === 'boolean') hideIgnored.checked = s.hideIgnored;
    if (hideRewards && typeof s.hideRewards === 'boolean') hideRewards.checked = s.hideRewards;
    if (hideExpired && typeof s.hideExpired === 'boolean') hideExpired.checked = s.hideExpired;
    if (typeof s.activeTab === 'string') discActiveTab = s.activeTab;
  } catch {}
}
function discSaveFilters() {
  try {
    const s = {
      search: document.getElementById('discSearch')?.value || '',
      minPrice: Number(document.getElementById('discMinPrice')?.value || 0),
      hideClaimed: !!document.getElementById('discHideClaimed')?.checked,
      hideIgnored: !!document.getElementById('discHideIgnored')?.checked,
      hideRewards: !!document.getElementById('discHideRewards')?.checked,
      hideExpired: !!document.getElementById('discHideExpired')?.checked,
      activeTab: discActiveTab,
    };
    localStorage.setItem('discFilters', JSON.stringify(s));
  } catch {}
}
function onDiscFilterChange() {
  discSaveFilters();
  if (discCache) discApplyAndRender();
}
function discSwitchSubtab(tab) {
  discActiveTab = tab;
  discSaveFilters();
  discApplyAndRender();
}
async function renderDiscoveriesTab(forceRefresh) {
  const body = document.getElementById('discBody');
  const meta = document.getElementById('discMeta');
  const btn = document.getElementById('btnDiscRefresh');
  if (!body) return;
  // Restore filter state before first render so the toggles reflect the
  // user's saved prefs immediately rather than flipping after data arrives.
  discLoadFilters();
  if (discCache && !forceRefresh) {
    discApplyAndRender();
    return;
  }
  if (discFetching) return;
  discFetching = true;
  if (btn) btn.disabled = true;
  body.innerHTML = '<div class="disc-empty">Loading aggregator data…</div>';
  meta.textContent = '';
  try {
    // Refresh button passes force=1 to bypass the 5-min server cache;
    // normal tab-restore loads use the cache for snappy renders.
    const url = BASE_PATH + '/api/discoveries' + (forceRefresh ? '?force=1' : '');
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    discCache = await r.json();
    discApplyAndRender();
  } catch (e) {
    body.innerHTML = '<div class="disc-error">Failed to load: ' + escapeHtml(String(e.message || e)) + '</div>';
  } finally {
    discFetching = false;
    if (btn) btn.disabled = false;
  }
}

// Parse "$4.99" / "$0.00" / "N/A" to numeric (NaN for unknown).
// Regex built via RegExp constructor so the backslashes survive the
// outer PANEL_HTML template-literal evaluation. A literal regex would
// have its \d / \s / \. eaten by the template evaluation and become
// /d+/ in the browser, throwing a SyntaxError that kills every tab
// (caught 2026-05-15). Avoid backticks in comments inside PANEL_HTML
// for the same template-literal reason.
const DISC_WORTH_RE = new RegExp('\\\\$?\\\\s*(\\\\d+(?:\\\\.\\\\d+)?)');
function discParseWorth(w) {
  const m = DISC_WORTH_RE.exec(String(w || ''));
  return m ? parseFloat(m[1]) : NaN;
}

// In-game cosmetic / DLC / reward detector for the "Hide rewards / DLC"
// filter. r/FreeGameFindings posts a lot of non-game freebies — outfit
// skins, currency packs, GPU/points-gated rewards — that land in the
// "Other" bucket with no price and clutter the games view (e.g. two
// "007 First Light - … Outfit" rows). Word-boundary match (optional
// trailing s) so we hit "Outfit"/"Outfits"/"Skin"/"Skins" without
// false-matching substrings inside real game titles. Deliberately
// conservative: "bundle"/"pack" are common enough in legit free-game
// titles that we keep them out to avoid hiding real giveaways.
const DISC_REWARD_RE = new RegExp('\\\\b(outfit|skin|cosmetic|emote|avatar|wrap|charm|currency|coins?|gems?|credits?|booster|loot|in-game item|dlc)s?\\\\b', 'i');
function discIsReward(it) {
  return DISC_REWARD_RE.test(String(it.title || ''));
}

// Decide whether an item passes the current global filters. Returns
// { pass, reason } so the empty-state hint can explain why a tab is
// empty ("3 items hidden by your filters").
function discPassesFilters(it, filters) {
  if (filters.search) {
    const needle = filters.search.toLowerCase();
    if (!(it.title || '').toLowerCase().includes(needle)) return { pass: false, reason: 'search' };
  }
  if (filters.minPrice > 0) {
    const w = discParseWorth(it.worth);
    // Items with a known worth below threshold get filtered. Unknown
    // worth (NaN) stays — we can't tell, and false-hiding is worse
    // than false-showing for unknown-price items.
    if (Number.isFinite(w) && w < filters.minPrice) return { pass: false, reason: 'price' };
  }
  if (filters.hideClaimed && it.coverage.state === 'claimed') return { pass: false, reason: 'claimed' };
  // SKIP rolls into the "hide ignored" bucket — both are "you've already
  // decided not to claim this" from the user's POV. SKIP is implicit
  // (set by your settings); IGNORED is explicit (you clicked 🚫). Same
  // outcome, same hiding rule.
  if (filters.hideIgnored && (it.coverage.state === 'ignored' || it.coverage.state === 'skip')) return { pass: false, reason: 'ignored' };
  // Never hide an item the user explicitly marked as manually-claimed —
  // that's an intentional keep, regardless of the reward keyword match.
  if (filters.hideRewards && discIsReward(it) && !(it.userState && it.userState.status === 'manually-claimed')) {
    return { pass: false, reason: 'reward' };
  }
  // Expired items — filter when the box is checked. State is set
  // server-side by forecastExpired; the badge already reads EXPIRED.
  if (filters.hideExpired && it.coverage.state === 'expired') return { pass: false, reason: 'expired' };
  return { pass: true };
}

function discReadFilters() {
  return {
    search: (document.getElementById('discSearch')?.value || '').trim(),
    minPrice: Number(document.getElementById('discMinPrice')?.value || 0),
    hideClaimed: !!document.getElementById('discHideClaimed')?.checked,
    hideIgnored: !!document.getElementById('discHideIgnored')?.checked,
    hideRewards: !!document.getElementById('discHideRewards')?.checked,
    hideExpired: !!document.getElementById('discHideExpired')?.checked,
  };
}

function discApplyAndRender() {
  const body = document.getElementById('discBody');
  const meta = document.getElementById('discMeta');
  const subtabs = document.getElementById('discSubtabs');
  const hint = document.getElementById('discHiddenHint');
  if (!body || !discCache) return;
  const filters = discReadFilters();
  // Flatten every source bucket. GP + FGF keep their short codes for
  // backward compat; watcher sources use their source name directly.
  const all = [];
  for (const it of (discCache.sources.gamerpower && discCache.sources.gamerpower.items || [])) all.push({ ...it, sourceKey: 'gp' });
  for (const it of (discCache.sources.freegamefindings && discCache.sources.freegamefindings.items || [])) all.push({ ...it, sourceKey: 'fgf' });
  // Watcher sources — every non-aggregator bucket in the response. Read
  // whatever the server sent rather than hardcoding names so a future
  // watcher addition works without a client-side change.
  for (const [source, bucket] of Object.entries(discCache.sources || {})) {
    if (source === 'gamerpower' || source === 'freegamefindings') continue;
    if (!bucket || !Array.isArray(bucket.items)) continue;
    for (const it of bucket.items) all.push({ ...it, sourceKey: source });
  }
  // Apply filters. Track hidden counts for the hint line.
  const hiddenCounts = { search: 0, price: 0, claimed: 0, ignored: 0, reward: 0, expired: 0 };
  const visible = [];
  for (const it of all) {
    const r = discPassesFilters(it, filters);
    if (r.pass) visible.push(it);
    else hiddenCounts[r.reason] = (hiddenCounts[r.reason] || 0) + 1;
  }
  // Group by collectorKey (bucket nulls into 'other'). Build the tab
  // count map BEFORE picking which tabs to show (so empty tabs can be
  // hidden — only render a tab if at least one item lives there after
  // filters).
  const bucket = {};
  for (const it of visible) {
    const k = it.collectorKey || 'other';
    (bucket[k] = bucket[k] || []).push(it);
  }
  // Sub-tab list: "All" first, then any collector in DISC_TAB_ORDER
  // that has items, in that order. "Other" only shows when populated.
  const orderedTabs = ['all'];
  for (const k of DISC_TAB_ORDER) {
    if (bucket[k] && bucket[k].length > 0) orderedTabs.push(k);
  }
  // If discActiveTab no longer has items, fall back to 'all'.
  if (discActiveTab !== 'all' && !bucket[discActiveTab]?.length) discActiveTab = 'all';
  // Render sub-tab nav.
  if (subtabs) {
    subtabs.innerHTML = orderedTabs.map(k => {
      const label = k === 'all' ? 'All' : (DISC_TAB_LABELS[k] || k);
      const count = k === 'all' ? visible.length : bucket[k].length;
      const active = k === discActiveTab ? ' active' : '';
      return '<button class="disc-subtab' + active + '" data-disc-tab="' + escapeHtml(k) + '">' +
        escapeHtml(label) +
        '<span class="disc-subtab-count">' + count + '</span>' +
      '</button>';
    }).join('');
  }
  // Render meta + hidden hint.
  if (meta) {
    const when = new Date(discCache.fetchedAt);
    // Compact source labels for the meta line. GP/FGF are aggregators,
    // watcher buckets get named. Buckets with 0 items are hidden so
    // the meta doesn't get long on quiet days.
    const parts = ['Fetched ' + escapeHtml(when.toLocaleTimeString())];
    const sourceLabels = {
      gamerpower: 'GamerPower',
      freegamefindings: 'FGF',
      indiegala: 'IndieGala',
      psn: 'PSN',
      xbox: 'Xbox',
      fanatical: 'Fanatical',
      'humble-bundle': 'Humble',
      'lenovo-gaming': 'Lenovo',
      ubisoft: 'Ubisoft',
    };
    for (const [source, bucket] of Object.entries(discCache.sources || {})) {
      const total = (bucket && bucket.total) || 0;
      if (total === 0) continue;
      parts.push((sourceLabels[source] || source) + ': ' + total);
    }
    parts.push('Showing ' + visible.length + ' of ' + all.length);
    meta.innerHTML = parts.join(' · ');
  }
  if (hint) {
    const hidden = all.length - visible.length;
    hint.textContent = hidden > 0 ? hidden + ' hidden by filters' : '';
  }
  // Render the active tab's content.
  const tabItems = discActiveTab === 'all' ? visible : (bucket[discActiveTab] || []);
  if (tabItems.length === 0) {
    body.innerHTML = '<div class="disc-tab-empty">' +
      '<span class="disc-tab-empty-icon">✓</span>' +
      'All clear in ' + escapeHtml(discActiveTab === 'all' ? 'every tab' : (DISC_TAB_LABELS[discActiveTab] || discActiveTab)) +
      ' — nothing needs your attention here.' +
    '</div>';
    return;
  }
  // Sort within tab: MANUAL → NOTIFY → SKIP → AUTO → CLAIMED → IGNORED,
  // then by collector key, then alpha.
  const stateOrder = { manual: 0, notify: 1, skip: 2, auto: 3, claimed: 4, ignored: 5, expired: 6 };
  const sorted = tabItems.slice().sort((a, b) => {
    const sa = stateOrder[a.coverage.state] ?? 9;
    const sb = stateOrder[b.coverage.state] ?? 9;
    if (sa !== sb) return sa - sb;
    const ca = a.collectorKey || 'zzz';
    const cb = b.collectorKey || 'zzz';
    if (ca !== cb) return ca.localeCompare(cb);
    return (a.title || '').localeCompare(b.title || '');
  });
  body.innerHTML = '<div class="disc-list">' +
    sorted.map(it => discRenderItem(it)).join('') +
    '</div>';
}

function discRenderItem(it) {
  const state = it.coverage.state || 'manual';
  const stateLabel = state.toUpperCase();
  const sourceKey = it.sourceKey;
  // skipFields list comes from the backend's forecastSkip() — currently
  // ['worth'] when Steam price is below the user's threshold. Each field
  // name in this list gets a red highlight in the meta line below so
  // the user can see *which* setting caused the skip.
  const flaggedFields = new Set(it.coverage.skipFields || []);
  // Source pill — primary source label + optional "also on X" secondaries.
  // Watcher sources use their full name; aggregators shorten to GP/FGF.
  const sourceLabelMap = {
    gp: 'GP', fgf: 'FGF',
    indiegala: 'IndieGala', psn: 'PSN', xbox: 'Xbox',
    fanatical: 'Fanatical', 'humble-bundle': 'Humble',
    'lenovo-gaming': 'Lenovo', ubisoft: 'Ubisoft',
  };
  const sourcePillLabel = sourceLabelMap[sourceKey] || sourceKey || 'GP';
  const alsoOnMap = { gamerpower: 'GP', freegamefindings: 'FGF' };
  const alsoOnPills = Array.isArray(it.alsoOn) && it.alsoOn.length
    ? it.alsoOn.map(s => '<span class="disc-tag" title="Also reported by ' + escapeHtml(s) + '">+' + escapeHtml(alsoOnMap[s] || sourceLabelMap[s] || s) + '</span>').join('')
    : '';
  const sourcePill = sourcePillLabel + alsoOnPills;
  // Tag chip — FGF bracketed prefix or GamerPower platform list.
  // Watcher-sourced items don't carry these; skip chip for them.
  const isAggregator = sourceKey === 'gp' || sourceKey === 'fgf';
  const chip = isAggregator ? (sourceKey === 'fgf' ? (it.tag || 'unknown') : (it.platforms || '')) : '';
  const metaParts = [];
  if (sourceKey === 'fgf') {
    if (typeof it.score === 'number') metaParts.push(it.score + ' upvotes');
    if (it.flair) metaParts.push(escapeHtml(it.flair));
  } else if (sourceKey === 'gp') {
    if (it.type) metaParts.push(escapeHtml(it.type));
    if (it.endDate && it.endDate !== 'N/A') metaParts.push('ends ' + escapeHtml(it.endDate));
  } else {
    // Watcher-sourced items: firstSeen timestamp + endDate (when set,
    // primarily PSN/Xbox which preserve GamerPower's end_date).
    if (it.firstSeen) metaParts.push('first seen ' + escapeHtml(String(it.firstSeen).slice(0, 10)));
    if (it.endDate && it.endDate !== 'N/A') metaParts.push('ends ' + escapeHtml(String(it.endDate).slice(0, 10)));
    if (it.note) metaParts.push(escapeHtml(String(it.note)));
  }
  if (it.worth && it.worth !== 'N/A' && it.worth !== '$0.00') {
    const worthStr = 'worth ' + escapeHtml(it.worth);
    metaParts.push(flaggedFields.has('worth')
      ? '<span class="disc-item-meta-bad" title="Below your Steam minimum price — caused this SKIP">' + worthStr + '</span>'
      : worthStr);
  }
  const metaLine = metaParts.length
    ? '<span class="disc-item-meta">' + metaParts.join(' · ') + '</span>'
    : '';
  // Per-row action buttons. Values go through data-* attributes (NOT
  // inline onclick arguments) because titles like "Devil's Island"
  // contain apostrophes — HTML-escaping outputs &#39; which the browser
  // decodes back to ' inside an attribute, breaking the JS string and
  // throwing a SyntaxError that kills the whole render. data-* uses
  // HTML escaping only, which is reversible and safe.
  const keyAttr = escapeHtml(it.dedupKey || '');
  const titleAttr = escapeHtml(it.title || '');
  let actions;
  if (it.userState) {
    actions =
      '<button class="disc-action-btn" title="Undo — restore this item to its automatic state" data-disc-act="unmark" data-key="' + keyAttr + '">↺</button>';
  } else {
    actions =
      '<button class="disc-action-btn ok" title="Mark as manually-claimed by you" data-disc-act="mark" data-key="' + keyAttr + '" data-status="manually-claimed" data-title="' + titleAttr + '" data-url="' + escapeHtml(it.url || '') + '">✓</button>' +
      '<button class="disc-action-btn danger" title="Ignore — dismiss this row" data-disc-act="mark" data-key="' + keyAttr + '" data-status="ignored" data-title="' + titleAttr + '">🚫</button>';
  }
  const dimmed = it.userState ? ' user-marked' : '';
  const expiredClass = it.coverage.state === 'expired' ? ' expired-item' : '';
  return '<div class="disc-item' + dimmed + expiredClass + '" title="' + escapeHtml(it.coverage.label || '') + '">' +
    '<span class="disc-badge ' + state + '">' + stateLabel + '</span>' +
    '<div>' +
      '<div><a href="' + escapeHtml(it.url) + '" onclick="return openSiteUrl(this)" target="_blank" rel="noopener">' + escapeHtml(it.title) + '</a> <span class="disc-tag" title="Primary source">' + escapeHtml(sourcePillLabel) + '</span>' + alsoOnPills + '</div>' +
      '<div class="disc-coverage-label">' + escapeHtml(it.coverage.label || '') + '</div>' +
    '</div>' +
    '<div style="display:flex; align-items:center; gap:8px; justify-content:flex-end;">' +
      (chip ? '<span class="disc-tag">' + escapeHtml(chip) + '</span>' : '') +
      metaLine +
      '<div class="disc-actions">' + actions + '</div>' +
    '</div>' +
  '</div>';
}

// Delegated click handler for per-row Discoveries action buttons.
// Buttons are rendered fresh on every discApplyAndRender call, so
// hooking via onclick property would need rebinding each render —
// delegation is one-shot and survives re-renders. Reads the action
// kind + key/status/title from data-* attributes (HTML-escaped only,
// safe for titles containing apostrophes etc).
document.addEventListener('click', (ev) => {
  const btn = ev.target.closest('[data-disc-act]');
  if (btn) {
    const act = btn.dataset.discAct;
    if (act === 'mark') {
      discMarkItem(btn.dataset.key, btn.dataset.status, btn.dataset.title || '', btn.dataset.url || '');
    } else if (act === 'unmark') {
      discUnmarkItem(btn.dataset.key);
    }
    return;
  }
  const tab = ev.target.closest('[data-disc-tab]');
  if (tab) {
    discSwitchSubtab(tab.dataset.discTab);
    return;
  }
  // Diagnostics banner buttons (phase 2). data-diag-act ∈ {share, dismiss, never}
  // — three sticky-decision actions. Share also opens the prefilled GitHub
  // issues/new URL in a new tab; refreshState afterwards so the banner
  // either advances to the next undecided fingerprint or hides.
  const diagBtn = ev.target.closest('[data-diag-act]');
  if (diagBtn) {
    const act = diagBtn.dataset.diagAct;
    const fp = diagBtn.dataset.diagFp;
    if (act === 'share') diagBannerShare(fp);
    else if (act === 'dismiss') diagBannerDecide(fp, 'dismissed');
    else if (act === 'never') diagBannerNever();
    return;
  }
  // Diagnostics tab row actions (phase 3). data-diag-row-act ∈
  // {share, dismiss, delete, stack}. Re-decide is allowed — a previously
  // Dismissed error can be Shared later (and vice versa). Stack toggles
  // the collapsed stack trace under the message cell.
  const diagRowBtn = ev.target.closest('[data-diag-row-act]');
  if (diagRowBtn) {
    const act = diagRowBtn.dataset.diagRowAct;
    const fp = diagRowBtn.dataset.diagFp;
    if (act === 'share') shareDiagnosticsEntry(fp);
    else if (act === 'dismiss') _setDiagDecision(fp, 'dismissed');
    else if (act === 'resolve') _setDiagDecision(fp, 'resolved');
    else if (act === 'delete') deleteDiagnosticsEntry(fp);
    else if (act === 'stack') {
      const el = document.getElementById('diagStack_' + fp);
      if (el) el.classList.toggle('shown');
      diagRowBtn.textContent = el && el.classList.contains('shown') ? 'hide stack' : 'show stack';
    }
    return;
  }
});

// --- Diagnostics banner client handlers (phase 2) ----------------------
// Each decision is sticky: after Share or Don't Share, the fingerprint
// never re-prompts. After Never Share, the banner is suppressed entirely
// until the Settings toggle re-enables.
async function diagBannerDecide(fingerprint, decision) {
  if (!fingerprint) return;
  try {
    const r = await fetch(BASE_PATH + '/api/diagnostics/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fingerprint, decision }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    // Hide banner immediately; next refreshState will surface the next
    // undecided one (if any) or keep it hidden.
    const b = document.getElementById('diagBanner');
    if (b) b.style.display = 'none';
    refreshState();
  } catch (e) {
    showToast('Failed to update error decision: ' + e.message, 'error');
  }
}
// Render the context object captured at error time into a readable
// markdown <details> block. Server attaches non-sensitive scheduler /
// service / runtime state to each diagnostic record; this turns it into
// what the issue triager actually wants to see at a glance. Returns ''
// if no context is available so old records (or future schema gaps)
// degrade gracefully — the rest of the body still goes through.
function renderDiagnosticContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return '';
  const TICK = String.fromCharCode(96);
  const lines = ['<details><summary>Config &amp; run state at error time</summary>', ''];
  try {
    const s = ctx.scheduler || {};
    const schedBits = [s.mode || '?'];
    if (s.dailyStartTime) schedBits.push('daily ' + s.dailyStartTime);
    if (s.loopSeconds) schedBits.push('loop ' + s.loopSeconds + 's');
    if (s.runOnStartup) schedBits.push('runOnStartup=' + s.runOnStartup);
    lines.push('**Scheduler:** ' + schedBits.join(', '));
    if (s.msWindow) {
      const m = s.msWindow;
      const ms = m.off
        ? (m.runWithMainChain ? 'inline (MS_RUN_WITH_MAIN_CHAIN=1)' : 'off')
        : (m.runWithMainChain ? 'inline (MS_RUN_WITH_MAIN_CHAIN=1)' : (m.startHour + ':00 + ' + m.hours + 'h window'));
      lines.push('**MS:** ' + ms);
    }
    if (Array.isArray(ctx.activeServices) && ctx.activeServices.length) {
      lines.push('**Active services:** ' + ctx.activeServices.join(', '));
    }
    const f = ctx.flags || {};
    const flagBits = [];
    flagBits.push('pg_redeem=' + !!f.pg_redeem + (f.pg_redeem ? ' (max ' + (f.pg_redeem_max_attempts || '?') + ' attempts)' : ''));
    if (f.pg_baseUrl) flagBits.push('pg_base_url=' + f.pg_baseUrl);
    flagBits.push('steam_skip_unrated=' + !!f.steam_skip_unrated + ', min_price=' + (f.steam_min_price ?? '?') + ', min_rating=' + (f.steam_min_rating ?? '?'));
    flagBits.push('ms_search_delay_max=' + (f.ms_search_delay_max ?? '?') + ', ms_redeem_threshold=' + (f.ms_redeem_threshold ?? '?') + ', ms_run_with_main_chain=' + !!f.ms_run_with_main_chain);
    const credsSet = [];
    const credsMiss = [];
    const credKeys = [['prime-gaming', 'pg_credsSet'], ['epic-games', 'eg_credsSet'], ['steam', 'steam_credsSet'], ['gog', 'gog_credsSet'], ['microsoft', 'ms_credsSet'], ['aliexpress', 'ae_credsSet'], ['joybuy', 'joybuy_credsSet']];
    for (const [name, key] of credKeys) (f[key] ? credsSet : credsMiss).push(name);
    flagBits.push('credentials set: ' + (credsSet.join(', ') || '(none)') + (credsMiss.length ? ' — missing: ' + credsMiss.join(', ') : ''));
    flagBits.push('notify_level=' + (f.notify_level || '?') + ', base_path=' + (f.base_path_set ? 'set' : 'unset') + ', public_url=' + (f.public_url_set ? 'set' : 'unset') + ', novnc_url=' + (f.novnc_url_set ? 'set' : 'unset'));
    lines.push('**Flags:**');
    for (const b of flagBits) lines.push('- ' + b);
    if (Array.isArray(ctx.recentRuns) && ctx.recentRuns.length) {
      lines.push('**Recent runs:**');
      for (const r of ctx.recentRuns) {
        const stat = r.status || (r.exit === 0 ? 'success' : 'error');
        const claim = (typeof r.claimed === 'number') ? ' (' + r.claimed + ' claimed)' : '';
        lines.push('- ' + (r.at || '?') + ' — ' + stat + claim);
      }
    }
    const r = ctx.runtime || {};
    const rtBits = [];
    if (r.node) rtBits.push('Node ' + r.node);
    if (r.platform || r.arch) rtBits.push((r.platform || '?') + ' ' + (r.arch || '?'));
    if (r.lang) rtBits.push('LANG=' + r.lang);
    if (r.tz) rtBits.push('TZ=' + r.tz);
    if (rtBits.length) lines.push('**Runtime:** ' + rtBits.join(', '));
  } catch (e) {
    lines.push('_(context render error: ' + (e && e.message || e) + ')_');
  }
  lines.push('');
  lines.push('</details>');
  // TICK reference to keep linter from flagging unused. (We don't need
  // it in this block — kept here in case future fields need code spans.)
  void TICK;
  return lines.join('\\n');
}

// Share-to-GitHub wrapper: intercepts the window.open of the pre-filled
// issue URL to prompt for a GitHub username the first time. Once the
// username is saved, subsequent shares open the URL directly. Skipping
// leaves github.username empty and the in-panel reply-alert feature
// stays silently disabled — no polling, no Alerts-tab section.
// (feldorn 2026-07-16: opt-in at first submit, not upfront.)
let _pendingShareUrl = null;
function openShareUrlWithGithubPrompt(url) {
  const configuredUsername = String(
    (state && state.githubUsername) ||
    (settingsData && settingsData.effective && settingsData.effective.github && settingsData.effective.github.username) ||
    ''
  ).trim();
  if (configuredUsername) {
    window.open(url, '_blank', 'noopener');
    return;
  }
  _pendingShareUrl = url;
  const modal = document.getElementById('ghUserModal');
  const input = document.getElementById('ghUserInput');
  const msg = document.getElementById('ghUserModalMsg');
  if (msg) msg.textContent = '';
  if (input) { input.value = ''; setTimeout(() => input.focus(), 50); }
  if (modal) modal.style.display = 'flex';
}
async function ghUserModalSaveAndContinue() {
  const input = document.getElementById('ghUserInput');
  const msg = document.getElementById('ghUserModalMsg');
  const value = String(input && input.value || '').trim();
  if (!value) {
    if (msg) msg.textContent = 'Enter a username, or click Skip to submit without in-app alerts.';
    return;
  }
  // Client-side format validation — matches the server-side schema
  // validator: alphanumeric + hyphens, max 39 chars, must start with
  // alphanumeric.
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(value)) {
    if (msg) msg.textContent = 'Not a valid GitHub username (a–z, 0–9, hyphens; max 39; must start alphanumeric).';
    return;
  }
  try {
    const r = await fetch(BASE_PATH + '/api/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ 'github.username': value }),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      const err = (j.errors && j.errors[0] && j.errors[0].error) || j.error || ('HTTP ' + r.status);
      if (msg) msg.textContent = 'Save failed: ' + err;
      return;
    }
  } catch (e) {
    if (msg) msg.textContent = 'Save failed: ' + e.message;
    return;
  }
  const modal = document.getElementById('ghUserModal');
  if (modal) modal.style.display = 'none';
  if (_pendingShareUrl) window.open(_pendingShareUrl, '_blank', 'noopener');
  _pendingShareUrl = null;
  // Refresh state so subsequent shares skip the prompt without a reload.
  refreshState();
}
function ghUserModalSkip() {
  const modal = document.getElementById('ghUserModal');
  if (modal) modal.style.display = 'none';
  if (_pendingShareUrl) window.open(_pendingShareUrl, '_blank', 'noopener');
  _pendingShareUrl = null;
}

async function diagBannerShare(fingerprint) {
  if (!state || !state.diagnostics || !state.diagnostics.pending) return;
  const p = state.diagnostics.pending;
  if (p.fingerprint !== fingerprint) return; // mid-flight render mismatch
  // Build pre-filled GitHub issue URL. The user reviews + edits the body
  // on GitHub before submitting — we never auto-submit. Title is short
  // and machine-readable; body has the full context plus a note asking
  // them to redact anything they don't want public.
  const title = '[diagnostics] ' + (p.errorClass || 'Error') + ' in ' + (p.script || 'unknown') + ': ' + (p.message || '').slice(0, 80);
  // Literal backticks would close the outer PANEL_HTML template literal at Node eval — use fromCharCode.
  const TICK = String.fromCharCode(96);
  const FENCE = TICK + TICK + TICK;
  const ctxBlock = renderDiagnosticContext(p.context);
  const bodyLines = [
    '<!-- Auto-generated from the panel\\'s error-report banner. Review and edit anything you don\\'t want public before submitting. -->',
    '',
    '**Script:** ' + TICK + (p.script || 'unknown') + TICK,
    '**Error:** ' + TICK + (p.errorClass || 'Error') + TICK,
    '**Message:** ' + TICK + (p.message || '') + TICK,
    '**Count:** ' + (p.count || 1) + ' (first seen ' + (p.firstSeen || '?') + ', last seen ' + (p.lastSeen || '?') + ')',
    '**App version:** ' + (state.appVersion || 'unknown'),
    '',
    '<details><summary>Stack / context</summary>',
    '',
    FENCE,
    (p.stack || '').slice(0, 6000),
    FENCE,
    '',
    '</details>',
  ];
  if (ctxBlock) {
    bodyLines.push('');
    bodyLines.push(ctxBlock);
  }
  bodyLines.push('');
  bodyLines.push('<!-- Add any additional context here, e.g. what you were doing when this happened, recent changes, etc. -->');
  const body = bodyLines.join('\\n');
  const url = 'https://github.com/feldorn/free-games-claimer/issues/new?title=' +
    encodeURIComponent(title) + '&body=' + encodeURIComponent(body);
  openShareUrlWithGithubPrompt(url);
  // Mark as shared regardless of whether the user actually submits on
  // GitHub — the per-fingerprint decision means we trust them not to
  // be re-nagged. They can re-share from the Diagnostics tab if they
  // realised they hadn't actually submitted.
  await diagBannerDecide(fingerprint, 'shared');
}
async function diagBannerNever() {
  if (!confirm('Turn off the error-report banner? You can re-enable from Settings → Notifications.')) return;
  try {
    const r = await fetch(BASE_PATH + '/api/diagnostics/disable', { method: 'POST' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const b = document.getElementById('diagBanner');
    if (b) b.style.display = 'none';
    refreshState();
  } catch (e) {
    showToast('Failed to disable banner: ' + e.message, 'error');
  }
}

// --- Diagnostics tab (phase 3) -----------------------------------------
// Full error history with per-row re-decide + delete actions. Reads
// /api/diagnostics/list and renders a table. The toolbar toggle drives
// the same enable/disable endpoints the Never Share banner button uses.
let diagListCache = null;
// Renders the top-of-Alerts sections (Pending redeems, Stale sessions,
// Discoveries pointer) above the existing errors table. Each section
// hides itself when empty so an all-clear tab is genuinely blank
// except for the header text and the errors section (which stays
// visible with its own empty state — that has its own toggle UX).
async function renderAlertsSections() {
  const redeemsEl = document.getElementById('alertsRedeems');
  const sessionsEl = document.getElementById('alertsSessions');
  const discEl = document.getElementById('alertsDiscoveries');
  const ghEl = document.getElementById('alertsGithub');
  if (!redeemsEl || !sessionsEl || !discEl) return;
  // Fire-and-forget the notifications journal fetch alongside the alerts
  // summary — independent endpoint, so no reason to serialize.
  refreshNotifications().catch(() => {});
  try {
    const r = await fetch(BASE_PATH + '/api/alerts/summary');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    // Pending redeems section — Prime + Steam merged into one list,
    // grouped by source label so users see which service they came
    // from without a second scan-and-parse.
    const allPending = [
      ...j.pendingPrime.map(p => ({ ...p, source: 'prime', sourceLabel: 'Prime Gaming → ' + (p.store || 'unknown store') })),
      ...j.pendingSteam.map(p => ({ ...p, source: 'steam', sourceLabel: 'Steam key (from ' + (p.dbFile || 'unknown').replace(/\\.json$/, '') + ')' })),
    ];
    if (allPending.length === 0) {
      redeemsEl.innerHTML = '';
    } else {
      const rows = allPending.map(p => {
        const dfAttrs = 'data-source="' + escapeHtml(p.source) + '"' +
          (p.dbFile ? ' data-dbfile="' + escapeHtml(p.dbFile) + '"' : '') +
          ' data-user="' + escapeHtml(p.user) + '"' +
          ' data-title="' + escapeHtml(p.title) + '"';
        return '<div class="alert-row" ' + dfAttrs + '>' +
          '<div class="ar-main">' +
            '<div class="ar-title">' + escapeHtml(p.title) + '</div>' +
            '<div class="ar-meta">' +
              escapeHtml(p.sourceLabel) + ' · ' +
              '<a href="' + encodeURI(p.url) + '" onclick="return openSiteUrl(this)" target="_blank" rel="noopener">' + escapeHtml(p.url) + '</a>' +
              '<span class="ar-code">' + escapeHtml(p.code) + '</span>' +
            '</div>' +
          '</div>' +
          '<div class="ar-actions">' +
            '<button class="ar-btn-mark" data-alert-act="redeemed" title="You already entered this code externally. Marks the entry as redeemed so it stops surfacing.">Mark redeemed</button>' +
            '<button class="ar-btn-dismiss" data-alert-act="dismissed" title="Stop reminding me about this one without confirming it was redeemed (e.g. offer expired, wrong region, code invalid).">Dismiss</button>' +
          '</div>' +
        '</div>';
      }).join('');
      const hint = j.pendingPrime.length && j.pendingSteam.length
        ? j.pendingPrime.length + ' Prime + ' + j.pendingSteam.length + ' Steam'
        : (j.pendingPrime.length ? 'Prime Gaming' : 'Steam keys');
      redeemsEl.innerHTML =
        '<div class="alerts-section">' +
          '<div class="alerts-section-head">' +
            '<h4>Pending redeems</h4>' +
            '<span class="as-count">' + allPending.length + '</span>' +
            '<span class="as-hint">' + hint + '</span>' +
          '</div>' +
          '<div class="alerts-section-body">' + rows + '</div>' +
        '</div>';
    }
    // Stale sessions — pointer only, no action from within Alerts.
    if (j.staleSessions.length === 0) {
      sessionsEl.innerHTML = '';
    } else {
      const rows = j.staleSessions.map(s => {
        const checked = s.checkedAt ? formatTimestamp(s.checkedAt, 'relative') : 'never';
        return '<div class="alert-row">' +
          '<div class="ar-main">' +
            '<div class="ar-title">' + escapeHtml(s.name) + '</div>' +
            '<div class="ar-meta">Session expired · last checked ' + escapeHtml(checked) + '</div>' +
          '</div>' +
          '<div class="ar-actions">' +
            '<button class="ar-btn-mark" onclick="switchTab(\\'sessions\\'); loginSite(\\'' + escapeHtml(s.id) + '\\')" title="Open the Sessions tab and start the login flow for this service.">Log in</button>' +
          '</div>' +
        '</div>';
      }).join('');
      sessionsEl.innerHTML =
        '<div class="alerts-section">' +
          '<div class="alerts-section-head">' +
            '<h4>Stale sessions</h4>' +
            '<span class="as-count">' + j.staleSessions.length + '</span>' +
            '<span class="as-hint">Log in via the panel to restore</span>' +
          '</div>' +
          '<div class="alerts-section-body">' + rows + '</div>' +
        '</div>';
    }
    // Discoveries pointer — count only, links to the Discoveries tab.
    if (j.discoveriesCount === 0) {
      discEl.innerHTML = '';
    } else {
      discEl.innerHTML =
        '<div class="alerts-section">' +
          '<div class="alerts-section-head">' +
            '<h4>New in Discoveries</h4>' +
            '<span class="as-count">' + j.discoveriesCount + '</span>' +
          '</div>' +
          '<div class="alerts-section-body">' +
            '<div class="alerts-pointer">' +
              '<span>' + j.discoveriesCount + ' item' + (j.discoveriesCount === 1 ? '' : 's') + ' available in the Discoveries tab. GamerPower and r/FreeGameFindings picks that don\\'t auto-claim — worth a glance for iOS giveaways, Itch.io drops, GOG promos, etc.</span>' +
              '<button onclick="switchTab(\\'discoveries\\')">Go check</button>' +
            '</div>' +
          '</div>' +
        '</div>';
    }
    // GitHub reply-alerts (feldorn 2026-07-16). Opt-in section — only
    // populated when github.username is set + at least one watched
    // issue has unreadCount > 0. Empty state hides itself, matching
    // the other sections above.
    if (ghEl) {
      const ghReplies = Array.isArray(j.ghReplies) ? j.ghReplies : [];
      if (ghReplies.length === 0) {
        ghEl.innerHTML = '';
      } else {
        const totalUnread = ghReplies.reduce((s, r) => s + (r.unreadCount || 0), 0);
        const rows = ghReplies.map(r => {
          const stateBadge = r.state === 'closed' ? '<span class="ar-state ar-state-closed">closed</span>' : '<span class="ar-state ar-state-open">open</span>';
          const authorLine = r.lastCommentAuthor
            ? '<span class="ar-meta-author">@' + escapeHtml(r.lastCommentAuthor) + '</span>'
            : '';
          const preview = r.lastCommentPreview
            ? '<div class="ar-preview">' + escapeHtml(r.lastCommentPreview) + (r.lastCommentPreview.length >= 240 ? '…' : '') + '</div>'
            : '';
          return '<div class="alert-row" data-gh-number="' + r.number + '">' +
            '<div class="ar-main">' +
              '<div class="ar-title">' +
                '<a href="' + encodeURI(r.url) + '" onclick="return openSiteUrl(this)" target="_blank" rel="noopener">' +
                  '#' + r.number + ' — ' + escapeHtml(r.title) +
                '</a> ' +
                stateBadge +
              '</div>' +
              '<div class="ar-meta">' +
                r.unreadCount + ' new repl' + (r.unreadCount === 1 ? 'y' : 'ies') + ' ' + authorLine +
              '</div>' +
              preview +
            '</div>' +
            '<div class="ar-actions">' +
              '<button class="ar-btn-mark" data-gh-mark="' + r.number + '" title="Mark this issue\\'s replies as read locally. Doesn\\'t touch GitHub.">Mark read</button>' +
            '</div>' +
          '</div>';
        }).join('');
        ghEl.innerHTML =
          '<div class="alerts-section">' +
            '<div class="alerts-section-head">' +
              '<h4>GitHub replies</h4>' +
              '<span class="as-count">' + totalUnread + '</span>' +
              '<span class="as-hint">' + ghReplies.length + ' issue' + (ghReplies.length === 1 ? '' : 's') + ' with new replies</span>' +
            '</div>' +
            '<div class="alerts-section-body">' + rows + '</div>' +
          '</div>';
        ghEl.onclick = handleGithubMarkReadClick;
      }
    }
    // Wire up the redeem-action click handlers via delegation on the
    // whole redeems element — avoids adding N inline listeners.
    if (allPending.length) {
      redeemsEl.onclick = handleRedeemActionClick;
    }
  } catch (e) {
    // Alerts-section failures are non-fatal — the errors table still
    // renders below, so silence the failure rather than blocking the
    // whole tab. Refresh will retry.
    redeemsEl.innerHTML = ''; sessionsEl.innerHTML = ''; discEl.innerHTML = '';
    if (ghEl) ghEl.innerHTML = '';
    console.warn('renderAlertsSections failed:', e);
  }
}

// Mark a watched GitHub issue's replies as read locally. Doesn't touch
// GitHub — just updates the panel's on-disk state so future polls don't
// re-surface the same comments. Optimistic UI removal to keep the tab
// snappy; the next state fetch confirms the change.
async function handleGithubMarkReadClick(ev) {
  const btn = ev.target.closest('button[data-gh-mark]');
  if (!btn) return;
  const number = parseInt(btn.dataset.ghMark, 10);
  if (!Number.isInteger(number)) return;
  const row = btn.closest('.alert-row');
  btn.disabled = true;
  try {
    const r = await api('POST', '/alerts/github-mark-read', { number });
    if (r && r.success === false) {
      showToast('Failed to mark read: ' + (r.error || 'unknown'), 'error');
      btn.disabled = false;
      return;
    }
    if (row) {
      row.style.opacity = '0.4';
      setTimeout(() => renderAlertsSections(), 500);
    }
  } catch (e) {
    showToast('Failed to mark read: ' + e.message, 'error');
    btn.disabled = false;
  }
}

async function handleRedeemActionClick(ev) {
  const btn = ev.target.closest('button[data-alert-act]');
  if (!btn) return;
  const row = btn.closest('.alert-row');
  if (!row) return;
  const action = btn.dataset.alertAct;
  const source = row.dataset.source;
  const dbFile = row.dataset.dbfile || undefined;
  const user = row.dataset.user;
  const title = row.dataset.title;
  btn.disabled = true;
  try {
    const r = await api('POST', '/alerts/redeem-action', { source, dbFile, user, title, action });
    if (r && r.success === false) {
      showToast('Failed: ' + (r.error || 'unknown'), 'error');
      btn.disabled = false;
      return;
    }
    // Optimistic remove — cheaper than re-fetching the whole summary.
    row.style.opacity = '0.4';
    setTimeout(() => renderAlertsSections(), 500);
    showToast(action === 'redeemed' ? 'Marked as redeemed.' : 'Dismissed.', 'success');
  } catch (e) {
    showToast('Failed: ' + (e && e.message || 'unknown'), 'error');
    btn.disabled = false;
  }
}

async function renderDiagnosticsTab() {
  // Render the new Alerts sections in parallel with the existing
  // errors table so the two halves don't block each other visually.
  renderAlertsSections();
  const body = document.getElementById('diagBody');
  const status = document.getElementById('diagStatus');
  const toggleBtn = document.getElementById('btnDiagToggle');
  if (!body) return;
  try {
    const r = await fetch(BASE_PATH + '/api/diagnostics/list');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    diagListCache = j;
    if (status) {
      status.textContent = j.enabled ? 'Banner enabled' : 'Banner disabled';
      status.className = 'diag-status ' + (j.enabled ? 'on' : 'off');
    }
    if (toggleBtn) {
      toggleBtn.textContent = j.enabled ? 'Disable banner' : 'Enable banner';
      toggleBtn.className = 'dt-toggle ' + (j.enabled ? 'on' : 'off');
    }
    const rows = j.errors || [];
    if (!rows.length) {
      body.innerHTML = '<div class="diag-empty">No errors logged yet. When a run hits an error (uncaught exception, apprise failure, Playwright protocol error), it shows up here and the three-button banner appears at the top of the panel.</div>';
      return;
    }
    let html = '<table class="diag-table">' +
      '<thead><tr>' +
        '<th>Last seen</th>' +
        '<th>Script</th>' +
        '<th>Class</th>' +
        '<th>Message</th>' +
        '<th class="col-count">Count</th>' +
        '<th>Decision</th>' +
        '<th>Actions</th>' +
      '</tr></thead><tbody>';
    for (const e of rows) {
      const d = e.decided;
      const decClass = d === 'shared' ? 'shared' : d === 'dismissed' ? 'dismissed' : d === 'resolved' ? 'resolved' : 'pending';
      const decLabel = d === 'shared' ? 'Shared' : d === 'dismissed' ? 'Dismissed' : d === 'resolved' ? 'Resolved' : 'Pending';
      // Action buttons per state:
      //   pending   → Share, Dismiss, Delete
      //   shared    → Mark resolved, Delete  (track whether the GitHub issue got fixed)
      //   dismissed → Share, Delete         (allow changing mind without 'resolve' since nothing was filed)
      //   resolved  → Delete                (terminal)
      const fp = escapeHtml(e.fingerprint);
      let actBtns = '';
      if (d === null || d === undefined) {
        actBtns =
          '<button class="dt-share" data-diag-row-act="share"   data-diag-fp="' + fp + '">Share</button>' +
          '<button class="dt-skip"  data-diag-row-act="dismiss" data-diag-fp="' + fp + '">Dismiss</button>';
      } else if (d === 'shared') {
        actBtns =
          '<button class="dt-resolve" data-diag-row-act="resolve" data-diag-fp="' + fp + '" title="Mark this issue as fixed — useful after a release that resolved it.">Mark resolved</button>';
      } else if (d === 'dismissed') {
        actBtns =
          '<button class="dt-share" data-diag-row-act="share" data-diag-fp="' + fp + '">Share</button>';
      }
      const delBtn = '<button class="dt-del" data-diag-row-act="delete" data-diag-fp="' + fp + '" title="Permanently remove this error">Delete</button>';
      const hasStack = e.stack && e.stack.length > 0;
      // Transient-likely tag (Tier 2, 2026-07-21): entries auto-tagged
      // when fresh (count=1) AND the same service has prior successful
      // runs. Banner suppressed; entry stays visible here with a
      // "watching" pill so users retain visibility. Auto-dismissed when
      // the next successful run of the same service completes.
      const isNotifyFail = String(e.message || '').indexOf('Command failed: apprise') === 0;
      const isLoginNeeded = String(e.message || '').indexOf('AliExpress shows the logged-out coin page') === 0;
      const transientPill = isLoginNeeded && e.transientLikely
        ? ' <span class="diag-transient-pill" title="The run stopped because this service is not logged in. Log in from the Sessions tab. Not reported as a claimer bug.">login</span>'
        : isNotifyFail && e.transientLikely
        ? ' <span class="diag-transient-pill" title="A notification could not be delivered (apprise exited with an error). This is usually the notification setup: check the Apprise URL, the target service, or your apprise-api server. Not reported as a claimer bug. See the notifications log in the Alerts tab.">notify</span>'
        : e.transientLikely
        ? ' <span class="diag-transient-pill" title="First-time error on a service with prior successful runs — banner suppressed. Will auto-dismiss on next successful run, or promote to real error if it recurs.">watching</span>'
        : '';
      html += '<tr>' +
        '<td class="col-when">' + escapeHtml(_diagFormatWhen(e.lastSeen)) + '<br><span style="opacity:0.6">first ' + escapeHtml(_diagFormatWhen(e.firstSeen)) + '</span></td>' +
        '<td class="col-script">' + escapeHtml(e.script) + transientPill + '</td>' +
        '<td class="col-class">' + escapeHtml(e.errorClass) + '</td>' +
        '<td class="col-msg">' + escapeHtml(e.message) +
          (hasStack ? '<br><button class="toggle-stack" data-diag-row-act="stack" data-diag-fp="' + escapeHtml(e.fingerprint) + '">show stack</button><pre class="diag-stack" id="diagStack_' + escapeHtml(e.fingerprint) + '">' + escapeHtml(e.stack) + '</pre>' : '') +
        '</td>' +
        '<td class="col-count">' + (e.count || 1) + '</td>' +
        '<td class="col-dec ' + decClass + '">' + decLabel + '</td>' +
        '<td class="col-actions">' + actBtns + delBtn + '</td>' +
        '</tr>';
    }
    html += '</tbody></table>';
    body.innerHTML = html;
  } catch (e) {
    body.innerHTML = '<div class="diag-empty">Failed to load diagnostics: ' + escapeHtml(e.message) + '</div>';
  }
}

function _diagFormatWhen(iso) {
  if (!iso) return '?';
  try {
    const d = new Date(iso);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return d.toLocaleTimeString();
    return d.toLocaleString();
  } catch { return iso; }
}

async function toggleDiagnosticsEnabled() {
  if (!diagListCache) return;
  const path = diagListCache.enabled ? '/api/diagnostics/disable' : '/api/diagnostics/enable';
  try {
    const r = await fetch(BASE_PATH + path, { method: 'POST' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    renderDiagnosticsTab();
    refreshState();
  } catch (e) {
    showToast('Failed to toggle banner: ' + e.message, 'error');
  }
}

async function clearDiagnosticsHistory() {
  if (!confirm('Permanently delete all logged errors? The enable/disable setting is kept.')) return;
  try {
    const r = await fetch(BASE_PATH + '/api/diagnostics/clear', { method: 'POST' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    renderDiagnosticsTab();
    refreshState();
  } catch (e) {
    showToast('Failed to clear: ' + e.message, 'error');
  }
}

async function _setDiagDecision(fingerprint, decision) {
  if (!fingerprint) return;
  try {
    const r = await fetch(BASE_PATH + '/api/diagnostics/decide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fingerprint, decision }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    renderDiagnosticsTab();
    refreshState();
  } catch (e) {
    showToast('Failed: ' + e.message, 'error');
  }
}

async function deleteDiagnosticsEntry(fingerprint) {
  if (!fingerprint) return;
  if (!confirm('Delete this error from the log?')) return;
  try {
    const r = await fetch(BASE_PATH + '/api/diagnostics/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fingerprint }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    renderDiagnosticsTab();
    refreshState();
  } catch (e) {
    showToast('Failed to delete: ' + e.message, 'error');
  }
}

async function shareDiagnosticsEntry(fingerprint) {
  if (!diagListCache) return;
  const p = (diagListCache.errors || []).find(r => r.fingerprint === fingerprint);
  if (!p) return;
  // Re-use the same prefilled body shape the banner uses.
  const title = '[diagnostics] ' + (p.errorClass || 'Error') + ' in ' + (p.script || 'unknown') + ': ' + (p.message || '').slice(0, 80);
  const TICK = String.fromCharCode(96);
  const FENCE = TICK + TICK + TICK;
  const ctxBlock = renderDiagnosticContext(p.context);
  const bodyLines = [
    '<!-- Auto-generated from the Diagnostics tab. Review and edit anything you don\\'t want public before submitting. -->',
    '',
    '**Script:** ' + TICK + (p.script || 'unknown') + TICK,
    '**Error:** ' + TICK + (p.errorClass || 'Error') + TICK,
    '**Message:** ' + TICK + (p.message || '') + TICK,
    '**Count:** ' + (p.count || 1) + ' (first seen ' + (p.firstSeen || '?') + ', last seen ' + (p.lastSeen || '?') + ')',
    '**App version:** ' + (state && state.appVersion ? state.appVersion : 'unknown'),
    '',
    '<details><summary>Stack / context</summary>',
    '',
    FENCE,
    (p.stack || '').slice(0, 6000),
    FENCE,
    '',
    '</details>',
  ];
  if (ctxBlock) {
    bodyLines.push('');
    bodyLines.push(ctxBlock);
  }
  bodyLines.push('');
  bodyLines.push('<!-- Add any additional context here, e.g. what you were doing when this happened, recent changes, etc. -->');
  const body = bodyLines.join('\\n');
  const url = 'https://github.com/feldorn/free-games-claimer/issues/new?title=' +
    encodeURIComponent(title) + '&body=' + encodeURIComponent(body);
  openShareUrlWithGithubPrompt(url);
  await fetch(BASE_PATH + '/api/diagnostics/decide', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fingerprint, decision: 'shared' }),
  }).catch(() => {});
  renderDiagnosticsTab();
  refreshState();
}

// POST /api/discoveries/mark — flips the item's userState. Optimistic
// update: mutate the local cache so the next render reflects the
// change without a refetch, then call the server. On error, revert.
async function discMarkItem(key, status, title, url) {
  if (!discCache || !key) return;
  // Apply local mutation to every cache entry sharing this key.
  const prev = discApplyUserStateLocally(key, status, title);
  discApplyAndRender();
  try {
    const r = await fetch(BASE_PATH + '/api/discoveries/mark', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, status, title: title || '', url: url || '' }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (!j.success) throw new Error(j.error || 'unknown');
  } catch (e) {
    // Revert: restore the previous coverage/userState on each mutated item.
    if (prev) discApplyUserStateLocally(key, null, title, prev);
    discApplyAndRender();
    showToast('Failed to mark item: ' + e.message, 'error');
  }
}

async function discUnmarkItem(key) {
  if (!discCache || !key) return;
  const prev = discApplyUserStateLocally(key, null);
  discApplyAndRender();
  try {
    const r = await fetch(BASE_PATH + '/api/discoveries/unmark', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (!j.success) throw new Error(j.error || 'unknown');
  } catch (e) {
    if (prev) discApplyUserStateLocally(key, null, null, prev);
    discApplyAndRender();
    showToast('Failed to undo: ' + e.message, 'error');
  }
}

// Mutate discCache so all items with the given dedupKey get the new
// userState + matching coverage. A single game often appears in BOTH
// GP and FGF (or in a watcher plus one of the aggregators), sharing
// one dedupKey — they MUST flip together so the optimistic local view
// matches what the server would return on a refresh. v2.11.1: this
// used to iterate only over ['gamerpower', 'freegamefindings'], which
// meant clicking Ignore on a watcher-sourced item (IndieGala / PSN /
// Xbox / Fanatical / Humble / Lenovo / Ubisoft) had zero visible
// effect until refresh — server wrote it, client re-render skipped
// the row. Now walks every source bucket present in the response.
// Returns an array of previous values (one per mutated item) for
// revert on POST failure. A status of null clears user-state (undo).
function discApplyUserStateLocally(key, status, title, restoreList) {
  const mutated = [];
  let restoreIdx = 0;
  const sourceKeys = discCache?.sources ? Object.keys(discCache.sources) : [];
  for (const src of sourceKeys) {
    const items = discCache?.sources?.[src]?.items;
    if (!Array.isArray(items)) continue;
    for (const it of items) {
      if (it.dedupKey !== key) continue;
      // Capture prior state for revert.
      mutated.push({ src, coverage: it.coverage, userState: it.userState, title: it.title });
      // Restore path: apply the previously-captured state.
      if (Array.isArray(restoreList) && restoreList[restoreIdx]) {
        it.coverage = restoreList[restoreIdx].coverage;
        it.userState = restoreList[restoreIdx].userState;
        restoreIdx++;
        continue;
      }
      if (status === null) {
        // Undo. Best-effort revert of coverage. Original auto-derived
        // coverage isn't preserved locally; coerce to AUTO/MANUAL until
        // next /api/discoveries fetch reconciles server-side truth.
        it.userState = null;
        if (it.coverage && it.coverage.userMarked) {
          it.coverage = { state: 'auto', label: 'Restored — Refresh to resync coverage state' };
        } else if (it.coverage && it.coverage.state === 'ignored') {
          it.coverage = { state: 'manual', label: 'Restored — Refresh to resync coverage state' };
        }
        continue;
      }
      it.userState = { status, at: new Date().toISOString() };
      if (status === 'ignored') {
        it.coverage = { state: 'ignored', label: 'You ignored this. Use the undo button to restore.' };
      } else if (status === 'manually-claimed') {
        it.coverage = { state: 'claimed', label: 'Marked as manually-claimed by you. Use the undo button if this was accidental.', userMarked: true };
      }
    }
  }
  return mutated.length ? mutated : null;
}

async function renderEnvironmentTab() {
  // Environment is read-only; reuse the same loadEnvTable used to live
  // inside the Settings tab. No settings-config fetch needed.
  await loadEnvTable(envRevealed);
}

// --- Settings tab ---
// Holds the last /api/config response. Re-fetched on tab entry and after save.
let settingsData = null;
// path → proposed value. null means "revert this field to env/default".
let settingsDirty = {};

async function renderSettingsTab() {
  const view = document.getElementById('settingsView');
  if (!view) return;
  try {
    settingsData = await api('GET', '/config');
    settingsDirty = {};
    paintSettings();
  } catch (e) {
    view.innerHTML = '<div class="stats-empty" style="margin:24px">Failed to load config: ' + escapeHtml(e.message) + '</div>';
  }
}

// Which section the Settings rail currently has selected.
let currentSettingsSection = 'scheduler';
// Per-field help-popover + per-service accordion state. Kept across repaints.
const openHelp = new Set();
const openServices = new Set();
// Per-field "show real value" toggle for sensitive fields (Apprise URL
// etc.). Default closed — value renders masked via -webkit-text-security
// or type="password" until the user clicks Reveal.
const revealedSensitive = new Set();

function selectSettingsSection(name) {
  currentSettingsSection = name;
  document.querySelectorAll('.settings-rail .rail-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.section === name);
  });
  paintSettings();
}

function toggleFieldHelp(path) {
  if (openHelp.has(path)) openHelp.delete(path); else openHelp.add(path);
  paintSettings();
}

function toggleRevealSensitive(path) {
  if (revealedSensitive.has(path)) revealedSensitive.delete(path); else revealedSensitive.add(path);
  paintSettings();
}

// Formats a numeric field value into a human-readable conversion shown as
// an inline suffix next to the input ("60 [seconds] = 1m"). Returns '' when
// no useful conversion exists (e.g. zero/negative, or units that don't divide
// cleanly), so the suffix slot stays empty rather than showing "= 0m".
function unitSuffix(unit, value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (unit === 'seconds') {
    if (n % 86400 === 0) return '= ' + (n / 86400) + 'd';
    if (n % 3600 === 0)  return '= ' + (n / 3600) + 'h';
    if (n % 60 === 0)    return '= ' + (n / 60) + 'm';
    return '';
  }
  if (unit === 'hours') {
    if (n % 24 === 0)    return '= ' + (n / 24) + 'd';
    return '';
  }
  if (unit === 'days') {
    if (n >= 7 && n % 7 === 0) return '= ' + (n / 7) + 'w';
    return '';
  }
  return '';
}

function toggleServiceBody(id) {
  if (openServices.has(id)) openServices.delete(id); else openServices.add(id);
  paintSettings();
}

// Returns the value the form should show for a path, considering in-flight
// draft edits. For pending reverts (draft === null) falls back to env/default.
function draftValue(path) {
  if (!settingsData) return null;
  const f = settingsData.fields.find(x => x.path === path);
  if (!f) return null;
  if (Object.prototype.hasOwnProperty.call(settingsDirty, path)) {
    const v = settingsDirty[path];
    if (v !== null) return v;
    if (f.envValue !== null && f.envValue !== undefined) {
      return f.type === 'number' ? Number(f.envValue)
           : f.type === 'boolean' ? (f.envValue === '1' || f.envValue === 'true')
           : f.envValue;
    }
    return f.default;
  }
  return f.effective;
}

function isOverriddenInForm(path) {
  if (!settingsData) return false;
  const f = settingsData.fields.find(x => x.path === path);
  if (!f) return false;
  if (Object.prototype.hasOwnProperty.call(settingsDirty, path)) {
    return settingsDirty[path] !== null; // revert-pending flips overridden off
  }
  return f.overridden;
}

function isServiceActiveForUI(id) {
  return !!draftValue('services.' + id + '.active');
}

// Wrap a set of fieldRow strings in a labeled group with a small-caps
// subheader. Used on Advanced + Notifications to break the page into
// logical clusters (Timeouts, Debug, Viewport, …) instead of one long list.
function settingGroup(title, body) {
  return '<div class="setting-group">' +
    '<div class="setting-group-head">' + escapeHtml(title) + '</div>' +
    body +
  '</div>';
}

// ─── Web UI auth (v2.11.12) ────────────────────────────────────────────
// Renders the Settings-tab "Web UI Auth" section. Password state is driven
// off /api/config's authState field (active + source) — the actual hash is
// redacted server-side. Password change flows through /api/auth/set-password
// (bcrypt server-side); disable flows through /api/auth/disable-auth. Both
// require the current password when auth is already active.
function renderWebUiAuthSection() {
  var authState = (settingsData && settingsData.authState) || { active: false, source: 'none' };
  var sourceLabel =
    authState.source === 'config' ? 'Config (hash in data/config.json)' :
    authState.source === 'env'    ? 'Env (PANEL_PASSWORD — legacy plaintext, hashed at boot)' :
    'None';
  var statusClass = authState.active ? 'ok' : 'warn';
  var statusText  = authState.active ? 'ENABLED' : 'DISABLED';

  // Status header + short primer + Logout (visible only when auth is on)
  var logoutBtn = authState.active
    ? '<button class="btn btn-cancel" style="margin-left:auto" onclick="panelLogout()">Log out</button>'
    : '';
  var header =
    '<div class="settings-pane-title">Web UI Authentication</div>' +
    '<div class="setting-group">' +
      '<div class="setting-group-head">Status</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:14px;align-items:center;padding:0 12px 8px 12px">' +
        '<div><b>Auth is: <span class="webui-badge ' + statusClass + '">' + statusText + '</span></b></div>' +
        '<div style="color:var(--text-8);font-size:0.92em">Source: ' + escapeHtml(sourceLabel) + '</div>' +
        logoutBtn +
      '</div>' +
      '<div style="padding:0 12px 12px 12px;color:var(--text-13);font-size:0.9em;line-height:1.45">' +
        'When auth is enabled, the panel requires a login cookie for every request and also proxies the noVNC browser view under <code>/novnc/*</code> — the same session cookie gates both. Direct <code>:6080</code> port access, if published in your compose, is <b>not</b> gated by this password. Close that port at your firewall or reverse proxy if you don\\'t want it exposed. See <a href="https://github.com/feldorn/free-games-claimer/blob/main/docs/PANEL.md#authentication" target="_blank" rel="noopener">docs/PANEL.md</a> for reverse-proxy examples.' +
      '</div>' +
    '</div>';

  // If disabled, show the enable / set-password form only (no current
  // password field needed).
  if (!authState.active) {
    return header +
      '<div class="setting-group">' +
        '<div class="setting-group-head">Enable authentication</div>' +
        '<div style="padding:8px 12px 16px 12px;display:flex;flex-direction:column;gap:10px;max-width:520px">' +
          '<label style="display:flex;flex-direction:column;gap:4px">New password' +
            '<input type="password" id="webuiNextPw" autocomplete="new-password" style="padding:8px 10px;border-radius:var(--radius-md);border:1px solid var(--border-5);background:var(--surface-8);color:var(--text-25)" placeholder="At least 6 characters">' +
          '</label>' +
          '<label style="display:flex;flex-direction:column;gap:4px">Confirm new password' +
            '<input type="password" id="webuiNextPw2" autocomplete="new-password" style="padding:8px 10px;border-radius:var(--radius-md);border:1px solid var(--border-5);background:var(--surface-8);color:var(--text-25)" placeholder="Type the same password again">' +
          '</label>' +
          '<div id="webuiPwError" style="color:var(--danger-12);font-size:0.9em;min-height:18px"></div>' +
          '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
            '<button class="btn btn-run" id="btnSetPassword" onclick="submitSetPassword()">Enable authentication</button>' +
          '</div>' +
        '</div>' +
      '</div>';
  }

  // Auth is active — offer change-password + disable-auth flows. Change
  // requires current + next; disable requires current only.
  return header +
    '<div class="setting-group">' +
      '<div class="setting-group-head">Change password</div>' +
      '<div style="padding:8px 12px 16px 12px;display:flex;flex-direction:column;gap:10px;max-width:520px">' +
        '<label style="display:flex;flex-direction:column;gap:4px">Current password' +
          '<input type="password" id="webuiCurPw" autocomplete="current-password" style="padding:8px 10px;border-radius:var(--radius-md);border:1px solid var(--border-5);background:var(--surface-8);color:var(--text-25)">' +
        '</label>' +
        '<label style="display:flex;flex-direction:column;gap:4px">New password' +
          '<input type="password" id="webuiNextPw" autocomplete="new-password" style="padding:8px 10px;border-radius:var(--radius-md);border:1px solid var(--border-5);background:var(--surface-8);color:var(--text-25)" placeholder="At least 6 characters">' +
        '</label>' +
        '<label style="display:flex;flex-direction:column;gap:4px">Confirm new password' +
          '<input type="password" id="webuiNextPw2" autocomplete="new-password" style="padding:8px 10px;border-radius:var(--radius-md);border:1px solid var(--border-5);background:var(--surface-8);color:var(--text-25)">' +
        '</label>' +
        '<div id="webuiPwError" style="color:var(--danger-12);font-size:0.9em;min-height:18px"></div>' +
        '<div style="color:var(--text-13);font-size:0.85em">Changing the password logs out every session, including this one — you\\'ll be sent back to the login page.</div>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
          '<button class="btn btn-run" id="btnSetPassword" onclick="submitSetPassword()">Change password</button>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="setting-group">' +
      '<div class="setting-group-head">Disable authentication</div>' +
      '<div style="padding:8px 12px 16px 12px;display:flex;flex-direction:column;gap:10px;max-width:520px">' +
        '<div style="color:var(--danger-12);font-size:0.9em">This exposes the panel and noVNC to anyone on the network. Only turn this off if you\\'re on a trusted LAN and the panel is not reachable from the internet.</div>' +
        (authState.source === 'env'
          ? '<div style="color:var(--text-13);font-size:0.85em"><b>Note:</b> auth is currently active via the <code>PANEL_PASSWORD</code> env var. Disabling here only clears any Settings-tab password; the env plaintext will keep auth on until you unset that env var in your compose and restart the container.</div>'
          : '<div style="color:var(--text-13);font-size:0.85em">You will be logged out and returned to the panel without a login screen.</div>') +
        '<label style="display:flex;flex-direction:column;gap:4px;max-width:520px">Current password (to confirm)' +
          '<input type="password" id="webuiDisableCurPw" autocomplete="current-password" style="padding:8px 10px;border-radius:var(--radius-md);border:1px solid var(--border-5);background:var(--surface-8);color:var(--text-25)">' +
        '</label>' +
        '<div id="webuiDisableError" style="color:var(--danger-12);font-size:0.9em;min-height:18px"></div>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
          '<button class="btn btn-cancel" id="btnDisableAuth" onclick="confirmDisableAuth()">Disable authentication</button>' +
        '</div>' +
      '</div>' +
    '</div>';
}

async function submitSetPassword() {
  var authState = (settingsData && settingsData.authState) || { active: false };
  var curEl = document.getElementById('webuiCurPw');
  var pw1El = document.getElementById('webuiNextPw');
  var pw2El = document.getElementById('webuiNextPw2');
  var errEl = document.getElementById('webuiPwError');
  var btn   = document.getElementById('btnSetPassword');
  errEl.textContent = '';
  var current = curEl ? curEl.value : '';
  var next    = pw1El ? pw1El.value : '';
  var next2   = pw2El ? pw2El.value : '';
  if (next.length < 6) { errEl.textContent = 'New password must be at least 6 characters.'; return; }
  if (next !== next2)  { errEl.textContent = 'Passwords do not match.'; return; }
  if (authState.active && !current) { errEl.textContent = 'Enter your current password to change it.'; return; }
  btn.disabled = true;
  try {
    var r = await fetch(BASE_PATH + '/api/auth/set-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current: current, next: next }),
    });
    var j = await r.json().catch(function(){ return {}; });
    if (!r.ok || !j.success) {
      errEl.textContent = j.error || ('Request failed (' + r.status + ').');
      btn.disabled = false;
      return;
    }
    // Success — every session was invalidated including ours. The next
    // request will 401 and the browser will land on the login page.
    // Reload rather than wait for the next click.
    location.href = BASE_PATH + '/';
  } catch (e) {
    errEl.textContent = 'Network error.';
    btn.disabled = false;
  }
}

// Custom confirm modal (no native confirm() per landmine
// feedback_no_native_confirm — auto-cancels under pop-up blockers /
// iframe / kiosk). Renders inline, focuses the OK button, wires Escape.
function confirmDisableAuth() {
  var errEl = document.getElementById('webuiDisableError');
  errEl.textContent = '';
  var curEl = document.getElementById('webuiDisableCurPw');
  if (!curEl || !curEl.value) { errEl.textContent = 'Enter your current password first.'; return; }
  // Reuse the disable-modal pattern from the disable-auth flow.
  var backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.style.cssText = 'position:fixed;inset:0;background:var(--overlay-a70);z-index:9999;display:flex;align-items:center;justify-content:center';
  var box = document.createElement('div');
  box.style.cssText = 'background:var(--surface-16);border:1px solid var(--border-5);border-radius:var(--radius-2xl);padding:24px;max-width:460px;color:var(--text-25);font-size:calc(14px * var(--font-scale))';
  box.innerHTML =
    '<h3 style="margin:0 0 12px 0;color:var(--danger-12);font-size:calc(18px * var(--font-scale))">Disable Web UI authentication?</h3>' +
    '<p style="margin:0 0 16px 0;line-height:1.5">This removes the login requirement for the panel and noVNC. Anyone on the network will be able to reach the panel, view your live gaming-account sessions in noVNC, and trigger claim runs.</p>' +
    '<p style="margin:0 0 16px 0;line-height:1.5">Continue?</p>' +
    '<div style="display:flex;gap:10px;justify-content:flex-end">' +
      '<button class="btn btn-cancel" id="_modalCancel">Keep enabled</button>' +
      '<button class="btn btn-run" id="_modalOk" style="background:var(--danger-12)">Disable auth</button>' +
    '</div>';
  backdrop.appendChild(box);
  document.body.appendChild(backdrop);
  function cleanup() { try { document.body.removeChild(backdrop); } catch(e){} document.removeEventListener('keydown', escHandler); }
  function escHandler(e) { if (e.key === 'Escape') { cleanup(); } }
  document.addEventListener('keydown', escHandler);
  document.getElementById('_modalCancel').onclick = cleanup;
  document.getElementById('_modalOk').onclick = async function() {
    cleanup();
    await submitDisableAuth();
  };
  setTimeout(function(){ var b = document.getElementById('_modalCancel'); if (b) b.focus(); }, 0);
}

async function submitDisableAuth() {
  var curEl = document.getElementById('webuiDisableCurPw');
  var errEl = document.getElementById('webuiDisableError');
  var btn   = document.getElementById('btnDisableAuth');
  errEl.textContent = '';
  var current = curEl ? curEl.value : '';
  btn.disabled = true;
  try {
    var r = await fetch(BASE_PATH + '/api/auth/disable-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current: current }),
    });
    var j = await r.json().catch(function(){ return {}; });
    if (!r.ok || !j.success) {
      errEl.textContent = j.error || ('Request failed (' + r.status + ').');
      btn.disabled = false;
      return;
    }
    if (j.envStillActive) {
      // env is still forcing auth on — the user needs to know they still
      // have to unset PANEL_PASSWORD in compose. Reload the panel; they
      // will be sent back to the login screen.
      alert('Config-layer password cleared, but auth is still active via the PANEL_PASSWORD env var. Unset it in your compose and restart the container to fully disable auth. You will now be logged out.');
      location.href = BASE_PATH + '/';
    } else {
      // Fully disabled. Everyone was logged out; land back on the panel
      // (no login screen this time).
      location.href = BASE_PATH + '/';
    }
  } catch (e) {
    errEl.textContent = 'Network error.';
    btn.disabled = false;
  }
}

// Convenience client-side logout — invalidates the token server-side then
// bounces the tab back to the login page.
async function panelLogout() {
  try { await fetch(BASE_PATH + '/api/logout', { method: 'POST' }); } catch(e) {}
  location.href = BASE_PATH + '/';
}

// Inline "Error reporting" group inside Notifications. The toggle isn't a
// cfg field — it lives in diagnostics-state.json and is driven by the same
// /enable + /disable endpoints the Never Share banner button uses. Keeps
// settings.save() out of the picture (no draft state, immediate apply).
function renderDiagnosticsSettingsGroup() {
  const enabled = state && state.diagnostics && state.diagnostics.enabled !== false;
  return '<div class="setting-group">' +
    '<div class="setting-group-head">Error reporting</div>' +
    '<div class="setting-row" style="padding: 8px 12px; align-items: flex-start;">' +
      '<label style="display: flex; align-items: center; gap: 10px; cursor: pointer;">' +
        '<input type="checkbox" ' + (enabled ? 'checked' : '') + ' onchange="toggleDiagnosticsFromSettings(this.checked)">' +
        '<span style="font-weight: 600;">Show the error-report banner</span>' +
      '</label>' +
      '<div class="setting-hint" style="margin-top: 6px; color: var(--text-12); font-size: calc(12px * var(--font-scale)); line-height: 1.5;">When a run hits an error, a banner appears with three buttons: <b>Share</b> (opens a pre-filled GitHub issue you review before submitting), <b>Don\\'t Share</b> (dismiss just this error), <b>Never Share</b> (turn off the banner — this checkbox flips back on). Nothing is ever sent without an explicit Share click. See the <a href="#" onclick="switchTab(\\'diagnostics\\'); return false;">Diagnostics tab</a> for the full error history.</div>' +
    '</div>' +
  '</div>';
}

async function toggleDiagnosticsFromSettings(enabled) {
  const path = enabled ? '/api/diagnostics/enable' : '/api/diagnostics/disable';
  try {
    const r = await fetch(BASE_PATH + path, { method: 'POST' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    refreshState();
    showToast(enabled ? 'Error-report banner enabled' : 'Error-report banner disabled', 'success');
  } catch (e) {
    showToast('Failed: ' + e.message, 'error');
  }
}

// Build the HTML for one settings row. Help + env-var name live inside a
// popover opened by the ⓘ button; Revert only renders when the field is
// overridden relative to env/default.
function fieldRow(path, label, extra) {
  if (!settingsData) return '';
  const f = settingsData.fields.find(x => x.path === path);
  if (!f) return '';
  extra = extra || {};
  const value = draftValue(path);
  const overridden = isOverriddenInForm(path);
  const dot = overridden ? '<span class="setting-dot" title="Overrides environment"></span>' : '';
  const hasPopover = !!(extra.hint || f.envVar);
  const helpOpen = openHelp.has(path);
  const infoBtn = hasPopover
    ? '<button type="button" class="setting-info' + (helpOpen ? ' open' : '') + '" onclick="toggleFieldHelp(\\'' + path + '\\')" title="Help">i</button>'
    : '';
  const popoverBody = (extra.hint ? escapeHtml(extra.hint) : '') +
    (f.envVar ? '<span class="env-tag">Env: ' + escapeHtml(f.envVar) + '</span>' : '');
  const popover = (hasPopover && helpOpen)
    ? '<div class="setting-help-popover open">' + popoverBody + '</div>'
    : '';

  const revertBtn = overridden
    ? '<button type="button" class="setting-revert" onclick="revertSettingValue(\\'' + path + '\\')">Revert</button>'
    : '';

  // Glue the (i) icon (and overridden-dot) to the last word of the label so
  // they wrap together rather than orphaning onto a new line below the text.
  const labelStr = String(label);
  const lastSpace = labelStr.lastIndexOf(' ');
  const labelHead = lastSpace > 0 ? labelStr.slice(0, lastSpace + 1) : '';
  const labelTail = lastSpace > 0 ? labelStr.slice(lastSpace + 1) : labelStr;
  const labelHtml = escapeHtml(labelHead) +
    '<span class="setting-label-tail">' + escapeHtml(labelTail) + dot + infoBtn + '</span>';

  // Variant C — booleans render as one inline cluster (checkbox-left + label),
  // not the label/input two-column grid. The (i) button lives inside <label>:
  // HTML5 suppresses label activation when clicking interactive descendants,
  // so the help popover opens without toggling the checkbox.
  if (f.type === 'boolean') {
    return '<div class="setting setting-bool" data-path="' + path + '">' +
      '<label class="setting-bool-cluster">' +
        '<input type="checkbox" ' + (value ? 'checked' : '') + ' onchange="setSettingValue(\\'' + path + '\\', this.checked)">' +
        '<span>' + escapeHtml(labelHead) + '<span class="setting-label-tail">' + escapeHtml(labelTail) + dot + infoBtn + '</span></span>' +
      '</label>' +
      revertBtn +
      popover +
    '</div>';
  }

  const sensitive = !!f.sensitive;
  const revealed = sensitive && revealedSensitive.has(path);
  const sensState = revealed ? 'shown' : 'hidden';
  let inputHtml;
  if (extra.options) {
    const options = extra.options.map(o => '<option value="' + o.value + '"' + (String(value) === String(o.value) ? ' selected' : '') + '>' + escapeHtml(o.label) + '</option>').join('');
    const cast = f.type === 'number' ? 'Number(this.value)' : 'this.value';
    inputHtml = '<select onchange="setSettingValue(\\'' + path + '\\', ' + cast + ')">' + options + '</select>';
  } else if (f.type === 'number') {
    const v = value == null ? '' : value;
    const suffixText = extra.unit ? unitSuffix(extra.unit, value) : '';
    const suffix = suffixText ? '<span class="input-suffix">' + escapeHtml(suffixText) + '</span>' : '';
    const inputEl = '<input type="number" value="' + v + '" oninput="setSettingValue(\\'' + path + '\\', this.value === \\'\\' ? null : Number(this.value))">';
    const inputCore = extra.prefix
      ? '<span class="input-with-prefix"><span class="input-prefix">' + escapeHtml(extra.prefix) + '</span>' + inputEl + '</span>'
      : inputEl;
    inputHtml = inputCore + suffix;
  } else if (extra.multiline) {
    const sensAttr = sensitive ? ' data-sensitive-state="' + sensState + '"' : '';
    inputHtml = '<textarea' + sensAttr + ' oninput="setSettingValue(\\'' + path + '\\', this.value)">' + escapeHtml(value || '') + '</textarea>';
  } else if (f.type === 'array') {
    // v2.12.0 (#148): text-input on the joined value; comma-or-space
    // split on change. The schema's validate rejects unknown tokens, so a
    // typo fails the save with an error toast. The split class uses a
    // literal space, not the whitespace escape: the regex sits inside a
    // client string inside PANEL_HTML, the escape lost both backslashes
    // to the two escape passes, and the class became comma-or-letter-s,
    // which split "epic-games" into "epic-game" and "steam" into "team"
    // (#173).
    const asStr = Array.isArray(value) ? value.join(', ') : '';
    inputHtml = '<input type="text" value="' + escapeHtml(asStr) + '" oninput="setSettingValue(\\'' + path + '\\', this.value.split(/[, ]+/).map(s => s.trim()).filter(Boolean))">';
  } else {
    const sensAttr = sensitive ? ' data-sensitive-state="' + sensState + '"' : '';
    inputHtml = '<input type="text"' + sensAttr + ' value="' + escapeHtml(value || '') + '" oninput="setSettingValue(\\'' + path + '\\', this.value)">';
  }
  // Sensitive fields get a Reveal/Hide toggle inside the input column so
  // the button stays grouped with the masked control rather than sliding
  // into the trailing Revert column. The masking is visual only — the
  // value is still in the DOM (it has to be, the user might edit it) —
  // protection is against shoulder-surfing / screenshots / screen-share.
  if (sensitive) {
    inputHtml += '<button type="button" class="setting-reveal" onclick="toggleRevealSensitive(\\'' + path + '\\')">' + (revealed ? 'Hide' : 'Reveal') + '</button>';
  }
  const inputClass = sensitive ? 'setting-input sensitive' : 'setting-input';

  return '<div class="setting" data-path="' + path + '">' +
    '<div class="setting-label">' + labelHtml + '</div>' +
    '<div class="' + inputClass + '">' + inputHtml + '</div>' +
    revertBtn +
    popover +
  '</div>';
}

// Per-service summary string shown when the accordion row is collapsed.
function serviceSummary(id) {
  if (!isServiceActiveForUI(id)) return 'Enable to configure.';
  const v = k => draftValue('services.' + id + '.' + k);
  switch (id) {
    case 'prime-gaming': {
      const t = v('timeLeftDays');
      return 'Redeem ' + (v('redeem') ? 'on' : 'off') +
        ' · DLC ' + (v('claimDlc') ? 'on' : 'off') +
        ' · Timeleft ' + (t == null ? 'none' : t + ' days');
    }
    case 'epic-games':
      return 'Mobile ' + (v('claimMobile') ? 'on' : 'off');
    case 'gog':
      return 'Newsletter ' + (v('keepNewsletter') ? 'keep' : 'unsubscribe');
    case 'steam':
      return 'Min rating ' + v('minRating') + ' · Min price $' + v('minPrice');
    case 'microsoft': {
      const w = draftValue('scheduler.msScheduleHours') || 0;
      const s = draftValue('scheduler.msScheduleStart') || 0;
      if (!w) return 'Runs immediately · desktop + mobile sessions';
      const fmt = h => String(h).padStart(2, '0') + ':00';
      return 'Window ' + fmt(s) + ' → ' + fmt((Number(s) + Number(w)) % 24) + ' · desktop + mobile';
    }
    case 'aliexpress':
      return 'Daily check-in coins · mobile site';
    case 'joybuy':
      return 'Daily check-in JoyPoints · mobile site';
    default:
      return '';
  }
}

// Services whose Active toggle controls more than one underlying site.
// Microsoft desktop + mobile share everything — settings, credentials, claim
// script (microsoft.js runs both sessions internally). We present them as a
// single service in the Settings UI but keep two session cards in the
// Sessions tab for per-session login-state visibility. Sourced from the
// registry's linkedWith pointers (Phase 0 of #11) so adding a new linked
// sub-service is one field on its parent entry.
const LINKED_ACTIVE = ${JSON.stringify(getLinkedActiveMap())};

// Settings-tab service rows derived from the registry (Phase 0 of #11).
// Microsoft's MS_SCHEDULE_ fields are rendered under its row even though
// their config paths live under scheduler.* — they're flagged
// schedulerScope on the registry's configFields and getServiceRows
// preserves the full path. Sub-services (microsoft-mobile) are rolled into
// their parent row via the registry's linkedWith pointer. This block is
// inside PANEL_HTML so the server pre-computes the array as a JSON
// literal (see the assignment below) — a literal getServiceRows call
// here would reference a Node-only symbol that doesn't exist in the
// browser. NOTE: do not write a server-substitution placeholder inside
// any comment in this file. Even inside // single-line comments, Node
// parses the surrounding PANEL_HTML template literal eagerly and crashes.
const SERVICE_ROWS = ${JSON.stringify(getServiceRows())};

function serviceRow(entry) {
  const active = isServiceActiveForUI(entry.id);
  const hasFields = entry.fields.length > 0;
  const open = active && openServices.has(entry.id) && hasFields;
  const caret = open ? '▾' : '▸';
  const subtitleHtml = (open && entry.subtitle)
    ? '<div class="svc-subtitle">' + escapeHtml(entry.subtitle) + '</div>'
    : '';
  const body = open
    ? '<div class="svc-body open">' + subtitleHtml + entry.fields.map(f => fieldRow(f[0], f[1], f[2])).join('') + '</div>'
    : '';
  const expandable = active && hasFields;
  const onclick = expandable ? 'onclick="toggleServiceBody(\\'' + entry.id + '\\')"' : '';
  const countLabel = hasFields
    ? '<span class="svc-count">' + entry.fields.length + ' setting' + (entry.fields.length === 1 ? '' : 's') + ' ' + (open ? '▾' : '▸') + '</span>'
    : '';
  const versionLabel = entry.version ? '<span class="svc-version">v' + escapeHtml(entry.version) + '</span>' : '';
  return '<div class="svc-row' + (active ? '' : ' inactive') + (expandable ? ' expandable' : '') + '">' +
    '<div class="svc-head">' +
      '<label class="svc-toggle" title="' + (active ? 'Active' : 'Inactive') + '" aria-label="' + (active ? 'Disable' : 'Enable') + ' ' + escapeHtml(entry.title) + '">' +
        '<input type="checkbox" ' + (active ? 'checked' : '') +
          ' onchange="setActiveService(\\'' + entry.id + '\\', this.checked)">' +
        '<span class="svc-toggle-track"><span class="svc-toggle-thumb"></span></span>' +
      '</label>' +
      '<button type="button" class="svc-expand" ' + onclick + (expandable ? '' : ' disabled') + '>' +
        '<span class="svc-caret' + (expandable ? '' : ' svc-caret-disabled') + '">' + caret + '</span>' +
        '<span class="svc-name-line">' +
          '<span class="svc-name">' + escapeHtml(entry.title) + '</span>' +
          (expandable ? countLabel : '') +
          versionLabel +
        '</span>' +
        '<span class="svc-summary">' + escapeHtml(serviceSummary(entry.id)) + '</span>' +
      '</button>' +
    '</div>' +
    body +
  '</div>';
}

// Decompose loopSeconds into days/hours/minutes for the composite input.
// Sub-minute residue is reported in the summary so the user knows touching
// any field will round to a whole minute.
function decomposeLoopSeconds(loop) {
  loop = Math.max(0, Math.floor(Number(loop) || 0));
  return {
    days: Math.floor(loop / 86400),
    hours: Math.floor((loop % 86400) / 3600),
    minutes: Math.floor((loop % 3600) / 60),
    seconds: loop % 60,
  };
}

function formatIntervalPretty(loop, fromCompletion) {
  loop = Math.max(0, Math.floor(Number(loop) || 0));
  if (loop <= 0) {
    return fromCompletion ? '· disabled' : '· once daily at start time';
  }
  const p = decomposeLoopSeconds(loop);
  const parts = [];
  if (p.days)    parts.push(p.days + 'd');
  if (p.hours)   parts.push(p.hours + 'h');
  if (p.minutes) parts.push(p.minutes + 'm');
  if (p.seconds) parts.push(p.seconds + 's');
  let txt = '· every ' + parts.join(' ') + ' (' + loop + 's)';
  if (p.seconds) txt += ' — touching a field rounds to the minute';
  return txt;
}

// Stash the previous start time when toggling to from-completion mode so
// flipping back restores it instead of forcing the user to re-enter.
let _stashedStartTime = '';

function setScheduleMode(fromCompletion) {
  const cur = draftValue('scheduler.dailyStartTime') || '';
  if (fromCompletion) {
    if (cur) _stashedStartTime = cur;
    setSettingValue('scheduler.dailyStartTime', '');
  } else {
    const restore = _stashedStartTime || cur || '08:00';
    setSettingValue('scheduler.dailyStartTime', restore);
  }
  paintSettings();
}

function setIntervalPart(part, raw) {
  const n = Math.max(0, Math.floor(Number(raw) || 0));
  const cur = Number(draftValue('scheduler.loopSeconds')) || 0;
  const p = decomposeLoopSeconds(cur);
  if (part === 'days') p.days = n;
  else if (part === 'hours') p.hours = n;
  else if (part === 'minutes') p.minutes = n;
  const total = p.days * 86400 + p.hours * 3600 + p.minutes * 60;
  setSettingValue('scheduler.loopSeconds', total);
  // Update the live summary in place so the user sees the recomposed value
  // without losing input focus to a full repaint.
  const summary = document.getElementById('schedIntervalSummary');
  if (summary) {
    const fromCompletion = !(draftValue('scheduler.dailyStartTime') || '');
    summary.textContent = formatIntervalPretty(total, fromCompletion);
  }
}

// Toggle a single day (0=Sun … 6=Sat) in the dailyStartDays draft value.
// Reads current draft (falling back to effective value from the schema
// default of [0..6]), flips the bit for the passed day, and writes back.
// Called by the 7-checkbox row in the anchored-mode scheduler settings.
// Note: NO backticks in this comment — this function lives inside the
// PANEL_HTML template literal, so a backtick would terminate the string.
function toggleScheduleDay(day) {
  const current = draftValue('scheduler.dailyStartDays');
  const arr = Array.isArray(current) ? current.slice() : [0, 1, 2, 3, 4, 5, 6];
  const idx = arr.indexOf(day);
  if (idx >= 0) arr.splice(idx, 1);
  else { arr.push(day); arr.sort((a, b) => a - b); }
  setSettingValue('scheduler.dailyStartDays', arr);
  // Repaint just this row to reflect the new checked state + potential
  // empty-mask warning without losing focus elsewhere in the form.
  paintSettings();
}

function renderSchedulerSection() {
  const startTime = draftValue('scheduler.dailyStartTime') || '';
  const loop = Number(draftValue('scheduler.loopSeconds')) || 0;
  const fromCompletion = !startTime;
  const p = decomposeLoopSeconds(loop);
  const pretty = formatIntervalPretty(loop, fromCompletion);
  const startOverridden = isOverriddenInForm('scheduler.dailyStartTime');
  const loopOverridden = isOverriddenInForm('scheduler.loopSeconds');
  const daysOverridden = isOverriddenInForm('scheduler.dailyStartDays');
  const startDot = startOverridden ? '<span class="setting-dot" title="Overrides environment"></span>' : '';
  const loopDot = loopOverridden ? '<span class="setting-dot" title="Overrides environment"></span>' : '';
  const daysDot = daysOverridden ? '<span class="setting-dot" title="Overrides environment"></span>' : '';
  const startRevert = startOverridden ? '<button type="button" class="setting-revert" onclick="revertSettingValue(\\'scheduler.dailyStartTime\\')">Revert</button>' : '';
  const loopRevert = loopOverridden ? '<button type="button" class="setting-revert" onclick="revertSettingValue(\\'scheduler.loopSeconds\\')">Revert</button>' : '';
  const daysRevert = daysOverridden ? '<button type="button" class="setting-revert" onclick="revertSettingValue(\\'scheduler.dailyStartDays\\')">Revert</button>' : '';

  const daysRaw = draftValue('scheduler.dailyStartDays');
  const daysArr = Array.isArray(daysRaw) ? daysRaw : [0, 1, 2, 3, 4, 5, 6];
  const daySet = new Set(daysArr);
  const emptyMask = daysArr.length === 0;
  const dayLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const daysRow = fromCompletion ? '' : (
    '<div class="setting" data-path="scheduler.dailyStartDays">' +
      '<div class="setting-label">Run on days' + daysDot + '</div>' +
      '<div class="setting-input">' +
        '<div class="days-of-week-row">' +
          dayLabels.map((name, i) =>
            '<label class="dow-checkbox">' +
              '<input type="checkbox" ' + (daySet.has(i) ? 'checked' : '') +
                ' onchange="toggleScheduleDay(' + i + ')">' +
              '<span>' + name + '</span>' +
            '</label>'
          ).join('') +
        '</div>' +
        '<div class="setting-help-inline" style="margin-top:6px">Uncheck days to skip. Default: all days (backward-compatible). At least one day required.</div>' +
        (emptyMask ? '<div class="settings-error" style="margin-top:6px">At least one day must be selected — the scheduler is disabled with an empty mask.</div>' : '') +
      '</div>' +
      daysRevert +
    '</div>'
  );

  const startTimeRow = fromCompletion ? '' : (
    '<div class="setting" data-path="scheduler.dailyStartTime">' +
      '<div class="setting-label">Start time' + startDot + '</div>' +
      '<div class="setting-input">' +
        '<input type="time" value="' + escapeHtml(startTime) +
          '" onchange="if(this.value) _stashedStartTime = this.value; setSettingValue(\\'scheduler.dailyStartTime\\', this.value)"' +
          ' onblur="paintSettings()">' +
      '</div>' +
      startRevert +
    '</div>'
  );

  return '<div class="settings-pane-title">Scheduler</div>' +
    '<div class="setting-help-inline" style="margin-bottom:14px">' +
      'Drives the main claim chain — Prime, Epic, GOG, Steam, Ubisoft, AliExpress. Microsoft Rewards has its own independent schedule under Services → Microsoft Rewards.' +
    '</div>' +
    '<div class="setting setting-bool">' +
      '<label class="setting-bool-cluster">' +
        '<input type="checkbox" ' + (fromCompletion ? 'checked' : '') +
          ' onchange="setScheduleMode(this.checked)">' +
        '<span>Run interval after each completion <span class="muted">(no fixed clock time — drifts by run duration)</span></span>' +
      '</label>' +
    '</div>' +
    startTimeRow +
    daysRow +
    '<div class="setting" data-path="scheduler.loopSeconds">' +
      '<div class="setting-label">Interval' + loopDot + '</div>' +
      '<div class="setting-input setting-interval-grid">' +
        '<input type="number" min="0" max="365" value="' + p.days + '" oninput="setIntervalPart(\\'days\\', this.value)">' +
        '<span class="interval-unit">days</span>' +
        '<input type="number" min="0" max="23" value="' + p.hours + '" oninput="setIntervalPart(\\'hours\\', this.value)">' +
        '<span class="interval-unit">hours</span>' +
        '<input type="number" min="0" max="59" value="' + p.minutes + '" oninput="setIntervalPart(\\'minutes\\', this.value)">' +
        '<span class="interval-unit">minutes</span>' +
        '<span class="interval-summary" id="schedIntervalSummary">' + escapeHtml(pretty) + '</span>' +
      '</div>' +
      loopRevert +
    '</div>' +
    fieldRow('scheduler.startJitterMinutes', 'Random start delay (minutes)',
      { hint: 'Adds a random 0 to N minute delay to every scheduled claim-chain start, so runs do not begin at the same clock minute each day. 0 = off. Microsoft Rewards already picks a random time inside its own window. Not applied in legacy combined mode (no start time or interval set, MS window set).' }) +
    fieldRow('scheduler.runOnStartup', 'Run on startup',
      { hint: 'Fire a claim run once when the panel finishes its boot session-check. "One-shot" terminates the container after the run completes — useful with Sablier scale-to-zero or cron-driven docker start/stop.',
        options: [
          { value: 0, label: 'Off' },
          { value: 1, label: 'Run on startup' },
          { value: 2, label: 'One-shot (run + exit)' },
        ] });
}

function paintSettings() {
  const view = document.getElementById('settingsView');
  if (!view || !settingsData) return;

  // Appearance is rendered by its own module (/ui/appearance.js) and saves
  // through /api/themes, not the Save/Discard footer.
  if (currentSettingsSection === 'appearance') {
    view.innerHTML = '<div id="appearanceRoot"><div class="settings-pane-title">Appearance</div><div class="ap-loading">Loading themes…</div></div>';
    updateSettingsFooter();
    if (window.fgcAppearance) window.fgcAppearance.mount(document.getElementById('appearanceRoot'));
    return;
  }

  let html = '';
  if (currentSettingsSection === 'scheduler') {
    html = renderSchedulerSection();
  } else if (currentSettingsSection === 'notifications') {
    html =
      '<div class="settings-pane-title">Notifications' +
        '<span class="spacer"></span>' +
        '<button class="btn btn-check-all" onclick="testNotify()" id="btnTestNotify">Send test</button>' +
      '</div>' +
      settingGroup('Destinations',
        fieldRow('notifications.notify', 'Apprise URL(s)',
          { multiline: true, hint: 'One URL per line (or comma-separated). Examples: pover://token@user, tgram://botid/chatid.' }) +
        fieldRow('notifications.notifyTitle', 'Title prefix') +
        fieldRow('notifications.attachScreenshots', 'Attach screenshot to failures',
          { hint: 'When a claim fails, attach the most recent .png from data/screenshots/ to the notification. Off if you prefer to keep notifications text-only (privacy or bandwidth).' })
      ) +
      settingGroup('Verbosity',
        fieldRow('notifications.notifyLevel', 'Notification level',
          { options: [
              { value: 'all',     label: 'All — every claim, captcha, error, and watcher event' },
              { value: 'actions', label: 'Actions Required — login issues, captchas, errors, watcher new-items, redeem reminders (silences per-run summaries when nothing needed your attention)' },
              { value: 'digest',  label: 'Digest — buffer per-run summaries into one daily message; actions still fire real-time' },
              { value: 'off',     label: 'Off — silence all notifications' },
            ],
            hint: 'Default is All. Choose Actions Required to skip the per-run "X claimed, Y already owned" summary on uneventful runs while keeping anything that asks you to do something. Digest goes further: it buffers those per-run summaries in data/notification-digest.json and dispatches one aggregated notification per day at the hour you set below — noise-reducer for users with many active services running daily. Off silences everything globally — captchas + login errors included.' }) +
        fieldRow('notifications.digestHour', 'Digest hour (local 0-23)',
          { hint: 'Only consulted when Notification level = Digest. Hour of the local day when the aggregated summary fires. Default 8 (breakfast). Buffer persists across container restarts, so a mid-day restart does not lose accumulated summaries. If you also want the outstanding-Alerts hint appended, the digest body pulls that count from the Alerts tab at flush time.' }) +
        fieldRow('notifications.captchaPriority', 'Captcha priority',
          { options: [
              { value: 'low',       label: 'Low' },
              { value: 'moderate',  label: 'Moderate' },
              { value: 'normal',    label: 'Normal' },
              { value: 'high',      label: 'High (default — punches through DnD)' },
              { value: 'emergency', label: 'Emergency (Pushover requires acknowledgment)' },
            ],
            hint: 'Priority sent with captcha alerts (apprise --priority). Captchas are time-sensitive — Epic / GOG / AliExpress iframes time out within minutes — so High is the default to break through Do-Not-Disturb on Pushover and similar notifiers. Lower it to Normal if these wake you up too often.' })
      ) +
      settingGroup('Panel link',
        fieldRow('panel.publicUrl', 'Public URL',
          { hint: 'External URL used in notifications so tap-targets land on the panel.' }) +
        fieldRow('panel.externalLinkMode', 'External link behavior',
          { options: [
              { value: 'auto',     label: 'Auto — new tab when panel is top-level, break out of iframe when embedded in a dashboard' },
              { value: 'same-tab', label: 'Same tab — always navigate the top window (replaces the current page)' },
              { value: 'new-tab',  label: 'New tab — always open in a new tab (may fail if your dashboard iframe sandboxes them)' },
            ],
            hint: 'Controls how Discoveries-tab links, GitHub footer links, and site shortcuts open. Default Auto detects iframe embedding and adapts. Override if Auto doesn\\'t fit your setup — e.g. you\\'re running the panel inside an iframe but want same-tab navigation anyway.' })
      ) +
      renderDiagnosticsSettingsGroup();
  } else if (currentSettingsSection === 'services') {
    // Three-way split by row category (set by getServiceRows in
    // src/sites.js): 'game' (claims free games — writes a claim DB),
    // 'points' (collects points/coins for redemption), 'watch'
    // (notify-only watcher).
    const gameRows   = SERVICE_ROWS.filter(r => r.category === 'game');
    const pointRows  = SERVICE_ROWS.filter(r => r.category === 'points');
    const watchRows  = SERVICE_ROWS.filter(r => r.category === 'watch');
    let svcInner = '';
    if (gameRows.length) {
      svcInner += '<div class="svc-section-header">Game Collectors</div>';
      svcInner += gameRows.map(serviceRow).join('');
    }
    if (pointRows.length) {
      svcInner += '<div class="svc-section-header">Point Collectors</div>';
      svcInner += pointRows.map(serviceRow).join('');
    }
    if (watchRows.length) {
      svcInner += '<div class="svc-section-header">Notify-Only Collectors</div>';
      svcInner += watchRows.map(serviceRow).join('');
    }
    html = '<div class="settings-pane-title">Services</div>' +
      '<div class="svc-list">' +
        svcInner +
      '</div>';
  } else if (currentSettingsSection === 'webui') {
    html = renderWebUiAuthSection();
  } else if (currentSettingsSection === 'advanced') {
    // Order reflects what someone opening Advanced is usually there for:
    // first timeouts (most common debug tweak), then dry-run / recording,
    // then viewport.
    html =
      '<div class="settings-pane-title">Advanced</div>' +
      settingGroup('Timeouts',
        fieldRow('advanced.timeoutSec',      'Default timeout (seconds)', { unit: 'seconds', hint: 'Applies to Playwright page operations.' }) +
        fieldRow('advanced.loginTimeoutSec', 'Login timeout (seconds)',   { unit: 'seconds', hint: 'Separate timeout used during the login flow.' })
      ) +
      settingGroup('Debug',
        fieldRow('advanced.dryrun', 'Dry run — skip actual claiming',     { hint: 'Runs the claim pipeline without actually claiming anything. Useful for testing.' }) +
        fieldRow('advanced.record', 'Record HAR + video for debugging',   { hint: 'Writes per-run .webm + .har to data/record/. Heavier runs.' })
      ) +
      settingGroup('Viewport',
        fieldRow('advanced.width',  'Browser viewport width') +
        fieldRow('advanced.height', 'Browser viewport height')
      ) +
      settingGroup('Logs',
        fieldRow('advanced.runHistoryMax', 'Past runs to retain', { unit: 'runs', hint: 'How many completed runs to keep in data/runs.json for the Logs tab Past-runs picker. Older entries are trimmed when this limit is exceeded. Higher = longer history but bigger file (~50 KB per run on average).' }) +
        fieldRow('advanced.recentClaimsLimit', 'Recent claims to show on Stats tab', { unit: 'claims', hint: 'How many entries to load into the Stats tab\\'s Recent claims list. Underlying per-service claim DBs always retain everything — this only controls how many surface in the panel. Default 200 covers ~2-3 months of typical activity; raise to 500 (the hard ceiling) if you check the panel monthly or less.' })
      ) +
      // v2.12.0 (#148 @DoSpamu): Steam-lookup quality filter — opt-in
      // pre-claim gate that skips games below a score threshold or price
      // floor. Uses Steam as the single quality signal source across all
      // enabled claim scripts. See src/quality-lookup.js + CHANGELOG.
      settingGroup('Quality filter (Steam-lookup)',
        fieldRow('quality.enabled', 'Enable quality filter',
          { hint: 'When on, each claim script listed in "Applies to" below consults Steam for the game\\'s user-review score, Metacritic score, and base price before claiming. Skips games below your thresholds. Default OFF — existing deploys keep claiming everything as they always have.' }) +
        fieldRow('quality.appliesTo', 'Applies to (comma-separated)',
          { hint: 'Which claim scripts consult the gate. Comma-separated ids from: epic-games, gog, steam, prime-gaming, fab. Leave empty to disable the gate everywhere (extra safety belt even when enabled=true).' }) +
        fieldRow('quality.minScore', 'Minimum score (0-10)',
          { hint: 'Skip games whose LOWER of {review-%/10, Metacritic/10} falls below this. Default 5 = skip only the clearly-bad ones. 8 = strict (skips lots of decent indies too). If neither score is available, the score gate is skipped for that game.' }) +
        fieldRow('quality.minBasePrice', 'Minimum base price (USD)',
          { hint: 'Skip games whose base (non-sale) price is at or below this. Also skips permanently-free-to-play games (which fill your library without ever being games you\\'d otherwise buy). Default $2 = catches shovelware with no reviews.' }) +
        fieldRow('quality.skipUnmatched', 'Skip games with no Steam page',
          { hint: 'Off (default): games not found on Steam pass through. On: skip them. Non-Steam-exclusive titles that Steam simply doesn\\'t list are typically low-quality outliers, but the safe default is to not skip on absence.' })
      );
  }

  // Slot the dot/revert legend underneath whichever pane-title the
  // section rendered (Scheduler / Notifications / Services / Advanced).
  // First closing div after settings-pane-title is the title's close
  // tag — inject right after it. Regex built via RegExp constructor so
  // the backslashes in [\s\S] survive the outer PANEL_HTML template-
  // literal evaluation (a literal /[\s\S]/ would have its escapes eaten
  // and match only [sS] chars in the browser).
  const legend = '<div class="settings-pane-legend">' +
    '<span class="setting-dot"></span> = field is overridden from default. Click <b>Revert</b> next to a field to restore.' +
    '</div>';
  const titleEndRe = new RegExp('(<div class="settings-pane-title"[\\\\s\\\\S]*?</div>)');
  html = html.replace(titleEndRe, '$1' + legend);

  view.innerHTML = html;
  updateSettingsFooter();
}

// Environment (read-only) table. Credentials are hidden by default and need
// an explicit reveal click, which shows only the last 4 chars.
let envRevealed = false;
async function loadEnvTable(reveal) {
  const mount = document.getElementById('envView');
  if (!mount) return;
  try {
    const r = await api('GET', '/env' + (reveal ? '?reveal=1' : ''));
    const entries = (r && r.env) || [];
    // Group by category, preserving declaration order within each category.
    const catOrder = [];
    const byCat = {};
    for (const e of entries) {
      if (!byCat[e.category]) { byCat[e.category] = []; catOrder.push(e.category); }
      byCat[e.category].push(e);
    }
    const catLabel = { panel: 'Panel infrastructure', paths: 'Data paths', credentials: 'Credentials', runtime: 'Locale &amp; timezone', overrides: 'Per-service URL overrides', scheduler: 'Scheduler', github: 'GitHub integration', debug: 'Debug / runtime' };
    const rows = [];
    for (const cat of catOrder) {
      rows.push('<tr class="cat-row"><td colspan="3">' + escapeHtml(catLabel[cat] || cat) + '</td></tr>');
      let lastGroup = null;
      for (const e of byCat[cat]) {
        if (e.group && e.group !== lastGroup) {
          rows.push('<tr class="group-row"><td colspan="3">' + escapeHtml(e.group) + '</td></tr>');
          lastGroup = e.group;
        }
        const name = '<span class="env-name">' + escapeHtml(e.env) + '</span>';
        let valueCell;
        if (!e.set) {
          valueCell = '<span class="env-unset">unset</span>';
        } else if (e.sensitive && !reveal) {
          valueCell = '<span class="env-set-badge">set (hidden)</span>';
        } else if (e.sensitive && reveal) {
          valueCell = '<span class="env-masked">' + escapeHtml(e.value || '') + '</span>';
        } else {
          valueCell = '<span class="env-value">' + escapeHtml(e.value || '') + '</span>';
        }
        const labelCell = escapeHtml(e.label) +
          (e.note ? '<div class="env-note">' + escapeHtml(e.note) + '</div>' : '');
        const rowClass = 'data-row' + (e.group ? ' grouped' : '');
        rows.push('<tr class="' + rowClass + '"><td>' + name + '</td><td>' + labelCell + '</td><td>' + valueCell + '</td></tr>');
      }
    }
    mount.innerHTML = '<table class="env-table">' +
      '<thead><tr><th>Variable</th><th>Purpose</th><th>Value</th></tr></thead>' +
      '<tbody>' + rows.join('') + '</tbody>' +
    '</table>';
  } catch (e) {
    mount.innerHTML = '<div class="stats-empty">Failed to load env: ' + escapeHtml(e.message) + '</div>';
  }
}

async function toggleRevealEnv() {
  // Previously wrapped in confirm() — iPad Safari sometimes silently blocks
  // modal confirm() dialogs fired from click handlers (especially after any
  // browser restart), so the reveal appeared to "not work". The warning now
  // lives inline in the Environment header sub-text; tapping the button
  // flips state directly.
  const btn = document.getElementById('btnRevealCreds');
  envRevealed = !envRevealed;
  if (btn) btn.textContent = envRevealed ? 'Hide credentials' : 'Reveal credentials';
  await loadEnvTable(envRevealed);
}

function setSettingValue(path, value) {
  const f = settingsData.fields.find(x => x.path === path);
  if (!f) return;
  // If the draft matches what's already effective AND there's no existing
  // app override, treat as "no change" and drop the dirty entry.
  if (!f.overridden && value !== null && String(value) === String(f.effective)) {
    delete settingsDirty[path];
  } else {
    settingsDirty[path] = value;
  }
  updateSettingsFooter();
  // Repaint whenever a service's Active flag flips so sub-flags appear or
  // disappear (progressive disclosure). Skip for other paths so text inputs
  // don't lose focus mid-typing.
  if (/^services\\.[^.]+\\.active$/.test(path)) paintSettings();
}

async function setActiveService(id, nextActive) {
  const sites = LINKED_ACTIVE[id] || [id];
  // Previously gated deactivation behind a native confirm() dialog when
  // the service had claim history. That dialog was informational-only
  // ("history is preserved; scheduled runs will skip") and not a
  // destructive-action gate — but native confirm() is fragile across
  // browser contexts (silently auto-cancels under pop-up blocker
  // settings, prior "block dialogs" choices, or noVNC-iframe contexts),
  // and a silent auto-cancel produced exactly the symptom feldorn
  // reported on a service with history (Microsoft Rewards): toggle
  // visually shifts to off then reverts to on, Save button doesn't
  // activate. The Save button is already the explicit commit gate —
  // toggling off only stages a dirty patch, the user has to click
  // Save to persist. So the confirm() was a redundant UI barrier
  // that introduced a real failure mode. Dropped.
  for (const siteId of sites) setSettingValue('services.' + siteId + '.active', nextActive);
  paintSettings();
}

function revertSettingValue(path) {
  const f = settingsData.fields.find(x => x.path === path);
  if (!f) return;
  if (f.overridden) {
    // Remove the on-disk override — queue a null patch.
    settingsDirty[path] = null;
  } else {
    // Just drop any in-flight edit.
    delete settingsDirty[path];
  }
  paintSettings();
}

function updateSettingsFooter() {
  const footer = document.getElementById('settingsFooter');
  const counter = document.getElementById('dirtyCount');
  if (!footer || !counter) return;
  const n = Object.keys(settingsDirty).length;
  if (n === 0) {
    footer.style.display = 'none'; // idle → footer disappears entirely
  } else {
    footer.style.display = 'flex';
    counter.textContent = n + ' unsaved change' + (n === 1 ? '' : 's');
  }
  // Per-section dirty counts surfaced as a badge on each sidebar rail
  // button (feedback item #11). Bucket dirty paths to sections via path
  // prefix; panel.X paths live on the Notifications page so they count there.
  const sectionCounts = { scheduler: 0, notifications: 0, services: 0, advanced: 0 };
  for (const path of Object.keys(settingsDirty)) {
    if (path.startsWith('scheduler.')) sectionCounts.scheduler++;
    else if (path.startsWith('notifications.') || path.startsWith('panel.')) sectionCounts.notifications++;
    else if (path.startsWith('services.')) sectionCounts.services++;
    else if (path.startsWith('advanced.') || path.startsWith('quality.')) sectionCounts.advanced++;
  }
  document.querySelectorAll('.settings-rail .rail-btn').forEach(b => {
    const section = b.dataset.section;
    const c = sectionCounts[section] || 0;
    const existing = b.querySelector('.rail-dirty-badge');
    if (c > 0) {
      if (existing) existing.textContent = String(c);
      else {
        const badge = document.createElement('span');
        badge.className = 'rail-dirty-badge';
        badge.textContent = String(c);
        b.appendChild(badge);
      }
    } else if (existing) {
      existing.remove();
    }
  });
}

function discardSettings() {
  settingsDirty = {};
  paintSettings();
}

async function saveSettings() {
  const btn = document.getElementById('btnSaveSettings');
  if (!btn) return;
  // One-shot gate: if this save would set scheduler.runOnStartup to 2,
  // the panel terminates after the next claim run completes — the user
  // would lose UI access until something restarts the container. The only
  // recovery paths are external (env override, edit data/config.json, or
  // change the dropdown back before the run finishes), so confirm
  // explicitly and surface the NOTIFY warning if no apprise URL is set.
  if (Number(settingsDirty['scheduler.runOnStartup']) === 2) {
    const notifyVal = (settingsDirty['notifications.notify'] !== undefined
      ? settingsDirty['notifications.notify']
      : (settingsData && (settingsData.effective.notifications || {}).notify)) || '';
    const notifyWarn = notifyVal.trim()
      ? ''
      : '\\n\\nNOTIFY is empty — no apprise URL is configured, so you will not be notified about claim results before the container exits. Set Notifications → Apprise URL(s) first if you want post-exit visibility.';
    const msg = 'Confirm: switch to One-shot (run + exit)?\\n\\n' +
      'After saving, the next container start will fire a claim run and then terminate the panel. The panel will be unreachable until something restarts the container (Sablier traffic, cron docker start, manual docker compose up, etc.).\\n\\n' +
      'To revert, you must either:\\n' +
      '  • Restart the container and change the setting via the panel before the claim run finishes (race), or\\n' +
      '  • Edit data/config.json on disk and remove the scheduler.runOnStartup key, or\\n' +
      '  • Set RUN_ON_STARTUP=0 in environment AND remove the data/config.json override (env alone is not enough — saved settings win).' +
      notifyWarn +
      '\\n\\nProceed?';
    if (!confirm(msg)) {
      // Abort save without resetting the dirty flag — user can revert
      // the dropdown via the Discard button or the Revert link.
      return;
    }
  }
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    const res = await api('PUT', '/config', settingsDirty);
    if (res && res.errors) {
      showToast('Some changes failed: ' + res.errors.map(e => e.path + ' (' + e.error + ')').join('; '), 'error', 6000);
      return;
    }
    settingsData = res;
    settingsDirty = {};
    paintSettings();
    showToast('Settings saved. Scheduler changes apply after a restart.', 'success');
    // Refresh the shared state so Sessions, Schedule, Stats, and any
    // other tab that reads from in-memory state reflects the new
    // effective config immediately rather than waiting for the next
    // 10-second poll. refreshState also calls render, so the Sessions
    // card grid, Watchers section, and Available drawer all reconcile
    // in one round trip; tabs that derive from state only on entry
    // pick it up the next time they open.
    await refreshState();
  } catch (e) {
    showToast('Save failed: ' + (e && e.message || 'unknown error'), 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save';
  }
}

async function testNotify() {
  const btn = document.getElementById('btnTestNotify');
  if (!btn) return;
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    const res = await api('POST', '/notifications/test');
    if (res && res.ok) showToast('Test notification sent', 'success');
    else showToast('Test failed: ' + (res && res.error || 'unknown error'), 'error', 6000);
  } catch (e) {
    showToast('Test failed: ' + e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}

function relativeTime(dtStr) {
  if (!dtStr) return '';
  const d = new Date(String(dtStr).replace(' ', 'T'));
  if (!Number.isFinite(d.getTime())) return dtStr;
  const diff = Date.now() - d.getTime();
  const abs = Math.abs(diff);
  const mins = Math.floor(abs / 60000);
  if (mins < 1) return 'just now';
  const prefix = diff < 0 ? 'in ' : '';
  const suffix = diff < 0 ? ''   : ' ago';
  if (mins < 60) {
    if (prefix && mins >= 2) {
      // "in 1h 15m" reads better than "in 75m" — combine hours + minutes for near-future.
      return prefix + mins + 'm' + suffix;
    }
    return prefix + mins + 'm' + suffix;
  }
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) {
    if (prefix) {
      const rem = mins - hrs * 60;
      return prefix + hrs + 'h' + (rem ? ' ' + rem + 'm' : '') + suffix;
    }
    return hrs + 'h ago';
  }
  const days = Math.floor(hrs / 24);
  if (days < 30) return prefix + days + 'd' + suffix;
  const months = Math.floor(days / 30);
  if (months < 12) return prefix + months + 'mo' + suffix;
  return prefix + Math.floor(months / 12) + 'y' + suffix;
}

// Unified timestamp formatter.
//   style 'relative' → "2d ago" (via relativeTime)
//   style 'short'    → "YYYY-MM-DD HH:MM" (trims seconds + milliseconds)
// Uses slice(0, 16) rather than a \d regex — PANEL_HTML is itself a backtick
// template literal, and "\d" inside it is treated as an unknown escape and
// stripped, producing /^(d{4}-...)/ which never matches.
function formatTimestamp(ts, style) {
  if (!ts) return '';
  if (style === 'relative') return relativeTime(ts);
  return String(ts).replace('T', ' ').slice(0, 16);
}

// HTML+CSS 30-day bar chart. An earlier SVG version used
// preserveAspectRatio="none" to stretch bars to fill the container width,
// which also stretched the axis text glyphs horizontally — the bug the user
// reported as "font stretching". Pure HTML sidesteps that entirely: bars flex
// to fit, labels render at natural font metrics.
function renderDailyChart(daily) {
  if (!daily.length) return '<div class="stats-empty">No data yet.</div>';
  const rawMax = Math.max.apply(null, daily.map(d => d.count).concat(0));
  const step = rawMax <= 4 ? 1 : rawMax <= 10 ? 2 : rawMax <= 20 ? 5 : rawMax <= 50 ? 10 : 20;
  const yMax = Math.max(step, Math.ceil(rawMax / step) * step);
  const yTicks = [];
  for (let v = 0; v <= yMax; v += step) yTicks.push('<span>' + v + '</span>');
  // Native tooltip uses &#10; for line breaks so each "Service: Title" lands on
  // its own row. Each line is escaped first; the entity is appended after so
  // it survives as a real newline when the browser parses the title attribute.
  const escAttr = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const bars = daily.map(d => {
    const pct = (d.count / yMax) * 100;
    const cls = d.count === 0 ? ' zero' : '';
    const lines = [d.date + ': ' + d.count].concat(
      (d.items || []).map(it => (it.serviceName || it.service) + ': ' + it.title)
    );
    const tip = lines.map(escAttr).join('&#10;');
    return '<div class="bar' + cls + '" style="height:' + pct + '%" title="' + tip + '"></div>';
  }).join('');
  // Weekly ticks anchored at today's right edge. Empty xtick slots keep each
  // bar column aligned with its flex cell (preserving 1:1 bar<->label mapping).
  const labelIdx = new Set();
  for (let i = daily.length - 1; i >= 0; i -= 7) labelIdx.add(i);
  const xLabels = daily.map((_, i) => {
    const md = labelIdx.has(i) ? daily[i].date.slice(5) : '';
    return '<span class="xtick">' + md + '</span>';
  }).join('');
  return '<div class="chart-plot">' +
    '<div class="chart-y-axis">' + yTicks.join('') + '</div>' +
    '<div class="chart-area">' +
      '<div class="chart-bars">' + bars + '</div>' +
      '<div class="chart-x-axis">' + xLabels + '</div>' +
    '</div>' +
  '</div>';
}

async function renderStatsTab() {
  const kpis = document.getElementById('statsKpis');
  const table = document.getElementById('statsTable');
  const chartArea = document.getElementById('chartArea');
  const chartSectionTitle = document.getElementById('chartSectionTitle');
  const activity = document.getElementById('statsActivity');
  if (!kpis) return;
  try {
    const [summary, byService, daily, recent] = await Promise.all([
      api('GET', '/stats/summary'),
      api('GET', '/stats/by-service'),
      api('GET', '/stats/daily?days=30'),
      // No explicit limit so the server applies the user-configured
      // advanced.recentClaimsLimit (default 200, max 500). Settings →
      // Advanced → Logs → "Recent claims to show on Stats tab" lets
      // the user tune. Was hardcoded limit=10 before v2.8.47 (#91
      // reverendj1).
      api('GET', '/activity'),
    ]);
    const fmt = n => (n == null ? '—' : new Intl.NumberFormat().format(n));
    const msPending = summary.msPointsBalance == null;
    const tiles = [
      { label: 'Games this week',  value: fmt(summary.gamesThisWeek) },
      { label: 'Games this month', value: fmt(summary.gamesThisMonth) },
      { label: 'Games all-time',   value: fmt(summary.gamesAllTime) },
      { label: 'Last claim',
        value: summary.lastClaim ? formatTimestamp(summary.lastClaim.at, 'relative') : '—',
        hint:  summary.lastClaim ? summary.lastClaim.serviceName + ' · ' + summary.lastClaim.title : '' },
      { label: 'MS Rewards balance',
        value: msPending ? 'Pending' : fmt(summary.msPointsBalance),
        hint:  msPending ? 'captured on next microsoft run' : 'as of ' + formatTimestamp(summary.msPointsBalanceAt, 'short') },
      { label: 'MS points this week',
        value: msPending ? 'Pending' : fmt(summary.msPointsThisWeek),
        hint:  msPending ? 'captured on next microsoft run' : 'via captured runs' },
    ];
    kpis.innerHTML = tiles.map(k =>
      '<div class="kpi"><div class="kpi-label">' + k.label + '</div>' +
      '<div class="kpi-value">' + escapeHtml(String(k.value)) + '</div>' +
      (k.hint ? '<div class="kpi-hint">' + escapeHtml(k.hint) + '</div>' : '') +
      '</div>'
    ).join('');

    const fmt2 = n => new Intl.NumberFormat().format(n);
    const unitSuffix = u => u === 'points' ? ' pts' : u === 'coins' ? ' coins' : '';
    const unitPlaceholder = u => u === 'points'
      ? 'points-based — balance appears after the next microsoft run'
      : u === 'coins'
        ? 'coins-based — appears after enabling AliExpress and running once'
        : u + '-based';
    const rows = byService.map(r => {
      const last = r.lastClaimAt
        ? '<span title="' + escapeHtml(r.lastClaimAt) + '">' + escapeHtml(formatTimestamp(r.lastClaimAt, 'relative')) + '</span>'
        : '<span class="muted">—</span>';
      const unit = r.unit || 'games';
      const isGame = unit === 'games';
      if (!isGame && !r.lastClaimAt) {
        return '<tr><td>' + escapeHtml(r.name) + '</td>' +
          '<td colspan="4" class="muted note">' + unitPlaceholder(unit) + '</td></tr>';
      }
      const suffix = unitSuffix(unit);
      return '<tr><td>' + escapeHtml(r.name) + '</td>' +
        '<td class="num">' + fmt2(r.thisWeek) + suffix + '</td>' +
        '<td class="num">' + fmt2(r.thisMonth) + suffix + '</td>' +
        '<td class="num">' + fmt2(r.allTime) + suffix + '</td>' +
        '<td class="ts">' + last + '</td></tr>';
    }).join('');
    table.innerHTML = '<thead><tr>' +
      '<th>Service</th>' +
      '<th class="num">This week</th>' +
      '<th class="num">This month</th>' +
      '<th class="num">All-time</th>' +
      '<th class="ts">Last claim</th>' +
      '</tr></thead><tbody>' + rows + '</tbody>';

    const totalInRange = daily.reduce((s, d) => s + d.count, 0);
    chartSectionTitle.textContent = 'Claims over the last 30 days · ' + totalInRange + ' total';
    chartArea.innerHTML = renderDailyChart(daily);

    // Surface the count next to the section title — easier to tell at a
    // glance whether the visible list is the full claim history or
    // saturated at the limit. Hidden when the list is empty (the
    // empty-state copy already explains).
    const activityTitle = document.getElementById('statsActivityTitle');
    if (activityTitle) {
      activityTitle.textContent = (recent && recent.length)
        ? 'Recent claims · last ' + recent.length
        : 'Recent claims';
    }
    if (!recent || !recent.length) {
      activity.innerHTML = '<div class="stats-empty">No claims recorded yet. The activity log will populate after your first successful claim run.</div>';
    } else {
      activity.innerHTML = recent.map(a => {
        // Same iframe-context handling as the Sessions card "↗" icon —
        // openSiteUrl() detects panel-inside-Organizr and navigates the
        // top tab to escape the sandbox restriction that blocks
        // cross-origin-isolated destinations (Epic, MS Rewards, Steam,
        // etc.) from loading in popups created by the iframe.
        const titleHtml = a.url
          ? '<a href="' + encodeURI(a.url) + '" onclick="return openSiteUrl(this)" target="_blank">' + escapeHtml(a.title) + '</a>'
          : escapeHtml(a.title);
        const titleClass = a.url ? 'title' : 'title no-link';
        const titleAttr = a.url
          ? ''
          : ' title="No store link recorded for this claim. Manual claims marked before v2.8.2 don\\'t have URLs; future ones will."';
        return '<div class="act">' +
          '<span class="at" title="' + escapeHtml(a.at) + '">' + escapeHtml(formatTimestamp(a.at, 'relative')) + '</span>' +
          '<span class="svc">' + escapeHtml(a.serviceName) + '</span>' +
          '<span class="' + titleClass + '"' + titleAttr + '>' + titleHtml + '</span>' +
          '</div>';
      }).join('');
    }
  } catch (e) {
    kpis.innerHTML = '<div style="color:var(--danger-12);padding:20px;background:var(--danger-2);border-radius:var(--radius-md)">Failed to load stats: ' + escapeHtml((e && e.message) || 'unknown error') + '</div>';
  }
}

function renderScheduleTab() {
  const view = document.getElementById('schedView');
  if (!view) return;
  const parts = [];
  const fmtH = h => String(h).padStart(2, '0') + ':00';

  // Pause/resume toggle (v2.11.0). Sits at the very top so the pause
  // state can't hide behind a scroll on smaller viewports. Persisted
  // across panel restarts. Unpausing does NOT retro-fire missed
  // scheduled runs — user manually triggers via per-service Run.
  if (state.schedulerPaused) {
    parts.push(
      '<div class="sched-row" style="background:var(--warn-5);border-left:3px solid var(--warn-11);padding:8px 12px;margin-bottom:8px">' +
      '<div class="sched-label">Scheduler</div>' +
      '<div><span class="sched-value" style="color:var(--warn-11);font-weight:600">Paused</span>' +
      (state.schedulerPausedAt ? '<span class="sched-count muted"> since ' + formatTimestamp(state.schedulerPausedAt, 'relative') + '</span>' : '') +
      ' <button type="button" class="btn small" onclick="resumeScheduler()" style="margin-left:12px">Resume</button>' +
      '<div class="muted" style="margin-top:4px;font-size:0.85em">Scheduled wakes are being skipped. Missed runs do NOT retro-fire on resume — use the per-service Run buttons on the Sessions tab to catch up on anything specific.</div>' +
      '</div></div>'
    );
  } else {
    parts.push(
      '<div class="sched-row"><div class="sched-label">Scheduler</div>' +
      '<div><span class="sched-value">Active</span> <button type="button" class="btn small" onclick="pauseScheduler()" style="margin-left:12px">Pause</button></div></div>'
    );
  }

  if (state.legacyCombinedMode) {
    // Legacy: single combined chain anchored 30m before MS window.
    if (state.nextScheduledRun) {
      parts.push(
        '<div class="sched-row"><div class="sched-label">Next run</div>' +
        '<div><span class="sched-value big" title="' + state.nextScheduledRun + '">' + formatScheduleWallTime(state.nextScheduledRunIso, state.nextScheduledRun) + '</span>' +
        tzAnnotation(state.nextScheduledRunIso) +
        '<span class="sched-count" id="schedCountdown"></span></div></div>'
      );
    } else {
      parts.push('<div class="sched-row"><div class="sched-label">Next run</div><div class="sched-value muted">Calculating…</div></div>');
    }
    const s = state.msScheduleStart || 0;
    const w = state.msScheduleHours;
    parts.push('<div class="sched-row"><div class="sched-label">MS window</div>' +
      '<div><span class="sched-value">' + fmtH(s) + ' &rarr; ' + fmtH((Number(s) + Number(w)) % 24) + ' daily</span></div></div>');
    parts.push('<div class="sched-row"><div class="sched-label">Mode</div><div class="sched-value">Legacy combined — anchored 30m before MS window. <span class="muted">Set START_TIME or LOOP for two independent schedules.</span></div></div>');
  } else {
    // Decoupled: separate rows per schedule.
    if (state.mainEnabled) {
      if (state.nextMainRun) {
        parts.push(
          '<div class="sched-row"><div class="sched-label">Next run · Claimers</div>' +
          '<div><span class="sched-value big" title="' + state.nextMainRun + '">' + formatScheduleWallTime(state.nextMainRunIso, state.nextMainRun) + '</span>' +
          tzAnnotation(state.nextMainRunIso) +
          '<span class="sched-count" id="mainCountdown"></span></div></div>'
        );
      } else {
        parts.push('<div class="sched-row"><div class="sched-label">Next run · Claimers</div><div class="sched-value muted">Calculating…</div></div>');
      }
      // Interval description for the main schedule.
      let mainInterval;
      if (state.dailyAnchored) {
        const loop = state.loopSeconds || 0;
        if (loop === 0 || loop === 86400) mainInterval = 'Daily at ' + state.dailyStartTime;
        else {
          const hrs = loop / 3600;
          const span = (hrs >= 1 && Number.isInteger(hrs)) ? hrs + 'h'
            : (loop >= 60 ? Math.round(loop / 60) + 'm' : loop + 's');
          mainInterval = 'Every ' + span + ', anchored at ' + state.dailyStartTime;
        }
      } else if (state.loopSeconds > 0) {
        const hrs = state.loopSeconds / 3600;
        if (hrs >= 1 && Number.isInteger(hrs)) mainInterval = 'Every ' + hrs + ' hour' + (hrs === 1 ? '' : 's') + ' from completion';
        else if (state.loopSeconds >= 60) mainInterval = 'Every ' + Math.round(state.loopSeconds / 60) + ' minutes from completion';
        else mainInterval = 'Every ' + state.loopSeconds + ' seconds from completion';
      } else {
        mainInterval = '';
      }
      if (mainInterval && state.startJitterMin > 0) mainInterval += ' + random 0-' + state.startJitterMin + ' min delay';
      if (mainInterval) parts.push('<div class="sched-row"><div class="sched-label">Interval · Claimers</div><div class="sched-value muted">' + mainInterval + '</div></div>');
      // Days-of-week readout (#108): only render when the mask is not
      // all-days (visual noise suppression on the default). Applies to
      // anchored mode only — interval-from-completion has no wall-clock
      // day-of-week semantics.
      if (state.dailyAnchored && Array.isArray(state.dailyStartDays) && state.dailyStartDays.length > 0 && state.dailyStartDays.length < 7) {
        const dowNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const days = state.dailyStartDays.slice().sort((a, b) => a - b).map(i => dowNames[i]).join(', ');
        parts.push('<div class="sched-row"><div class="sched-label">Days · Claimers</div><div class="sched-value muted">' + days + ' only</div></div>');
      }
    } else {
      parts.push('<div class="sched-row"><div class="sched-label">Claimers</div><div class="sched-value muted">Not scheduled — set START_TIME or LOOP in Settings → Scheduler.</div></div>');
    }

    if (state.msInline) {
      parts.push('<div class="sched-row"><div class="sched-label">MS Rewards</div><div class="sched-value muted">Runs inline at the end of each claim run (Microsoft Rewards → Run with main chain is on). The MS window is not used.</div></div>');
    }
    if (state.msScheduled) {
      const statusBadge = state.msTodayStatus === 'missed'
        ? ' <span class="muted">(missed today — Run manually from the MS card)</span>'
        : state.msTodayStatus === 'fired'
          ? ' <span class="muted">(today already fired)</span>'
          : '';
      if (state.nextMsRun) {
        parts.push(
          '<div class="sched-row"><div class="sched-label">Next run · MS Rewards</div>' +
          '<div><span class="sched-value big" title="' + state.nextMsRun + '">' + formatScheduleWallTime(state.nextMsRunIso, state.nextMsRun) + '</span>' +
          tzAnnotation(state.nextMsRunIso) +
          '<span class="sched-count" id="msCountdown"></span>' + statusBadge + '</div></div>'
        );
      } else {
        parts.push('<div class="sched-row"><div class="sched-label">Next run · MS Rewards</div><div class="sched-value muted">Calculating…</div></div>');
      }
      const s = state.msScheduleStart || 0;
      const w = state.msScheduleHours;
      parts.push('<div class="sched-row"><div class="sched-label">Interval · MS Rewards</div><div class="sched-value muted">Random within ' + fmtH(s) + ' &rarr; ' + fmtH((Number(s) + Number(w)) % 24) + ' daily</div></div>');
    }

    if (!state.mainEnabled && !state.msScheduled) {
      parts.push('<div class="sched-row"><div class="sched-label">Status</div><div class="sched-value muted">Scheduler disabled — set START_TIME, LOOP, or MS_SCHEDULE_HOURS to enable.</div></div>');
    }
  }

  // Services row: enumerate each active service and the behaviour it'll
  // exhibit on the next scheduled fire. Inactive services don't appear —
  // users deactivate to have them stop, so the schedule reflects reality.
  // microsoft-mobile is linked to microsoft in the UI, so we skip it here.
  const GAME_IDS = new Set(['prime-gaming', 'epic-games', 'fab', 'gog', 'steam']);
  const sites = state.sites || [];
  const activeGames = sites.filter(s => s.active && GAME_IDS.has(s.id));
  const hasAE = sites.some(s => s.active && s.id === 'aliexpress');
  const hasJB = sites.some(s => s.active && s.id === 'joybuy');
  const hasMS = sites.some(s => s.active && s.id === 'microsoft');
  // Watchers are in state.watchers (not state.sites). They run on each
  // main-chain fire as part of the bash command — listing them in the
  // Services breakdown so the Schedule tab reflects the actual daily run.
  // Lenovo Gaming gets its own row because it has additional per-drop
  // wakes outside the main chain (lenovoSchedulerLoop fires 1h/5min/at-time).
  const allWatchers = (state.watchers || []).slice();
  const standardWatchers = allWatchers.filter(w => w.id !== 'lenovo-gaming');
  const lenovoWatcher = allWatchers.find(w => w.id === 'lenovo-gaming');
  const byName = (a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
  standardWatchers.sort(byName);
  const activeCount = activeGames.length + (hasAE ? 1 : 0) + (hasJB ? 1 : 0) + (hasMS ? 1 : 0)
    + standardWatchers.length + (lenovoWatcher ? 1 : 0);

  const svcLines = [];
  if (activeGames.length) {
    svcLines.push('<b>' + activeGames.map(s => escapeHtml(s.name)).join(', ') + '</b> — claim any available games');
  }
  if (hasAE) {
    svcLines.push('<b>AliExpress</b> — collect daily check-in coins <span class="muted">(no specific window; runs on each scheduled fire)</span>');
  }
  if (hasJB) {
    svcLines.push('<b>Joybuy</b> — collect daily check-in JoyPoints <span class="muted">(no specific window; runs on each scheduled fire)</span>');
  }
  if (hasMS) {
    if (state.msInline) {
      svcLines.push('<b>Microsoft Rewards</b> — runs searches right after the claimers');
    } else if ((state.msScheduleHours || 0) > 0) {
      // Window itself shown in dedicated MS-window row above; keep this
      // bullet behavioural only.
      svcLines.push('<b>Microsoft Rewards</b> — searches inside MS window');
    } else {
      svcLines.push('<b>Microsoft Rewards</b> — runs searches immediately (no window)');
    }
  }
  if (standardWatchers.length) {
    svcLines.push('<b>' + standardWatchers.map(w => escapeHtml(w.name)).join(', ') + '</b> — watch and notify on new free items <span class="muted">(no auto-claim)</span>');
  }
  if (lenovoWatcher) {
    const lg = state.lenovoGaming || { drops: [], nextWake: null };
    const upcoming = (lg.drops || []).filter(d => !d.userCollected && d.scheduledAt && (d.status === 'coming-soon' || d.status === 'active'));
    const upcomingNote = upcoming.length
      ? ' <span class="muted">(' + upcoming.length + ' tracked)</span>'
      : '';
    svcLines.push('<b>' + escapeHtml(lenovoWatcher.name) + '</b> — watch + per-drop wakes <span class="muted">(1h before, 5min before, at drop time)</span>' + upcomingNote);
  }
  if (svcLines.length) {
    parts.push('<div class="sched-row"><div class="sched-label">Services (' + activeCount + ' active)</div>' +
      '<ul class="sched-services">' + svcLines.map(l => '<li>' + l + '</li>').join('') + '</ul></div>');
  } else {
    parts.push('<div class="sched-row"><div class="sched-label">Services</div><div class="sched-value muted">None active — enable services in Settings → Services.</div></div>');
  }

  if (state.lastRun) {
    const dur = state.lastRun.durationSec != null ? Math.round(state.lastRun.durationSec / 60) + 'm' : '';
    const statusCol = state.lastRun.status === 'success' ? 'var(--accent-13)' : state.lastRun.status === 'error' ? 'var(--danger-12)' : 'var(--warn-12)';
    parts.push(
      '<div class="sched-row"><div class="sched-label">Last run</div>' +
      '<div class="sched-value"><span title="' + state.lastRun.at + '">' + formatScheduleWallTime(state.lastRun.atIso, state.lastRun.at) + '</span>' +
        tzAnnotation(state.lastRun.atIso) +
        ' (' + state.lastRun.source + ') — ' +
        '<span style="color:' + statusCol + '">' + state.lastRun.status + '</span>' +
        (dur ? ' · ' + dur : '') +
      '</div></div>'
    );
  } else {
    parts.push('<div class="sched-row"><div class="sched-label">Last run</div><div class="sched-value muted">None yet</div></div>');
  }
  parts.push('<div class="sched-note">Pause/resume toggle and per-run history are on the way. Trigger an immediate claim from the Sessions tab via <b>Run Now</b>.</div>');
  view.innerHTML = parts.join('');
  updateScheduleCountdown();
}

function formatCountdown(target) {
  const delta = target - Date.now();
  if (delta <= 0) return ' · due now';
  const mins = Math.floor(delta / 60000);
  const hrs = Math.floor(mins / 60);
  const days = Math.floor(hrs / 24);
  if (days > 0) return ' · in ' + days + 'd ' + (hrs % 24) + 'h';
  if (hrs > 0) return ' · in ' + hrs + 'h ' + (mins % 60) + 'm';
  return ' · in ' + Math.max(mins, 1) + 'm';
}
function updateScheduleCountdown() {
  // Use the *Iso fields when available — these are UTC-anchored so the
  // countdown is correct regardless of whether browser TZ matches server TZ.
  // Naked-string fallback (the .replace path) misparses as browser-local
  // and is off by the TZ offset, which is exactly the bug a user in a
  // different TZ from their server would hit.
  const apply = (id, isoTs, fallback) => {
    const el = document.getElementById(id);
    if (!el) return;
    const src = isoTs || fallback;
    if (!src) return;
    const t = isoTs ? new Date(isoTs).getTime() : new Date(String(fallback).replace(' ', 'T')).getTime();
    if (Number.isFinite(t)) el.textContent = formatCountdown(t);
  };
  apply('schedCountdown', state.nextScheduledRunIso, state.nextScheduledRun);
  apply('mainCountdown',  state.nextMainRunIso,      state.nextMainRun);
  apply('msCountdown',    state.nextMsRunIso,        state.nextMsRun);
}

// Format an ISO timestamp into a server-local-tz wall clock for display.
// We render in the SERVER's TZ (matches what the user set in START_TIME,
// matches docker logs, matches the system clock the scheduler reads) and
// annotate with the browser's TZ separately when they differ — that way
// the user sees both "what the scheduler thinks the time is" and "when
// that lands in my local clock." Falls back to slicing the naked string
// when isoTs isn't available (older state responses, panel-side fields
// not yet wired through).
function formatScheduleWallTime(isoTs, fallbackStr) {
  const src = isoTs || fallbackStr;
  if (!src) return '';
  if (!isoTs) {
    // Legacy fallback — naked "YYYY-MM-DD HH:mm:ss" string from server-local.
    // No TZ conversion possible, just trim.
    return String(fallbackStr).replace('T', ' ').slice(0, 16);
  }
  const d = new Date(isoTs);
  if (!Number.isFinite(d.getTime())) return String(src);
  const tz = (state && state.serverTimezone) || undefined;
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d).replace(',', '');
  } catch {
    // Bad TZ name fallback — render in browser-local
    return d.toISOString().replace('T', ' ').slice(0, 16);
  }
}

// Returns the inline TZ annotation HTML (or empty string) shown next to
// schedule wall times. Only present when browser TZ differs from server
// TZ — same TZ = no annotation needed. Annotation shows browser-local
// time for the same instant so user can convert without mental math.
function tzAnnotation(isoTs) {
  if (!isoTs || !state || !state.serverTimezone) return '';
  let browserTz = null;
  try { browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch {}
  if (!browserTz || browserTz === state.serverTimezone) return '';
  const d = new Date(isoTs);
  if (!Number.isFinite(d.getTime())) return '';
  try {
    const local = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short',
    }).format(d);
    return ' <span class="muted sched-tz">(' + escapeHtml(local) + ' your local)</span>';
  } catch { return ''; }
}
setInterval(updateScheduleCountdown, 30000);

let logsTabOffset = 0;
let logsTabPollTimer = null;
function startLogsTabPoll() {
  if (logsTabPollTimer) return;
  refreshRunHistoryList(); // populate the past-runs dropdown on tab open
  if (logsHistorySelectedAt) {
    // User had a past run selected before tabbing away. Re-render the
    // past log entry rather than resetting to "Loading…" — without this,
    // the body would stay empty because pollLogsTab early-returns in
    // history mode and never repopulates. Honors the selection in the
    // dropdown rather than silently dropping back to Live.
    selectRunHistoryOption(logsHistorySelectedAt);
    return;
  }
  logsTabOffset = 0;
  const body = document.getElementById('logsBody');
  if (body) body.innerHTML = '<div class="logs-empty">Loading…</div>';
  pollLogsTab();
}
function stopLogsTabPoll() {
  if (logsTabPollTimer) { clearTimeout(logsTabPollTimer); logsTabPollTimer = null; }
}
// History-mode state for the Logs tab. When non-empty, the dropdown is
// pinned to a past-run entry and the live poll is suspended. Empty
// string = "Live (current run)" → live polling resumes.
let logsHistorySelectedAt = '';
let logsLastRunStatus = null; // detect run-end transitions to refresh the dropdown
async function pollLogsTab() {
  if (document.body.dataset.tab !== 'logs') { stopLogsTabPoll(); return; }
  // Lazily populate the run-history dropdown the first time the tab opens
  // and after a run finishes (so a just-completed run shows up without
  // a manual refresh).
  let interval = 3000;
  if (logsHistorySelectedAt) {
    // History mode — single fetch, no polling.
    return;
  }
  try {
    const r = await api('GET', '/run-log?since=' + logsTabOffset);
    const body = document.getElementById('logsBody');
    const count = document.getElementById('logsCount');
    if (body && r.lines && r.lines.length) {
      if (logsTabOffset === 0) body.innerHTML = '';
      r.lines.forEach(l => {
        const div = document.createElement('div');
        div.className = 'line ' + l.type;
        const t = (l.time && String(l.time).slice(11, 19)) || '';
        // Hard space after the time span so even copy-pasted plaintext
        // (which strips CSS margin-right) keeps timestamps separated
        // from the section's "───" or content. Skip the span entirely
        // when there's no time — structural lines (=== / ───) render
        // flush-left for visual emphasis.
        const timeSpan = t ? '<span class="time">' + t + '</span> ' : '';
        div.innerHTML = timeSpan + escapeHtml(l.text);
        body.appendChild(div);
      });
      body.scrollTop = body.scrollHeight;
    } else if (body && logsTabOffset === 0 && (!r.lines || !r.lines.length)) {
      body.innerHTML = '<div class="logs-empty">No run activity yet. The log will populate during a manual Run Now or scheduled run.</div>';
    }
    if (typeof r.total === 'number') logsTabOffset = r.total;
    if (count) count.textContent = logsTabOffset + ' line' + (logsTabOffset === 1 ? '' : 's');
    // Detect a run-completion transition (was running, now isn't) to
    // refresh the history dropdown so the new entry appears.
    if (logsLastRunStatus === 'running' && r && r.status !== 'running') {
      refreshRunHistoryList();
    }
    logsLastRunStatus = r && r.status;
    if (r && r.status === 'running') interval = 1000;
  } catch {}
  logsTabPollTimer = setTimeout(pollLogsTab, interval);
}

// Format duration in a readable, compact form ("23s", "4m 12s", "1h 5m").
function fmtRunDuration(sec) {
  sec = Number(sec) || 0;
  if (sec < 60) return sec + 's';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ' + (sec % 60) + 's';
  return Math.floor(sec / 3600) + 'h ' + Math.floor((sec % 3600) / 60) + 'm';
}

// Refresh the history popup contents from /api/runs. Idempotent —
// preserves the selected entry across refreshes via logsHistorySelectedAt.
let runHistoryCache = []; // last-fetched runs list, used for label lookups
async function refreshRunHistoryList() {
  const popup = document.getElementById('rhpPopup');
  if (!popup) return;
  try {
    const r = await api('GET', '/runs');
    runHistoryCache = r.runs || [];
    let html = '<div class="rhp-option live' + (logsHistorySelectedAt === '' ? ' active' : '') +
      '" data-at="" onclick="selectRunHistoryOption(\\'\\')">Live (current run)</div>';
    runHistoryCache.forEach(run => {
      const label = formatRunHistoryLabel(run);
      const at = run.at || '';
      const isActive = at === logsHistorySelectedAt;
      html += '<div class="rhp-option' + (isActive ? ' active' : '') +
        '" data-at="' + escapeHtml(at) + '" onclick="selectRunHistoryOption(\\'' + escapeHtml(at).replace(/'/g, "\\'") + '\\')">' +
        escapeHtml(label) + '</div>';
    });
    popup.innerHTML = html;
    // Update the trigger label too in case the currently-selected run was
    // refreshed-in (e.g. user is sitting on Live mode and a new run finishes).
    syncRunHistoryTrigger();
  } catch { /* best-effort */ }
}

function formatRunHistoryLabel(run) {
  // Short timestamp: "2026-05-09 07:30" — drop seconds + milliseconds.
  const ts = (run.at || '').slice(0, 16);
  const sum = run.summary || {};
  const icon = run.status === 'success' ? '✓' : '✗';
  const dur = fmtRunDuration(run.durationSec);
  // One headline counter per row instead of all of them — pick the most
  // informative based on what was non-zero. Order: claimed, pts (MS),
  // coins (AE), owned (no-op runs).
  let counter = '';
  if (sum.claimed) counter = ' — ' + sum.claimed + ' claimed';
  else if (sum.pointsEarned) counter = ' — ' + sum.pointsEarned + ' pts';
  else if (sum.coins) counter = ' — ' + sum.coins + ' coins';
  else if (sum.alreadyOwned) counter = ' — ' + sum.alreadyOwned + ' owned';
  return icon + ' ' + ts + ' (' + dur + ')' + counter;
}

function syncRunHistoryTrigger() {
  const trig = document.getElementById('rhpTrigger');
  if (!trig) return;
  if (!logsHistorySelectedAt) {
    trig.textContent = 'Live (current run)';
    return;
  }
  const run = runHistoryCache.find(r => r.at === logsHistorySelectedAt);
  trig.textContent = run ? formatRunHistoryLabel(run) : logsHistorySelectedAt;
}

function toggleRunHistoryPicker(ev) {
  if (ev) ev.stopPropagation();
  const popup = document.getElementById('rhpPopup');
  if (!popup) return;
  if (popup.style.display === 'none' || !popup.style.display) {
    // Opening — refresh the list so we see any runs that finished while
    // the popup was closed.
    refreshRunHistoryList().then(() => { popup.style.display = 'block'; });
  } else {
    popup.style.display = 'none';
  }
}

function closeRunHistoryPicker() {
  const popup = document.getElementById('rhpPopup');
  if (popup) popup.style.display = 'none';
}

// One-time global click-outside handler installed at script init.
if (typeof window !== 'undefined' && !window.__rhpClickOutsideInstalled) {
  window.__rhpClickOutsideInstalled = true;
  document.addEventListener('click', (e) => {
    const picker = document.getElementById('runHistoryPicker');
    if (picker && !picker.contains(e.target)) closeRunHistoryPicker();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeRunHistoryPicker(); cancelRunPicker(); }
  });
}

// Option-click handler. Empty at → resume live polling. Non-empty →
// fetch that historical entry's full log and render it read-only.
async function selectRunHistoryOption(at) {
  logsHistorySelectedAt = at;
  closeRunHistoryPicker();
  syncRunHistoryTrigger();
  const body = document.getElementById('logsBody');
  const count = document.getElementById('logsCount');
  if (!at) {
    // Back to Live — reset offset and resume polling from the current point.
    logsTabOffset = 0;
    if (body) body.innerHTML = '<div class="logs-empty">Resuming live view…</div>';
    stopLogsTabPoll();
    pollLogsTab();
    return;
  }
  // Historical fetch — single shot, no polling.
  stopLogsTabPoll();
  try {
    const r = await api('GET', '/runs/' + encodeURIComponent(at));
    if (body) body.innerHTML = '';
    const lines = (r && r.log) || [];
    lines.forEach(l => {
      const div = document.createElement('div');
      div.className = 'line ' + (l.type || '');
      const t = (l.time && String(l.time).slice(11, 19)) || '';
      const timeSpan = t ? '<span class="time">' + t + '</span> ' : '';
      div.innerHTML = timeSpan + escapeHtml(l.text || '');
      body.appendChild(div);
    });
    if (count) count.textContent = lines.length + ' line' + (lines.length === 1 ? '' : 's') + ' (history)';
    body.scrollTop = 0;
  } catch (err) {
    if (body) body.innerHTML = '<div class="logs-empty">Failed to load history entry: ' + escapeHtml(err && err.message || 'unknown') + '</div>';
  }
}

async function refreshPendingGogCount() {
  try {
    const r = await api('GET', '/pending-gog-count');
    pendingGogCount = r.count || 0;
  } catch { pendingGogCount = 0; }
}

async function refreshPendingSteamCount() {
  try {
    const r = await api('GET', '/pending-steam-count');
    pendingSteamCount = r.count || 0;
  } catch { pendingSteamCount = 0; }
}

async function api(method, path, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(BASE_PATH + '/api' + path, opts);
  return res.json();
}

// Scheduler pause/resume (v2.11.0). Optimistic UI — flip the toast and
// let refreshState catch up.
async function pauseScheduler() {
  try {
    await api('POST', '/scheduler/pause');
    showToast('Scheduler paused — scheduled wakes will be skipped', 'info');
    await refreshState();
  } catch (e) {
    showToast('Pause failed: ' + (e && e.message || 'unknown'), 'error');
  }
}
async function resumeScheduler() {
  try {
    await api('POST', '/scheduler/resume');
    showToast('Scheduler resumed', 'info');
    await refreshState();
  } catch (e) {
    showToast('Resume failed: ' + (e && e.message || 'unknown'), 'error');
  }
}

// v2.11.0 notification journal. Cache the last fetched entries so the
// filter dropdowns can re-render instantly without a round-trip.
let _notificationsCache = [];
// Paging: show up to N entries at a time. "Load more" increments the cap.
// Two rules:
//   - Minimum floor of 5 rows so a quiet setup still shows meaningful history.
//   - The last 24h of entries are ALWAYS visible (floor overrides the cap for
//     recency — a busy day never gets hidden behind "Load more").
// Older-than-24h entries land behind Load more, revealed in +10 increments.
let _notifShowCount = 5;
const NOTIF_RECENT_HOURS = 24;
const NOTIF_LOAD_MORE_STEP = 10;
// Which entries are open in the collapse UI. Numeric indexes into the
// filtered slice (matches the row position at time of click).
const _notifOpenSet = new Set();
function toggleNotifOpen(idx) {
  if (_notifOpenSet.has(idx)) _notifOpenSet.delete(idx);
  else _notifOpenSet.add(idx);
  renderNotificationsSection();
}
function loadMoreNotifs() {
  _notifShowCount += NOTIF_LOAD_MORE_STEP;
  renderNotificationsSection();
}
function collapseNotifsToNewest() {
  _notifShowCount = 5;
  _notifOpenSet.clear();
  renderNotificationsSection();
}
async function refreshNotifications() {
  try {
    const r = await fetch(BASE_PATH + '/api/notifications/list');
    const j = await r.json();
    _notificationsCache = Array.isArray(j.entries) ? j.entries : [];
    // Populate service dropdown with the union of services seen.
    const services = Array.from(new Set(_notificationsCache.map(e => e.service).filter(Boolean))).sort();
    const svcSel = document.getElementById('notifFilterService');
    if (svcSel) {
      const cur = svcSel.value;
      svcSel.innerHTML = '<option value="">all</option>' + services.map(s => '<option value="' + escapeHtml(s) + '">' + escapeHtml(s) + '</option>').join('');
      if (cur && services.includes(cur)) svcSel.value = cur;
    }
    renderNotificationsSection();
  } catch (e) {
    const body = document.getElementById('notifBody');
    if (body) body.innerHTML = '<div class="muted">Failed to load: ' + escapeHtml(e.message || 'unknown') + '</div>';
  }
}
function renderNotificationsSection() {
  const body = document.getElementById('notifBody');
  const countEl = document.getElementById('notifCount');
  if (!body) return;
  const svc = (document.getElementById('notifFilterService') || {}).value || '';
  const kind = (document.getElementById('notifFilterKind') || {}).value || '';
  const stat = (document.getElementById('notifFilterStatus') || {}).value || '';
  const q = ((document.getElementById('notifFilterQ') || {}).value || '').trim().toLowerCase();
  const filtered = _notificationsCache.filter(e => {
    if (svc && e.service !== svc) return false;
    if (kind && e.kind !== kind) return false;
    if (stat && e.status !== stat) return false;
    if (q) {
      const hay = ((e.body || '') + ' ' + (e.title || '')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  if (countEl) countEl.textContent = String(filtered.length) + (filtered.length !== _notificationsCache.length ? ' / ' + _notificationsCache.length : '');
  if (filtered.length === 0) {
    body.innerHTML = _notificationsCache.length === 0
      ? '<div class="muted">No notifications logged yet. Anything fgc pushes to your notifier will appear here.</div>'
      : '<div class="muted">No entries match the current filter.</div>';
    return;
  }
  // Paging: default cap of _notifShowCount, but always show every entry from
  // the last NOTIF_RECENT_HOURS window regardless of the cap. Rationale:
  // yesterday's daily-run notifications shouldn't get hidden behind "Load
  // more" — recency is more valuable than a strict N-row cap.
  const cutoffIso = new Date(Date.now() - NOTIF_RECENT_HOURS * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  const recentCount = filtered.filter(e => String(e.at || '') >= cutoffIso).length;
  const effectiveCap = Math.max(_notifShowCount, recentCount);
  const visible = filtered.slice(0, effectiveCap);
  // Default-open the first 3 rows on any render pass — matches the "recent
  // items visible at a glance" ask. Older rows stay collapsed unless user
  // clicked to open them.
  const DEFAULT_OPEN_TOP = 3;
  function renderNotificationBody(raw) {
    const html = String(raw || '');
    const pieces = html.split(/<br\\s*\\/?>/gi);
    const escapedLines = pieces.map(part => {
      const stripped = part.replace(/<[^>]+>/g, '');
      const esc = escapeHtml(stripped);
      return esc.replace(/(https?:\\/\\/[^\\s<>()\\[\\]\\u201C\\u201D"\\']+)/g, function(u) {
        let url = u; let tail = '';
        const trailRe = /[),.;:!?]+$/;
        const m = trailRe.exec(url);
        if (m) { tail = m[0]; url = url.slice(0, -tail.length); }
        return '<a href="' + url + '" target="_blank" rel="noopener" style="color:var(--accent-13);text-decoration:underline">' + url + '</a>' + tail;
      });
    });
    return escapedLines.join('<br>');
  }
  const rows = visible.map((e, idx) => {
    const isOpen = idx < DEFAULT_OPEN_TOP || _notifOpenSet.has(idx);
    const chevron = isOpen ? '\\u25be' : '\\u25b8'; // ▾ / ▸
    const statusClass = e.status === 'error' ? 'ar-state-closed' : (e.status === 'buffered' ? 'ar-state' : 'ar-state-open');
    const statusPill = '<span class="ar-state ' + statusClass + '">' + escapeHtml(String(e.status || '?')) + '</span>';
    const kindPill = '<span class="ar-state" style="background:var(--surface-27);color:var(--text-24)">' + escapeHtml(String(e.kind || '?')) + '</span>';
    const svcPill = e.service ? '<span class="ar-state notif-svc">' + escapeHtml(e.service) + '</span>' : '';
    // Drop the title on the notifications tab entirely: it's fixed to
    // NOTIFY_TITLE for every row (typically "Free Games Claimer"), so it
    // adds no per-row signal — just noise. If a caller ever passes a
    // custom title, surface it in a muted subtitle style so a diverging
    // value still shows up but doesn't compete with the service pill.
    const defaultTitles = ['Free Games Claimer', 'FGC', ''];
    const titlePart = (e.title && !defaultTitles.includes(String(e.title).trim()))
      ? '<span class="notif-title-text">' + escapeHtml(e.title) + '</span>'
      : '';
    // Collapsed preview: single-line snippet so the user can eyeball what's
    // in a row without opening it.
    const rawPreview = String(e.body || '').replace(/<br\\s*\\/?>/gi, ' \\u00b7 ').replace(/<[^>]+>/g, '').slice(0, 140);
    const previewLine = !isOpen && rawPreview
      ? '<div class="notif-preview">' + escapeHtml(rawPreview) + (rawPreview.length >= 140 ? '\\u2026' : '') + '</div>'
      : '';
    const bodyPanel = isOpen
      ? '<div class="notif-body-block">' + renderNotificationBody(e.body || '') + '</div>'
      : '';
    const errLine = e.errorSnippet
      ? '<div class="notif-err">' + escapeHtml(e.errorSnippet) + '</div>'
      : '';
    // Timestamp: show HH:MM:SS only for today; older entries add MM-DD
    // as a smaller subtitle. Storage format is "YYYY-MM-DD HH:MM:SS"
    // in server-local wall time.
    const at = String(e.at || '');
    // Local-time YYYY-MM-DD so the today comparison matches storage format
    // (server-local, not UTC). Using toISOString would misjudge across
    // midnight in non-UTC timezones.
    const _now = new Date();
    const _pad2 = n => String(n).padStart(2, '0');
    const todayPrefix = _now.getFullYear() + '-' + _pad2(_now.getMonth()+1) + '-' + _pad2(_now.getDate());
    // HH:MM on the primary line; full HH:MM:SS surfaces via the title
    // (hover) attribute. Older-than-today entries add a smaller date row
    // underneath so the date stays recoverable without inflating the
    // primary line's height.
    const hhmm = at.length >= 16 ? at.slice(11, 16) : at;
    const hhmmss = at.length >= 19 ? at.slice(11, 19) : at;
    let timeCell;
    if (at.startsWith(todayPrefix)) {
      timeCell = escapeHtml(hhmm);
    } else if (at.length >= 19) {
      timeCell = escapeHtml(hhmm) + '<span class="notif-date">' + escapeHtml(at.slice(0, 10)) + '</span>';
    } else {
      timeCell = escapeHtml(at);
    }
    return '<div class="notif-row">' +
      '<div class="notif-header" onclick="toggleNotifOpen(' + idx + ')">' +
        '<span class="notif-chevron">' + chevron + '</span>' +
        '<span class="notif-time" title="' + escapeHtml(at || '') + '">' + timeCell + '</span>' +
        svcPill + statusPill + kindPill + titlePart +
      '</div>' +
      previewLine + bodyPanel + errLine +
    '</div>';
  }).join('');
  const remaining = filtered.length - visible.length;
  const footer = remaining > 0
    ? '<div class="notif-loadmore"><button type="button" onclick="loadMoreNotifs()">Show ' + Math.min(NOTIF_LOAD_MORE_STEP, remaining) + ' more (of ' + remaining + ' hidden)</button></div>'
    : (_notifShowCount > 5 && filtered.length <= _notifShowCount
      ? '<div class="notif-loadmore"><button type="button" onclick="collapseNotifsToNewest()">Collapse to newest 5</button></div>'
      : '');
  body.innerHTML = rows + footer;
}

function showToast(message, type = 'info', duration = 4000) {
  const t = document.createElement('div');
  t.className = 'toast ' + type;
  t.textContent = message;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), duration);
}

function getStep() {
  const anyChecked = state.sites.some(s => s.status !== 'unknown');
  if (!anyChecked) return 1;
  if (!state.allLoggedIn) return 2;
  if (state.runStatus === 'running' || state.runStatus === 'stopping') return 3;
  if (state.lastRun) return 4;
  // Logged in, no run yet. If scheduler is enabled the scheduler will handle
  // it — return 'waiting' so the step shows subtle yellow instead of active
  // red (which would imply the user needs to act).
  return state.loopEnabled ? 'waiting' : 3;
}

function render() {
  const cards = document.getElementById('siteCards');
  const session = document.getElementById('activeSession');
  const strip = document.getElementById('statusStrip');
  const steps = document.getElementById('steps');
  const batchInfo = document.getElementById('batchRedeemInfo');
  const btnRunAll = document.getElementById('btnRunAll');
  const btnCheckAll = document.getElementById('btnCheckAll');
  const currentStep = getStep();

  if (document.body.dataset.tab === 'schedule') renderScheduleTab();

  // Batch-redeem panel: shows when there are pending GOG codes OR a batch is active.
  const br = state.batchRedeem;
  if (br) {
    batchInfo.style.display = 'block';
    const s = br.stats || {};
    const progressBar = '<span style="color:var(--text-8)">' + br.index + ' / ' + br.total + ' codes</span>';
    const statsLine = [s.redeemed + ' redeemed', s.used + ' already', s.notFound + ' invalid', s.timeouts ? s.timeouts + ' timeouts' : null, s.errors ? s.errors + ' errors' : null].filter(Boolean).join(', ');
    const bgColor = br.phase === 'awaiting-captcha' ? 'var(--danger-4)' : br.phase === 'done' ? 'var(--accent-2)' : br.phase === 'stopped' || br.phase === 'error' ? 'var(--warn-6)' : 'var(--surface-29)';
    const borderColor = br.phase === 'awaiting-captcha' ? 'var(--danger-12)' : br.phase === 'done' ? 'var(--accent-13)' : 'var(--border-15)';
    let buttonsHtml = '';
    if (br.phase === 'running' || br.phase === 'awaiting-captcha') {
      buttonsHtml = '<button class="btn btn-stop" onclick="stopBatchRedeem()">Stop</button>';
    } else {
      buttonsHtml = '<button class="btn btn-cancel" onclick="clearBatchRedeem()">Dismiss</button>';
    }
    batchInfo.innerHTML =
      '<div style="background:' + bgColor + ';border:1px solid ' + borderColor + ';border-radius:var(--radius-lg);padding:10px 14px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">' +
      '  <div style="flex:1;min-width:240px">' +
      '    <div style="font-weight:600;margin-bottom:2px">Batch redeem — ' + br.phase + '</div>' +
      '    <div style="font-size:calc(13px * var(--font-scale));margin-bottom:4px">' + br.message + '</div>' +
      '    <div style="font-size:calc(12px * var(--font-scale));color:var(--text-8)">' + progressBar + ' · ' + (statsLine || 'no results yet') + '</div>' +
      '  </div>' +
      '  <div>' + buttonsHtml + '</div>' +
      '</div>';
  } else if (pendingGogCount > 0) {
    batchInfo.style.display = 'block';
    batchInfo.innerHTML =
      '<div style="background:var(--surface-29);border-radius:var(--radius-lg);padding:10px 14px;display:flex;align-items:center;gap:12px">' +
      '  <div style="flex:1"><b>' + pendingGogCount + ' pending GOG code' + (pendingGogCount === 1 ? '' : 's') + '</b> — solve captcha once, remaining auto-process</div>' +
      '  <button class="btn btn-run" onclick="startBatchRedeem()">Batch Redeem</button>' +
      '</div>';
  } else {
    batchInfo.style.display = 'none';
  }

  // Steam batch-redeem panel — same pattern, separate state.
  const steamInfo = document.getElementById('steamRedeemInfo');
  const sr = state.steamRedeem;
  if (sr) {
    steamInfo.style.display = 'block';
    const s = sr.stats || {};
    const progressBar = '<span style="color:var(--text-8)">' + sr.index + ' / ' + sr.total + ' keys</span>';
    const statsBits = [];
    if (s.redeemed) statsBits.push(s.redeemed + ' redeemed');
    if (s.alreadyOwned) statsBits.push(s.alreadyOwned + ' already owned');
    if (s.usedElsewhere) statsBits.push(s.usedElsewhere + ' used elsewhere');
    if (s.invalid) statsBits.push(s.invalid + ' invalid');
    if (s.regionLocked) statsBits.push(s.regionLocked + ' region-locked');
    if (s.rateLimited) statsBits.push('rate-limited');
    if (s.timeouts) statsBits.push(s.timeouts + ' timeouts');
    if (s.errors) statsBits.push(s.errors + ' errors');
    const statsLine = statsBits.join(', ');
    const bgColor = sr.phase === 'awaiting-captcha' ? 'var(--danger-4)' : sr.phase === 'done' ? 'var(--accent-2)' : sr.phase === 'stopped' || sr.phase === 'error' ? 'var(--warn-6)' : 'var(--surface-29)';
    const borderColor = sr.phase === 'awaiting-captcha' ? 'var(--danger-12)' : sr.phase === 'done' ? 'var(--accent-13)' : 'var(--border-15)';
    let buttonsHtml = '';
    if (sr.phase === 'running' || sr.phase === 'awaiting-captcha') {
      buttonsHtml = '<button class="btn btn-stop" onclick="stopSteamRedeem()">Stop</button>';
    } else {
      buttonsHtml = '<button class="btn btn-cancel" onclick="clearSteamRedeem()">Dismiss</button>';
    }
    steamInfo.innerHTML =
      '<div style="background:' + bgColor + ';border:1px solid ' + borderColor + ';border-radius:var(--radius-lg);padding:10px 14px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">' +
      '  <div style="flex:1;min-width:240px">' +
      '    <div style="font-weight:600;margin-bottom:2px">Steam batch redeem — ' + sr.phase + '</div>' +
      '    <div style="font-size:calc(13px * var(--font-scale));margin-bottom:4px">' + sr.message + '</div>' +
      '    <div style="font-size:calc(12px * var(--font-scale));color:var(--text-8)">' + progressBar + ' · ' + (statsLine || 'no results yet') + '</div>' +
      '  </div>' +
      '  <div>' + buttonsHtml + '</div>' +
      '</div>';
  } else if (pendingSteamCount > 0) {
    steamInfo.style.display = 'block';
    steamInfo.innerHTML =
      '<div style="background:var(--surface-29);border-radius:var(--radius-lg);padding:10px 14px;display:flex;align-items:center;gap:12px">' +
      '  <div style="flex:1"><b>' + pendingSteamCount + ' pending Steam key' + (pendingSteamCount === 1 ? '' : 's') + '</b> — auto-redeems each via store.steampowered.com</div>' +
      '  <button class="btn btn-run" onclick="startSteamRedeem()">Batch Redeem on Steam</button>' +
      '</div>';
  } else {
    steamInfo.style.display = 'none';
  }

  const stepLabels = ['Check sessions', 'Log in to sites', 'First run', 'Done!'];
  steps.innerHTML = stepLabels.map((label, i) => {
    const num = i + 1;
    let cls = 'step';
    if (currentStep === 'waiting') {
      if (num <= 2) cls += ' done';
      else if (num === 3) cls += ' waiting';
    } else {
      if (num < currentStep) cls += ' done';
      else if (num === currentStep) cls += ' active';
    }
    if (num === 4 && state.allLoggedIn && state.lastRun) cls += ' done';
    return (i > 0 ? '<span class="step-arrow">&rarr;</span>' : '') + '<span class="' + cls + '">' + num + '. ' + label + '</span>';
  }).join('');

  // Once all sessions are OK the stepper is no longer actionable — the strip
  // below communicates current state more compactly. Also hide stepper + cards
  // during an active login (so the VNC iframe has more room) or whenever the
  // user has clicked the chevron in the status strip to collapse the session
  // panel manually.
  steps.style.display = (state.allLoggedIn || state.activeBrowser || sessionsCollapsed) ? 'none' : 'flex';
  cards.style.display = (state.activeBrowser || sessionsCollapsed) ? 'none' : 'grid';

  const isRunning = state.runStatus === 'running';
  const isStopping = state.runStatus === 'stopping';
  const disabled = busy || !!state.activeBrowser || isRunning || isStopping;
  btnCheckAll.disabled = disabled;
  btnRunAll.disabled = disabled && !isRunning;

  if (isRunning) {
    btnRunAll.textContent = 'Stop Scripts';
    btnRunAll.className = 'btn btn-stop';
    btnRunAll.disabled = false;
    btnRunAll.onclick = stopRun;
  } else if (isStopping) {
    // Stop was clicked but the child subtree is still draining (Chromium
    // takes a few seconds to release /fgc/data/browser). Keep the button
    // visually in "stop" colors and disabled — clicking again wouldn't
    // do anything useful, and flipping to "Run Now" while runProcess is
    // still truthy would let the user trigger an immediately-rejected
    // request (server's browserBusy mutex catches it, but the UX is
    // confusing).
    btnRunAll.textContent = 'Stopping...';
    btnRunAll.className = 'btn btn-stop';
    btnRunAll.disabled = true;
    btnRunAll.onclick = null;
  } else {
    btnRunAll.textContent = 'Run Now';
    btnRunAll.className = 'btn btn-run';
    btnRunAll.onclick = runAll;
  }

  // Placeholder: swap between first-time setup instructions and a shorter
  // "ready" message when all sessions are logged in. Leaving the main area
  // empty was confusing — there's no banner anymore, and the VNC iframe only
  // appears during active login or claim runs.
  const btnShowBrowser = document.getElementById('btnShowBrowser');
  if (btnShowBrowser) {
    // Login + batch-redeem flows already mount the iframe themselves and
    // would break if we removed it — show the button disabled with a label
    // that matches the actual state.
    const ownedElsewhere = !!(state.activeBrowser || state.batchRedeem || state.steamRedeem);
    btnShowBrowser.disabled = ownedElsewhere;
    btnShowBrowser.textContent = ownedElsewhere ? 'Browser shown' : (userShowBrowser ? 'Hide browser' : 'Show browser');
    btnShowBrowser.classList.toggle('active', userShowBrowser || ownedElsewhere);
  }
  const btnPopoutBrowser = document.getElementById('btnPopoutBrowser');
  if (btnPopoutBrowser) {
    // Pop out only makes sense as a follow-up to Show browser — it'd be noise
    // (or worse, a dead link in degraded networks) if always visible.
    const iframeMounted = !!(userShowBrowser || state.activeBrowser || state.batchRedeem || state.steamRedeem);
    btnPopoutBrowser.style.display = iframeMounted ? '' : 'none';
  }

  const placeholder = document.getElementById('vncPlaceholder');
  if (placeholder && !state.activeBrowser && !state.batchRedeem && !state.steamRedeem && !showingLog && !userShowBrowser) {
    placeholder.style.display = 'flex';
    const wrap = inner => '<div style="max-width:520px;font-size:calc(14px * var(--font-scale));line-height:1.7;color:var(--text-15)">' + inner + '</div>';
    if (state.startupAutoCheck) {
      placeholder.innerHTML = wrap('Checking sessions (' + state.startupAutoCheck.current + '/' + state.startupAutoCheck.total + ')…');
    } else if (state.allLoggedIn && state.sites.length > 0) {
      // Status strip in the header already communicates "all sessions OK" —
      // don't repeat it here. Just explain what this empty space is for.
      placeholder.innerHTML = wrap(
        'Click <b style="color:var(--text-25)">Run Now</b> to trigger an immediate claim, or let the scheduler handle it on its next tick.<br><br>' +
        'Click <b style="color:var(--text-25)">Login</b> on a session card or <b style="color:var(--text-25)">Show browser</b> in the header to mount the live browser view here. ' +
        'Run output streams in the <b style="color:var(--text-25)">Logs</b> tab.'
      );
    } else {
      const activeSites = state.sites.filter(s => s.active !== false);
      const need = activeSites.filter(s => s.status === 'not_logged_in').length;
      const total = activeSites.length;
      if (need > 0) {
        placeholder.innerHTML = wrap(
          '<b style="color:var(--danger-12)">' + need + ' of ' + total + ' session' + (total === 1 ? '' : 's') + ' need' + (need === 1 ? 's' : '') + ' login.</b><br><br>' +
          'Click <b style="color:var(--text-25)">Login</b> on a red card — the browser will appear here so you can sign in (captchas, MFA, etc.).<br>' +
          'When done, click <span class="highlight">"I\\'m Logged In"</span> to save the session.'
        );
      } else {
        // Sites haven't all settled yet (some 'unknown' or 'error') and the
        // startupAutoCheck flag isn't set — render a neutral message rather
        // than the stale tutorial that used to live here.
        placeholder.innerHTML = wrap('Checking sessions…');
      }
    }
  }

  // Status strip — one line that rolls up the old green banner + "Next run" line.
  // Counts active services only; deactivated ones don't affect "All sessions OK".
  const activeSites = state.sites.filter(s => s.active !== false);
  const totalCount = activeSites.length;
  const secondaryParts = [];
  // Prefer the ISO timestamps so cross-TZ relative-time math is accurate.
  // Naked server-local strings (the *Iso-less fallbacks) get parsed as
  // browser-local by JS Date, which is off by the TZ offset for users
  // whose browser TZ differs from server TZ.
  if (!isRunning && (state.nextScheduledRunIso || state.nextScheduledRun)) {
    secondaryParts.push('Next run ' + formatTimestamp(state.nextScheduledRunIso || state.nextScheduledRun, 'relative'));
  }
  if (state.lastRun) {
    const dur = state.lastRun.durationSec != null ? Math.round(state.lastRun.durationSec / 60) + 'm' : '';
    secondaryParts.push('Last run ' + formatTimestamp(state.lastRun.atIso || state.lastRun.at, 'relative') + ' (' + state.lastRun.status + (dur ? ', ' + dur : '') + ')');
  }
  let stripSecondary = secondaryParts.join(' · ');
  let stripKind = 'info';
  let stripText = null;
  if (state.startupAutoCheck) {
    stripKind = 'warn';
    stripText = '⏳ Startup: checking sessions (' + state.startupAutoCheck.current + '/' + state.startupAutoCheck.total + ') — ' + state.startupAutoCheck.siteName + '…';
    stripSecondary = '';
  } else if (state.activeBrowser) {
    stripText = null; // activeSession row owns this state
  } else if (isRunning) {
    stripKind = 'warn';
    // runSource carries a richer identifier than the original 'scheduler'/
    // 'panel' constants — the scheduler tags it 'scheduler-main' or
    // 'scheduler-ms' (with an optional ':site+site' suffix), and the panel's
    // per-card Run uses 'panel:<id>'. Treat any prefix as the run kind.
    const src = (state.runSource && /^scheduler/.test(state.runSource)) ? 'scheduler' : 'manual';
    stripText = '● Run in progress (' + src + ')…';
  } else if (activeSites.some(s => s.status === 'not_logged_in')) {
    stripKind = 'err';
    const missing = activeSites.filter(s => s.status === 'not_logged_in').map(s => s.name).join(', ');
    stripText = '● Login needed for: ' + missing;
  } else if (state.allLoggedIn && totalCount > 0) {
    const label = totalCount === 1 ? 'session' : 'sessions';
    if (state.runStatus === 'finished') {
      stripKind = 'warn';
      stripText = '● All ' + totalCount + ' ' + label + ' OK · last run had errors — check Logs';
    } else {
      stripKind = 'ok';
      stripText = '● All ' + totalCount + ' ' + label + ' OK';
    }
  } else if (totalCount > 0) {
    stripKind = 'info';
    stripText = 'Click "Check All Sessions" to get started';
  }

  if (stripText && !sessionsCollapsed) {
    strip.style.display = 'flex';
    strip.className = 'status-strip sessions-only ' + stripKind;
    strip.innerHTML =
      '<span class="strip-primary">' + stripText + '</span>' +
      (stripSecondary ? '<span class="strip-secondary">' + stripSecondary + '</span>' : '');
  } else {
    strip.style.display = 'none';
  }

  // Compact session row — replaces the full cards strip when collapsed.
  // One mini-card per active service: name + status glyph (✓ / ✕ / ? / !).
  const compact = document.getElementById('compactSessions');
  if (compact) {
    if (sessionsCollapsed) {
      compact.classList.add('shown');
      const glyphFor = s =>
        s.status === 'logged_in'      ? '✓' :
        s.status === 'not_logged_in'  ? '✕' :
        s.status === 'error'          ? '!' :
                                        '?';
      // CSS classes are hyphenated (.mini-card.logged-in), statuses use
      // underscores; map them the same way the full cards' dot does.
      const miniClass = s =>
        s.status === 'logged_in'     ? 'logged-in' :
        s.status === 'not_logged_in' ? 'not-logged-in' :
        s.status === 'error'         ? 'error' :
                                       'unknown';
      compact.innerHTML = activeSites.map(s =>
        '<span class="mini-card ' + miniClass(s) + '" title="' + s.name + ': ' + s.status.replace('_', ' ') + '">' +
          escapeHtml(s.name) +
          '<span class="mini-glyph">' + glyphFor(s) + '</span>' +
        '</span>'
      ).join('');
    } else {
      compact.classList.remove('shown');
      compact.innerHTML = '';
    }
  }
  const btnHeaderCollapse = document.getElementById('btnHeaderCollapse');
  if (btnHeaderCollapse) {
    btnHeaderCollapse.textContent = sessionsCollapsed ? '▾' : '▴';
    const t = sessionsCollapsed ? 'Expand session details' : 'Collapse session details';
    btnHeaderCollapse.title = t;
    btnHeaderCollapse.setAttribute('aria-label', t);
  }

  // Captcha banner — shows on every tab when a runner has flagged a captcha.
  // Click drops the user straight into Sessions tab + collapsed + browser shown.
  const captchaBanner = document.getElementById('captchaBanner');
  if (captchaBanner) {
    if (state.captchaPending) {
      captchaBanner.style.display = 'flex';
      const since = state.captchaPending.since
        ? ' · started ' + formatTimestamp(state.captchaPending.since, 'relative')
        : '';
      captchaBanner.innerHTML =
        '<span class="cb-icon">⚠</span>' +
        '<span class="cb-text">' +
          escapeHtml(state.captchaPending.service) + ' captcha — ' +
          escapeHtml(state.captchaPending.label) + since +
        '</span>' +
        '<span class="cb-cta">Open browser →</span>';
    } else {
      captchaBanner.style.display = 'none';
    }
  }

  // Update-available pill in the header (issue #39). state.updateAvailable
  // is null when checks are disabled, GitHub returned no newer release,
  // or the poll hasn't completed yet — pill stays hidden in those cases.
  const updatePill = document.getElementById('updatePill');
  if (updatePill) {
    if (state.updateAvailable && state.updateAvailable.latest) {
      const ua = state.updateAvailable;
      updatePill.style.display = 'inline-flex';
      updatePill.textContent = 'v' + (ua.current || '?') + ' → ' + ua.latest + ' available';
      updatePill.href = ua.releaseUrl || 'https://github.com/feldorn/free-games-claimer/releases';
    } else {
      updatePill.style.display = 'none';
    }
  }

  // Headless one-shot banner — shows on every tab whenever RUN_ON_STARTUP=2
  // is the effective config. The container will exit after the boot run
  // completes, so the panel goes away — make sure the user sees this
  // before navigating into something that depends on the panel staying up.
  const headlessBanner = document.getElementById('headlessBanner');
  if (headlessBanner) {
    if (state.runOnStartup === 2) {
      headlessBanner.style.display = 'flex';
      const running = state.runStatus === 'running';
      const headline = running
        ? 'One-shot mode — claim run in progress, container will exit when it finishes'
        : 'One-shot mode active (RUN_ON_STARTUP=2) — container will exit after the next claim run';
      headlessBanner.innerHTML =
        '<span class="hb-icon">⚠</span>' +
        '<span class="hb-text">' + escapeHtml(headline) +
          '<small>To revert: edit data/config.json and remove scheduler.runOnStartup, or change Settings → Schedule before the run completes. The panel will be unreachable until something restarts the container.</small>' +
        '</span>';
    } else {
      headlessBanner.style.display = 'none';
    }
  }

  // Diagnostics banner — appears when there's an undecided error
  // fingerprint AND the user hasn't clicked Never Share. Three actions:
  // Share opens the prefilled GitHub URL + marks decided; Don't Share
  // marks dismissed (per-fingerprint, never re-prompts for this one);
  // Never Share flips the global enabled=false (silences ALL future
  // banners, Settings tab can re-enable).
  const diagBanner = document.getElementById('diagBanner');
  if (diagBanner) {
    const diag = state.diagnostics;
    if (diag && diag.enabled && diag.pending) {
      const p = diag.pending;
      diagBanner.style.display = 'flex';
      const summary = (p.errorClass || 'Error') + ': ' + (p.message || '').slice(0, 120);
      diagBanner.innerHTML =
        '<span class="db-icon">⚙</span>' +
        '<span class="db-text">Encountered an error in <b>' + escapeHtml(p.script || 'unknown') + '</b>. Share to help improve the project?' +
          '<small>' + escapeHtml(summary) + '</small>' +
        '</span>' +
        '<div class="db-actions">' +
          '<button class="db-share" data-diag-fp="' + escapeHtml(p.fingerprint) + '" data-diag-act="share" title="Open a pre-filled GitHub issue in a new tab — you can review and edit the body before submitting">Share</button>' +
          '<button class="db-skip"  data-diag-fp="' + escapeHtml(p.fingerprint) + '" data-diag-act="dismiss" title="Dismiss just this error — same error won\\'t re-prompt">Don\\'t Share</button>' +
          '<button class="db-never" data-diag-act="never" title="Turn off the error-report banner entirely. Settings → Notifications can re-enable.">Never Share</button>' +
        '</div>';
    } else {
      diagBanner.style.display = 'none';
    }
  }

  // Split sites into active (main grid) and inactive (drawer below).
  // Sort each group alphabetically by name so the visual order is stable
  // and predictable across all card groupings on the Sessions tab.
  const byName = (a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
  const activeCards = state.sites.filter(s => s.active !== false).slice().sort(byName);
  const inactiveCards = state.sites.filter(s => s.active === false).slice().sort(byName);

  cards.innerHTML = activeCards.map(s => {
    const dotClass = s.status === 'logged_in' ? 'logged-in' : s.status === 'not_logged_in' ? 'not-logged-in' : s.status === 'error' ? 'error' : 'unknown';
    const statusClass = dotClass;
    let statusText = 'Not checked';
    if (s.status === 'logged_in') statusText = 'Logged in' + (s.user ? ' as ' + s.user : '') + '.';
    else if (s.status === 'not_logged_in') statusText = 'Not logged in.';
    else if (s.status === 'error') statusText = 'Error checking.';
    if (s.lastSuccessfulRun) statusText += ' Successful Run ' + s.lastSuccessfulRun + '.';
    else statusText += ' Successful Run: never.';
    const versionLabel = s.version ? '<div class="site-card-version">v' + escapeHtml(s.version) + '</div>' : '';
    // Login OR Check button, status-driven. The "force re-login" override
    // is rendered separately as a small bare icon in the card header
    // (top-right, next to the version) so it doesn't look like a primary
    // action button — only shown when logged in, since when not-logged-in
    // the Login button is already directly available.
    const isLoggedIn = s.status === 'logged_in';
    const loginOrCheck = isLoggedIn
      ? '<button class="btn btn-check" onclick="checkSite(\\'' + s.id + '\\')" ' + (disabled ? 'disabled' : '') + '>Check</button>'
      : '<button class="btn btn-login" onclick="launchSite(\\'' + s.id + '\\')" ' + (disabled ? 'disabled' : '') + '>Login</button>';
    const reloginIcon = isLoggedIn
      ? '<button class="site-card-relogin" onclick="confirmRelogin(\\'' + s.id + '\\')" ' + (disabled ? 'disabled' : '') + ' title="Change account / force re-login" aria-label="Change account">↻</button>'
      : '';
    // Site-link target needs both target="_blank" (open in new tab when
    // the panel is at top-level) AND target="_top" (navigate the parent
    // tab when iframed inside Organizr / similar). The latter is the
    // only way to escape iframe-sandbox context for destinations that
    // send strict cross-origin-isolation headers — Epic, Microsoft
    // Rewards, Steam all set CORP/COEP/COOP same-origin, which combined
    // with iframe sandbox produces ERR_BLOCKED_BY_RESPONSE even with
    // allow-popups-to-escape-sandbox. Plain anchor with target="_top"
    // tagged uses an onclick handler that picks the right target at
    // click time based on whether we're framed.
    const extLinkIcon = s.siteUrl
      ? '<a class="site-card-extlink" href="' + escapeHtml(s.siteUrl) + '" onclick="return openSiteUrl(this)" target="_blank" title="Open ' + escapeHtml(s.name) + ' (replaces tab if inside Organizr; middle-click for new tab)" aria-label="Open ' + escapeHtml(s.name) + '">↗</a>'
      : '';
    return '<div class="site-card">' +
      '<div class="site-card-header">' +
        '<div class="dot ' + dotClass + '"></div>' +
        '<div class="name">' + s.name + '</div>' +
        versionLabel +
        extLinkIcon +
        reloginIcon +
      '</div>' +
      '<div class="status ' + statusClass + '">' + statusText + '</div>' +
      '<div class="card-actions">' +
        loginOrCheck +
        '<button class="btn btn-import" onclick="openImportModal(\\'' + s.id + '\\')" ' + (disabled ? 'disabled' : '') + ' title="Import cookies for this site (paste JSON or upload a file)">↑ Cookie</button>' +
        '<button class="btn btn-run-single" onclick="runSite(\\'' + s.id + '\\')" ' + (disabled ? 'disabled' : '') + ' title="Run this service now">Run</button>' +
      '</div>' +
    '</div>';
  }).join('');

  // Compact cards for active watch-only collectors. Smaller than full
  // session cards (no dot, no Login/Check, just a Run button) so the
  // page stays scannable as the watcher list grows. Inactive watchers
  // are surfaced in Settings → Services rather than here, to keep
  // this page focused on what's currently in play.
  const watcherEl = document.getElementById('watcherCards');
  // Sort watchers alphabetically by name to match the active/available
  // cards above (consistent ordering across all Sessions card groupings).
  const watchers = (state.watchers || []).slice().sort(byName);
  if (watcherEl) {
    if (watchers.length === 0 || sessionsCollapsed) {
      watcherEl.style.display = 'none';
      watcherEl.innerHTML = '';
    } else {
      watcherEl.style.display = 'block';
      const watcherCardsHtml = watchers.map(w => {
        const versionLabel = w.version ? '<div class="site-card-version">v' + escapeHtml(w.version) + '</div>' : '';
        const extLinkIcon = w.siteUrl
          ? '<a class="site-card-extlink" href="' + escapeHtml(w.siteUrl) + '" onclick="return openSiteUrl(this)" target="_blank" title="Open ' + escapeHtml(w.name) + ' (replaces tab if inside Organizr; middle-click for new tab)" aria-label="Open ' + escapeHtml(w.name) + '">↗</a>'
          : '';
        // Lenovo Gaming surfaces its tracked drops inline — status pill,
        // title, countdown, "Got it" toggle, ↗ link per drop. Other
        // watchers stay simple: just "Watch-only" + Run.
        let bodyHtml = '<div class="status">Watch-only</div>';
        if (w.id === 'lenovo-gaming') {
          const lg = state.lenovoGaming || { drops: [] };
          // Filter to user-actionable drops: not ended, not user-collected.
          // Sort: active first (no scheduledAt), then coming-soon ascending by schedule.
          const actionable = (lg.drops || [])
            .filter(d => d.status !== 'ended' && d.status !== 'expired' && d.status !== 'postponed' && !d.userCollected)
            .sort((a, b) => {
              if (a.status === 'active' && b.status !== 'active') return -1;
              if (b.status === 'active' && a.status !== 'active') return 1;
              const at = a.scheduledAt ? new Date(a.scheduledAt).getTime() : 0;
              const bt = b.scheduledAt ? new Date(b.scheduledAt).getTime() : 0;
              return at - bt;
            });
          if (actionable.length) {
            const dropsHtml = actionable.map(d => {
              let pillClass = 'soon', pillText = 'Coming soon';
              if (d.status === 'active') { pillClass = d.isRestocked ? 'restock' : 'live'; pillText = d.isRestocked ? 'Restocked' : 'Live now'; }
              let timeText = '';
              if (d.scheduledAt) {
                const ts = new Date(d.scheduledAt).getTime();
                if (Number.isFinite(ts)) {
                  const local = new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
                  timeText = local + formatCountdown(ts);
                }
              }
              const cleanTitle = d.title.replace(/^\((Coming Soon|Postponed|Ended|Expired|Restocked!?)\)\s*/i, '');
              // Title is a link to the drop page (clicking jumps to the
              // collection site, same as the ↗ icon). Two clickable surfaces
              // for the same target — bigger touch area + clearer affordance.
              return '<div class="lenovo-drop">' +
                '<span class="lenovo-pill ' + pillClass + '">' + escapeHtml(pillText) + '</span>' +
                '<a class="lenovo-title" href="' + escapeHtml(d.url) + '" onclick="return openSiteUrl(this)" target="_blank" title="' + escapeHtml(d.title) + '">' + escapeHtml(cleanTitle) + '</a>' +
                (timeText ? '<span class="lenovo-time">' + escapeHtml(timeText) + '</span>' : '') +
                '<a class="lenovo-go" href="' + escapeHtml(d.url) + '" onclick="return openSiteUrl(this)" target="_blank" title="Open drop page" aria-label="Open drop page">↗</a>' +
                '<button class="lenovo-collected" onclick="markLenovoCollected(\\'' + escapeHtml(d.id) + '\\')" title="Mark as collected (suppresses pre-claim notifications)">Got it</button>' +
              '</div>';
            }).join('');
            bodyHtml = '<div class="lenovo-drops">' + dropsHtml + '</div>';
          } else {
            bodyHtml = '<div class="status">No active or upcoming drops</div>';
          }
        }
        return '<div class="site-card watcher">' +
          '<div class="site-card-header">' +
            '<div class="name">' + escapeHtml(w.name) + '</div>' +
            versionLabel +
            extLinkIcon +
          '</div>' +
          bodyHtml +
          '<div class="card-actions">' +
            '<button class="btn btn-run-single" onclick="runSite(\\'' + w.id + '\\')" ' + (disabled ? 'disabled' : '') + ' title="Run this watcher now">Run</button>' +
          '</div>' +
        '</div>';
      }).join('');
      watcherEl.innerHTML =
        '<div class="watcher-section-title">Watchers</div>' +
        '<div class="watcher-cards">' + watcherCardsHtml + '</div>';
    }
  }

  // "Available services" drawer — inactive sites with a single Enable button.
  const drawer = document.getElementById('availableDrawer');
  if (drawer) {
    if (inactiveCards.length === 0 || sessionsCollapsed) {
      drawer.style.display = 'none';
    } else {
      drawer.style.display = 'block';
      const expanded = drawerExpanded;
      const cardsHtml = inactiveCards.map(s =>
        '<div class="site-card card-inactive">' +
          '<div class="site-card-header">' +
            '<div class="dot unknown"></div>' +
            '<div class="name">' + s.name + '</div>' +
          '</div>' +
          '<div class="status">Not active — enable to start using this service.</div>' +
          '<div class="card-actions">' +
            '<button class="btn btn-run" onclick="enableService(\\'' + s.id + '\\')">Enable</button>' +
          '</div>' +
        '</div>'
      ).join('');
      drawer.innerHTML =
        '<button class="drawer-head" onclick="toggleAvailableDrawer()" aria-expanded="' + expanded + '">' +
          '<span class="caret">' + (expanded ? '▾' : '▸') + '</span> ' +
          inactiveCards.length + ' service' + (inactiveCards.length === 1 ? '' : 's') + ' available' +
        '</button>' +
        '<div class="drawer-body" ' + (expanded ? '' : 'hidden') + '>' + cardsHtml + '</div>';
    }
  }

  if (state.activeBrowser) {
    session.style.display = 'flex';
    session.innerHTML =
      '<div class="label">Active:</div>' +
      '<div class="site-name">' + state.activeBrowser.name + ' - Complete the login in the browser below, then click "I\\\'m Logged In"</div>' +
      '<div class="card-actions">' +
        '<button class="btn btn-verify" onclick="verifyLogin()" ' + (busy ? 'disabled' : '') + '>I\\'m Logged In</button>' +
        '<button class="btn btn-cancel" onclick="cancelLogin()" ' + (busy ? 'disabled' : '') + '>Cancel</button>' +
      '</div>';
    showVnc();
  } else {
    session.style.display = 'none';
  }
}

// Build the noVNC URL appropriate for the current deployment. Used both by
// the embedded iframe and the "Pop out" new-tab button so they stay in sync.
// Through a reverse proxy (BASE_PATH set) noVNC is proxied at BASE_PATH/novnc/
// and the WebSocket path must be told to noVNC explicitly — by default it
// assumes "/websockify" at the origin root, which won't exist when proxied at
// a subfolder. For direct access (no BASE_PATH) the container's noVNC port is
// reachable at the same host.
function buildNovncUrl() {
  // NOVNC_URL env override (issue #20) for users whose reverse proxy
  // serves noVNC at a different host/path than the panel — e.g.
  // browser.example.com instead of fgc.example.com:6080. Should point
  // at the directory containing vnc.html (we append the file + query).
  if (NOVNC_URL) {
    return NOVNC_URL.replace(/\\/+$/, '') + '/vnc.html?autoconnect=true&resize=scale';
  }
  // v2.11.12: when Web-UI auth is active, always route through the panel's
  // same-origin /novnc/* proxy so the session cookie gates both HTTP and
  // the WebSocket upgrade. Same code path as BASE_PATH — the two just
  // happen to compose (BASE_PATH may be '' or '/foo').
  if (AUTH_ENABLED || BASE_PATH) {
    const prefix = BASE_PATH || '';
    const wsPath = (prefix ? prefix.replace(/^\\//, '') + '/' : '') + 'novnc/websockify';
    return prefix + '/novnc/vnc.html?autoconnect=true&resize=scale&path=' + encodeURIComponent(wsPath);
  }
  return location.protocol + '//' + location.hostname + ':' + NOVNC_PORT + '/vnc.html?autoconnect=true&resize=scale';
}

function showVnc() {
  hideRunLog();
  const container = document.getElementById('vncContainer');
  const placeholder = document.getElementById('vncPlaceholder');
  if (placeholder) placeholder.style.display = 'none';
  if (!container.querySelector('iframe')) {
    const iframe = document.createElement('iframe');
    iframe.src = buildNovncUrl();
    iframe.allow = 'fullscreen; clipboard-read; clipboard-write';
    container.appendChild(iframe);
  }
}

function popoutBrowser() {
  window.open(buildNovncUrl(), '_blank', 'noopener');
}

// Drop the user straight onto the captcha. Used by both the in-panel banner
// click and the ?focus=captcha deep link from notification pushes — the link
// arrives via a phone or whatever and we want the next tap to be solving the
// challenge, not navigating tabs.
function focusCaptcha() {
  if (document.body.dataset.tab !== 'sessions') switchTab('sessions');
  if (!sessionsCollapsed) {
    sessionsCollapsed = true;
    localStorage.setItem('sessionsCollapsed', '1');
  }
  if (!userShowBrowser && !state.activeBrowser && !state.batchRedeem && !state.steamRedeem) {
    userShowBrowser = true;
    showVnc();
  }
  render();
}

function hideVnc() {
  const container = document.getElementById('vncContainer');
  const iframe = container.querySelector('iframe');
  if (iframe) iframe.remove();
  const placeholder = document.getElementById('vncPlaceholder');
  if (placeholder) placeholder.style.display = 'flex';
  // Iframe was just removed externally (login ended, batch finished). The
  // user-toggle state must follow or the button label will lie.
  userShowBrowser = false;
}

// Header "Show browser" toggle. Lets the user peek at the live noVNC view
// regardless of run state — during a claim run the iframe normally gets
// swapped out for the run log, but the user may want to see what the
// browser is actually doing (e.g. when MS card clicks all time out).
// No-op during active login / batch redeem — those flows own the iframe
// and removing it here would break them.
function toggleBrowserView() {
  if (state.activeBrowser || state.batchRedeem || state.steamRedeem) return;
  userShowBrowser = !userShowBrowser;
  if (userShowBrowser) {
    showVnc(); // mounts iframe; also calls hideRunLog() which hides the log el
  } else {
    const container = document.getElementById('vncContainer');
    const iframe = container.querySelector('iframe');
    if (iframe) iframe.remove();
    // Don't auto-restore the run log here — earlier versions did, but a user
    // peeking at the browser mid-run then closing got jarring "log bleed-
    // through" on the Sessions tab. The Logs tab is one click away if they
    // want it; render() falls through to the placeholder.
  }
  render();
}

function showRunLog() {
  showingLog = true;
  const container = document.getElementById('vncContainer');
  const placeholder = document.getElementById('vncPlaceholder');
  if (placeholder) placeholder.style.display = 'none';
  const iframe = container.querySelector('iframe');
  if (iframe) iframe.style.display = 'none';
  let logEl = document.getElementById('runLog');
  if (!logEl) {
    logEl = document.createElement('div');
    logEl.id = 'runLog';
    logEl.className = 'run-log';
    container.appendChild(logEl);
  }
  logEl.style.display = 'block';
  pollLog();
}

function hideRunLog() {
  showingLog = false;
  if (logPollTimer) { clearTimeout(logPollTimer); logPollTimer = null; }
  const logEl = document.getElementById('runLog');
  if (logEl) logEl.style.display = 'none';
  const iframe = document.getElementById('vncContainer')?.querySelector('iframe');
  if (iframe) iframe.style.display = 'block';
}

async function pollLog() {
  if (!showingLog) return;
  try {
    const r = await api('GET', '/run-log?since=' + logOffset);
    const logEl = document.getElementById('runLog');
    if (logEl && r.lines.length) {
      r.lines.forEach(l => {
        const div = document.createElement('div');
        div.className = 'line ' + l.type;
        // See parallel comment in the Logs-tab render: hard space after
        // the time span keeps copy-pasted plaintext readable; null time
        // omits the span entirely for structural === / ─── lines.
        const timeSpan = l.time ? '<span class="time">' + String(l.time).slice(11, 19) + '</span> ' : '';
        div.innerHTML = timeSpan + escapeHtml(l.text);
        logEl.appendChild(div);
      });
      logEl.scrollTop = logEl.scrollHeight;
      logOffset = r.total;
    }
    if (r.status === 'running') {
      logPollTimer = setTimeout(pollLog, 1000);
    } else {
      await refreshState();
    }
  } catch {
    logPollTimer = setTimeout(pollLog, 2000);
  }
}

function escapeHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// One-shot guard for the ?focus=captcha deep link — applied after the first
// successful state load (so we know which tab/collapsed state is current)
// and the URL param is then stripped so a refresh doesn't re-trigger.
let initialUrlFocusApplied = false;
function applyUrlFocus() {
  if (initialUrlFocusApplied) return;
  initialUrlFocusApplied = true;
  const params = new URLSearchParams(location.search);
  if (params.get('focus') === 'captcha') {
    focusCaptcha();
    params.delete('focus');
    const search = params.toString();
    history.replaceState({}, '', location.pathname + (search ? '?' + search : ''));
  }
}

async function refreshState() {
  try {
    state = await api('GET', '/state');
    // Pending-redeem counts are now folded into /api/state (issue #17).
    // Keep the standalone pendingGogCount / pendingSteamCount module
    // variables in sync so the existing render paths that read them
    // (Sessions tab batch-redeem badge, etc.) don't need to change.
    if (typeof state.pendingGogCount === 'number') pendingGogCount = state.pendingGogCount;
    if (typeof state.pendingSteamCount === 'number') pendingSteamCount = state.pendingSteamCount;
    // v2.11.12: hydrate AUTH_ENABLED from state so buildNovncUrl() picks
    // the same-origin /novnc/* path when the panel is auth-gated.
    if (state && state.authState) AUTH_ENABLED = !!state.authState.active;
    render();
    if (typeof updateBatchPolling === 'function') updateBatchPolling();
    applyUrlFocus();
  } catch {}
}

// External-link click handler. Honors the panel.externalLinkMode
// setting from /api/state. Three modes:
//   - 'auto' (default): iframed → break out via window.top, top-level
//     → let target="_blank" do its thing (new tab).
//   - 'same-tab':       always navigate the top window. Replaces the
//     dashboard if iframed; replaces the panel if top-level. Lets the
//     user prefer same-tab regardless of context.
//   - 'new-tab':        always force target="_blank" semantics.
//
// Background on auto-mode: when the panel is iframed inside Organizr
// (or similar), Chromium's iframe-sandbox interactions with
// cross-origin-isolation headers (CORP/COEP/COOP same-origin) on
// destinations like Epic / MS Rewards / Steam cause new-tab navigation
// to fail with ERR_BLOCKED_BY_RESPONSE even with
// allow-popups-to-escape-sandbox set. Top-nav breaks free of the
// iframe entirely. Middle-click still uses the browser's native new-
// tab mechanism (independent of this handler) and works regardless.
function openSiteUrl(linkEl) {
  const mode = (state && state.externalLinkMode) || 'auto';
  if (mode === 'same-tab') {
    const url = linkEl.href;
    try { (window.top || window).location.href = url; return false; }
    catch { return true; }
  }
  if (mode === 'new-tab') {
    return true; // let target="_blank" do its thing in any context
  }
  // 'auto': iframed → top-nav, else default-blank.
  if (window.self === window.top) return true;
  const url = linkEl.href;
  try { window.top.location.href = url; }
  catch { return true; }
  return false;
}

async function launchSite(siteId) {
  busy = true; render();
  try {
    const r = await api('POST', '/launch', { site: siteId });
    if (r.success) {
      showToast('Browser launched for ' + r.name + '. Log in now!', 'success');
    } else {
      showToast(r.error || 'Failed to launch browser.', 'error');
    }
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

async function verifyLogin() {
  busy = true; render();
  try {
    const r = await api('POST', '/verify');
    if (r.loggedIn) {
      if (r.warning) showToast('Logged in as ' + r.user + ', but: ' + r.warning, 'info', 12000);
      else showToast('Logged in as ' + r.user + '! Session saved.', 'success');
      hideVnc();
    } else {
      showToast(r.message || 'Login not detected. Keep trying.', 'error');
    }
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

async function cancelLogin() {
  busy = true; render();
  try {
    await api('POST', '/close');
    showToast('Browser closed.', 'info');
    hideVnc();
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

async function checkSite(siteId) {
  busy = true; render();
  const siteName = state.sites.find(s => s.id === siteId)?.name || siteId;
  showToast('Checking ' + siteName + '...', 'info', 2000);
  try {
    const r = await api('POST', '/check', { site: siteId });
    if (r.error) showToast(r.error, 'error');
    else if (r.loggedIn && r.warning) showToast(siteName + ': logged in as ' + r.user + ', but: ' + r.warning, 'info', 12000);
    else if (r.loggedIn) showToast(siteName + ': logged in as ' + r.user, 'success');
    else if (r.reason) showToast(siteName + ': not logged in — ' + r.reason, 'error', 12000);
    else showToast(siteName + ': not logged in', 'error');
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

async function checkAll() {
  busy = true; render();
  showToast('Checking all sessions...', 'info', 3000);
  try {
    await api('POST', '/check-all');
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

// Cookie-import modal — paste-or-upload entry, validate JSON shape on
// the client before sending so trivial typos surface fast, then
// dispatch to /api/site/cookies which handles domain validation,
// addCookies, and a follow-up checkSiteStatus.
let importModalSiteId = null;
function openImportModal(siteId) {
  importModalSiteId = siteId;
  const site = state.sites.find(s => s.id === siteId);
  if (!site) return;
  const modal = document.getElementById('importModal');
  document.getElementById('importModalSite').textContent = site.name;
  document.getElementById('importFileInput').value = '';
  document.getElementById('importPasteInput').value = '';
  setCookieMsg('', '');
  modal.style.display = 'flex';
  // Wire up the action buttons each open so closures capture the
  // current siteId without a global handler reference.
  const cancelBtn = modal.querySelector('.import-cancel');
  const submitBtn = modal.querySelector('.import-submit');
  cancelBtn.onclick = closeImportModal;
  submitBtn.onclick = () => submitCookies();
  modal.onclick = (e) => { if (e.target === modal) closeImportModal(); };
  document.addEventListener('keydown', importModalEscHandler);
}
function importModalEscHandler(e) { if (e.key === 'Escape') closeImportModal(); }
function closeImportModal() {
  const modal = document.getElementById('importModal');
  modal.style.display = 'none';
  modal.onclick = null;
  importModalSiteId = null;
  document.removeEventListener('keydown', importModalEscHandler);
}
function setCookieMsg(text, kind) {
  const el = document.getElementById('importModalMsg');
  el.textContent = text;
  el.className = 'import-modal-msg ' + (kind || '');
}
async function submitCookies() {
  if (!importModalSiteId) return;
  const fileInput = document.getElementById('importFileInput');
  const pasteInput = document.getElementById('importPasteInput');
  let raw = pasteInput.value.trim();
  if (fileInput.files && fileInput.files[0]) {
    try { raw = await fileInput.files[0].text(); }
    catch (e) { setCookieMsg('Could not read file: ' + e.message, 'error'); return; }
  }
  if (!raw) { setCookieMsg('Paste a cookie JSON or pick a file first', 'error'); return; }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (e) { setCookieMsg('Invalid JSON: ' + e.message, 'error'); return; }
  setCookieMsg('Importing...', 'info');
  const submitBtn = document.querySelector('#importModal .import-submit');
  if (submitBtn) submitBtn.disabled = true;
  try {
    const result = await api('POST', '/site/cookies', { site: importModalSiteId, cookies: parsed });
    if (result.success) {
      const note = result.loggedIn
        ? 'Imported ' + result.applied + ' cookie(s); session check passed' + (result.user ? ' (logged in as ' + result.user + ')' : '')
        : 'Imported ' + result.applied + ' cookie(s); session check still says not logged in (' + (result.reason || 'cookies may be expired or missing the auth cookie') + ')';
      closeImportModal();
      if (result.loggedIn && result.warning) showToast(note + ', but: ' + result.warning, 'info', 12000);
      else showToast(note, result.loggedIn ? 'success' : 'info', result.reason ? 12000 : 6000);
      await refreshState();
    } else {
      setCookieMsg(result.error || 'Import failed', 'error');
    }
  } catch (e) {
    setCookieMsg('Upload failed: ' + e.message, 'error');
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

// Change-accounts confirm — opens the Login flow for the site only
// after the user confirms, so a stray click on ↻ next to a working
// session doesn't drop them into a fresh browser cold-start.
function confirmRelogin(siteId) {
  const site = state.sites.find(s => s.id === siteId);
  if (!site) return;
  const modal = document.getElementById('reloginModal');
  document.getElementById('reloginModalSite').textContent = site.name;
  const cancelBtn = modal.querySelector('.relogin-cancel');
  const confirmBtn = modal.querySelector('.relogin-confirm');
  const close = () => {
    modal.style.display = 'none';
    cancelBtn.onclick = confirmBtn.onclick = null;
    modal.onclick = null;
    document.removeEventListener('keydown', onKey);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  cancelBtn.onclick = close;
  confirmBtn.onclick = () => { close(); launchSite(siteId); };
  modal.onclick = (e) => { if (e.target === modal) close(); };
  document.addEventListener('keydown', onKey);
  modal.style.display = 'flex';
  cancelBtn.focus();
}

async function runSite(siteId) {
  const siteName = state.sites.find(s => s.id === siteId)?.name || siteId;
  busy = true; render();
  try {
    const r = await api('POST', '/run-service', { site: siteId });
    if (r && r.success === false) {
      showToast(r.error || 'Run failed', 'error', 5000);
    } else {
      showToast('Started ' + siteName + ' — open the Logs tab to watch output.', 'success', 4000);
    }
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

// Lenovo Gaming: toggle a drop's userCollected flag. Suppresses the pre-claim
// 1h/5min/wentLive wakes for that drop so the user doesn't get notified about
// something they've already grabbed. Restock notifications continue regardless
// since restock = new key pool. The state is server-side; this just POSTs.
async function markLenovoCollected(dropId) {
  try {
    const r = await api('POST', '/lenovo/drops/' + encodeURIComponent(dropId) + '/collected');
    if (r && r.success === false) {
      showToast(r.error || 'Failed to mark collected', 'error', 4000);
      return;
    }
    showToast('Marked collected — pre-claim notifications suppressed.', 'success', 3000);
    await refreshState();
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
}

// "Run Now" no longer fires immediately — it opens a picker so the user
// can include/exclude services per run (especially MS Rewards, which the
// historical CLAIM_CMD_MANUAL excluded by default because of its 30-45
// minute search-paced runtime). #32.
function runAll() { openRunPicker(); }

function openRunPicker() {
  const modal = document.getElementById('runPickerModal');
  const body = document.getElementById('runPickerBody');
  if (!modal || !body || !state || !Array.isArray(state.sites)) return;

  // state.sites only includes login-having services (checkLogin set).
  // Watchers come from state.watchers (already filtered to active).
  // Combine both into a single list for the picker; tag any state.watchers
  // entry as watch-only so the categorizer below routes it correctly.
  const sitesActive = state.sites.filter(s => s.active !== false);
  const watchers = (Array.isArray(state.watchers) ? state.watchers : [])
    .map(w => ({ ...w, scheduleKind: 'watch-only', active: true }));
  const active = sitesActive.concat(watchers);

  // Categorize using the same rule getServiceRows uses server-side:
  //   watch-only      → 'watch'
  //   microsoft* / ae → 'points'
  //   else            → 'game'
  // scheduleKind comes from state.sites (added 2.5.3-ish).
  const groups = { game: [], points: [], watch: [] };
  active.forEach(s => {
    const cat = s.scheduleKind === 'watch-only' ? 'watch'
      : (s.id === 'aliexpress' || s.id === 'joybuy' || (s.id || '').indexOf('microsoft') === 0) ? 'points'
      : 'game';
    groups[cat].push(s);
  });
  const byName = (a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
  Object.values(groups).forEach(g => g.sort(byName));

  // Defaults: everything checked EXCEPT microsoft + microsoft-mobile.
  // That mirrors CLAIM_CMD_MANUAL's behavior so users who hit Run Now
  // without touching the picker get the same outcome as before. Users
  // who want MS in their manual run check the box.
  const isMs = id => id === 'microsoft' || id === 'microsoft-mobile';
  const hintFor = id => isMs(id) ? '~30-45 min' : '';

  const renderGroup = (title, items) => {
    if (!items.length) return '';
    let html = '<div class="rp-group"><div class="rp-group-title">' + escapeHtml(title) + '</div>';
    items.forEach(s => {
      const checked = !isMs(s.id);
      const hint = hintFor(s.id);
      html += '<label class="rp-row">' +
        '<input type="checkbox" data-site-id="' + escapeHtml(s.id) + '"' + (checked ? ' checked' : '') + '>' +
        '<span class="rp-name">' + escapeHtml(s.name || s.id) + '</span>' +
        (hint ? '<span class="rp-hint">' + escapeHtml(hint) + '</span>' : '') +
        '</label>';
    });
    html += '</div>';
    return html;
  };

  let html = '';
  html += renderGroup('Claimers', groups.game.filter(s => s.id !== 'aliexpress' && s.id !== 'joybuy'));
  // AliExpress and Joybuy are daily-chain but conceptually points collectors; show with MS.
  const pointsGroup = groups.points.concat(groups.game.filter(s => s.id === 'aliexpress' || s.id === 'joybuy'));
  pointsGroup.sort(byName);
  html += renderGroup('Point / coin collectors', pointsGroup);
  html += renderGroup('Watchers', groups.watch);
  if (!html) html = '<div class="logs-empty" style="padding:12px">No active services. Enable some in Settings → Services first.</div>';
  html += '<div class="rp-shortcuts">' +
    '<button type="button" onclick="rpSelectAll(true)">Select all</button>' +
    '<button type="button" onclick="rpSelectAll(false)">Select none</button>' +
    '</div>';

  body.innerHTML = html;
  modal.style.display = 'flex';
}

function cancelRunPicker() {
  const modal = document.getElementById('runPickerModal');
  if (modal) modal.style.display = 'none';
}

function rpBackdropClick(e) {
  if (e && e.target && e.target.id === 'runPickerModal') cancelRunPicker();
}

function rpSelectAll(checked) {
  const boxes = document.querySelectorAll('#runPickerBody input[type="checkbox"]');
  boxes.forEach(b => { b.checked = checked; });
}

async function confirmRunPicker() {
  const boxes = document.querySelectorAll('#runPickerBody input[type="checkbox"]:checked');
  const sites = Array.from(boxes).map(b => b.dataset.siteId).filter(Boolean);
  if (!sites.length) {
    showToast('Pick at least one service to run.', 'error');
    return;
  }
  cancelRunPicker();
  busy = true; render();
  try {
    const r = await api('POST', '/run-all', { sites });
    if (r.success) {
      logOffset = 0;
      showRunLog();
      showToast('Scripts started! Watch the output below.', 'success');
    } else {
      showToast(r.error || 'Failed to start scripts.', 'error');
    }
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

async function stopRun() {
  try {
    await api('POST', '/stop-run');
    showToast('Scripts stopped.', 'info');
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  await refreshState();
}

async function startBatchRedeem() {
  busy = true; render();
  try {
    const r = await api('POST', '/batch-redeem/start');
    if (r.success) {
      showToast('Batch redeem started — ' + r.total + ' code(s) queued. Solve captcha in the browser when prompted.', 'success');
      showVnc();
    } else {
      showToast(r.error || 'Failed to start batch redeem.', 'error');
    }
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

async function stopBatchRedeem() {
  try {
    await api('POST', '/batch-redeem/stop');
    showToast('Batch redeem stopped.', 'info');
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  await refreshState();
}

async function clearBatchRedeem() {
  try {
    await api('POST', '/batch-redeem/clear');
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  await refreshPendingGogCount();
  await refreshState();
}

async function startSteamRedeem() {
  busy = true; render();
  try {
    const r = await api('POST', '/steam-redeem/start');
    if (r.success) {
      showToast('Steam batch redeem started — ' + r.total + ' key(s) queued.', 'success');
      showVnc();
    } else {
      showToast(r.error || 'Failed to start Steam batch redeem.', 'error');
    }
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  busy = false;
  await refreshState();
}

async function stopSteamRedeem() {
  try {
    await api('POST', '/steam-redeem/stop');
    showToast('Steam batch redeem stopped.', 'info');
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  await refreshState();
}

async function clearSteamRedeem() {
  try {
    await api('POST', '/steam-redeem/clear');
  } catch (e) { showToast('Error: ' + e.message, 'error'); }
  await refreshPendingSteamCount();
  await refreshState();
}

// Faster poll when batch-redeem is active so progress updates feel live.
// Same timer covers both GOG and Steam batches; only one runs at a time
// (browserBusy mutex prevents overlap), so a single 2s tick when either
// is active is enough.
let batchPollTimer = null;
function updateBatchPolling() {
  const gogActive = state.batchRedeem && (state.batchRedeem.phase === 'running' || state.batchRedeem.phase === 'awaiting-captcha');
  const steamActive = state.steamRedeem && (state.steamRedeem.phase === 'running' || state.steamRedeem.phase === 'awaiting-captcha');
  const active = gogActive || steamActive;
  if (active && !batchPollTimer) {
    batchPollTimer = setInterval(refreshState, 2000);
    showVnc();
  } else if (!active && batchPollTimer) {
    clearInterval(batchPollTimer);
    batchPollTimer = null;
  }
}

async function handleDeepLink() {
  // Deep-links from Pushover notifications:
  //   ?login=<siteId>  → auto-open the Login flow for that site
  //   ?batch=gog       → auto-start batch redeem for pending GOG codes
  // After triggering, strip the query so a refresh doesn't re-fire.
  const params = new URLSearchParams(location.search);
  const loginSite = params.get('login');
  const batch = params.get('batch');
  if (!loginSite && !batch) return;
  const stripQuery = () => {
    const url = location.pathname + location.hash;
    history.replaceState(null, '', url);
  };
  // Wait for state to have loaded so busy-checks are accurate.
  if (loginSite) {
    if (state.sites.find(s => s.id === loginSite)) {
      showToast('Opening Login flow for ' + loginSite + '…', 'info');
      stripQuery();
      await launchSite(loginSite);
    } else {
      showToast('Unknown site: ' + loginSite, 'error');
      stripQuery();
    }
  } else if (batch === 'gog') {
    if (pendingGogCount > 0 && !state.batchRedeem) {
      showToast('Starting batch redeem…', 'info');
      stripQuery();
      await startBatchRedeem();
    } else if (state.batchRedeem) {
      showToast('Batch redeem already running.', 'info');
      stripQuery();
    } else {
      showToast('No pending GOG codes to redeem.', 'info');
      stripQuery();
    }
  }
}

async function initialLoad() {
  await refreshState();
  updateBatchPolling();
  await handleDeepLink();
}
initialLoad();

// Background poll that keeps Sessions cards / Schedule countdown / etc.
// in sync with server state. Pending-redeem counts are folded into
// /api/state since 2.3.14 (issue #17), so this is now a single request
// per tick. Pauses entirely when the tab is hidden — no point polling
// a panel the user isn't looking at — and resumes with an immediate
// refresh on visibility-change so re-focused tabs are never stale.
let pollTimer = null;
function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    await refreshState();
    updateBatchPolling();
  }, 10000);
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    stopPolling();
  } else {
    refreshState().then(() => updateBatchPolling()).catch(() => {});
    startPolling();
  }
});
// Restore active tab from localStorage before first paint — covers
// browser-back from an iframe-busted external link returning the user
// to the tab they came from, regardless of whether the panel is at
// top-level or embedded in a dashboard iframe.
_initTabFromStorage();
if (document.visibilityState !== 'hidden') startPolling();
</script>
</body>
</html>`;

// ─── noVNC HTTP + WebSocket proxy (v2.11.12, D#145) ────────────────────
// When Web-UI auth is active, the panel exposes noVNC under its own
// same-origin `/novnc/*` prefix so a single session cookie gates BOTH the
// static UI assets (HTTP) AND the raw VNC framebuffer (WebSocket upgrade
// at /novnc/websockify). Users can then close the direct :6080 publish in
// their compose and keep the noVNC viewer available through their
// authenticated reverse-proxy front-end.
//
// Implementation: bare http.request() (no external proxy lib) for the
// HTTP hops, then piggy-back on http.request's 'upgrade' event for the
// WebSocket handshake — that is what Node's server.on('upgrade') listener
// receives from the client, and websockify accepts a standard RFC-6455
// Upgrade. Hop-by-hop headers are filtered per RFC 7230 §6.1.

// Hop-by-hop header names that MUST NOT be forwarded by a proxy per
// RFC 7230. `Trailer` is also included since we don't stream trailers.
const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);
function filterHopByHop(src) {
  const out = {};
  for (const [k, v] of Object.entries(src || {})) {
    if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}

// Proxy an HTTP request to noVNC (websockify with --web /usr/share/novnc).
// Only GET / HEAD accepted — everything else 405. Auth check happens at
// the call site (before this is invoked).
function proxyNovncHttp(req, res, upstreamPath) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'GET, HEAD' });
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }
  const upstreamReq = http.request({
    host: 'localhost',
    port: NOVNC_PORT,
    method: req.method,
    path: upstreamPath,
    headers: {
      ...filterHopByHop(req.headers),
      host: `localhost:${NOVNC_PORT}`,
    },
  }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode || 502, filterHopByHop(upstreamRes.headers));
    upstreamRes.pipe(res);
  });
  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'noVNC upstream unavailable', detail: err.message }));
    } else {
      try { res.end(); } catch {}
    }
  });
  req.on('close', () => { try { upstreamReq.destroy(); } catch {} });
  upstreamReq.end();
}

// Proxy a WebSocket upgrade to noVNC. Called from the server 'upgrade'
// handler. Auth check is the caller's job. Uses net.connect + writes the
// raw HTTP Upgrade line so the response Sec-WebSocket-Accept comes back
// verbatim from websockify (no framing/parsing on our side — we are a
// pipe).
function proxyNovncWs(req, clientSocket, head, upstreamPath) {
  const upstream = net.connect({ host: 'localhost', port: NOVNC_PORT }, () => {
    // Build the upgrade request line + headers. Preserve every
    // Sec-WebSocket-* header the client sent so websockify can complete
    // the RFC-6455 handshake.
    const outHeaders = { ...filterHopByHop(req.headers) };
    // Re-add the two hop-by-hop headers we actually DO need to convey.
    outHeaders['connection'] = req.headers['connection'] || 'Upgrade';
    outHeaders['upgrade']    = req.headers['upgrade']    || 'websocket';
    outHeaders['host']       = `localhost:${NOVNC_PORT}`;
    const lines = [`GET ${upstreamPath} HTTP/1.1`];
    for (const [k, v] of Object.entries(outHeaders)) {
      lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    }
    lines.push('', '');
    upstream.write(lines.join('\r\n'));
    if (head && head.length) upstream.write(head);
  });
  // Once websockify sends 101 Switching Protocols the two sockets become
  // a raw TCP pipe. We don't need to see the 101 line ourselves — the
  // upstream socket writes it directly through to the client.
  clientSocket.on('error', () => { try { upstream.destroy(); } catch {} });
  upstream.on('error', () => {
    try {
      // 502 on upstream connect fail — must be raw HTTP since we haven't
      // handed the socket off to a wrapper yet.
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      clientSocket.destroy();
    } catch {}
  });
  clientSocket.on('close', () => { try { upstream.destroy(); } catch {} });
  upstream.on('close',      () => { try { clientSocket.destroy(); } catch {} });
  upstream.pipe(clientSocket);
  clientSocket.pipe(upstream);
}

const server = http.createServer(async (req, res) => {
  try {
    // Strip BASE_PATH prefix if present so existing route matchers keep working for both
    // direct access (http://host:7080/...) and subfolder-proxied access (https://host/base/...).
    if (BASE_PATH && (req.url === BASE_PATH || req.url.startsWith(BASE_PATH + '/') || req.url.startsWith(BASE_PATH + '?'))) {
      req.url = req.url.slice(BASE_PATH.length) || '/';
    }

    // Unauthenticated health probe for the Docker HEALTHCHECK and any
    // external monitoring (Uptime Kuma, NPM, etc.). Pointing the
    // healthcheck at /api/state breaks once PANEL_PASSWORD is set —
    // it returns 401 and the orchestrator marks the container
    // unhealthy even though the panel is fine. This endpoint stays
    // open: it returns 200 + a tiny JSON body if the HTTP server is
    // accepting requests, which is what a healthcheck actually needs.
    // No state is exposed beyond "the process is alive".
    if (req.method === 'GET' && req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Home Assistant integration endpoint — flat JSON of the values HA
    // users typically want to surface on their dashboards. Intentionally
    // unauthenticated (same policy as /api/health) so HA's stock REST
    // sensor works with zero config; users who need this locked down can
    // put SWAG/nginx/Traefik in front. Data exposed mirrors what's already
    // visible on the Stats + Sessions tabs — MS balance, claim counts,
    // pending redeems, stale sessions, last run — nothing sensitive.
    // Consumer pattern documented in docs/HOMEASSISTANT.md.
    if (req.method === 'GET' && req.url === '/api/hass/sensors') {
      try {
        // v2.11.14: fetch up to 10 recent claims so this endpoint returns
        // a full recent-claims array for HA + other unauth polling
        // consumers (D#145 @Steggl follow-up). The v2.11.12 auth changes
        // moved /api/activity behind the session-cookie gate, which broke
        // HA's rest platform integration; keeping this endpoint the
        // single-call HA surface is the cleaner fix than teaching HA to
        // use bearer tokens.
        const [summary, byService, activity] = await Promise.all([
          getStatsSummary().catch(() => ({})),
          getStatsByService().catch(() => []),
          getActivity(10).catch(() => []),
        ]);
        // Pending Prime Gaming manual redeems (MS Store / Xbox / etc.
        // codes that need user action). Mirrors the shape prime-gaming.js
        // uses when building notify_pending.
        const primeManualStores = new Set(['microsoft store', 'xbox', 'microsoft', 'origin', 'ea app', 'gog.com']);
        let pendingPrime = 0;
        try {
          const pgDb = await jsonDb('prime-gaming.json', {});
          const terminalRx = PRIME_PENDING_TERMINAL_RX;
          for (const user of Object.values(pgDb.data || {})) {
            if (!user || typeof user !== 'object') continue;
            for (const entry of Object.values(user)) {
              if (!entry || typeof entry !== 'object') continue;
              if (!entry.code) continue;
              if (!primeManualStores.has(String(entry.store || '').toLowerCase())) continue;
              if (terminalRx.test(String(entry.status || ''))) continue;
              pendingPrime++;
            }
          }
        } catch {}
        const pendingSteam = await countPendingSteamCodes().catch(() => 0);
        // Stale sessions: sites the user opted into that report status
        // not-logged-in (siteStatus is the module-level cache populated
        // by session probes; matches what /api/state's sites[] surfaces).
        const activeSet = activeServices();
        const staleSessions = [];
        for (const [siteId, r] of Object.entries(siteStatus || {})) {
          if (!activeSet.has(siteId)) continue;
          if (r && r.status === 'not_logged_in') staleSessions.push(siteId);
        }
        // Diagnostics undecided error count — matches what the Alerts
        // banner surfaces at the top of every panel tab.
        let pendingErrors = 0;
        try {
          const errors = (diagnosticsDb && diagnosticsDb.data && diagnosticsDb.data.errors) || {};
          for (const e of Object.values(errors)) if (e && !e.decided) pendingErrors++;
        } catch {}
        const last = activity[0] || null;
        const body = {
          ms_balance: summary.msPointsBalance ?? null,
          ms_balance_at: summary.msPointsBalanceAt ?? null,
          ms_points_this_week: summary.msPointsThisWeek ?? null,
          games_this_week: summary.gamesThisWeek ?? 0,
          games_this_month: summary.gamesThisMonth ?? 0,
          games_all_time: summary.gamesAllTime ?? 0,
          last_claim_at: last ? last.at : null,
          last_claim_title: last ? last.title : null,
          last_claim_service: last ? last.service : null,
          last_run_at: (lastRun && lastRun.at) || null,
          last_run_status: (lastRun && lastRun.status) || 'unknown',
          last_run_source: (lastRun && lastRun.source) || null,
          last_run_duration_sec: (lastRun && lastRun.durationSec) || null,
          pending_prime_redeems: pendingPrime,
          pending_steam_keys: pendingSteam,
          stale_sessions: staleSessions.length,
          stale_session_ids: staleSessions,
          pending_errors: pendingErrors,
          captcha_pending: !!captchaPending,
          captcha_pending_service: captchaPending ? captchaPending.service : null,
          captcha_pending_label: captchaPending ? captchaPending.label : null,
          active_services: Array.from(activeSet).sort(),
          app_version: APP_VERSION || null,
          panel_url: cfg.public_url || null,
          // v2.11.14: recent-claims list for HA rest-platform consumers
          // (D#145 @Steggl). Same shape as /api/activity but flat + the
          // key names HA templates naturally reach for. Truncated to 10
          // rows to keep the payload compact — HA users who want more
          // typically break out per-service sensors via the `services`
          // sub-object below.
          recent_claims: activity.map(c => ({
            title: c.title,
            service: c.service,
            service_name: c.serviceName,
            claimed_at: c.at,
            store_url: c.url,
            status: c.status,
          })),
        };
        // Optional per-service detail for users who want to break out
        // individual sensors — e.g. sensor.fgc_epic_lastclaim reading
        // .services.epic-games.last_claim_at.
        const services = {};
        for (const row of byService) {
          if (!row || !row.id) continue;
          services[row.id] = {
            name: row.name,
            unit: row.unit,
            this_week: row.thisWeek ?? 0,
            this_month: row.thisMonth ?? 0,
            all_time: row.allTime ?? 0,
            last_claim_at: row.lastClaimAt ?? null,
          };
        }
        body.services = services;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      } catch (e) {
        console.error(`[${datetime()}] /api/hass/sensors error:`, e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal error', detail: (e && e.message) || String(e) }));
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/api/auth') {
      const ip = clientIp(req);
      const lockRemain = authLockoutRemainingMs(ip);
      if (lockRemain > 0) {
        const mins = Math.ceil(lockRemain / 60000);
        sendJson(res, { success: false, error: `Too many failed attempts — try again in ${mins} min.` }, 429);
        return;
      }
      let submitted = '';
      try {
        const body = await parseBody(req);
        submitted = String(body?.password ?? '');
      } catch (e) {
        sendJson(res, { success: false, error: 'Invalid request.' }, e?.statusCode || 400);
        return;
      }
      const hash = activeHash();
      if (!hash) {
        // Auth disabled entirely — no reason to accept /api/auth. Signal it
        // was rejected without pretending to be a rate-limit issue.
        sendJson(res, { success: false, error: 'Web-UI authentication is disabled.' }, 400);
        return;
      }
      let ok = false;
      try { ok = await bcrypt.compare(submitted, hash); } catch { ok = false; }
      if (!ok) {
        recordAuthFail(ip);
        sendJson(res, { success: false }, 401);
        return;
      }
      recordAuthSuccess(ip);
      const token = generateToken();
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
        'Set-Cookie': sessionCookie(token, req),
      });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // Logout invalidates the current token server-side and clears the
    // browser cookie. Public route — an already-expired token still lets
    // the client clear its own cookie without a 401 round-trip.
    if (req.method === 'POST' && req.url === '/api/logout') {
      const token = extractToken(req);
      if (token) invalidateToken(token);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
        'Set-Cookie': sessionCookie('', req, { clear: true }),
      });
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // v2.11.12: noVNC HTTP proxy. When Web-UI auth is active this is the
    // ONLY way the noVNC UI + assets are reachable (direct :6080 is
    // outside the panel's control, but this proxy gives users a
    // same-origin path that shares the session cookie). Auth-checked
    // explicitly — we don't fall through to the login-page redirect
    // because iframes loading assets shouldn't get HTML; JSON 401 is
    // more diagnosable in devtools.
    if (req.url && req.url.startsWith('/novnc/')) {
      if (!isAuthenticated(req)) {
        sendJson(res, { error: 'Unauthorized' }, 401);
        return;
      }
      // Strip the /novnc prefix — noVNC's static assets are served from
      // websockify's --web /usr/share/novnc/ at the root. Strip only the
      // leading /novnc so /novnc/vnc.html → /vnc.html, /novnc/websockify
      // handled separately by the WS 'upgrade' listener.
      const upstreamPath = req.url.slice('/novnc'.length) || '/';
      proxyNovncHttp(req, res, upstreamPath);
      return;
    }

    // Active theme stylesheet (Settings → Appearance). Public: the login
    // page uses it too, and it carries only styling. Empty for the default
    // theme. ?id= previews another theme (used by the theme picker cards).
    if (req.method === 'GET' && req.url && req.url.split('?')[0] === '/theme.css') {
      const q = new URLSearchParams(req.url.split('?')[1] || '');
      const id = q.get('id') && THEME_ID_RE.test(q.get('id')) ? q.get('id') : activeThemeId();
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      res.end(themeCss(id));
      return;
    }

    // Match the root path regardless of query string. Used to be
    // strict-equal req.url === '/', which 404'd on /?focus=captcha and
    // /?login=gog deep-links from notification pushes (and the browser
    // helpfully offered to download the empty 404 body since it had no
    // Content-Type — caught 2026-05-17). Strip the query string off
    // req.url for the path check.
    const reqPath = req.url ? req.url.split('?')[0] : '';
    if (!isAuthenticated(req)) {
      if (req.method === 'GET' && (reqPath === '/' || reqPath === '/index.html')) {
        // Login page always refuses iframe embedding — clickjacking a
        // login form is credential capture, and there is no legitimate
        // reason to iframe the login screen.
        res.writeHead(200, {
          'Content-Type': 'text/html',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(LOGIN_HTML);
        return;
      }
      sendJson(res, { error: 'Unauthorized' }, 401);
      return;
    }

    // Sliding session renewal — re-issue Set-Cookie only when lastUsed has
    // drifted more than SESSION_SLIDE_MS. Avoids Set-Cookie on every hit.
    if (authIsActive()) {
      const token = extractToken(req);
      if (token && touchToken(token)) {
        res.setHeader('Set-Cookie', sessionCookie(token, req));
      }
    }

    if (req.method === 'GET' && (reqPath === '/' || reqPath === '/index.html')) {
      // v2.11.12: SAMEORIGIN (not DENY) so users embedding the panel in a
      // same-origin dashboard iframe (SWAG subfolder / Organizr /
      // Homepage / Heimdall) still work. Third-party origins can't
      // iframe the panel — that's the clickjacking gate we care about.
      // The panel's own noVNC iframe is same-origin so it's unaffected.
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Cache-Control': 'no-store',
        'X-Frame-Options': 'SAMEORIGIN',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(PANEL_HTML);
      return;
    }

    // ─── Themes (Settings → Appearance) ───────────────────────────────
    if (req.method === 'GET' && req.url === '/api/themes') {
      sendJson(res, { active: activeThemeId(), themes: listThemes() });
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/themes/get?')) {
      const id = new URLSearchParams(req.url.split('?')[1]).get('id');
      const t = getTheme(id);
      if (!t) { sendJson(res, { success: false, error: 'unknown theme' }, 404); return; }
      sendJson(res, t);
      return;
    }
    if (req.method === 'POST' && req.url === '/api/themes/active') {
      const { id } = (await parseBody(req)) || {};
      if (typeof id !== 'string' || !getTheme(id)) { sendJson(res, { success: false, error: 'unknown theme' }, 400); return; }
      // 'default' is stored as a removal so the env/default applies again.
      const r = patchConfig({ 'panel.theme': id === 'default' ? null : id });
      if (r && r.errors && r.errors.length) { sendJson(res, { success: false, error: r.errors[0].error }, 400); return; }
      sendJson(res, { success: true, active: activeThemeId() });
      return;
    }
    if (req.method === 'POST' && req.url === '/api/themes/save') {
      const body = (await parseBody(req)) || {};
      try {
        const id = body.css !== undefined
          ? saveCssTheme({ id: body.id, name: body.name, css: body.css })
          : saveTheme({ id: body.id, def: body.def || {} });
        sendJson(res, { success: true, id });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/api/themes/delete') {
      const { id } = (await parseBody(req)) || {};
      if (id === activeThemeId()) patchConfig({ 'panel.theme': null });
      sendJson(res, { success: deleteTheme(id) });
      return;
    }

    if (req.method === 'GET' && req.url === '/api/state') {
      sendJson(res, await getState());
      return;
    }

    if (req.method === 'GET' && req.url.startsWith('/api/notifications/list')) {
      // v2.11.0 notification journal. Reads data/notifications-log.json,
      // returns all entries newest-first. Filtering is client-side; the
      // 500-entry cap keeps the payload small.
      try {
        const journalPath = dataDir('notifications-log.json');
        let entries = [];
        if (existsSync(journalPath)) {
          const raw = readFileSync(journalPath, 'utf8');
          const j = raw ? JSON.parse(raw) : { entries: [] };
          if (j && Array.isArray(j.entries)) entries = j.entries.slice();
        }
        entries.reverse(); // newest first
        sendJson(res, { entries });
      } catch (e) {
        sendJson(res, { entries: [], error: e.message }, 200);
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/api/scheduler/pause') {
      await setSchedulerPaused(true, 'paused via panel');
      sendJson(res, { success: true, paused: true, pausedAt: schedulerPausedAt() });
      return;
    }

    if (req.method === 'POST' && req.url === '/api/scheduler/resume') {
      await setSchedulerPaused(false, 'resumed via panel');
      sendJson(res, { success: true, paused: false });
      return;
    }

    if (req.method === 'POST' && req.url === '/api/launch') {
      const { site } = await parseBody(req);
      if (!site || !SITES[site]) {
        sendJson(res, { success: false, error: 'Invalid site.' }, 400);
        return;
      }
      try {
        const result = await launchSite(site);
        sendJson(res, result);
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/api/verify') {
      const result = await verifyAndClose();
      sendJson(res, result);
      return;
    }

    if (req.method === 'POST' && req.url === '/api/close') {
      await closeBrowser();
      sendJson(res, { success: true });
      return;
    }

    if (req.method === 'POST' && req.url === '/api/check') {
      const { site } = await parseBody(req);
      if (!site || !SITES[site]) {
        sendJson(res, { error: 'Invalid site.' }, 400);
        return;
      }
      const result = await checkSiteStatus(site);
      sendJson(res, result);
      return;
    }

    if (req.method === 'POST' && req.url === '/api/site/cookies') {
      try {
        const body = await parseBody(req);
        if (!body || !body.site || body.cookies == null) {
          sendJson(res, { success: false, error: 'site and cookies required' }, 400);
          return;
        }
        const result = await importSiteCookies(body.site, body.cookies);
        sendJson(res, { success: true, ...result });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 400);
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/api/check-all') {
      const results = await checkAllSites();
      sendJson(res, results);
      return;
    }

    if (req.method === 'POST' && req.url === '/api/run-all') {
      // Optional { sites: [...] } body lets the Run-Now picker fire a
      // tailored subset. Backward-compatible: no body = current behavior
      // (CLAIM_CMD_MANUAL semantics, MS excluded by default).
      let body = null;
      try { body = await parseBody(req); } catch { /* tolerate missing body */ }
      const sites = body && Array.isArray(body.sites)
        ? body.sites.filter(s => typeof s === 'string' && s)
        : null;
      await expireStaleActiveBrowser();
      const result = runAllScripts({ source: 'panel', sites: sites && sites.length ? sites : null });
      sendJson(res, result);
      return;
    }

    if (req.method === 'POST' && req.url === '/api/run-service') {
      try {
        const body = await parseBody(req);
        const site = body && body.site;
        if (!site || typeof site !== 'string') {
          sendJson(res, { success: false, error: 'site required (e.g. {"site": "microsoft"})' }, 400);
          return;
        }
        // microsoft and microsoft-mobile are both served by microsoft.js;
        // passing either ID runs the shared script once.
        await expireStaleActiveBrowser();
        const result = runAllScripts({ source: 'panel', sites: [site] });
        sendJson(res, result);
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 400);
      }
      return;
    }

    if (req.method === 'GET' && req.url.startsWith('/api/run-log')) {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const since = parseInt(url.searchParams.get('since') || '0', 10);
      sendJson(res, { lines: runLog.slice(since), total: runLog.length, status: runStatus });
      return;
    }

    // Run-history endpoints (issue #29). /api/runs returns a list of
    // summaries (no log payload — fast for the dropdown). /api/runs/:at
    // returns the full record including the log array; the :at param is
    // the URL-encoded `at` timestamp from the summary list.
    if (req.method === 'GET' && req.url === '/api/runs') {
      const runs = (runHistoryDb && runHistoryDb.data && runHistoryDb.data.runs || [])
        .slice().reverse() // newest first
        .map(({ log, ...summary }) => summary);
      sendJson(res, { runs });
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/runs/')) {
      const at = decodeURIComponent(req.url.slice('/api/runs/'.length).split('?')[0]);
      const all = (runHistoryDb && runHistoryDb.data && runHistoryDb.data.runs) || [];
      const found = all.find(r => r.at === at);
      if (!found) { sendJson(res, { error: 'not found' }, 404); return; }
      sendJson(res, found);
      return;
    }

    if (req.method === 'POST' && req.url === '/api/notifications/test') {
      // Use describeConfig rather than cfg.* so the test picks up whatever is
      // currently in data/config.json — cfg was baked at process boot and
      // won't see post-boot edits without a restart.
      const { effective } = describeConfig();
      const url = effective.notifications && effective.notifications.notify;
      const title = (effective.notifications && effective.notifications.notifyTitle) || 'Free Games Claimer';
      if (!url) { sendJson(res, { ok: false, error: 'No NOTIFY URL configured' }, 400); return; }
      const html = '<p>Test notification from Free Games Claimer panel at ' + datetime() + '.</p>';
      const args = [url, '-i', 'html', '-t', title + ' — test', '-b', html];
      execFile('apprise', args, (err, stdout, stderr) => {
        if (err) { sendJson(res, { ok: false, error: stderr || err.message }, 500); return; }
        sendJson(res, { ok: true });
      });
      return;
    }

    if (req.method === 'GET' && req.url === '/api/config') {
      // Enrich with runtime authState so the Settings tab knows the active
      // source (config-hash / env-plaintext / none) even when both are set.
      // describeConfig alone can't tell env from none since PANEL_PASSWORD
      // lives outside the schema.
      sendJson(res, { ...describeConfig(), authState: { active: authIsActive(), source: authSource() } });
      return;
    }

    // ─── Web-UI auth management (v2.11.12) ────────────────────────────
    // Set (or change) the panel password. Requires an authenticated
    // session; if auth is currently active, ALSO requires the current
    // password. Writes bcrypt hash + panel.authEnabled=true to
    // data/config.json in one atomic file rewrite. Invalidates every
    // existing session (including the caller's) — the caller re-logs
    // with the new password on the next request.
    if (req.method === 'POST' && req.url === '/api/auth/set-password') {
      let body;
      try { body = await parseBody(req); }
      catch (e) { sendJson(res, { error: e.message || 'invalid request' }, e?.statusCode || 400); return; }
      const current = String(body?.current ?? '');
      const next    = String(body?.next ?? '');
      if (next.length < 6) { sendJson(res, { error: 'Password must be at least 6 characters.' }, 400); return; }
      if (next.length > 200) { sendJson(res, { error: 'Password must be at most 200 characters.' }, 400); return; }
      const wasActive = authIsActive();
      if (wasActive) {
        const hash = activeHash();
        let ok = false;
        try { ok = await bcrypt.compare(current, hash); } catch { ok = false; }
        if (!ok) {
          // Reuse the login rate-limit map — repeated bad current-passwords
          // from the set-password path count against the same IP quota.
          recordAuthFail(clientIp(req));
          sendJson(res, { error: 'Current password is incorrect.' }, 401);
          return;
        }
      }
      let newHash;
      try { newHash = await bcrypt.hash(next, 10); }
      catch (e) { sendJson(res, { error: 'Failed to hash password: ' + e.message }, 500); return; }
      try {
        const app = readConfigFile();
        cfgSetByPath(app, 'panel.passwordHash', newHash);
        cfgSetByPath(app, 'panel.authEnabled', true);
        writeConfigFile(app);
      } catch (e) { sendJson(res, { error: 'Failed to persist password: ' + e.message }, 500); return; }
      // Invalidate every session (including the caller's — they get a
      // fresh cookie via /api/auth on their next login). Belt-and-braces
      // for the "change password from a shared machine" scenario.
      invalidateAllSessions();
      recordAuthSuccess(clientIp(req));
      sendJson(res, { success: true, active: authIsActive(), source: authSource() });
      return;
    }

    // Turn Web-UI auth off. Requires the current password. Clears both
    // panel.passwordHash and panel.authEnabled. If PANEL_PASSWORD env is
    // still set, auth stays on via that path — the response reports
    // authState.active in that case so the UI can flag it.
    if (req.method === 'POST' && req.url === '/api/auth/disable-auth') {
      let body;
      try { body = await parseBody(req); }
      catch (e) { sendJson(res, { error: e.message || 'invalid request' }, e?.statusCode || 400); return; }
      const current = String(body?.current ?? '');
      if (!authIsActive()) { sendJson(res, { error: 'Auth is already disabled.' }, 400); return; }
      const hash = activeHash();
      let ok = false;
      try { ok = await bcrypt.compare(current, hash); } catch { ok = false; }
      if (!ok) {
        recordAuthFail(clientIp(req));
        sendJson(res, { error: 'Current password is incorrect.' }, 401);
        return;
      }
      try {
        const app = readConfigFile();
        cfgDeleteByPath(app, 'panel.passwordHash');
        cfgDeleteByPath(app, 'panel.authEnabled');
        writeConfigFile(app);
      } catch (e) { sendJson(res, { error: 'Failed to update config: ' + e.message }, 500); return; }
      invalidateAllSessions();
      recordAuthSuccess(clientIp(req));
      sendJson(res, {
        success: true,
        active: authIsActive(),
        source: authSource(),
        // Flag the "config-cleared but env-still-active" case so the UI can
        // tell the user why the panel still shows a login screen.
        envStillActive: authSource() === 'env',
      });
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/env')) {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const reveal = url.searchParams.get('reveal') === '1';
      sendJson(res, { env: describeEnv({ reveal }) });
      return;
    }
    if (req.method === 'PUT' && req.url === '/api/config') {
      try {
        const body = await parseBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          sendJson(res, { error: 'body must be a JSON object of path→value (value=null removes override)' }, 400);
          return;
        }
        const { errors } = patchConfig(body);
        if (errors.length) { sendJson(res, { errors }, 400); return; }
        // Return the fresh merged view so clients can replace their in-memory
        // state with a single response.
        sendJson(res, describeConfig());
      } catch (e) {
        sendJson(res, { error: e.message }, 400);
      }
      return;
    }

    if (req.method === 'GET' && req.url === '/api/stats/summary') {
      sendJson(res, await getStatsSummary());
      return;
    }
    if (req.method === 'GET' && req.url === '/api/stats/by-service') {
      sendJson(res, await getStatsByService());
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/stats/daily')) {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30', 10)));
      sendJson(res, await getStatsDaily(days));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/api/activity')) {
      const url = new URL(req.url, `http://${req.headers.host}`);
      // Client may omit ?limit= to fall back to the user-configured
      // advanced.recentClaimsLimit (default 200). Explicit ?limit=N
      // still wins, clamped at 500. Lets the Stats tab show the
      // config-driven default without the client needing to round-trip
      // /api/config first.
      const raw = url.searchParams.get('limit');
      let limit;
      if (raw != null) {
        limit = Math.min(500, Math.max(1, parseInt(raw, 10) || 200));
      } else {
        const eff = describeConfig().effective;
        limit = (eff && eff.advanced && Number(eff.advanced.recentClaimsLimit)) || 200;
        limit = Math.min(500, Math.max(1, limit));
      }
      sendJson(res, await getActivity(limit));
      return;
    }

    // Discoveries — surface what FGF + GamerPower currently list, with
    // coverage status per entry, so the user can manually click through
    // to items we don't auto-claim (iOS giveaways, Itch.io, GOG promos,
    // etc.). Live fetch on each request; both APIs are public + fast.
    // Errors per source degrade gracefully — one source down doesn't
    // hide the other.
    if (req.method === 'GET' && req.url.startsWith('/api/discoveries') && (req.url === '/api/discoveries' || req.url.startsWith('/api/discoveries?'))) {
      // Cache short-circuit. Aggregator fetches (~800ms) are the slow
      // path; on a fresh panel reload where localStorage restored the
      // user to the Discoveries tab, this fetch fires synchronously
      // before first paint. Cache for 5 min so the second visit costs
      // <5ms. The Refresh button passes ?force=1 to bypass.
      const u = new URL(req.url, `http://${req.headers.host}`);
      const force = u.searchParams.get('force') === '1';
      if (!force && discResponseCache && (Date.now() - discResponseCache.builtAt) < DISC_CACHE_TTL_MS) {
        sendJson(res, discResponseCache.body);
        return;
      }
      // Lazy-init the user-state DB. Schema: { items: { <key>: { status, title, at } } }
      if (!discoveriesStateDb) discoveriesStateDb = await jsonDb('discoveries-state.json', { items: {} });
      if (!discoveriesStateDb.data || typeof discoveriesStateDb.data !== 'object') discoveriesStateDb.data = { items: {} };
      if (!discoveriesStateDb.data.items) discoveriesStateDb.data.items = {};

      // Load per-collector DBs in parallel with the aggregator fetches.
      // Wrapped in .catch so a missing DB file (first-run, fresh deploy)
      // degrades to an empty owned-set rather than a 500 — the user
      // still sees discoveries, they just won't get CLAIMED badges
      // until the relevant DB has entries.
      const safeDb = name => jsonDb(name, {}).then(d => d.data || {}).catch(() => ({}));
      const [gpRes, fgfRes, epicDb, steamDb, gogDb] = await Promise.allSettled([
        fetchGamerPowerGiveaways(),
        fetchFGFPosts(),
        safeDb('epic-games.json'),
        safeDb('steam.json'),
        safeDb('gog.json'),
      ]);
      const gpAll = gpRes.status === 'fulfilled' ? gpRes.value : [];
      const fgfAll = fgfRes.status === 'fulfilled' ? fgfRes.value : [];
      const gpError = gpRes.status === 'rejected' ? String(gpRes.reason?.message || gpRes.reason) : null;
      const fgfError = fgfRes.status === 'rejected' ? String(fgfRes.reason?.message || fgfRes.reason) : null;

      // Strip common edition-suffix tails AFTER normalizeTitle, so e.g.
      // "Sunderfolk - Standard Edition" (DB) and "Sunderfolk" (GamerPower)
      // both reduce to "sunderfolk" and match. Edition labels are the
      // dominant source of cross-source title drift — aggregators tend
      // to use the short marketing name while store DBs hold the full
      // SKU. Word-boundary anchored to the end so "Hades II" doesn't
      // accidentally match "Hades". (User report 2026-05-14 on
      // Sunderfolk showing AUTO instead of CLAIMED.)
      const stripEditionSuffix = s => s
        .replace(/\s+(standard|deluxe|premium|complete|definitive|ultimate|gold|special|anniversary|enhanced|collectors|collector|directors cut|game of the year|goty)(\s+edition)?$/, '')
        .replace(/\s+edition$/, '')
        .trim();
      const matchKey = s => stripEditionSuffix(normalizeTitle(s || ''));

      // Flatten per-user DBs into a single owned-titles set per store.
      // Each store DB shape is { <user>: { <gameId>: { title, status, ... } } }.
      // Two indices for lookups:
      //   ownedIds[store]    : Set of gameIds with status in {claimed, existed}
      //   ownedTitles[store] : Set of edition-stripped match keys
      // ID lookup is exact and fast — used when we can extract a slug or
      // appId from the URL. Title lookup is a fallback for GamerPower
      // entries (which don't expose a direct store URL on their public
      // API). Storing match keys (not raw normalised titles) means the
      // edition-suffix reduction happens once at index build, not on
      // every lookup.
      const buildOwnedIndex = (db) => {
        const ids = new Set();
        const titles = new Set();
        for (const games of Object.values(db || {})) {
          if (!games || typeof games !== 'object') continue;
          for (const [id, entry] of Object.entries(games)) {
            if (!entry || typeof entry !== 'object') continue;
            const status = String(entry.status || '');
            if (!/claimed|existed/i.test(status)) continue;
            ids.add(id);
            if (entry.title) titles.add(matchKey(entry.title));
          }
        }
        return { ids, titles };
      };
      const epicOwned = buildOwnedIndex(epicDb.status === 'fulfilled' ? epicDb.value : {});
      const steamOwned = buildOwnedIndex(steamDb.status === 'fulfilled' ? steamDb.value : {});
      const gogOwned = buildOwnedIndex(gogDb.status === 'fulfilled' ? gogDb.value : {});

      // Per-collector coverage state. Evaluated at request time so the
      // EG_MOBILE toggle and other live config reads correctly.
      const coverageFor = (collectorKey) => {
        if (!collectorKey) return { state: 'manual', label: 'No collector matches this platform — claim manually via the link' };
        switch (collectorKey) {
          case 'epic-games':        return { state: 'auto',   label: 'Auto-claimed by Epic collector' };
          case 'epic-games-mobile': return cfg.eg_mobile
            ? { state: 'auto',   label: 'Auto-claimed (EG_MOBILE enabled in Settings)' }
            : { state: 'manual', label: 'Enable Epic mobile games in Settings to auto-claim — or claim manually' };
          case 'steam':             return { state: 'auto',   label: 'Auto-claimed by Steam collector' };
          case 'gog':               return { state: 'notify', label: 'Notify-only — claim manually via the link (GOG claim UIs vary)' };
          case 'itch-io':           return { state: 'manual', label: 'Itch.io — claim manually via the link' };
          case 'indiegala':         return { state: 'notify', label: 'IndieGala watcher tracks these — claim manually via the link when the watcher pings' };
          case 'stove':             return { state: 'manual', label: 'STOVE storefront — claim manually via the link' };
          case 'prime-gaming':      return { state: 'manual', label: 'Prime collector handles discovery directly — listed here for awareness' };
          case 'ubisoft':           return { state: 'notify', label: 'Ubisoft watcher tracks these — claim manually on Ubisoft Connect when notified' };
          case 'psn':               return { state: 'notify', label: 'PSN watcher tracks these — claim manually on your PlayStation when notified (Sony anti-bot prevents auto-claim)' };
          case 'xbox':              return { state: 'notify', label: 'Xbox watcher tracks these — claim manually on your Xbox / Xbox app when notified' };
          case 'fanatical':         return { state: 'notify', label: 'Fanatical watcher tracks these — claim manually via the link when the watcher pings' };
          case 'humble-bundle':     return { state: 'notify', label: 'Humble Bundle watcher tracks these — claim manually via the link when the watcher pings' };
          case 'lenovo-gaming':     return { state: 'notify', label: 'Lenovo Legion drop tracker — first-come-first-served, watch for the at-drop-time push' };
          case 'mobile':            return { state: 'manual', label: 'Mobile platform — claim via the App Store / Play Store' };
          case 'console':           return { state: 'manual', label: 'Console giveaway — claim through the platform store on your console' };
          case 'vr':                return { state: 'manual', label: 'VR-platform giveaway — claim through the VR storefront' };
          default:                  return { state: 'manual', label: 'Click to claim manually' };
        }
      };

      // Promote `auto` → `claimed` when the item is already in the
      // relevant store's claim DB. Doesn't touch `notify` (GOG) or
      // `manual` items — claimed-ness for those is uncertain (we don't
      // run the claim path for them, so the DB may not be authoritative).
      const promoteIfOwned = (coverage, collectorKey, url, title) => {
        if (coverage.state !== 'auto') return coverage;
        const isOwned = (() => {
          const key = matchKey(title || '');
          if (collectorKey === 'epic-games' || collectorKey === 'epic-games-mobile') {
            // Epic URL → slug = last path segment. Both /p/<slug> and
            // /p/<slug>?lang=… formats land in the DB under that slug.
            try {
              const u = new URL(url);
              const slug = u.pathname.split('/').filter(Boolean).pop();
              const slugWithQuery = u.search ? slug + u.search : slug;
              if (epicOwned.ids.has(slug)) return true;
              if (epicOwned.ids.has(slugWithQuery)) return true;
            } catch {}
            return key && epicOwned.titles.has(key);
          }
          if (collectorKey === 'steam') {
            const m = /\/app\/(\d+)/.exec(url || '');
            if (m && steamOwned.ids.has(m[1])) return true;
            return key && steamOwned.titles.has(key);
          }
          return false;
        })();
        if (!isOwned) return coverage;
        return { state: 'claimed', label: 'Already in your library — surfaced here for awareness' };
      };

      // Steam configures two skip thresholds — min price and min rating.
      // The Steam claim path enforces both (steam.js:432, :438). We can
      // forecast the price skip here from GamerPower's `worth` field,
      // so the Discoveries badge tells the user "AUTO won't actually
      // fire — your settings will skip this" before the next run. We
      // can't forecast the rating skip without scraping the Steam page,
      // so leave rating-based skips invisible — they'll show as AUTO
      // and then skip at runtime.
      // Live-read: cfg.steam_min_price is a module-load-time snapshot and
      // does NOT reflect Settings-UI edits without a panel restart —
      // Discoveries would keep badging entries SKIP against a stale
      // threshold. describeConfig() reflects the freshly-saved value.
      // (Reported 2026-07-19: user dropped min_price 10 → 8.99 to catch
      // a $9.99 GamerPower giveaway; Discoveries kept showing SKIP.)
      const steamMinPrice = Number(describeConfig().effective.services?.steam?.minPrice) || 0;
      const parseWorth = w => {
        const m = /\$?\s*(\d+(?:\.\d+)?)/.exec(String(w || ''));
        return m ? parseFloat(m[1]) : NaN;
      };
      // Returns updated coverage; passes through unchanged if not Steam
      // or no actionable skip applies. `details.skipFields` flags which
      // chip in the UI to highlight (the price chip turns red when
      // skipReason==='price').
      const forecastSkip = (coverage, collectorKey, worth) => {
        if (coverage.state !== 'auto' || collectorKey !== 'steam') return coverage;
        const w = parseWorth(worth);
        if (!Number.isFinite(w) || w >= steamMinPrice) return coverage;
        return {
          state: 'skip',
          label: `Your Steam minimum price is $${steamMinPrice} — this is $${w.toFixed(2)}, so the next run will skip it. Lower the threshold in Settings → Services → Steam, or claim manually via the link.`,
          skipReason: 'price',
          skipFields: ['worth'],
        };
      };

      // Forecast MANUAL for GamerPower "Key Giveaway" titles (Steam
      // only). These are third-party key-distribution promos
      // (Alienware Arena, IndieGala, dev landing pages, etc.) — their
      // GamerPower `open_giveaway_url` never resolves to a Steam store
      // /app/<id>/, so `steam.js` gives up at claim time and emits a
      // manual-action notify. Without this forecast, the Discoveries
      // tab badges the entry AUTO and users are confused when the
      // Steam collector doesn't actually claim it. The runtime check
      // in steam.js runs after URL resolution (an HTTP round trip);
      // here we forecast off the title alone, which GamerPower is
      // consistent about ("… Key Giveaway" == third-party). Report
      // 2026-07-19: Dwarven Realms badged AUTO, actually manual.
      // v2.11.1: EXPIRED forecast — flags rows whose endDate is in the
      // past. Fires after every other forecast so a claimed/skipped
      // status takes precedence (an already-owned expired title still
      // reads CLAIMED, not EXPIRED). Ignored/manually-claimed states
      // are handled later in promoteUserState and are unaffected.
      const forecastExpired = (coverage, endDate) => {
        if (!endDate || endDate === 'N/A') return coverage;
        const t = Date.parse(String(endDate).replace(' ', 'T'));
        if (!Number.isFinite(t) || t >= Date.now()) return coverage;
        // Only override neutral/auto states — don't overwrite claimed.
        if (coverage.state === 'claimed' || coverage.state === 'ignored') return coverage;
        return {
          state: 'expired',
          label: 'This offer ended ' + String(endDate).slice(0, 10) + '. The source may not have removed it yet — safe to ignore or wait for the aggregator to prune.',
          expired: true,
        };
      };

      const forecastManualKeyGiveaway = (coverage, collectorKey, title) => {
        if (coverage.state !== 'auto' || collectorKey !== 'steam') return coverage;
        if (!/\bKey Giveaway\b/i.test(String(title || ''))) return coverage;
        return {
          state: 'manual',
          label: 'Steam key giveaway — the Steam collector can’t redeem third-party keys. Open the GamerPower link to claim manually.',
        };
      };

      // stripGpTail is imported from src/util.js — the shared helper handles
      // multi-word variants "(Steam) Key Giveaway", "(Epic Games) Beta Giveaway",
      // and the pluralised "Giveaways" that this local copy used to miss,
      // causing panel-written dedup keys to diverge from what the claim scripts
      // read (silent notify-loop on ignored Steam Key Giveaway entries).

      // Cross-source price index. GamerPower entries carry a `worth`
      // field but FGF posts don't — Reddit doesn't aggregate price
      // metadata. Without bridging the gap, the same skipped game
      // shows AUTO in the FGF section and SKIP in the GamerPower
      // section. Build a title→worth map from GP entries; FGF entries
      // matching by edition-stripped key inherit the price for both
      // display (meta line) and forecasting (forecastSkip). 2026-05-14:
      // user reported the inconsistency on Terrors to Unveil ($4.99
      // Steam, below their $10 threshold).
      const priceByKey = new Map();
      for (const e of gpAll) {
        if (!e || !e.worth || e.worth === 'N/A' || e.worth === '$0.00') continue;
        const k = matchKey(stripGpTail(e.title));
        if (k && !priceByKey.has(k)) priceByKey.set(k, e.worth);
      }

      // Dedup-key + user-state merge helpers. The key is `${collector}::${matchKey(title)}`
      // — stable across both aggregators so the same game gets the same key
      // regardless of whether it surfaced via GP or FGF. User-state mutations
      // POST this key back. promoteUserState transforms the coverage when
      // the user has marked the item: 'ignored' takes precedence over any
      // automatic state (it's an explicit dismiss); 'manually-claimed'
      // promotes to a CLAIMED variant.
      const userStates = discoveriesStateDb.data.items;
      const buildKey = (collectorKey, title) => `${collectorKey || 'other'}::${matchKey(title || '')}`;
      const promoteUserState = (coverage, key) => {
        const us = userStates[key];
        if (!us) return { coverage, userState: null };
        if (us.status === 'ignored') {
          return {
            coverage: { state: 'ignored', label: 'You ignored this. Use the undo button to restore.' },
            userState: { status: 'ignored', at: us.at },
          };
        }
        if (us.status === 'manually-claimed') {
          return {
            coverage: { state: 'claimed', label: 'Marked as manually-claimed by you. Use the undo button if this was accidental.', userMarked: true },
            userState: { status: 'manually-claimed', at: us.at },
          };
        }
        return { coverage, userState: null };
      };

      // FGF: title prefix is the canonical platform signal. Iterate the
      // pattern map in collector-key order; first match wins.
      const fgfItems = fgfAll.map(p => {
        let collectorKey = null;
        for (const [k, pat] of Object.entries(FGF_COLLECTOR_PATTERNS)) {
          if (pat.test(p.title)) { collectorKey = k; break; }
        }
        const tag = (/^\[([^\]]+)\]/.exec(p.title) || [])[1] || null;
        const title = fgfCleanTitle(p.title);
        // Inherit worth from GamerPower if the same title is listed
        // there (priceByKey is title-keyed). Lets the skip forecast
        // fire on FGF Steam entries too — without this, FGF showed
        // AUTO for the same game GamerPower correctly flagged as SKIP.
        const worth = priceByKey.get(matchKey(title)) || null;
        let coverage = coverageFor(collectorKey);
        coverage = promoteIfOwned(coverage, collectorKey, p.url, title);
        coverage = forecastSkip(coverage, collectorKey, worth);
        coverage = forecastManualKeyGiveaway(coverage, collectorKey, p.title);
        // FGF entries don't carry endDate — forecastExpired is a no-op for them.
        // "ReadComments" flair class = key is randomly distributed in the
        // Reddit comments thread, not on the external page. The post.url
        // points at the redeem endpoint (e.g. nvidia.com/redeem) which is
        // useless without first grabbing a key from the comments. Swap
        // the row's link target to the Reddit post and update the label.
        // (Caught 2026-05-15 on HITMAN Purple Streak NVIDIA giveaway.)
        let displayUrl = p.url;
        if (p.flairClass === 'ReadComments') {
          displayUrl = p.postUrl;
          coverage = { state: coverage.state, label: 'Key is randomly distributed in the Reddit comments — open the thread, grab a key, then redeem at ' + p.url };
        }
        const dedupKey = buildKey(collectorKey, title);
        const promoted = promoteUserState(coverage, dedupKey);
        return {
          title,
          rawTitle: p.title,
          tag,
          url: displayUrl,
          storeUrl: p.url,
          postUrl: p.postUrl,
          flair: p.flair,
          flairClass: p.flairClass,
          score: p.score,
          createdUtc: p.createdUtc,
          worth,
          collectorKey,
          dedupKey,
          userState: promoted.userState,
          coverage: promoted.coverage,
        };
      });

      // GamerPower: platforms is a comma-list. Primary match is platforms
      // string; title-parenthetical fallback handles cases where platforms
      // is just a generic "PC" (most IndieGala/Stove/Itch.io entries).
      const gpItems = gpAll.map(e => {
        let collectorKey = null;
        for (const [k, pat] of Object.entries(GP_COLLECTOR_PATTERNS)) {
          if (pat.test(e.platforms || '')) { collectorKey = k; break; }
        }
        if (!collectorKey) {
          // Extract "(Storefront)" from title and look up in hint map.
          const m = /\(([^)]+)\)\s*Giveaway\b/i.exec(e.title || '');
          if (m) {
            const norm = m[1].toLowerCase().replace(/[^a-z0-9]/g, '');
            if (GP_TITLE_HINTS[norm]) collectorKey = GP_TITLE_HINTS[norm];
          }
        }
        // Use `gamerpower_url` (public listing page) not `open_giveaway_url`
        // (CF-gated redirect). Direct fetch of the /open/ URL returns 403
        // — Cloudflare's bot mitigation rejects browsers that come in
        // cold without a session cookie established by clicking through
        // GamerPower's own UI first. The /…-giveaway listing page is
        // public, describes the offer, and has a working "Open Giveaway"
        // button that establishes the CF session correctly. (User report
        // 2026-05-14 — many Discoveries links erroring out.)
        const titleForMatch = stripGpTail(e.title);
        // Run promotions in order: owned check first (CLAIMED), then
        // skip forecast (SKIP). promoteIfOwned only fires when state is
        // 'auto'; if it lands at 'claimed', forecastSkip is a no-op.
        let coverage = coverageFor(collectorKey);
        coverage = promoteIfOwned(coverage, collectorKey, e.open_giveaway_url || '', titleForMatch);
        coverage = forecastSkip(coverage, collectorKey, e.worth);
        coverage = forecastManualKeyGiveaway(coverage, collectorKey, e.title);
        coverage = forecastExpired(coverage, e.end_date);
        const dedupKey = buildKey(collectorKey, titleForMatch);
        const promoted = promoteUserState(coverage, dedupKey);
        return {
          title: e.title,
          url: e.gamerpower_url || e.open_giveaway_url,
          platforms: e.platforms,
          type: e.type,
          endDate: e.end_date,
          worth: e.worth,
          thumbnail: e.thumbnail,
          collectorKey,
          dedupKey,
          userState: promoted.userState,
          // GamerPower URL is the gamerpower listing, not the store URL,
          // so the URL-based lookup never hits — promoteIfOwned falls
          // back to the title index, which is why we strip the
          // "(Platform) Giveaway" tail before passing it in.
          coverage: promoted.coverage,
        };
      });

      // v2.11.1: fold in every notify-only watcher's tracked products so
      // the Discoveries tab surfaces the SAME items the watchers ping
      // apprise about. Prior versions had watchers write to their own
      // state files invisibly; now they contribute to the unified view.
      // Reads all data/*-watch.json files (Ubisoft, IndieGala, PSN,
      // Xbox, Fanatical, Humble, Lenovo) and transforms each product
      // into a Discovery item using the same pipeline as GamerPower /
      // FGF entries (coverage → skip forecast → user-state promotion).
      const watcherProducts = loadAllWatcherProducts();
      const watcherItemsBySource = {};
      for (const w of WATCHER_SOURCES) watcherItemsBySource[w.source] = [];
      for (const p of watcherProducts) {
        const collectorKey = p.collectorKey;
        let coverage = coverageFor(collectorKey);
        coverage = promoteIfOwned(coverage, collectorKey, p.url, p.title);
        // Inherit worth from GamerPower if the same title is priced
        // over there. Fanatical / Humble Steam-key giveaways match GP's
        // "$X worth" entries frequently enough that this is worth doing.
        // Worth inheritance: prefer the watcher's own worth (from GamerPower
        // via PSN/Xbox watchers) if present, else look up from the
        // aggregator index built above.
        const worth = p.worth || priceByKey.get(matchKey(p.title)) || null;
        coverage = forecastSkip(coverage, collectorKey, worth);
        coverage = forecastExpired(coverage, p.endDate);
        const dedupKey = buildKey(collectorKey, p.title);
        const promoted = promoteUserState(coverage, dedupKey);
        watcherItemsBySource[p.source].push({
          title: p.title,
          url: p.url,
          note: p.note,
          firstSeen: p.firstSeen,
          endDate: p.endDate,
          worth,
          collectorKey,
          dedupKey,
          userState: promoted.userState,
          coverage: promoted.coverage,
        });
      }

      // Cross-source dedup. Build a { dedupKey → [{source, item}] } map
      // across ALL sources (GP, FGF, and every watcher), then for each
      // key pick the primary by SOURCE_PRIORITY (lower priority-integer
      // wins — direct-source watchers > aggregators). The primary keeps
      // its item; secondary sources contribute their names to
      // `item.alsoOn` (rendered as small "also on X" pills in the
      // panel), and their entries are dropped from their own bucket so
      // no visible duplication remains.
      const dedupIndex = new Map();
      const registerForDedup = (source, itemsArr) => {
        for (const it of itemsArr) {
          const key = it.dedupKey;
          if (!key) continue;
          if (!dedupIndex.has(key)) dedupIndex.set(key, []);
          dedupIndex.get(key).push({ source, item: it });
        }
      };
      registerForDedup('gamerpower', gpItems);
      registerForDedup('freegamefindings', fgfItems);
      for (const [source, items] of Object.entries(watcherItemsBySource)) registerForDedup(source, items);
      // For every dup group (2+ sources): pick primary, drop others.
      // The dropped items are removed from their own bucket by index —
      // we identify them by object identity, not just dedupKey.
      const droppedFromBucket = { gamerpower: new Set(), freegamefindings: new Set() };
      for (const w of WATCHER_SOURCES) droppedFromBucket[w.source] = new Set();
      for (const [key, hits] of dedupIndex.entries()) {
        if (hits.length < 2) continue;
        hits.sort((a, b) => (SOURCE_PRIORITY[a.source] ?? 99) - (SOURCE_PRIORITY[b.source] ?? 99));
        const primary = hits[0];
        const secondaries = hits.slice(1);
        primary.item.alsoOn = secondaries.map(s => s.source);
        for (const s of secondaries) droppedFromBucket[s.source].add(s.item);
      }
      // Filter each bucket to drop the dedup-losers.
      const filterBucket = (arr, source) => arr.filter(it => !droppedFromBucket[source].has(it));
      const gpItemsFinal = filterBucket(gpItems, 'gamerpower');
      const fgfItemsFinal = filterBucket(fgfItems, 'freegamefindings');
      for (const source of Object.keys(watcherItemsBySource)) {
        watcherItemsBySource[source] = filterBucket(watcherItemsBySource[source], source);
      }

      // Auto-prune: drop user-state entries older than 14d that are no
      // longer present in either aggregator feed. Safety net so the
      // state file doesn't grow unbounded over years. Entries still in
      // the feed are kept regardless of age — those are the "I claimed
      // this and want it to stay hidden" markers, valuable on long-
      // running giveaways. Done synchronously per request because the
      // cost is tiny (object iteration + occasional file write).
      // v2.11.1: also treats watcher-item keys as "live" so an ignore
      // marker on an IndieGala product stays valid.
      const liveKeys = new Set([...fgfItems, ...gpItems, ...Object.values(watcherItemsBySource).flat()].map(it => it.dedupKey));
      const PRUNE_MS = 14 * 24 * 3600 * 1000;
      const nowMs = Date.now();
      let pruned = 0;
      for (const [k, v] of Object.entries(userStates)) {
        const ageMs = nowMs - new Date(v.at || 0).getTime();
        if (ageMs > PRUNE_MS && !liveKeys.has(k)) {
          delete userStates[k];
          pruned++;
        }
      }
      if (pruned > 0) {
        try { await discoveriesStateDb.write(); }
        catch (e) { console.warn(`[${datetime()}] discoveries-state prune write failed: ${e.message}`); }
      }

      // Response body: per-source buckets. Total counts reflect the
      // POST-dedup count (i.e. what actually renders in the panel);
      // the raw pre-dedup counts are still available via .rawTotal
      // for the meta line if anyone wants "GamerPower reported 17
      // entries, 3 already tracked by watchers."
      const responseBody = {
        fetchedAt: new Date().toISOString(),
        sources: {
          gamerpower: { items: gpItemsFinal, error: gpError, total: gpItemsFinal.length, rawTotal: gpItems.length },
          freegamefindings: { items: fgfItemsFinal, error: fgfError, total: fgfItemsFinal.length, rawTotal: fgfItems.length },
        },
      };
      // Add per-watcher buckets under the same shape. Zero-item
      // buckets are still included so the panel can show "0 tracked"
      // vs "no bucket" clearly.
      for (const [source, items] of Object.entries(watcherItemsBySource)) {
        // Raw count reflects the pre-dedup product count from the
        // watcher's state file — informative signal for "this watcher
        // knows about 6 items, 4 unique after dedup with GP" scenarios.
        const rawTotal = watcherProducts.filter(p => p.source === source).length;
        responseBody.sources[source] = { items, error: null, total: items.length, rawTotal };
      }
      // Stash for the cache short-circuit at the top of this handler.
      // Subsequent reads within DISC_CACHE_TTL_MS skip the aggregator
      // round-trip and the DB-fold and ship this body straight back.
      discResponseCache = { body: responseBody, builtAt: Date.now() };
      sendJson(res, responseBody);
      return;
    }

    // POST /api/discoveries/mark — set { status: 'ignored' | 'manually-claimed' }
    // for a given dedup key. Body: { key, status, title? }. Idempotent.
    if (req.method === 'POST' && req.url === '/api/discoveries/mark') {
      try {
        const body = await parseBody(req);
        const { key, status, title, url } = body || {};
        if (typeof key !== 'string' || !key) {
          sendJson(res, { success: false, error: 'missing key' }, 400);
          return;
        }
        if (status !== 'ignored' && status !== 'manually-claimed') {
          sendJson(res, { success: false, error: 'status must be "ignored" or "manually-claimed"' }, 400);
          return;
        }
        if (!discoveriesStateDb) discoveriesStateDb = await jsonDb('discoveries-state.json', { items: {} });
        if (!discoveriesStateDb.data) discoveriesStateDb.data = { items: {} };
        if (!discoveriesStateDb.data.items) discoveriesStateDb.data.items = {};
        discoveriesStateDb.data.items[key] = {
          status,
          title: typeof title === 'string' ? title : undefined,
          url: typeof url === 'string' && url ? url : undefined,
          at: new Date().toISOString(),
        };
        await discoveriesStateDb.write();
        // Invalidate the cached /api/discoveries response so the next
        // poll reflects the user-state change immediately. Without
        // this, the optimistic client-side update would be overwritten
        // by the stale cached body on next refresh.
        discResponseCache = null;
        sendJson(res, { success: true });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    // POST /api/discoveries/unmark — remove the user-state entry for the
    // given dedup key. Body: { key }. Used by the Undo button on a
    // previously ignored / manually-claimed row. Idempotent (deleting
    // a missing key is a no-op success).
    if (req.method === 'POST' && req.url === '/api/discoveries/unmark') {
      try {
        const body = await parseBody(req);
        const { key } = body || {};
        if (typeof key !== 'string' || !key) {
          sendJson(res, { success: false, error: 'missing key' }, 400);
          return;
        }
        if (!discoveriesStateDb) discoveriesStateDb = await jsonDb('discoveries-state.json', { items: {} });
        if (!discoveriesStateDb.data) discoveriesStateDb.data = { items: {} };
        if (!discoveriesStateDb.data.items) discoveriesStateDb.data.items = {};
        if (discoveriesStateDb.data.items[key]) {
          delete discoveriesStateDb.data.items[key];
          await discoveriesStateDb.write();
          discResponseCache = null; // see mark endpoint for rationale
        }
        sendJson(res, { success: true });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    // --- Diagnostics endpoints (phase 2) ----------------------------------
    // POST /api/diagnostics/decide — body { fingerprint, decision }
    // decision ∈ {'shared','dismissed'}. Per-fingerprint sticky choice;
    // future occurrences of the same fingerprint won't re-prompt the
    // banner. Idempotent — re-deciding with the same value is a no-op.
    if (req.method === 'POST' && req.url === '/api/diagnostics/decide') {
      try {
        await loadDiagnosticsDb();
        const body = await parseBody(req);
        const { fingerprint, decision } = body || {};
        if (typeof fingerprint !== 'string' || !fingerprint) {
          sendJson(res, { success: false, error: 'missing fingerprint' }, 400);
          return;
        }
        if (decision !== 'shared' && decision !== 'dismissed' && decision !== 'resolved') {
          sendJson(res, { success: false, error: 'decision must be "shared", "dismissed", or "resolved"' }, 400);
          return;
        }
        const entry = diagnosticsDb.data.errors[fingerprint];
        if (!entry) {
          sendJson(res, { success: false, error: 'unknown fingerprint' }, 404);
          return;
        }
        entry.decided = decision;
        entry.decidedAt = new Date().toISOString();
        await diagnosticsDb.write();
        sendJson(res, { success: true });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    // POST /api/diagnostics/disable — flip the global enabled flag off
    // (the Never Share button). Banner never appears again until the
    // user re-enables via Settings → Notifications. Existing fingerprint
    // history is preserved — re-enable shows them in the Diagnostics tab.
    if (req.method === 'POST' && req.url === '/api/diagnostics/disable') {
      try {
        await loadDiagnosticsDb();
        diagnosticsDb.data.enabled = false;
        diagnosticsDb.data.disabledAt = new Date().toISOString();
        await diagnosticsDb.write();
        sendJson(res, { success: true });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    // POST /api/diagnostics/enable — re-enable the banner. Used by the
    // Settings toggle in phase 3 to recover from an accidental Never Share.
    if (req.method === 'POST' && req.url === '/api/diagnostics/enable') {
      try {
        await loadDiagnosticsDb();
        diagnosticsDb.data.enabled = true;
        delete diagnosticsDb.data.disabledAt;
        await diagnosticsDb.write();
        sendJson(res, { success: true });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    // GET /api/alerts/summary — one-shot fetch for the Alerts tab's
    // top sections (Pending redeems + Stale sessions + Discoveries
    // count). The Errors section keeps using /api/diagnostics/list
    // since it has its own decided-state actions. Bundled here so the
    // Alerts tab makes one call per section-group instead of three
    // fanned-out fetches.
    if (req.method === 'GET' && req.url === '/api/alerts/summary') {
      try {
        // Pending Prime Gaming manual redeems (MS Store / Xbox / etc.
        // codes needing user action). Mirrors the shape prime-gaming.js
        // uses when building notify_pending.
        const primeManualStores = new Set(['microsoft store', 'xbox', 'microsoft', 'origin', 'ea app']);
        const gogRedeemBase = 'https://redeem.gog.com';
        const primeRedeemBases = {
          'microsoft store': 'https://account.microsoft.com/billing/redeem',
          'xbox': 'https://account.microsoft.com/billing/redeem',
          'microsoft': 'https://account.microsoft.com/billing/redeem',
          'origin': 'https://www.origin.com/redeem',
          'ea app': 'https://www.origin.com/redeem',
          'gog.com': gogRedeemBase,
        };
        const terminalRx = PRIME_PENDING_TERMINAL_RX;
        const pendingPrime = [];
        try {
          const pgDb = await jsonDb('prime-gaming.json', {});
          for (const [user, games] of Object.entries(pgDb.data || {})) {
            if (!games || typeof games !== 'object') continue;
            for (const [title, entry] of Object.entries(games)) {
              if (!entry || typeof entry !== 'object') continue;
              if (!entry.code) continue;
              const storeLower = String(entry.store || '').toLowerCase();
              // Include GOG pending (they auto-retry across daily runs
              // via the redeemAttempts counter, but if that path is
              // exhausted or the user wants to nudge one manually, it's
              // useful to see them alongside the MS Store ones).
              const isManual = primeManualStores.has(storeLower) || storeLower === 'gog.com';
              if (!isManual) continue;
              if (terminalRx.test(String(entry.status || ''))) continue;
              const base = primeRedeemBases[storeLower] || primeRedeemBases['microsoft store'];
              const redeemUrl = storeLower === 'gog.com' ? `${base}/${entry.code}` : base;
              pendingPrime.push({
                user, title, code: entry.code,
                store: entry.store,
                url: redeemUrl,
                time: entry.time || null,
                status: entry.status || null,
                redeemAttempts: entry.redeemAttempts || 0,
              });
            }
          }
        } catch {}
        // Pending Steam keys — any DB with entries where store is
        // 'steampowered.com'. Reuses the existing collectPendingSteamCodes
        // shape.
        const pendingSteam = [];
        try {
          const dbs = {};
          for (const file of Object.values(getClaimDbFiles())) {
            try { dbs[file] = await jsonDb(file, {}); } catch {}
          }
          for (const p of collectPendingSteamCodes(dbs)) {
            pendingSteam.push({
              dbFile: p.dbFile,
              user: p.user,
              title: p.title,
              code: p.entry.code,
              url: 'https://store.steampowered.com/account/registerkey',
              time: p.entry.time || null,
              status: p.entry.status || null,
            });
          }
        } catch {}
        // Stale sessions — active services whose last session-check
        // reports not_logged_in. Excludes services that errored on the
        // check (r.error) since those are ambiguous (probe failed vs
        // session actually expired).
        const activeSet = activeServices();
        const staleSessions = [];
        for (const s of SITE_REGISTRY) {
          if (!activeSet.has(s.id)) continue;
          const r = siteStatus[s.id];
          if (!r || r.status !== 'not_logged_in') continue;
          staleSessions.push({
            id: s.id,
            name: s.name,
            checkedAt: r.checkedAt || null,
          });
        }
        // Discoveries pointer — count of items the user hasn't triaged
        // yet (i.e. no user-state entry marking as ignored/manually-
        // claimed). Uses the cached response body if available so this
        // endpoint stays snappy.
        let discoveriesCount = 0;
        try {
          if (discResponseCache && discResponseCache.body && Array.isArray(discResponseCache.body.items)) {
            discoveriesCount = discResponseCache.body.items.filter(i => {
              const badge = String(i.status || i.badge || '').toUpperCase();
              return badge === 'NOTIFY' || badge === 'MANUAL' || badge === 'NEW';
            }).length;
          }
        } catch {}
        // GitHub reply-alerts (feldorn 2026-07-16): opt-in feature keyed
        // on `github.username`. Watched-issue state is populated by
        // `pollGithubReplies()` on the daily scheduler wake; here we
        // just shape it for the client.
        let ghReplies = [];
        try {
          const gh = getGithubWatchState();
          ghReplies = Object.values(gh.watchedIssues || {})
            .filter(i => (i.unreadCount || 0) > 0)
            .sort((a, b) => (b.lastCommentAt || '').localeCompare(a.lastCommentAt || ''))
            .map(i => ({
              number: i.number,
              title: i.title || `Issue #${i.number}`,
              url: i.url,
              state: i.state,
              unreadCount: i.unreadCount,
              lastCommentAuthor: i.lastCommentAuthor,
              lastCommentPreview: i.lastCommentPreview,
              lastCommentAt: i.lastCommentAt,
            }));
        } catch {}
        sendJson(res, {
          pendingPrime,
          pendingSteam,
          staleSessions,
          discoveriesCount,
          ghReplies,
        });
      } catch (e) {
        sendJson(res, { error: e.message }, 500);
      }
      return;
    }

    // POST /api/alerts/github-mark-read — { number }
    // Marks all replies on the given watched-issue as read; the section
    // disappears from the Alerts tab once every watched issue has
    // unreadCount === 0. Structural fix vs. gating on visits to GitHub
    // itself (which we can't observe).
    if (req.method === 'POST' && req.url === '/api/alerts/github-mark-read') {
      try {
        const body = await parseBody(req);
        const num = Number(body && body.number);
        if (!Number.isInteger(num) || num <= 0) {
          sendJson(res, { error: 'number (positive integer) required' }, 400);
          return;
        }
        const ok = markGithubIssueRead(num);
        sendJson(res, { success: ok });
      } catch (e) {
        sendJson(res, { error: e.message }, 400);
      }
      return;
    }

    // POST /api/alerts/redeem-action — { source, dbFile?, user, title, action }
    // action ∈ 'redeemed' | 'dismissed'. Writes the terminal status to
    // the entry so the pending-redeem loop stops surfacing it and the
    // Alerts tab drops it from the pending list. source='prime' writes
    // to prime-gaming.json; source='steam' requires dbFile since Steam
    // keys are stored across multiple service DBs.
    if (req.method === 'POST' && req.url === '/api/alerts/redeem-action') {
      if (!isAuthenticated(req)) { sendJson(res, { error: 'Unauthorized' }, 401); return; }
      try {
        const body = await parseBody(req);
        const { source, dbFile, user, title, action } = body || {};
        if (!['redeemed', 'dismissed'].includes(action)) {
          sendJson(res, { success: false, error: 'action must be "redeemed" or "dismissed"' }, 400);
          return;
        }
        if (!user || !title) {
          sendJson(res, { success: false, error: 'user + title required' }, 400);
          return;
        }
        let targetFile;
        if (source === 'prime') targetFile = 'prime-gaming.json';
        else if (source === 'steam') {
          if (!dbFile) { sendJson(res, { success: false, error: 'dbFile required for Steam source' }, 400); return; }
          targetFile = dbFile;
        } else {
          sendJson(res, { success: false, error: 'source must be "prime" or "steam"' }, 400);
          return;
        }
        const db = await jsonDb(targetFile, {});
        const entry = db.data?.[user]?.[title];
        if (!entry || typeof entry !== 'object') {
          sendJson(res, { success: false, error: 'entry not found: ' + user + '/' + title }, 404);
          return;
        }
        entry.status = action;
        entry.actionedAt = new Date().toISOString();
        await db.write();
        sendJson(res, { success: true });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    // GET /api/diagnostics/list — full error history for the Diagnostics tab.
    if (req.method === 'GET' && req.url === '/api/diagnostics/list') {
      try {
        await loadDiagnosticsDb();
        const errors = diagnosticsDb.data.errors || {};
        const rows = Object.entries(errors).map(([fingerprint, e]) => ({
          fingerprint,
          script: e.script || 'unknown',
          errorClass: e.errorClass || 'Error',
          message: e.message || '',
          stack: e.stack || '',
          context: e.context || null,
          count: e.count || 1,
          firstSeen: e.firstSeen || '',
          lastSeen: e.lastSeen || '',
          decided: e.decided || null,
          decidedAt: e.decidedAt || null,
          transientLikely: !!e.transientLikely,
        })).sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)));
        sendJson(res, {
          enabled: diagnosticsDb.data.enabled !== false,
          disabledAt: diagnosticsDb.data.disabledAt || null,
          errors: rows,
        });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    // POST /api/diagnostics/delete — body { fingerprint }. Drops a single
    // error from history. Used by the row 🗑 button in the Diagnostics tab.
    if (req.method === 'POST' && req.url === '/api/diagnostics/delete') {
      try {
        await loadDiagnosticsDb();
        const { fingerprint } = await parseBody(req) || {};
        if (typeof fingerprint !== 'string' || !fingerprint) {
          sendJson(res, { success: false, error: 'missing fingerprint' }, 400);
          return;
        }
        delete diagnosticsDb.data.errors[fingerprint];
        await diagnosticsDb.write();
        sendJson(res, { success: true });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }

    // POST /api/diagnostics/clear — wipes all error history (keeps the
    // enabled flag). Used after a release fixed known issues.
    if (req.method === 'POST' && req.url === '/api/diagnostics/clear') {
      try {
        await loadDiagnosticsDb();
        diagnosticsDb.data.errors = {};
        await diagnosticsDb.write();
        sendJson(res, { success: true });
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 500);
      }
      return;
    }
    // ---------------------------------------------------------------------

    if (req.method === 'POST' && req.url === '/api/stop-run') {
      if (runProcess) {
        // Signal the *process group* so SIGTERM reaches bash, the node
        // children, and any patchright Chromium descendants — not just
        // bash, which wouldn't forward mid-pipeline. Negative PID =
        // process group leader's PID; detached:true on spawn makes
        // child.pid the group leader.
        const targetPid = runProcess.pid;
        try { process.kill(-targetPid, 'SIGTERM'); }
        catch (e) { console.error(`[${datetime()}] stop-run: group SIGTERM failed (${e.code || e.message}); falling back to child SIGTERM`); runProcess.kill('SIGTERM'); }
        // Escalate to SIGKILL after a grace period. SIGTERM lets the
        // script unwind cleanly (the delay() in src/util.js now aborts
        // on signal, and Playwright operations bubble up when the
        // browser closes). 15 s is more than enough headroom for a
        // graceful exit; anything still running after that is hung.
        // The close handler clears runProcess, so by the time the
        // escalation timer fires the check below short-circuits if
        // the process already exited.
        setTimeout(() => {
          if (runProcess && runProcess.pid === targetPid) {
            console.warn(`[${datetime()}] stop-run: SIGTERM grace expired after 15s, escalating to SIGKILL (pid=${targetPid})`);
            try { process.kill(-targetPid, 'SIGKILL'); }
            catch (e) {
              try { runProcess.kill('SIGKILL'); } catch {}
            }
          }
        }, 15000).unref();
        runLog.push({ type: 'system', text: 'Scripts stopping — waiting for in-flight processes to exit cleanly...', time: datetime() });
        runStatus = 'stopping';
        // Deliberately do NOT clear runProcess here — the close handler
        // (see child.on('close', …) above) clears it once the bash
        // subtree has actually exited. Pre-clearing here was the root
        // cause of the 2026-05-14 chaos: it released the browserBusy
        // mutex while old Chromium instances were still holding the
        // userDataDir, letting a new run start and fight the old one
        // over /fgc/data/browser (`Target page, context or browser has
        // been closed` across every script that used patchright).
        captchaPending = null;
        sendJson(res, { success: true });
      } else {
        sendJson(res, { success: false, error: 'No scripts are running.' });
      }
      return;
    }

    // Lenovo Gaming: mark a drop as collected. Toggles userCollected,
    // suppresses pre-claim wakes (1h/5min/wentLive) so the user doesn't get
    // pinged about a drop they already grabbed. Restock notifications
    // continue regardless — restock = new key pool, fresh opportunity.
    {
      const m = req.url && req.method === 'POST' && req.url.match(/^\/api\/lenovo\/drops\/([^/]+)\/(collected|uncollected)$/);
      if (m) {
        const dropId = decodeURIComponent(m[1]);
        const action = m[2];
        const fresh = readLenovoState();
        const drop = fresh.drops?.[dropId];
        if (!drop) {
          sendJson(res, { success: false, error: 'Drop not found' }, 404);
          return;
        }
        drop.userCollected = action === 'collected';
        drop.userCollectedAt = drop.userCollected ? datetime() : null;
        fresh.drops[dropId] = drop;
        saveLenovoState(fresh);
        // saveLenovoState writes the file, which fs.watch picks up and fires
        // scheduler wakeups so the next-wake recomputes immediately.
        sendJson(res, { success: true, drop });
        return;
      }
    }

    if (req.method === 'GET' && req.url === '/api/pending-gog-count') {
      const count = await countPendingGogCodes();
      sendJson(res, { count });
      return;
    }

    if (req.method === 'POST' && req.url === '/api/batch-redeem/start') {
      try {
        const result = await startBatchRedeem();
        sendJson(res, result);
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 400);
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/api/batch-redeem/stop') {
      const result = await stopBatchRedeem();
      sendJson(res, result);
      return;
    }

    if (req.method === 'POST' && req.url === '/api/batch-redeem/clear') {
      clearFinishedBatchRedeem();
      sendJson(res, { success: true });
      return;
    }

    if (req.method === 'GET' && req.url === '/api/pending-steam-count') {
      const count = await countPendingSteamCodes();
      sendJson(res, { count });
      return;
    }

    if (req.method === 'POST' && req.url === '/api/steam-redeem/start') {
      try {
        const result = await startSteamRedeem();
        sendJson(res, result);
      } catch (e) {
        sendJson(res, { success: false, error: e.message }, 400);
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/api/steam-redeem/stop') {
      const result = await stopSteamRedeem();
      sendJson(res, result);
      return;
    }

    if (req.method === 'POST' && req.url === '/api/steam-redeem/clear') {
      clearFinishedSteamRedeem();
      sendJson(res, { success: true });
      return;
    }

    // Appearance editor modules (Settings → Appearance). Allowlisted files
    // only; theme-tokens/theme-derive are shared with the server.
    if (req.method === 'GET' && req.url && req.url.startsWith('/ui/')) {
      const UI_MODULES = { 'appearance.js': 'appearance-client.js', 'theme-tokens.js': 'theme-tokens.js', 'theme-derive.js': 'theme-derive.js' };
      const file = UI_MODULES[req.url.slice('/ui/'.length).split('?')[0]];
      if (file) {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
        res.end(readFileSync(rootDir(`src/panel/${file}`)));
        return;
      }
    }

    // Static asset serving — branding (logo + favicon set). Path-allowlisted
    // to /assets/ + /favicon.ico to avoid traversal; we never serve arbitrary
    // files. Browser tab favicon hits /favicon.ico without the prefix on
    // some browsers, so we map both.
    if (req.method === 'GET') {
      let assetPath = null;
      if (req.url === '/favicon.ico') assetPath = 'favicon.ico';
      else if (req.url.startsWith('/assets/')) {
        const rel = req.url.slice('/assets/'.length).split('?')[0];
        if (rel && !rel.includes('..') && !rel.includes('/')) assetPath = rel;
      }
      if (assetPath) {
        const full = path.join(rootDir('assets'), assetPath);
        if (existsSync(full)) {
          const ext = path.extname(assetPath).toLowerCase();
          const ct = { '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' }[ext] || 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400' });
          res.end(readFileSync(full));
          return;
        }
      }
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (e) {
    console.error(`[${datetime()}] Server error:`, e);
    sendJson(res, { error: e.message }, 500);
  }
});

// v2.11.12: WebSocket upgrade handler for noVNC's /novnc/websockify path.
// The panel HTTP server never handled any Upgrade requests before this.
// We accept ONLY /novnc/websockify (with or without BASE_PATH prefix);
// anything else gets a bare 404 line and the socket destroyed. Auth is
// checked against the same session cookie flow the HTTP requests use,
// then proxyNovncWs pipes the client socket to websockify.
server.on('upgrade', (req, socket, head) => {
  try {
    // Strip BASE_PATH the same way the HTTP handler does so the branch
    // conditions below are identical between direct and proxied deploys.
    let url = req.url || '/';
    if (BASE_PATH && (url === BASE_PATH || url.startsWith(BASE_PATH + '/') || url.startsWith(BASE_PATH + '?'))) {
      url = url.slice(BASE_PATH.length) || '/';
    }
    const path = url.split('?')[0];
    if (path !== '/novnc/websockify') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isAuthenticated(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    // Renew the session's lastUsed on WS handshake — the WS connection
    // stays open for a long time and a user with an active noVNC session
    // shouldn't have their session expire underneath them.
    const token = extractToken(req);
    if (token) touchToken(token);
    proxyNovncWs(req, socket, head, '/websockify');
  } catch (e) {
    console.error(`[${datetime()}] upgrade handler error:`, e);
    try { socket.destroy(); } catch {}
  }
});

async function gracefulShutdown(sig) {
  console.log(`[${datetime()}] Received ${sig}, shutting down...`);
  if (runProcess) {
    try { runProcess.kill('SIGTERM'); } catch {}
  }
  if (batchRedeem) {
    batchRedeem.phase = 'stopped';
    try { if (batchRedeem.context) await batchRedeem.context.close(); } catch {}
  }
  if (steamRedeem) {
    steamRedeem.phase = 'stopped';
    try { if (steamRedeem.context) await steamRedeem.context.close(); } catch {}
  }
  await closeBrowser();
  server.close();
  process.exit(0);
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

server.listen(PANEL_PORT, async () => {
  // Run-history DB load — issue #29. Failure here doesn't block boot;
  // the persistRunHistory helper checks for null and silently skips.
  try { runHistoryDb = await jsonDb('runs.json', { runs: [] }); }
  catch (e) { console.error(`[${datetime()}] failed to load runs.json: ${e.message}`); }

  // Hydrate in-memory `lastRun` from the persisted history so the
  // Schedule tab's "LAST RUN" tile doesn't read "None yet" after a
  // container restart. Picks the most recent record (history is
  // append-only, ordered oldest-first) and reconstitutes the same
  // shape the live run handlers produce. Without this, every boot
  // amnesically lost the last-run signal even though /api/runs
  // could happily list 50 prior runs. (User report 2026-05-17.)
  try {
    const runs = (runHistoryDb && runHistoryDb.data && runHistoryDb.data.runs) || [];
    const latest = runs.length ? runs[runs.length - 1] : null;
    if (latest) {
      lastRun = {
        at: latest.at,
        atIso: latest.atIso || null,
        source: latest.source || null,
        exitCode: latest.exitCode != null ? latest.exitCode : null,
        status: latest.status || (latest.exitCode === 0 ? 'success' : 'finished'),
        durationSec: latest.durationSec != null ? latest.durationSec : null,
        error: latest.error || undefined,
      };
    }
  } catch (e) { console.warn(`[${datetime()}] failed to hydrate lastRun from history: ${e.message}`); }

  // Scheduler state load — issue #32. Holds the last main-chain
  // completion timestamp so computeMainWakeMs can use it as an anchor
  // for bare-LOOP mode (no START_TIME). Without this persistence, every
  // panel restart resets the wake clock to "24h from now" and skips
  // days. Empty {} on first boot after upgrade is fine — the existing
  // sleep-from-now fallback in computeMainWakeMs handles that case.
  try { schedulerStateDb = await jsonDb('scheduler-state.json', {}); }
  catch (e) { console.error(`[${datetime()}] failed to load scheduler-state.json: ${e.message}`); }

  // Diagnostics / error-reporting DB load. Holds enabled flag (false
  // after user clicks Never Share) + per-fingerprint error records
  // with counts and decided state. Panel boot needs this loaded
  // BEFORE the first script can spawn, so scan handlers don't drop
  // hits during the auto-session-check warm-up.
  try { await loadDiagnosticsDb(); }
  catch (e) { console.error(`[${datetime()}] failed to load diagnostics-state.json: ${e.message}`); }
  // v2.12.5: one-time cleanup for undecided count-1 entries that accumulated
  // while Tier-2 auto-dismiss was broken (display-name-vs-site-id mismatch,
  // v2.8.78 → v2.12.4). Runs on every boot but only touches entries where a
  // later success clearly self-healed the fingerprint, so it's idempotent
  // and safe to keep long-term.
  try { _sweepStaleUndecidedDiagnostics(); }
  catch (e) { console.error(`[${datetime()}] stale-diagnostics sweep failed: ${e.message}`); }

  console.log(`[${datetime()}] Free Games Claimer ${APP_VERSION ? 'v' + APP_VERSION + ' ' : ''}— panel + scheduler`);
  // Auth-mode banner (v2.11.12) — makes it obvious at boot which path is
  // active. env plaintext is hashed at boot; config hash overrides.
  const _authSrc = authSource();
  if (_authSrc === 'config')      console.log(`[${datetime()}] Web-UI auth: enabled via config (data/config.json panel.passwordHash).`);
  else if (_authSrc === 'env')    console.log(`[${datetime()}] Web-UI auth: enabled via PANEL_PASSWORD env (config-hash overrides if set later).`);
  else                            console.log(`[${datetime()}] Web-UI auth: disabled — panel and noVNC exposed on LAN.`);

  // Stale Chromium profile-lock sweep. Container restarts get a fresh
  // hostname assigned by Docker; any persistent profile dir written by
  // a previous container will have SingletonCookie referencing the old
  // hostname, which Chromium rejects on the next launch with "profile
  // is in use by another computer". Cleaning the lock files at panel
  // boot — before any script launches — guarantees a clean state. The
  // claim-script launch paths also call cleanProfileLocks defensively
  // for mid-session crashes. (Fix per feldorn#37 — Lifeng77X's
  // AliExpress profile-lock report.)
  try {
    const sweepDirs = [
      cfg.dir.browser,
      cfg.dir.browser + '-aliexpress',
      cfg.dir.browser + '-joybuy',
      cfg.dir.browser + '-mobile',
      cfg.dir.browser + '-lenovo',
    ];
    let totalRemoved = 0;
    for (const d of sweepDirs) {
      const removed = cleanProfileLocks(d);
      if (removed.length) {
        console.log(`[${datetime()}] Cleared stale Chromium locks in ${d}: ${removed.join(', ')}`);
        totalRemoved += removed.length;
      }
    }
    if (!totalRemoved && cfg.debug) console.log(`[${datetime()}] Profile-lock sweep: no stale locks found.`);
  } catch (e) { console.warn(`[${datetime()}] Profile-lock sweep failed: ${e.message}`); }

  console.log(`[${datetime()}] Control panel: http://localhost:${PANEL_PORT}${BASE_PATH}`);
  if (cfg.public_url) console.log(`[${datetime()}] Public URL:    ${PUBLIC_URL}`);
  console.log(`[${datetime()}] noVNC viewer:  ${NOVNC_URL || `http://localhost:${NOVNC_PORT}${BASE_PATH ? ` (proxied at ${BASE_PATH}/novnc/)` : ''}`}`);
  // v2.11.12: legacy plaintext-env line replaced by the earlier Web-UI
  // auth-mode banner right after the version line — keeps a single
  // source of truth for auth state. This line intentionally removed.
  const startTime = cfg.daily_start_time;
  const legacyMode = !startTime && !LOOP_SECONDS && MS_SCHEDULE_HOURS > 0;
  if (legacyMode) {
    console.log(`[${datetime()}] Scheduler (legacy combined): enabled (full chain anchored 30m before MS window start ${MS_SCHEDULE_START}:00)`);
  } else {
    if (startTime) {
      console.log(`[${datetime()}] Scheduler (main): enabled (anchored at ${startTime}, interval ${LOOP_SECONDS > 0 ? LOOP_SECONDS : 86400}s)`);
    } else if (LOOP_SECONDS > 0) {
      console.log(`[${datetime()}] Scheduler (main): enabled (every ${LOOP_SECONDS}s from completion)`);
    } else {
      console.log(`[${datetime()}] Scheduler (main): disabled (set START_TIME or LOOP to enable)`);
    }
    if (msInlineWithOwnSchedule()) {
      console.log(`[${datetime()}] Scheduler (MS): inline with the main chain (MS_RUN_WITH_MAIN_CHAIN), window not used`);
    } else if (MS_SCHEDULE_HOURS > 0) {
      console.log(`[${datetime()}] Scheduler (MS): enabled (random within ${MS_SCHEDULE_START}:00 → ${(MS_SCHEDULE_START + MS_SCHEDULE_HOURS) % 24}:00)`);
    } else {
      console.log(`[${datetime()}] Scheduler (MS): disabled (set MS_SCHEDULE_HOURS to enable)`);
    }
  }
  if (cfg.notify && !cfg.public_url) {
    console.log(`[${datetime()}] ⚠  NOTIFY is set but PUBLIC_URL is not — notification tap-targets will point to http://localhost:${PANEL_PORT}${BASE_PATH} which won't work from a mobile device. Set PUBLIC_URL to the externally-reachable panel URL.`);
  }
  // Headless one-shot / run-on-startup banner — printed before the
  // auto-check so anyone tailing logs sees the mode immediately, with
  // inline disable instructions (the UI is unreachable in mode 2 once
  // the run completes, so the log is the user's escape hatch).
  if (cfg.run_on_startup === 1 || cfg.run_on_startup === 2) {
    const exits = cfg.run_on_startup === 2;
    console.log(`[${datetime()}] ─── ${exits ? 'Headless one-shot mode (RUN_ON_STARTUP=2)' : 'Run-on-startup enabled (RUN_ON_STARTUP=1)'} ───`);
    console.log(`[${datetime()}]   ${exits ? 'The container will exit after the startup claim run completes.' : 'A claim run will fire once after the startup auto-check.'}`);
    console.log(`[${datetime()}]   To disable: set RUN_ON_STARTUP=0 in environment AND remove any`);
    console.log(`[${datetime()}]   scheduler.runOnStartup override from data/config.json (either source`);
    console.log(`[${datetime()}]   can independently force this mode — data/config.json wins when set).`);
    if (exits && !cfg.notify) {
      console.log(`[${datetime()}]   ⚠  NOTIFY is empty — no notifications will be sent before exit. You won't see what happened.`);
    }
    console.log(`[${datetime()}] ──────────────────────────────────────────────────`);
  }

  console.log(`[${datetime()}] Open the control panel URL in your browser.`);
  // Update-check loop (issue #39). Polls GitHub releases every 6h; sets
  // updateCheckCache so /api/state can surface a header pill when a
  // newer image is published. Disabled by env UPDATE_CHECK=0.
  if (UPDATE_CHECK_DISABLED) {
    console.log(`[${datetime()}] Update check: disabled (UPDATE_CHECK=0).`);
  } else {
    startUpdateCheckLoop();
  }

  console.log(`[${datetime()}] Auto-checking all sessions...`);
  const active = activeServices();
  // Walk active sites in alphabetical name order — matches the Sessions
  // grid card sort, so the boot-time progress indicator and the rendered
  // tile order line up. Falls back to id when name is missing.
  const siteIds = Object.keys(SITES)
    .filter(id => active.has(id))
    .sort((a, b) => (SITES[a].name || a).localeCompare(SITES[b].name || b, undefined, { sensitivity: 'base' }));
  startupAutoCheck = { current: 0, total: siteIds.length, siteName: '' };
  for (const siteId of siteIds) {
    startupAutoCheck.siteName = SITES[siteId].name;
    await checkSiteStatus(siteId);
    startupAutoCheck.current++;
  }
  startupAutoCheck = null;
  console.log(`[${datetime()}] Auto-check complete (${siteIds.length} active, ${Object.keys(SITES).length - siteIds.length} skipped).`);

  // Kick off the two scheduler loops after session auto-check so first runs
  // see fresh status. Loops always start — disabled paths park inside
  // sleepUntilWakeup and re-arm on config change via watchConfigForScheduler.
  mainSchedulerLoop().catch(err => {
    console.error(`[${datetime()}] Scheduler (main) crashed:`, err);
  });
  msSchedulerLoop().catch(err => {
    console.error(`[${datetime()}] Scheduler (MS) crashed:`, err);
  });
  lenovoSchedulerLoop().catch(err => {
    console.error(`[${datetime()}] Scheduler (Lenovo) crashed:`, err);
  });
  digestSchedulerLoop().catch(err => {
    console.error(`[${datetime()}] Scheduler (digest) crashed:`, err);
  });
  // GitHub reply-alert poller — daily cadence, silent no-op when
  // `github.username` unset (opt-in via the Share-to-GitHub modal).
  // Fire once at startup so users who just set their username see
  // fresh state without waiting up to 24h.
  githubWatchLoop().catch(err => {
    console.error(`[${datetime()}] Scheduler (github-watch) crashed:`, err);
  });
  watchConfigForScheduler();
  watchLenovoStateForScheduler();

  // Run-on-startup trigger. Fires after the auto-check.
  //
  // Mode 1 (panel keeps running): runs the manual chain (CLAIM_CMD_MANUAL
  // — claimers + watchers, microsoft.js excluded). The MS scheduler stays
  // active and will fire microsoft.js at its proper window or via the
  // main-chain LOOP, so including MS in the startup run would just
  // cause a same-day double-run.
  //
  // Mode 2 (one-shot — container exits after run): runs the full chain
  // (CLAIM_CMD, source 'scheduler-startup' triggers manual=false) with
  // MS_SKIP_WINDOW=1 so microsoft.js doesn't sleep until its window —
  // this is MS's only chance to run before the container terminates.
  //
  // Both modes pass NOWAIT=1 so stale sessions fail fast (the boot path
  // can't handle interactive login prompts).
  //
  // When mode is 2, wait for the run to settle, log the exit banner with
  // disable hints (so anyone tailing logs sees the why), then exit.
  if (cfg.run_on_startup === 1 || cfg.run_on_startup === 2) {
    const opts = cfg.run_on_startup === 2
      ? { source: 'scheduler-startup', extraEnv: { MS_SKIP_WINDOW: '1' } }
      : { source: 'startup', extraEnv: { NOWAIT: '1' } };
    const r = runAllScripts(opts);
    if (!r || !r.success) {
      console.log(`[${datetime()}] Run-on-startup: skipped — ${r ? r.error : 'no run handle'}`);
      if (cfg.run_on_startup === 2) {
        console.log(`[${datetime()}] Headless one-shot: nothing to run, exiting.`);
        setTimeout(() => process.exit(0), 500);
      }
    } else if (cfg.run_on_startup === 2) {
      try { await runDone; } catch { /* errors already logged by runner */ }
      console.log(`[${datetime()}] ─── Headless one-shot complete — exiting ───`);
      console.log(`[${datetime()}]   To disable for the next start: set RUN_ON_STARTUP=0 in env`);
      console.log(`[${datetime()}]   AND remove any scheduler.runOnStartup override from`);
      console.log(`[${datetime()}]   data/config.json (data/config.json wins when set).`);
      console.log(`[${datetime()}] ──────────────────────────────────────────────`);
      // Small delay lets any in-flight notify() child processes flush
      // before we tear down the panel.
      setTimeout(() => process.exit(0), 1500);
    }
  }
});
