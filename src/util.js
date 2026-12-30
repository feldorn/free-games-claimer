import path from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, unlinkSync, lstatSync, renameSync, statSync } from 'node:fs';
// Defined in paths.js and re-exported here, which is where the rest of the tree
// imports them from.
import { dataDir, rootDir } from './paths.js';
export { dataDir, rootDir };

// modified path.resolve to return null if first argument is '0', used to disable screenshots
export const resolve = (...a) => a.length && a[0] == '0' ? null : path.resolve(...a);

// v2.11.0: notifications journal tags each entry with the source
// service. Derive it from process.argv[1] basename (indiegala.js →
// 'indiegala'; panel.js → 'panel'; short-lived tools that don't set
// argv[1] fall through to 'unknown'). Frozen at load time — every
// notify() call inside this process sees the same tag without having
// to pass it in.
const MODULE_SERVICE_TAG = (() => {
  try {
    const scriptPath = String(process.argv[1] || '').trim();
    if (!scriptPath) return 'unknown';
    return path.basename(scriptPath, '.js') || 'unknown';
  } catch { return 'unknown'; }
})();

// Top-level journal writer. Both the exec-callback path and the digest-
// buffer path go through this so every notify() call — success, error,
// or buffered — surfaces in the panel Notifications tab. Best-effort:
// never throws, never blocks the notification.
function writeJournalEntry(entry) {
  try {
    const journalFile = dataDir('notifications-log.json');
    let data;
    try {
      const raw = existsSync(journalFile) ? readFileSync(journalFile, 'utf8') : '';
      data = raw ? JSON.parse(raw) : { entries: [] };
      if (!data || !Array.isArray(data.entries)) data = { entries: [] };
    } catch { data = { entries: [] }; }
    data.entries.push(entry);
    // Cap at 500 entries; drop oldest first.
    if (data.entries.length > 500) data.entries = data.entries.slice(-500);
    writeFileSync(journalFile, JSON.stringify(data, null, 2));
  } catch { /* journal is best-effort — never break notify */ }
}

// json database
import { JSONFilePreset } from 'lowdb/node';
// v2.12.1 (coolius #156, 2026-09-25): defensive wrapper around
// JSONFilePreset. A corrupt JSON file (typical shape: filesystem crash
// or power loss left the file zeroed out with null bytes) throws
// SyntaxError at boot from lowdb's parse, killing the whole claim
// script. Concrete case: coolius on v2.12.0 saw:
//   SyntaxError: Unexpected token '\0', ""... is not valid JSON
//       at JSONFile.parse
//       at JSONFilePreset
//       at file:///fgc/src/platforms/gog.js:52
// Both gog.json and steam.json corrupted, script died at DB-load. Now:
// try the normal load; on parse-family failure, rotate the bad file to
// <name>.corrupt.<timestamp> (preserving forensic evidence + never
// silently deleting user data), log at warn, then re-try with the
// default. Empty files (size:0) also rotate — an empty JSON file is
// technically invalid and hits the same throw. Non-parse errors (EACCES,
// EIO) still throw — those are ops issues, not corruption we can fix
// by starting fresh. Idempotent: a second corruption on the rotated
// file would fail loudly.
export const jsonDb = async (file, defaultData) => {
  const fullPath = dataDir(file);
  try {
    return await JSONFilePreset(fullPath, defaultData);
  } catch (e) {
    const msg = String(e?.message || e);
    const isParseFail = /SyntaxError|JSON|Unexpected (token|end)|parse/i.test(msg);
    if (!isParseFail) throw e;
    let size = null;
    try { size = statSync(fullPath).size; } catch { /* file may not exist — re-throw original */ }
    if (size === null) throw e;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = fullPath + '.corrupt.' + stamp;
    try {
      renameSync(fullPath, backup);
      // Console-only log (log helper isn't loaded here — circular import).
      console.warn(`[jsonDb] ${file} was corrupt (${size} bytes, ${msg.split('\n')[0]}); moved to ${backup} and starting with defaults.`);
    } catch (renameErr) {
      // Rename failed (rare — read-only mount, permissions). Try delete
      // as a last resort so the run can continue with defaults; if
      // delete also fails, re-throw the original parse error so the
      // user sees the real problem.
      try { unlinkSync(fullPath); console.warn(`[jsonDb] ${file} corrupt + rename failed, deleted instead. Original error: ${msg.split('\n')[0]}`); }
      catch { throw e; }
    }
    return JSONFilePreset(fullPath, defaultData);
  }
};

// Sleep that can be interrupted by SIGTERM/SIGINT. The previous plain
// setTimeout-Promise made the script unresponsive to the panel's Stop
// button during long pauses (MS_SEARCH_DELAY_MAX_SEC=1200 means a search
// pause can be up to 20 min — Stop would just wait for the timer to fire
// rather than canceling the sleep). On signal, every pending delay
// resolves immediately so any awaiting code can either exit cleanly or
// move forward to its next interruption point (Playwright nav/click
// errors propagate out fast). Idempotent: signal handlers register once
// per process via _delayInterruptInstalled. Both SIGTERM and SIGINT are
// caught so docker stop, the panel's Stop endpoint, and Ctrl-C all work.
const _pendingDelays = new Set();
let _delayInterruptInstalled = false;
// Set true once SIGTERM/SIGINT has been received. log.exception checks
// this to suppress diagnostic-banner-worthy formatting for benign
// browser-closed errors that are an expected side-effect of Stop
// (Playwright nav/click throwing "Target page, context or browser has
// been closed" while the script is tearing down). Without this, every
// Stop generated a false-positive diagnostic submission.
export let shutdownRequested = false;
function _installDelayInterrupt() {
  if (_delayInterruptInstalled) return;
  _delayInterruptInstalled = true;
  const interrupt = () => {
    shutdownRequested = true;
    for (const abort of _pendingDelays) abort();
    _pendingDelays.clear();
  };
  process.on('SIGTERM', interrupt);
  process.on('SIGINT', interrupt);
}
export const delay = ms => new Promise(resolve => {
  _installDelayInterrupt();
  let abort;
  const timer = setTimeout(() => { _pendingDelays.delete(abort); resolve(); }, ms);
  abort = () => { clearTimeout(timer); resolve(); };
  _pendingDelays.add(abort);
});
// date and time as UTC (no timezone offset) in nicely readable and sortable format, e.g., 2022-10-06 12:05:27.313
export const datetimeUTC = (d = new Date()) => d.toISOString().replace('T', ' ').replace('Z', '');
// same as datetimeUTC() but for local timezone, e.g., UTC + 2h for the above in DE
export const datetime = (d = new Date()) => datetimeUTC(new Date(d.getTime() - d.getTimezoneOffset() * 60000));
export const filenamify = s => s.replaceAll(':', '.').replace(/[^a-z0-9 _\-.]/gi, '_'); // alternative: https://www.npmjs.com/package/filenamify - On Unix-like systems, / is reserved. On Windows, <>:"/\|?* along with trailing periods are reserved.

// Per-site context locale. Claim locators need English DOM text (#68 German
// Steam, #72 Polish AliExpress), but a blanket en-US fingerprint on a non-US
// IP is a proxy/bot signal. So: sites that force English via URL (Steam
// ?l=english, GOG /en, Epic /en-US, Fanatical /en) or scrape locale-blind
// (Humble/Lenovo) follow the LANG locale; the rest pin en-US to keep locators.
const EN_PINNED_SITES = new Set(['prime-gaming', 'microsoft', 'microsoft-mobile', 'fab', 'aliexpress']);
export const siteLocale = siteId => EN_PINNED_SITES.has(siteId) ? 'en-US' : cfg.browser_locale || 'en-US';

// Chromium launch flags matching the context `locale` (pass siteLocale(id)):
// set --lang/--accept-lang and disable auto-translate so DOM text stays in the
// served language. The accept-lang chain keeps an English fallback (en;q=0.8).
// Default en-US reproduces the exact legacy flags.
export const localeArgs = (locale = cfg.browser_locale) => {
  const loc = locale || 'en-US';
  const base = loc.split('-')[0];
  const accept = [loc];
  if (base !== loc) accept.push(`${base};q=0.9`);
  if (base !== 'en') accept.push('en;q=0.8');
  return [
    `--lang=${loc}`,
    `--accept-lang=${accept.join(',')}`,
    '--disable-translate',
    '--disable-features=Translate,TranslateUI',
  ];
};

// Load a previously-saved fingerprint from <profileDir>/.fgc-fingerprint.json
// or call the supplied generator function once and persist its output.
// Used to keep the same browser fingerprint across runs so sites don't see
// device-instability signals between launches (a fresh fingerprint each
// run is itself a flag in some sites' bot scoring). Returns the same
// shape as fingerprint-generator's getFingerprint() — { fingerprint,
// headers } — plus a `_persisted` boolean indicating whether the value
// came from cache or was freshly generated this invocation. Generation
// failures are non-fatal: the caller still gets a usable fingerprint,
// just one that didn't get saved (logged warning in that case).
export const getOrCreateFingerprint = (profileDir, generate) => {
  const fpFile = path.join(profileDir, '.fgc-fingerprint.json');
  if (existsSync(fpFile)) {
    try {
      const cached = JSON.parse(readFileSync(fpFile, 'utf8'));
      if (cached?.fingerprint?.navigator?.userAgent && cached?.headers) {
        return { fingerprint: cached.fingerprint, headers: cached.headers, _persisted: true };
      }
    } catch { /* corrupt or partial — fall through to regenerate */ }
  }
  const fresh = generate();
  try {
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(fpFile, JSON.stringify({ fingerprint: fresh.fingerprint, headers: fresh.headers }, null, 2));
  } catch (e) {
    console.warn(`[fingerprint] could not persist to ${fpFile}: ${e.message.split('\n')[0]}`);
  }
  return { fingerprint: fresh.fingerprint, headers: fresh.headers, _persisted: false };
};

// Clean stale Chromium profile-lock files from a persistent user-data
// dir before launchPersistentContext. Chromium writes SingletonLock,
// SingletonCookie, and SingletonSocket files when it starts; on a clean
// shutdown it removes them. But ungraceful exits (OOM, force-kill, host
// reboot) leave them behind, and the next launch fails with:
//   The profile appears to be in use by another Chromium process (PID)
//   on another computer (HOSTNAME). Chromium has locked the profile
//   so that it doesn't get corrupted.
//
// The "another computer" part is the kicker in Docker — every container
// recreation gets a new auto-assigned hostname, so the stored hostname
// in SingletonCookie is from the previous container and trips the
// foreign-host check. Once present, the lock never clears on its own.
//
// We can safely remove these files because the app's runtime mutex
// (browserBusy in src/panel/panel.js) prevents two Chromium processes
// from racing on the same profile dir. Called from launchPersistentContext
// sites before launch, and from the panel's startup as a clean-room
// sweep across all known profile dirs. (Fix per feldorn#37, 2026-05-15
// — Lifeng77X's AliExpress profile-lock report.)
export const cleanProfileLocks = (profileDir) => {
  if (!profileDir || !existsSync(profileDir)) return [];
  const lockNames = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
  const removed = [];
  for (const name of lockNames) {
    const p = path.join(profileDir, name);
    try {
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      unlinkSync(p);
      removed.push(name);
    } catch { /* best effort — if it's gone or unremovable, next launch will surface a clearer error */ }
  }
  return removed;
};

// Race context.close() with a timeout. Some sites (e.g. Epic Store) keep service workers and
// long-poll websockets alive, which withholds the renderer's close-ack and hangs context.close()
// indefinitely. Page-level finalization (video, HAR) has already flushed by the time we get here,
// so on timeout we warn and let the process exit.
export const closeContextSafely = async (context, timeoutMs = 15000) => {
  const closed = await Promise.race([
    context.close().then(() => true, () => true),
    new Promise(r => setTimeout(() => r(false), timeoutMs)),
  ]);
  if (!closed) console.warn(`context.close() timed out after ${timeoutMs}ms — forcing exit (likely a stuck service worker)`);
  return closed;
};

export const handleSIGINT = (context = null) => process.on('SIGINT', async () => { // e.g. when killed by Ctrl-C
  console.error('\nInterrupted by SIGINT. Exit!'); // Exception shows where the script was:\n'); // killed before catch in docker...
  process.exitCode = 130; // 128+SIGINT to indicate to parent that process was killed
  if (context) await closeContextSafely(context); // in order to save recordings also on SIGINT, we need to disable Playwright's handleSIGINT and close the context ourselves
  process.exit(process.exitCode);
});

// used prompts before, but couldn't cancel prompt
// alternative inquirer is big (node_modules 29MB, enquirer 9.7MB, prompts 9.8MB, none 9.4MB) and slower
// open issue: prevents handleSIGINT() to work if prompt is cancelled with Ctrl-C instead of Escape: https://github.com/enquirer/enquirer/issues/372
import Enquirer from 'enquirer'; const enquirer = new Enquirer();
const timeoutPlugin = timeout => enquirer => { // cancel prompt after timeout ms
  enquirer.on('prompt', prompt => {
    const t = setTimeout(() => {
      prompt.hint = () => 'timeout';
      prompt.cancel();
    }, timeout);
    prompt.on('submit', _ => clearTimeout(t));
    prompt.on('cancel', _ => clearTimeout(t));
  });
};
enquirer.use(timeoutPlugin(cfg.login_timeout)); // TODO may not want to have this timeout for all prompts; better extend Prompt and add a timeout prompt option
// single prompt that just returns the non-empty value instead of an object
// @ts-ignore
export const prompt = o => enquirer.prompt({ name: 'name', type: 'input', message: 'Enter value', ...o }).then(r => r.name).catch(_ => {});
export const confirm = o => prompt({ type: 'confirm', message: 'Continue?', ...o });

// notifications via apprise CLI
import { execFile } from 'child_process';
import { promises as fsp } from 'node:fs';
import chalk from 'chalk';
import { cfg } from './config.js';

// Walk cfg.dir.screenshots recursively for the newest PNG with mtime ≥ this
// process's start time. Used by notify() when callers pass
// { attachLatestScreenshot: true } so error notifications carry the visual
// state of the failure without each call site needing to track a path.
const findLatestScreenshot = async () => {
  const root = cfg.dir?.screenshots;
  if (!root || root === '0') return null;
  const cutoff = Date.now() - process.uptime() * 1000;
  const walk = async dir => {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch { return []; }
    const found = await Promise.all(entries.map(async e => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return walk(full);
      if (!e.isFile() || !e.name.toLowerCase().endsWith('.png')) return [];
      const s = await fsp.stat(full).catch(() => null);
      return s && s.mtimeMs >= cutoff ? [{ path: full, mtime: s.mtimeMs }] : [];
    }));
    return found.flat();
  };
  const files = await walk(root);
  if (!files.length) return null;
  files.sort((a, b) => b.mtime - a.mtime);
  return files[0].path;
};

// Digest buffer helpers. Buffered summary notifications land here
// during runs; the panel's dedicated digest scheduler (interactive-
// login.js) drains this file at notify_digest_hour local time, builds
// one aggregated notification body, and dispatches it via the normal
// apprise path. Persistent (JSON on disk) rather than in-memory so a
// mid-day container restart doesn't lose accumulated entries.
const DIGEST_BUFFER_FILE = () => dataDir('notification-digest.json');
async function _appendDigest(entry) {
  try {
    let db;
    try { db = JSON.parse(readFileSync(DIGEST_BUFFER_FILE(), 'utf8')); }
    catch { db = { buffer: [], lastFlushedAt: null }; }
    if (!Array.isArray(db.buffer)) db.buffer = [];
    db.buffer.push(entry);
    // Cap the buffer at 500 entries to guard against pathological
    // notification storms (e.g. every-minute LOOP producing thousands
    // of summaries between flushes). Drop the oldest first so the most
    // recent context wins in the eventual digest.
    if (db.buffer.length > 500) db.buffer = db.buffer.slice(-500);
    mkdirSync(path.dirname(DIGEST_BUFFER_FILE()), { recursive: true });
    writeFileSync(DIGEST_BUFFER_FILE(), JSON.stringify(db, null, 2));
  } catch (e) {
    // Buffer write failure is non-fatal — degrade to just logging the
    // notification to stdout. Users on notify_level=digest lose that
    // one entry from tomorrow's summary but the run itself continues.
    console.warn(`[digest] failed to append to buffer: ${e.message}`);
  }
  return Promise.resolve();
}
// Read-only accessor for src/panel/panel.js's digest scheduler.
// Returns { buffer, lastFlushedAt } or an empty shape if the file
// doesn't exist yet.
export function readDigestBuffer() {
  try { return JSON.parse(readFileSync(DIGEST_BUFFER_FILE(), 'utf8')); }
  catch { return { buffer: [], lastFlushedAt: null }; }
}
// Clear-and-timestamp after a successful flush. Called by the digest
// scheduler after the aggregated notification has been dispatched.
export function markDigestFlushed() {
  try {
    const now = new Date().toISOString();
    mkdirSync(path.dirname(DIGEST_BUFFER_FILE()), { recursive: true });
    writeFileSync(DIGEST_BUFFER_FILE(), JSON.stringify({ buffer: [], lastFlushedAt: now }, null, 2));
    return now;
  } catch (e) {
    console.warn(`[digest] failed to reset buffer after flush: ${e.message}`);
    return null;
  }
}

// Apprise circuit-breaker state (lequan2909's #113, 2026-07-10). During
// a container-wide DNS/network outage, every per-service failure tries
// to send its own apprise notification — which itself fails, adding
// N+1 useless "apprise diag: exit 1" errors to the log for a single
// outage. Track consecutive network-family failures per process; after
// two in a row, silence further attempts for the rest of this process
// lifetime. Any successful send resets the counter (recovery), but
// once the silence trip has fired we stay silent — next process start
// gets a fresh attempt. Cross-process state is intentionally not
// persisted: too much bookkeeping for a rare transient class.
let _appriseNetFailStreak = 0;
let _appriseSilencedForRun = false;
const APPRISE_NET_FAIL_THRESHOLD = 2;

// Match error strings that indicate container-wide network/DNS failure
// (Chromium goto errors already surface these; apprise wraps glibc
// getaddrinfo errors through the Python HTTP stack). Deliberately
// NARROW: we're catching container-can't-reach-internet, not per-
// target rate limits (429) or credential problems (401) — those
// should still surface each time so the user notices.
const isAppriseNetworkTransient = (msg) => {
  const s = String(msg || '');
  return /Temporary failure in name resolution|Name or service not known/i.test(s)
      || /getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH/i.test(s);
};

export const notify = (html, opts = {}) => {
  if (!cfg.notify) {
    if (cfg.debug) console.debug('notify: NOTIFY is not set!');
    return Promise.resolve();
  }
  if (_appriseSilencedForRun) {
    if (cfg.debug) console.debug('notify: suppressed — apprise circuit-breaker tripped this run');
    return Promise.resolve();
  }
  // Notification verbosity gate (#31). opts.kind tags the call site as
  // either a per-run summary ('summary') or an action-required event
  // ('action', the default for untagged calls). Level 'off' silences all
  // notifications; 'actions' silences only the summaries; 'all' (default)
  // fires everything as before. Defaulting untagged calls to 'action'
  // keeps legacy behavior under any non-off level.
  const kind = opts.kind === 'summary' ? 'summary' : 'action';
  const level = cfg.notify_level || 'all';
  if (level === 'off') return Promise.resolve();
  if (level === 'actions' && kind === 'summary') return Promise.resolve();
  // Digest tier: buffer per-run summaries into a persistent file that
  // the panel's dedicated digest scheduler (src/panel/panel.js)
  // drains at notify_digest_hour local time each day. Action-kind
  // notifications (captchas, stale sessions, apprise errors, watcher
  // new-items) still fire real-time — the whole point of the digest
  // is to reduce SUMMARY noise, not to delay user-actionable events.
  // Buffer is a JSON file rather than in-memory so restarts don't
  // lose accumulated entries.
  if (level === 'digest' && kind === 'summary') {
    writeJournalEntry({
      at: datetime(),
      service: MODULE_SERVICE_TAG,
      title: opts.title || cfg.notify_title || null,
      body: String(html || '').slice(0, 2000),
      kind,
      status: 'buffered',
      errorSnippet: null,
      targets: 0,
      attached: opts.screenshot || null,
    });
    return _appendDigest({
      at: datetime(),
      title: opts.title || cfg.notify_title || null,
      body: html,
      attachPath: opts.screenshot || null,
    });
  }
  // Resolve attachment path (if any) before invoking apprise. Explicit
  // opts.screenshot always wins; attachLatestScreenshot is the autopilot
  // path and is gated by cfg.notify_attach_screenshots so users can opt
  // out of attachments globally (privacy / bandwidth / target limits).
  const wantLatest = opts.attachLatestScreenshot && cfg.notify_attach_screenshots !== false;
  const attachPromise = opts.screenshot
    ? Promise.resolve(opts.screenshot)
    : wantLatest
      ? findLatestScreenshot().catch(() => null)
      : Promise.resolve(null);
  return attachPromise.then(attachPath => new Promise((resolve, reject) => {
    // const cmd = `apprise '${cfg.notify}' ${title} -i html -b '${html}'`; // this had problems if e.g. ' was used in arg; could have `npm i shell-escape`, but instead using safer execFile which takes args as array instead of exec which spawned a shell to execute the command
    //
    // Split NOTIFY on whitespace (covers spaces, tabs, newlines) so each
    // configured URL becomes its own positional argv. Without this,
    // multi-line NOTIFY values from compose
    //   NOTIFY: |
    //     discord://…
    //     tgram://…
    // collapse into a single argv with embedded newlines. Older apprise
    // tolerated this; apprise ≥ 1.10 parses the concatenated string as
    // one URL and rejects the second protocol (Telegram URLs are
    // colon-heavy so they fail visibly first). Fix per feldorn#35
    // (KairuByte, 2026-05-14). Apprise URLs don't contain whitespace,
    // so the split is safe.
    // Split on newlines and commas only — NOT bare whitespace. Whitespace
    // appears inside legitimate URLs (passwords with spaces in
    // mailto://user:pass with spaces@host, for example — caught
    // 2026-05-17 in feldorn#44). Newlines and commas are the conventional
    // separators in apprise config (YAML `|` blocks produce newlines,
    // comma-separated lists are an apprise CLI idiom), and neither is a
    // valid URL character, so splitting on them is unambiguous. Trim
    // each piece so YAML-block indentation doesn't survive into argv.
    let notifyUrls = String(cfg.notify || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    // Per-call priority. Apprise expresses priority as a per-notifier
    // URL query parameter (`?priority=high`), NOT a CLI flag — apprise
    // v1.10.0 has no `--priority` option at all (caught 2026-05-16 in
    // feldorn#42 when JxPv2's ntfys captcha alert printed
    // "Error: No such option: --priority"). Apprise translates the
    // generic-named level to whatever the configured notifier expects
    // (Pushover honors high/emergency literally, ntfy maps to 1-5,
    // Telegram silent flag, Discord ignores). Existing-deploy behavior
    // is preserved when opts.priority is unset or 'normal' — no query
    // param appended, no URL mutation.
    if (opts.priority && opts.priority !== 'normal') {
      const p = encodeURIComponent(String(opts.priority));
      notifyUrls = notifyUrls.map(u => u + (u.includes('?') ? '&' : '?') + 'priority=' + p);
    }
    const args = [...notifyUrls, '-i', 'html', '-b', html];
    if (cfg.notify_title) args.push('-t', cfg.notify_title);
    if (attachPath) args.push('-a', attachPath);
    if (cfg.debug) console.debug(`apprise ${args.map(a => `'${a}'`).join(' ')}`); // this also doesn't escape, but it's just for info
    // Journal helper for the exec-callback paths (v2.11.0). Closes over
    // this call's kind/attachPath/notifyUrls so the entry has the right
    // metadata. Delegates the write to writeJournalEntry at module top
    // so both this path and the digest path share the same journal shape.
    const journalAppend = (status, errorSnippet) => writeJournalEntry({
      at: datetime(),
      service: MODULE_SERVICE_TAG,
      title: cfg.notify_title || null,
      body: String(html || '').slice(0, 2000),
      kind,
      status,           // 'ok' | 'error'
      errorSnippet: errorSnippet ? String(errorSnippet).slice(0, 300) : null,
      targets: notifyUrls.length,
      attached: attachPath || null,
    });
    execFile('apprise', args, (error, stdout, stderr) => {
      if (error) {
        // Surface apprise's actual exit status + stdout + stderr
        // alongside the exec-failure message so diagnostics
        // submissions tell us WHY the notification failed (target
        // rejected payload, token invalid, rate-limited, etc.)
        // instead of just "Command failed: apprise pover://<redacted>
        // -b …". Rick45's #81 was a Pushover-side failure on a Steam
        // claim with HTML body; v2.8.39 added stderr capture but
        // jzagata's #82 (Pushover failure on Epic, v2.8.40) showed
        // apprise sometimes exits non-zero with empty stderr — the
        // error info goes to stdout (Python's print() default) or
        // is implicit in the exit code only. v2.8.41 captures all
        // three so the next failure surfaces the actual rejection
        // reason regardless of how apprise routes it.
        const stderrTrim = String(stderr || '').trim();
        const stdoutTrim = String(stdout || '').trim();
        const exitCode = error.code != null ? `exit ${error.code}` : '';
        const combinedDiag = [exitCode, stderrTrim, stdoutTrim]
          .filter(Boolean).join(' | ').slice(0, 500);
        if (combinedDiag) {
          console.error(`apprise diag: ${combinedDiag}`);
          error.message = error.message + '\napprise diag: ' + combinedDiag;
        }
        console.log(`error: ${error.message}`);
        journalAppend('error', combinedDiag || error.message);
        if (error.message.includes('command not found')) {
          console.info('Run `pip install apprise`. See https://github.com/vogler/free-games-claimer#notifications');
        }
        // Circuit-breaker: only network-transport failures count toward
        // the trip. Per-target 401/403/429/etc. do NOT increment — those
        // are actionable per-run and should keep surfacing normally.
        if (isAppriseNetworkTransient(combinedDiag) || isAppriseNetworkTransient(error.message)) {
          _appriseNetFailStreak++;
          if (_appriseNetFailStreak >= APPRISE_NET_FAIL_THRESHOLD && !_appriseSilencedForRun) {
            _appriseSilencedForRun = true;
            console.warn(`apprise: silencing further notifications this run — ${_appriseNetFailStreak} consecutive network-transport failures suggest container-wide outage. Will resume on next process start.`);
          }
        }
        return reject(error);
      }
      if (stderr) console.error(`stderr: ${stderr}`);
      if (stdout) console.log(`stdout: ${stdout}`);
      // Success — reset any pre-threshold streak so an isolated network
      // failure earlier in the run doesn't accumulate toward the trip
      // when the network was otherwise fine.
      _appriseNetFailStreak = 0;
      journalAppend('ok', null);
      resolve();
    });
  }));
};

// Chromium's network-layer failure family (DNS, link down, connection
// reset). These say the host's network went away, not that a site's DOM or
// flow changed — nothing in a runner can fix them. Shared by the per-site
// recoverable-nav guards (epic-games.js, microsoft.js) and the panel's
// diagnostic recorder, which keeps them transient so they never nag (#158).
export const NETWORK_ERROR_RE = /ERR_ADDRESS_UNREACHABLE|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_TIMED_OUT/i;
export const isNetworkErrorMessage = msg => NETWORK_ERROR_RE.test(String(msg || ''));
// A failed apprise delivery (the CLI exited non-zero). Almost always the
// user's own notification setup (target URL, token, self-hosted apprise-api
// down), not a claimer bug, so the panel lists it without the
// report-to-GitHub banner (#194-#196). The failure itself is still
// recorded in the notifications journal (Alerts tab).
export const isNotifyDeliveryErrorMessage = msg => /^Command failed: apprise\b/.test(String(msg || ''));
// AliExpress run stopped because nobody is logged in (#212, #225). Fixed by
// logging in, and the expired-session alert already asks for that.
export const isLoginNeededErrorMessage = msg => /^AliExpress shows the logged-out coin page\b/.test(String(msg || ''));
// Errors the user fixes on their side: listed, but never raise the
// report-to-GitHub banner.
export const isUserSetupErrorMessage = msg => isNotifyDeliveryErrorMessage(msg) || isLoginNeededErrorMessage(msg);

export const escapeHtml = unsafe => unsafe.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll('\'', '&#039;');

// Captcha pause helper. Per-service state machine in process memory drives
// whether the helper actively engages the user (notify + wait + poll) or
// short-circuits with a deferred-form push notification so the user can
// process the captcha manually later.
//
// State per service:
//   fresh    (initial)             — engage
//   engaged  (last solve succeeded) — engage again; user is responsive
//   abandoned (last engagement timed out) — short-circuit; user is away
//
// UX rationale: present user solves the first captcha, automation almost
// always sails through the rest of the run. Absent user gets a deep-link
// notification per missed captcha so nothing falls silent — they can come
// back later and process manually. Each new run resets the Map (each run
// is a fresh node child process) so an absent user gets a fresh shot at
// engagement next cycle.
//
// Markers (panel-only signal):
//   [CAPTCHA-START] service=<id> label=<text>     — emitted only on engage
//   [CAPTCHA-END]   service=<id> reason=...       — solved | timeout
// Abandoned-path encounters emit no markers (no banner flicker, no log
// noise) — just the deferred notification and a return false.
//
// Caller-supplied captchaCheck is intentionally site-specific — selectors
// for AliExpress's slider, GOG's hCaptcha iframe, MS's overlays etc. all
// differ. A central registry would just ossify; per-site checks stay close
// to the code that knows the page's DOM.
const _captchaServiceState = new Map(); // service -> 'engaged' | 'abandoned'
const _captchaDeepLink = () => cfg.public_url ? `${cfg.public_url}/?focus=captcha` : null;
const _captchaNotifyBody = (service, label, kind) => {
  const url = _captchaDeepLink();
  const intro = kind === 'urgent'
    ? `${escapeHtml(service)} captcha: ${escapeHtml(label)} — solve now`
    : `${escapeHtml(service)} captcha: ${escapeHtml(label)} — solve later when you can`;
  return url ? `${intro}<br>${url}` : `${intro}. Open the panel to solve.`;
};
// Urgent captchas get high priority by default (CAPTCHA_NOTIFY_PRIORITY).
// Deferred follow-ups stay at normal — the user already missed the window,
// blasting DnD again is annoying. Read via cfg so a Settings save takes
// effect without restart.
const _captchaPriority = (kind) => kind === 'urgent' ? (cfg.captcha_notify_priority || 'high') : 'normal';
export const awaitUserCaptchaSolve = async (page, {
  service,
  label = 'verification',
  captchaCheck,
  timeoutMs = 10 * 60 * 1000,
  pollMs = 1000,
}) => {
  if (!service) throw new Error('awaitUserCaptchaSolve: service is required');
  if (typeof captchaCheck !== 'function') throw new Error('awaitUserCaptchaSolve: captchaCheck function is required');

  // Skip the whole dance if the captcha isn't actually visible.
  if (!(await captchaCheck())) return true;

  const safeLabel = String(label).replace(/\s+/g, ' ').slice(0, 200);
  const state = _captchaServiceState.get(service); // undefined = fresh

  // Abandoned path — user gave up earlier. Single deferred notification so
  // they have a record + link, then return false without blocking.
  if (state === 'abandoned') {
    notify(_captchaNotifyBody(service, safeLabel, 'deferred'), { priority: _captchaPriority('deferred'), kind: 'action' })
      .catch(e => console.error(`captcha notify (deferred) failed: ${e.message}`));
    return false;
  }

  // Engagement path — fresh or previously engaged. Banner + urgent notify + poll.
  console.log(`[CAPTCHA-START] service=${service} label=${safeLabel}`);
  notify(_captchaNotifyBody(service, safeLabel, 'urgent'), { priority: _captchaPriority('urgent'), kind: 'action' })
    .catch(e => console.error(`captcha notify (urgent) failed: ${e.message}`));

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await delay(pollMs);
    let visible;
    try { visible = await captchaCheck(); }
    catch { visible = true; } // err on the side of waiting through transient errors
    if (!visible) {
      _captchaServiceState.set(service, 'engaged');
      console.log(`[CAPTCHA-END] service=${service} reason=solved`);
      return true;
    }
  }

  // Timed out — flip to abandoned, fire a deferred follow-up so this missed
  // captcha doesn't disappear from the user's awareness, return false.
  _captchaServiceState.set(service, 'abandoned');
  console.log(`[CAPTCHA-END] service=${service} reason=timeout`);
  notify(_captchaNotifyBody(service, safeLabel, 'deferred'), { priority: _captchaPriority('deferred'), kind: 'action' })
    .catch(e => console.error(`captcha notify (deferred) failed: ${e.message}`));
  return false;
};

// Normalize a game title for fuzzy cross-store matching: lowercase, collapse
// separators/punctuation/whitespace. Used to reconcile Prime Gaming entries
// against the authenticated GOG library where exact punctuation / edition
// suffixes may differ between stores.
export const normalizeTitle = s => (s || '')
  .toLowerCase()
  .replace(/[:;\-–—_/\\]/g, ' ')
  .replace(/['".,!?()[\]®™©]/g, '')
  .replace(/\s+/g, ' ')
  .trim();

// Strip "<Edition>" / "<Edition> Edition" / "Edition" suffixes that vary
// across stores but don't affect cross-store matching. Kept here so claim
// scripts and the panel agree on the dedup-key shape.
const stripEditionSuffix = s => s
  .replace(/\s+(standard|deluxe|premium|complete|definitive|ultimate|gold|special|anniversary|enhanced|collectors|collector|directors cut|game of the year|goty)(\s+edition)?$/, '')
  .replace(/\s+edition$/, '')
  .trim();
export const matchKey = s => stripEditionSuffix(normalizeTitle(s || ''));
// Strip GamerPower's "(Storefront) Giveaway" tail so a title like
// "Tower of Time (Steam) Key Giveaway" keys against "tower of time" —
// same shape the per-store DBs see and that the panel uses for dedup.
// Strip the "(Storefront) Giveaway" tail from a GamerPower listing title
// so downstream title-index / search lookups get the bare game name.
// The optional inner group `(?:\w+\s+)*` handles the multi-word tail
// variants GamerPower uses: "(Steam) Giveaway", "(Steam) Key Giveaway",
// "(Steam) Free Key Giveaway", "(Epic Games) Beta Giveaway", plus the
// pluralized "Giveaways" form. Regression 2026-07-23: xh43k's #119
// follow-up broke Tier-B ownership lookup because "(Steam) Key
// Giveaway" wasn't stripped — Steam search returned nothing for the
// full unstripped title.
export const stripGpTail = t => String(t || '').replace(/\s*\([^)]+\)\s*(?:\w+\s+)*Giveaways?\b.*$/i, '').trim();

// Load discoveries-state.json once per process and return a Set of dedup
// keys (`${collectorKey}::${matchKey(cleanTitle)}`) for items the user has
// marked as manually-claimed or ignored. Used by claim scripts to suppress
// notify_games pushes for items the user already triaged via the panel's
// Discoveries tab — without this, "you already own X" / "Claim X manually"
// notifications would fire for every previously-marked entry.
let _userMarkedKeysCache = null;
export function getDiscoveryUserMarkedKeys() {
  if (_userMarkedKeysCache) return _userMarkedKeysCache;
  _userMarkedKeysCache = new Set();
  try {
    const file = dataDir('discoveries-state.json');
    if (!existsSync(file)) return _userMarkedKeysCache;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const items = data && data.items;
    if (!items || typeof items !== 'object') return _userMarkedKeysCache;
    for (const k of Object.keys(items)) {
      const v = items[k];
      if (v && (v.status === 'manually-claimed' || v.status === 'ignored')) {
        _userMarkedKeysCache.add(k);
      }
    }
  } catch { /* missing or unparsable — empty set */ }
  return _userMarkedKeysCache;
}

export const html_game_list = games => games.map(g => {
  if (g.status === 'action') return `<b><a href="${g.url}">${escapeHtml(g.title)}</a></b>`;
  let line = `- <a href="${g.url}">${escapeHtml(g.title)}</a> (${g.status})`;
  if (g.details) line += `<br>  ${g.details}`;
  return line;
}).join('<br>');

const SECTION_WIDTH = 50;
export const log = {
  section: (title) => {
    const pad = SECTION_WIDTH - title.length - 5;
    console.log(`\n${'─'.repeat(3)} ${title} ${'─'.repeat(Math.max(3, pad))}`);
  },
  // sectionEnd removed — service blocks are now delimited by the leading
  // blank line in log.section. Closing rulers were inconsistent across
  // claim vs watch scripts and added visual noise without information.
  status: (label, value) => {
    console.log(`  ${label}: ${value}`);
  },
  info: (msg) => {
    console.log(`  ${chalk.green('✓')} ${msg}`);
  },
  game: (name, status) => {
    console.log(`    ${chalk.blue(name)} ${chalk.dim('→')} ${status}`);
  },
  // Deliberate skip (filter, price/rating floor, DLC without base game,
  // quality gate, region). Neutral dim `–`, NOT a red ✗ — ✗ is reserved for
  // real failures (log.fail / log.exception) so failures stand out in the
  // run log. See feedback_aggregate_log_verbosity.
  skip: (name, reason) => {
    console.log(`    ${chalk.dim('–')} ${chalk.dim(name)} — ${chalk.dim(reason)}`);
  },
  ok: (msg) => {
    console.log(`    ${chalk.green('✓')} ${msg}`);
  },
  warn: (msg) => {
    console.log(`    ${chalk.yellow('!')} ${msg}`);
  },
  fail: (msg) => {
    console.log(`  ${chalk.red('✗')} ${msg}`);
  },
  // Top-level catch helper. Renders the same `✗ Exception: <message>`
  // line every claim script's catch block used to write, plus — when
  // the thrown thing is an AggregateError (the shape Promise.any
  // rejects with) — one `cause[i]: <inner>` line per inner failure.
  // Without this the diagnostics submission for a Promise.any failure
  // collapses to just "All promises were rejected" with no signal
  // about which selector race actually broke (see #50: flipside101's
  // Prime Gaming login-state Promise.any rejected with no context).
  exception: (err) => {
    const message = err && (err.message || String(err)) || String(err);
    // When the process is shutting down (SIGTERM/SIGINT received), a
    // "Target page/context/browser has been closed" error is an
    // *expected* consequence of the panel's Stop tearing down the
    // Chromium context mid-Playwright-operation — not a bug. Render
    // it as a clean stop notice instead of the `Exception:` shape
    // that the diagnostics-banner regex picks up. Without this every
    // Stop generated a false-positive diagnostic submission.
    if (shutdownRequested && /Target (page|context|browser) has been closed|browser has been closed|target closed/i.test(message)) {
      console.log(`  ${chalk.dim('⏹')} Aborted (stop requested): ${message.split('\n')[0]}`);
      return;
    }
    console.log(`  ${chalk.red('✗')} Exception: ${message}`);
    const causes = err && Array.isArray(err.errors) ? err.errors : null;
    if (causes && causes.length) {
      causes.forEach((c, i) => {
        const cmsg = c && (c.message || String(c)) || String(c);
        // First 2 lines: Playwright errors render with `locator.waitFor:
        // Timeout …` on line 1 and `waiting for locator('…selector…')`
        // on line 2. Keeping both lines means the captured diagnostic
        // can tell us *which* selector raced, which is the actionable
        // bit for fixing layout-change bugs. Stack frames live on lines
        // 3+ and stay dropped (visible via DEBUG=1 to console.error).
        const lines = String(cmsg).split('\n').slice(0, 2).map(s => s.trim()).filter(Boolean);
        console.log(`    ${chalk.red('·')} cause[${i}]: ${lines[0]}`);
        if (lines[1]) console.log(`         ${lines[1]}`);
      });
    }
  },
  // Per-service end-of-run summary + combined success+metrics marker.
  // Strict 3-field human line: "claimed, skipped, <n> <context-label>",
  // identical shape across all services so the run log scans vertically.
  // Caller selects which field surfaces in the third column via `display`.
  // Marker shape: "[run] service=<id> ok claimed=N skipped=N <key>=<v>…"
  // — the `ok` token is the success signal (subsumes the prior separate
  // [RUN-SUCCESS] marker); failure paths simply don't reach this call.
  summary: (opts) => {
    const fieldLabels = {
      alreadyOwned: 'already owned',
      onPage:       'on page',
      tracked:      'tracked',
      pointsEarned: 'points earned',
      coins:        'coins',
      new:          'new',
      failed:       'failed',
      needsAction:  'needs manual redeem',
    };
    const o = opts || {};
    const claimed = o.claimed ?? 0;
    const skipped = o.skipped ?? 0;
    if (o.display && o[o.display] != null && fieldLabels[o.display]) {
      console.log(`  Summary: ${claimed} claimed, ${skipped} skipped, ${o[o.display]} ${fieldLabels[o.display]}`);
    } else {
      console.log(`  Summary: ${claimed} claimed, ${skipped} skipped`);
    }
    if (o.siteId) {
      const parts = [`claimed=${claimed}`, `skipped=${skipped}`];
      for (const k of Object.keys(fieldLabels)) {
        if (o[k] != null) parts.push(`${k}=${o[k]}`);
      }
      console.log(`  [run] service=${o.siteId} ok ${parts.join(' ')}`);
    }
  },
  // Already-owned game line. Distinguishes "no work needed" (`•`) from
  // "new action this run" (`✓` via log.ok). Same indent as log.ok and
  // log.skip so the per-service block reads as a uniform table.
  owned: (name) => {
    console.log(`    ${chalk.dim('•')} ${chalk.dim(name + ' — already owned')}`);
  },
  // Progressive line helpers — write pieces without newline, then end the line.
  // Use these when you want log output to appear incrementally (e.g. during sleeps).
  progressStart: (msg) => process.stdout.write(`  ${msg}`),
  progressAppend: (msg) => process.stdout.write(msg),
  progressEnd: (msg = '') => process.stdout.write(`${msg}\n`),
  progressInfo: (msg) => process.stdout.write(`  ${chalk.green('✓')} ${msg}`),
};
