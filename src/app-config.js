// App-level config layer. Reads data/config.json (if present) and merges it
// over environment variables so the Settings tab can override docker env
// defaults without a container restart. Precedence per field:
//
//   app config (data/config.json)
//     ↓ falls through when undefined
//   process.env
//     ↓ falls through when missing or empty
//   hardcoded default (from CONFIG_SCHEMA)
//
// Fields not listed in CONFIG_SCHEMA stay env-only — credentials, infra
// paths, and flags that only affect already-running processes live there.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { SITES } from './sites.js';
// dataDir() from paths.js, not from its util.js re-export: importing util.js
// here closes the cycle app-config.js → util.js → config.js → app-config.js.
// util.js reads cfg.login_timeout at module scope, so whichever file the cycle
// re-enters second gets cfg in the TDZ and the process dies at boot with
// "Cannot access 'cfg' before initialization". paths.js imports nothing local.
import { dataDir } from './paths.js';

const CONFIG_FILE = dataDir('config.json');

const toBool = v => v === '1' || v === 'true' || v === true;
// EG_MOBILE is inverted in the original: absent or truthy → true, only '0'/'false' → false.
const toBoolDefaultTrue = v => v !== '0' && v !== 'false' && v !== false && v !== 0;

// HH:MM (24h) — used by scheduler.dailyStartTime. Empty string = unset.
const HHMM_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const coerceHHMM = v => {
  const s = String(v ?? '').trim();
  return HHMM_RE.test(s) ? s : '';
};

// Map a coerce descriptor from src/sites.js into a coerce function. Kept
// here (not in src/sites.js) so the registry stays a pure data layer
// without dragging coercion logic — and to avoid app-config.js importing
// helpers from the registry side of the cycle.
function coerceFromDescriptor(d, type) {
  if (!d) return type === 'boolean' ? toBool : undefined;
  switch (d.kind) {
    case 'boolDefaultTrue': return toBoolDefaultTrue;
    case 'nullableNumber':  return v => (v === '' || v == null) ? null : Number(v);
    case 'numberOr':        return v => Number(v) || d.fallback;
    case 'numberBounded':   return v => Math.max(d.min, Number(v) || d.fallback);
    case 'priorityEnum':    return v => {
      const s = String(v || '').toLowerCase().trim();
      return ['low', 'moderate', 'normal', 'high', 'emergency'].includes(s) ? s : 'normal';
    };
    default: throw new Error(`unknown coerce descriptor kind: ${d.kind}`);
  }
}

// Build the per-service portion of CONFIG_SCHEMA from the registry. Walks
// SITES twice so configFields appear before active flags, matching the
// previous hand-listed ordering. Fields marked schedulerScope are skipped
// (those paths live under scheduler.* and are emitted inline above).
function serviceConfigEntries() {
  const out = [];
  for (const s of SITES) {
    for (const f of s.configFields || []) {
      if (f.schedulerScope) continue;
      const entry = {
        path: `services.${s.id}.${f.key}`,
        env: f.env,
        type: f.type,
        default: f.default,
        coerce: coerceFromDescriptor(f.coerce, f.type),
      };
      if (f.nullable) entry.nullable = true;
      out.push(entry);
    }
  }
  for (const s of SITES) {
    out.push({
      path: `services.${s.id}.active`,
      env: s.activeEnv,
      type: 'boolean',
      default: s.defaultActive,
      coerce: toBool,
    });
  }
  return out;
}

export const CONFIG_SCHEMA = [
  // scheduler
  { path: 'scheduler.loopSeconds',     env: 'LOOP',              type: 'number',  default: 0, coerce: v => Number(v) || 0 },
  { path: 'scheduler.dailyStartTime',  env: 'START_TIME',        type: 'string',  default: '', coerce: coerceHHMM,
    validate: v => v === '' || HHMM_RE.test(v) ? null : 'expected HH:MM (24h) or empty' },
  { path: 'scheduler.msScheduleHours', env: 'MS_SCHEDULE_HOURS', type: 'number',  default: 0, coerce: v => Number(v) || 0 },
  { path: 'scheduler.msScheduleStart', env: 'MS_SCHEDULE_START', type: 'number',  default: 8, coerce: v => Number(v) || 0 },
  // Day-of-week mask on the anchored scheduler (#108). Array of ints in
  // [0..6] using JavaScript Date.getDay() numbering: 0 = Sunday, 6 = Sat.
  // Default = all seven days (existing daily behavior; existing deploys
  // see no change). Only consulted in anchored mode (dailyStartTime set).
  // Env format: comma-separated (e.g. START_DAYS=1,3,5 for Mon/Wed/Fri);
  // whitespace tolerated; invalid tokens → default. Validator rejects
  // empty arrays to prevent accidental scheduler-disable via UI misclick.
  { path: 'scheduler.dailyStartDays',  env: 'START_DAYS',        type: 'array',
    default: [0, 1, 2, 3, 4, 5, 6],
    coerce: v => {
      if (Array.isArray(v)) {
        const clean = v.map(x => Number(x)).filter(n => Number.isInteger(n) && n >= 0 && n <= 6);
        const uniq = [...new Set(clean)].sort((a, b) => a - b);
        return uniq.length ? uniq : [0, 1, 2, 3, 4, 5, 6];
      }
      const parts = String(v || '').split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
      const nums = parts.map(s => Number(s)).filter(n => Number.isInteger(n) && n >= 0 && n <= 6);
      const uniq = [...new Set(nums)].sort((a, b) => a - b);
      return uniq.length ? uniq : [0, 1, 2, 3, 4, 5, 6];
    },
    validate: v => {
      if (!Array.isArray(v)) return 'expected array of integers 0-6';
      if (v.length === 0) return 'at least one day required (0 = Sunday … 6 = Saturday)';
      if (v.length > 7) return 'at most 7 days';
      for (const n of v) {
        if (!Number.isInteger(n) || n < 0 || n > 6) return 'each day must be an integer 0-6';
      }
      if (new Set(v).size !== v.length) return 'duplicate days not allowed';
      return null;
    } },
  // Random start delay for the main claim chain (#189). Each scheduled
  // main-chain wake gets 0..N extra minutes so runs don't start at the
  // same clock minute every day. 0 = off (default, existing behavior).
  // Not applied in legacy combined mode, where microsoft.js computes its
  // own window target and a late start could push MS to tomorrow.
  { path: 'scheduler.startJitterMinutes', env: 'START_JITTER', type: 'number', default: 0,
    coerce: v => Math.max(0, Math.round(Number(v) || 0)),
    validate: v => Number.isInteger(v) && v >= 0 && v <= 720 ? null : 'expected whole minutes 0-720' },
  // 0 = off, 1 = run claim chain after startup auto-check (panel keeps
  // running), 2 = run + exit (one-shot for Sablier / cron / `docker run --rm`).
  { path: 'scheduler.runOnStartup',    env: 'RUN_ON_STARTUP',    type: 'number',  default: 0, coerce: v => {
    const n = Number(v); return n === 1 || n === 2 ? n : 0;
  }, validate: v => v === 0 || v === 1 || v === 2 ? null : 'expected 0, 1, or 2' },
  // notifications + panel URL
  { path: 'notifications.notify',            env: 'NOTIFY',                     type: 'string',  default: '', sensitive: true },
  { path: 'notifications.notifyTitle',       env: 'NOTIFY_TITLE',               type: 'string',  default: '' },
  { path: 'notifications.attachScreenshots', env: 'NOTIFY_ATTACH_SCREENSHOTS',  type: 'boolean', default: true, coerce: toBoolDefaultTrue },
  // Captcha-event notification priority — sent when a claim run hits a
  // captcha and you need to solve it interactively. Default 'high' so
  // these break through Do-Not-Disturb / quiet hours; the prompt is
  // time-sensitive (you have minutes before Epic's iframe times out).
  // 2026-05-15 user report (Vaudeville Epic captcha): existing message
  // had only the game URL; now includes panel deep-link too.
  { path: 'notifications.captchaPriority', env: 'CAPTCHA_NOTIFY_PRIORITY',     type: 'string',  default: 'high',
    coerce: v => {
      const s = String(v || '').toLowerCase().trim();
      return ['low','moderate','normal','high','emergency'].includes(s) ? s : 'high';
    },
    validate: v => ['low','moderate','normal','high','emergency'].includes(v) ? null : 'expected low, moderate, normal, high, or emergency' },
  // Notification verbosity (#31): 'all' (default — current behavior),
  // 'actions' (suppress per-run summaries; keep login issues, captchas,
  // errors, watcher new-item alerts, redeem reminders), 'digest' (buffer
  // per-run summaries into one daily message at notifications.digestHour;
  // actions still fire real-time), 'off' (silent).
  { path: 'notifications.notifyLevel',       env: 'NOTIFY_LEVEL',               type: 'string',  default: 'all',
    coerce: v => {
      const s = String(v || '').toLowerCase().trim();
      return (s === 'actions' || s === 'off' || s === 'all' || s === 'digest') ? s : 'all';
    },
    validate: v => (v === 'all' || v === 'actions' || v === 'off' || v === 'digest') ? null : 'expected all, actions, digest, or off' },
  // Hour of the day (local time, 0-23) when the daily digest fires. Only
  // consulted when notifyLevel === 'digest'. Default 8:00 lands the digest
  // at breakfast for most schedules; users on evening cadences can move
  // it to e.g. 20 (8pm). Buffer persists across container restarts via
  // data/notification-digest.json so a mid-day restart doesn't lose
  // accumulated summaries.
  { path: 'notifications.digestHour',        env: 'NOTIFY_DIGEST_HOUR',         type: 'number',  default: 8,
    coerce: v => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 && n < 24 ? Math.floor(n) : 8;
    },
    validate: v => (typeof v === 'number' && v >= 0 && v < 24) ? null : 'expected 0-23' },
  { path: 'panel.publicUrl',                 env: 'PUBLIC_URL',                 type: 'string',  default: '' },
  // ─── Quality filter (v2.12.0, #148 @DoSpamu) ────────────────────────
  // Cross-service pre-claim gate that consults Steam as a single quality
  // signal source. Skips games whose Steam review-% AND/OR Metacritic
  // score falls below the user's threshold, or whose base price is at/
  // below the price floor, or (opt-in) that don't have a Steam page at
  // all. All fields default OFF/EMPTY so no existing deploy silently
  // starts filtering on upgrade. See src/quality-lookup.js for the
  // lookup logic + cache; hooked into per-service claim scripts through
  // checkQualityGate(service, title).
  { path: 'quality.enabled',                 env: 'QUALITY_ENABLED',            type: 'boolean', default: false, coerce: toBool },
  { path: 'quality.minScore',                env: 'QUALITY_MIN_SCORE',          type: 'number',  default: 5,
    coerce: v => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 && n <= 10 ? n : 5;
    },
    validate: v => (typeof v === 'number' && v >= 0 && v <= 10) ? null : 'expected 0-10' },
  { path: 'quality.minBasePrice',            env: 'QUALITY_MIN_BASE_PRICE',     type: 'number',  default: 2,
    coerce: v => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : 2;
    },
    validate: v => (typeof v === 'number' && v >= 0) ? null : 'expected 0 or greater (USD)' },
  { path: 'quality.skipUnmatched',           env: 'QUALITY_SKIP_UNMATCHED',     type: 'boolean', default: false, coerce: toBool },
  // Which claim scripts consult the quality gate. Empty array = gate
  // OFF everywhere even when enabled=true (extra safety belt so users
  // who enable then forget to pick services don't accidentally filter).
  // Env format: comma-separated (QUALITY_APPLIES_TO=epic-games,gog,steam).
  // Only auto-claim services are eligible; watch-only + MS Rewards +
  // AliExpress excluded (they don't call the gate).
  { path: 'quality.appliesTo',               env: 'QUALITY_APPLIES_TO',         type: 'array',
    default: [],
    coerce: v => {
      const valid = new Set(['epic-games', 'gog', 'steam', 'prime-gaming', 'fab']);
      if (Array.isArray(v)) {
        return [...new Set(v.map(String).map(s => s.trim()).filter(s => valid.has(s)))].sort();
      }
      const parts = String(v || '').split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
      return [...new Set(parts.filter(s => valid.has(s)))].sort();
    },
    validate: v => {
      if (!Array.isArray(v)) return 'expected array of service ids';
      const valid = new Set(['epic-games', 'gog', 'steam', 'prime-gaming', 'fab']);
      for (const s of v) if (!valid.has(s)) return `unknown service '${s}' (allowed: ${[...valid].join(', ')})`;
      return null;
    } },
  // Web-UI authentication (D#145, v2.11.12). Two-layer:
  //   • `panel.authEnabled` + `panel.passwordHash` — Settings-tab managed,
  //     persistent (bcrypt hash in data/config.json). Preferred.
  //   • `PANEL_PASSWORD` env — legacy plaintext, still supported; the panel
  //     hashes it at boot in memory. If both are set, config-hash wins.
  // Auth is "active" iff a hash resolves (either source). When active, the
  // panel also proxies noVNC on /novnc/* under the same session cookie.
  // `passwordHash` is `redactEffective: true` — never emitted verbatim in
  // /api/state or /api/config responses; the UI receives a boolean set/unset.
  // `env: null` on both — no direct env override for the config-layer
  // path; the env-plaintext path lives in panel.js (PANEL_PASSWORD).
  { path: 'panel.authEnabled',               env: null,                         type: 'boolean', default: false, coerce: toBool, readOnly: true },
  { path: 'panel.passwordHash',              env: null,                         type: 'string',  default: '', sensitive: true, redactEffective: true, readOnly: true },
  // GitHub username for the in-panel reply-alert feature. When set, the
  // panel polls this user's issues in feldorn/free-games-claimer once a
  // day (anonymous REST — no token) and surfaces new comment activity
  // (replies not authored by them, not hidden as spam) as an Alerts-tab
  // section. Opt-in: users are prompted at first Share-to-GitHub click;
  // skipping leaves this empty and the feature silently disabled. No
  // security surface — polling is anonymous against a public repo.
  { path: 'github.username',                 env: 'GH_USERNAME',                type: 'string',  default: '',
    validate: v => (typeof v === 'string' && v.length <= 39 && (v === '' || /^[a-z0-9][a-z0-9-]{0,38}$/i.test(v)))
      ? null : 'must be a valid GitHub username (alphanumeric + hyphens, max 39 chars) or empty to disable' },
  // External-link target mode. Controls how the Discoveries-tab and
  // similar off-site links open. Three values:
  //   'auto' (default)  — iframed → top-nav (break out), top-level → new tab
  //   'same-tab'        — always navigate the top window (replaces dashboard
  //                       if iframed; replaces the panel page if top-level).
  //                       Useful when the auto-detect doesn't fit your setup
  //                       or you simply prefer same-tab navigation.
  //   'new-tab'         — always force target="_blank" semantics. Useful
  //                       only in unusual setups; the default 'auto' covers
  //                       both common cases.
  // 2026-05-14: triggered by Discoveries tab fail-to-open report when
  // the panel is embedded in a reverse-proxy dashboard iframe.
  { path: 'panel.externalLinkMode',          env: 'EXTERNAL_LINK_MODE',         type: 'string',  default: 'auto',
    coerce: v => {
      const s = String(v || '').toLowerCase().trim();
      return (s === 'same-tab' || s === 'new-tab' || s === 'auto') ? s : 'auto';
    },
    validate: v => (v === 'auto' || v === 'same-tab' || v === 'new-tab') ? null : 'expected auto, same-tab, or new-tab' },
  // Panel theme (Settings → Appearance). Theme id: a built-in ('default',
  // 'minimal-dark') or a file in data/themes/. Unknown ids fall back to
  // the default look, so a deleted theme can't leave the panel unstyled.
  { path: 'panel.theme',                     env: 'PANEL_THEME',                type: 'string',  default: 'default',
    coerce: v => String(v || 'default').toLowerCase().trim(),
    validate: v => /^[a-z0-9][a-z0-9-]{0,39}$/.test(v) ? null : 'expected a theme id (lowercase letters, digits, dashes)' },
  // advanced / debug
  { path: 'advanced.dryrun',          env: 'DRYRUN',        type: 'boolean', default: false, coerce: toBool },
  { path: 'advanced.record',          env: 'RECORD',        type: 'boolean', default: false, coerce: toBool },
  { path: 'advanced.timeoutSec',      env: 'TIMEOUT',       type: 'number',  default: 60,   coerce: v => Number(v) || 60 },
  { path: 'advanced.loginTimeoutSec', env: 'LOGIN_TIMEOUT', type: 'number',  default: 180,  coerce: v => Number(v) || 180 },
  { path: 'advanced.width',           env: 'WIDTH',         type: 'number',  default: 1920, coerce: v => Number(v) || 1920 },
  { path: 'advanced.height',          env: 'HEIGHT',        type: 'number',  default: 1080, coerce: v => Number(v) || 1080 },
  { path: 'advanced.runHistoryMax',   env: 'RUN_HISTORY_MAX', type: 'number', default: 200, coerce: v => Math.max(1, Number(v) || 200) },
  { path: 'advanced.recentClaimsLimit', env: 'RECENT_CLAIMS_LIMIT', type: 'number', default: 200, coerce: v => Math.min(500, Math.max(1, Number(v) || 200)) },
  // per-service — derived from the registry (Phase 0 of #11). Each registry
  // entry contributes its configFields followed (in a second pass) by its
  // services.<id>.active row. Coerce descriptors on configFields are mapped
  // to functions via coerceFromDescriptor() above.
  ...serviceConfigEntries(),
];

const schemaByPath = new Map(CONFIG_SCHEMA.map(f => [f.path, f]));

export function readConfigFile() {
  try {
    if (!existsSync(CONFIG_FILE)) return {};
    const raw = readFileSync(CONFIG_FILE, 'utf8');
    if (!raw.trim()) return {};
    return JSON.parse(raw) || {};
  } catch (e) {
    console.error(`[config] failed to read ${CONFIG_FILE}: ${e.message} — treating as empty`);
    return {};
  }
}

// Silent migration: aliexpress.enabled was the earlier name for
// aliexpress.active. Translate on disk whenever we see the legacy key. Runs
// on every describeConfig call because the config file can be replaced at
// runtime (user restores from backup, swaps it out, etc.) — the cost is one
// extra read when there's nothing to do.
function migrateLegacyKeys() {
  const app = readConfigFile();
  const ae = app.services && app.services.aliexpress;
  if (!ae || ae.enabled === undefined) return;
  if (ae.active === undefined) {
    ae.active = !!ae.enabled;
    delete ae.enabled;
    try {
      writeConfigFile(app);
      console.log('[config] migrated services.aliexpress.enabled → services.aliexpress.active');
    } catch (e) {
      console.error('[config] migration write failed:', e.message);
    }
  } else {
    // Both were set — the new key wins; drop the legacy one.
    delete ae.enabled;
    try { writeConfigFile(app); } catch {}
  }
}

// Atomic write: serialize to a tempfile in the same dir, then rename. A crash
// mid-write leaves the old file intact rather than half-truncated.
export function writeConfigFile(obj) {
  const dir = path.dirname(CONFIG_FILE);
  try { mkdirSync(dir, { recursive: true }); } catch { /* already exists */ }
  const tmp = CONFIG_FILE + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  renameSync(tmp, CONFIG_FILE);
}

export function getByPath(obj, p) {
  const parts = p.split('.');
  let node = obj;
  for (const k of parts) {
    if (node == null || typeof node !== 'object') return undefined;
    node = node[k];
  }
  return node;
}

export function setByPath(obj, p, value) {
  const parts = p.split('.');
  let node = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!node[k] || typeof node[k] !== 'object') node[k] = {};
    node = node[k];
  }
  node[parts[parts.length - 1]] = value;
}

// Delete a path and prune empty parent objects so the file stays clean.
export function deleteByPath(obj, p) {
  const parts = p.split('.');
  const stack = [];
  let node = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!node[parts[i]] || typeof node[parts[i]] !== 'object') return;
    stack.push(node);
    node = node[parts[i]];
  }
  delete node[parts[parts.length - 1]];
  for (let i = stack.length - 1; i >= 0; i--) {
    const parent = stack[i];
    const key = parts[i];
    if (parent[key] && typeof parent[key] === 'object' && Object.keys(parent[key]).length === 0) {
      delete parent[key];
    }
  }
}

function resolveField(field, appConfig) {
  const appVal = getByPath(appConfig, field.path);
  const envRaw = process.env[field.env];
  const hasApp = appVal !== undefined;
  const hasEnv = envRaw !== undefined && envRaw !== '';
  let effective, source;
  if (hasApp)      { effective = appVal;  source = 'app'; }
  else if (hasEnv) { effective = field.coerce ? field.coerce(envRaw) : envRaw; source = 'env'; }
  else             { effective = field.default; source = 'default'; }
  return { appValue: hasApp ? appVal : null, envValue: hasEnv ? envRaw : null, effective, source };
}

// Produce everything the API and cfg loader both need in one pass.
export function describeConfig() {
  migrateLegacyKeys();
  const appConfig = readConfigFile();
  const effective = {};
  const fields = CONFIG_SCHEMA.map(f => {
    const r = resolveField(f, appConfig);
    // Fields marked `redactEffective: true` (e.g. panel.passwordHash) MUST
    // NOT leak the stored value to any API response. Substitute a boolean
    // "is-set" hint everywhere the value would otherwise reach the client.
    if (f.redactEffective) {
      const isSet = !!r.effective;
      setByPath(effective, f.path, isSet);
      return {
        path: f.path,
        envVar: f.env,
        type: f.type,
        default: f.default,
        nullable: !!f.nullable,
        sensitive: !!f.sensitive,
        redactedEffective: true,
        appValue: r.appValue !== null ? true : null,
        envValue: r.envValue !== null ? true : null,
        effective: isSet,
        source: r.source,
        overridden: r.source === 'app',
      };
    }
    setByPath(effective, f.path, r.effective);
    return {
      path: f.path,
      envVar: f.env,
      type: f.type,
      default: f.default,
      nullable: !!f.nullable,
      sensitive: !!f.sensitive,
      appValue: r.appValue,
      envValue: r.envValue,
      effective: r.effective,
      source: r.source,
      overridden: r.source === 'app',
    };
  });
  return { app: appConfig, effective, fields };
}

// Apply { path: value } patches. value === null deletes the override.
// Every env var the app reads that isn't already exposed as a writable
// setting in CONFIG_SCHEMA. Shown read-only in the Environment section of
// the Settings tab so the user can see what docker is handing the app
// without logging into the container. Anything whose name matches
// SENSITIVE_PATTERN gets credential-masked treatment (hidden by default,
// last-4 chars only when explicitly revealed).
export const ENV_DISPLAY = [
  // panel infrastructure (env-only — changing any of these needs a restart)
  { env: 'PANEL_PORT',     category: 'panel',  label: 'Panel port' },
  { env: 'NOVNC_PORT',     category: 'panel',  label: 'noVNC port' },
  { env: 'BASE_PATH',      category: 'panel',  label: 'Base path (reverse-proxy subfolder)' },
  { env: 'PANEL_PASSWORD', category: 'panel',  label: 'Panel password' },
  { env: 'VNC_PASSWORD',   category: 'panel',  label: 'VNC password' },
  { env: 'PANEL_THEME',    category: 'panel',  label: 'Panel theme',
    note: 'Theme id used when none is picked in Settings → Appearance (e.g. default, minimal-dark, or a file name from data/themes/). See docs/THEMES.md.' },
  { env: 'UPDATE_CHECK',   category: 'panel',  label: 'Update-check (set 0 to disable)',
    note: 'Polls https://api.github.com/repos/feldorn/free-games-claimer/releases/latest every 6h and shows a header pill when a newer image is published. Manual `docker pull` + restart still required — we never call the host docker socket. Default enabled; set UPDATE_CHECK=0 for offline / air-gapped deployments.' },
  // data paths
  { env: 'BROWSER_DIR',     category: 'paths', label: 'Browser profile dir' },
  { env: 'SCREENSHOTS_DIR', category: 'paths', label: 'Screenshots dir' },
  // credentials — env-only by design, grouped by service for readability
  { env: 'EMAIL',          category: 'credentials', group: 'Shared fallbacks', label: 'Default email' },
  { env: 'PASSWORD',       category: 'credentials', group: 'Shared fallbacks', label: 'Default password' },
  { env: 'EG_EMAIL',       category: 'credentials', group: 'Epic Games',       label: 'Email' },
  { env: 'EG_PASSWORD',    category: 'credentials', group: 'Epic Games',       label: 'Password' },
  { env: 'EG_OTPKEY',      category: 'credentials', group: 'Epic Games',       label: 'OTP key' },
  { env: 'EG_PARENTALPIN', category: 'credentials', group: 'Epic Games',       label: 'Parental PIN' },
  { env: 'PG_EMAIL',       category: 'credentials', group: 'Prime Gaming',     label: 'Email' },
  { env: 'PG_PASSWORD',    category: 'credentials', group: 'Prime Gaming',     label: 'Password' },
  { env: 'PG_OTPKEY',      category: 'credentials', group: 'Prime Gaming',     label: 'OTP key' },
  { env: 'GOG_EMAIL',      category: 'credentials', group: 'GOG',              label: 'Email' },
  { env: 'GOG_PASSWORD',   category: 'credentials', group: 'GOG',              label: 'Password' },
  { env: 'STEAM_EMAIL',    category: 'credentials', group: 'Steam',            label: 'Email' },
  { env: 'STEAM_PASSWORD', category: 'credentials', group: 'Steam',            label: 'Password' },
  { env: 'MS_EMAIL',       category: 'credentials', group: 'Microsoft Rewards',label: 'Email' },
  { env: 'MS_PASSWORD',    category: 'credentials', group: 'Microsoft Rewards',label: 'Password' },
  { env: 'MS_OTPKEY',      category: 'credentials', group: 'Microsoft Rewards',label: 'OTP key' },
  { env: 'LG_EMAIL',       category: 'credentials', group: 'Legacy Games',     label: 'Email',
    note: 'Only used when PG_REDEEM is enabled and a Prime Gaming code lands on the Legacy Games store. Falls back to PG_EMAIL then EMAIL.' },
  { env: 'AE_EMAIL',       category: 'credentials', group: 'AliExpress',       label: 'Email',
    note: 'Only used when AliExpress is enabled. Only needed for automated re-login — you can also log in manually via the Sessions card and cookies persist.' },
  { env: 'AE_PASSWORD',    category: 'credentials', group: 'AliExpress',       label: 'Password' },
  { env: 'JOYBUY_EMAIL',   category: 'credentials', group: 'Joybuy',           label: 'Email',
    note: 'Only used when Joybuy is enabled. Only needed for automated re-login — you can also log in manually via the Sessions card and cookies persist.' },
  { env: 'JOYBUY_PASSWORD',category: 'credentials', group: 'Joybuy',           label: 'Password' },
  // locale / timezone (env-only — read at Node process start)
  { env: 'TZ',            category: 'runtime', label: 'Timezone (IANA)',
    note: 'When set (e.g. `TZ=Europe/Warsaw`), Node reads it at process start and it drives: log-line timestamps, scheduler input times (`START_TIME` / dailyStartTime / digest hour), the "next run in" wall-time labels. Unset → the container defaults to UTC. Change requires a panel restart. See eapzzz\'s #106.' },
  { env: 'LANG',          category: 'runtime', label: 'Locale (Chromium)',
    note: 'When set (e.g. `LANG=de_DE.UTF-8`), Chromium starts with matching `--lang` / `Accept-Language` and the browser context uses the derived BCP-47 locale (de-DE), aligning the fingerprint with your IP. `siteLocale()` policy: Steam / GOG / Epic / Fanatical / Humble / Lenovo follow LANG (URL-level English forcing keeps DOM parsable); Prime / Microsoft / FAB / AliExpress stay pinned to en-US (locators need English DOM). Diagnostic error context also records this value. Unset → defaults to en-US everywhere.' },
  // Per-service page-URL overrides (v2.9.0). Escape hatch for locale/regional
  // redirects — normally each service uses its built-in default URL.
  { env: 'EG_PAGE_URL',       category: 'overrides', label: 'Epic Games — free-games page URL',
    note: 'Override the URL the Epic Games claim script visits. Default: https://store.epicgames.com/en-US/free-games' },
  { env: 'GOG_PAGE_URL',      category: 'overrides', label: 'GOG — home URL',
    note: 'Override the URL the GOG claim script visits. Default: https://www.gog.com/en' },
  { env: 'STEAM_PAGE_URL',    category: 'overrides', label: 'Steam — store base URL',
    note: 'Override the Steam store base URL. Default: https://store.steampowered.com. Login URL is derived as `${STEAM_PAGE_URL}/login/`.' },
  { env: 'FAB_PAGE_URL',      category: 'overrides', label: 'FAB — free-assets page URL',
    note: 'Override the URL the FAB claim script visits. Default: https://www.fab.com/limited-time-free' },
  { env: 'HUMBLE_PAGE_URL',   category: 'overrides', label: 'Humble Bundle — store page URL',
    note: 'Override the Humble page the watcher reads product cards from (e.g. a /store/promo/... page). Default: https://www.humblebundle.com/store' },
  { env: 'FANATICAL_PAGE_URL', category: 'overrides', label: 'Fanatical — page URL',
    note: 'Override the Fanatical page the watcher loads to read promotions (any page works). Default: https://www.fanatical.com/en/' },
  { env: 'LENOVO_PAGE_URL',   category: 'overrides', label: 'Lenovo Gaming — key-drops page URL',
    note: 'Override the URL the Lenovo watcher visits. Default: https://gaming.lenovo.com/game-key-drops' },
  { env: 'UBISOFT_PAGE_URL',  category: 'overrides', label: 'Ubisoft — free-games page URL',
    note: 'Override the URL the Ubisoft watcher visits. Default: https://store.ubisoft.com/us/free-games' },
  { env: 'AE_PAGE_URL',       category: 'overrides', label: 'AliExpress — coin-index page URL',
    note: 'Override the URL the AliExpress claim script visits. Default: https://m.aliexpress.com/p/coin-index/index.html' },
  { env: 'JOYBUY_PAGE_URL',   category: 'overrides', label: 'Joybuy — joypoints-h5 page URL',
    note: 'Override the URL the Joybuy claim script visits. Default: https://m.joybuy.fr/joypoints-h5?hideTitle=true&compatInput=true' },
  // scheduler — anchored-mode extension. Days-of-week mask (#108).
  { env: 'START_DAYS',    category: 'scheduler', label: 'Anchored-mode days-of-week filter',
    note: 'Comma-separated list of days on which the anchored scheduler fires: 0 = Sunday … 6 = Saturday. Only consulted when `START_TIME` (or dailyStartTime in Settings) is set. Default = all seven days (backward-compatible). Example: `START_DAYS=4` for weekly Thursdays; `START_DAYS=1,3,5` for Mon/Wed/Fri. Missed days do not queue backfills.' },
  { env: 'START_JITTER',  category: 'scheduler', label: 'Main-chain random start delay (minutes)',
    note: 'Adds a random 0..N minute delay to every scheduled claim-chain start so it does not begin at the same clock minute each day. Default 0 (off). Max 720. Not applied in legacy combined mode (no START_TIME / LOOP, MS window set).' },
  // GitHub integration — reply-alerts for issues you filed via Share-to-GitHub.
  { env: 'GH_USERNAME',   category: 'github', label: 'GitHub username (reply-alerts)',
    note: 'When set, the panel polls this user\'s issues in feldorn/free-games-claimer once a day (anonymous REST, no token) and surfaces new comment activity as an Alerts-tab section. Opt-in — you\'re prompted at first Share-to-GitHub click; skip to keep unset and the feature stays silently disabled. Change requires a panel restart. Max 39 chars, GitHub-username characters only.' },
  // runtime/debug flags
  { env: 'DEBUG',         category: 'debug', label: 'DEBUG' },
  { env: 'DEBUG_NETWORK', category: 'debug', label: 'DEBUG_NETWORK' },
  { env: 'TIME',          category: 'debug', label: 'TIME' },
  { env: 'INTERACTIVE',   category: 'debug', label: 'INTERACTIVE' },
  { env: 'NOWAIT',        category: 'debug', label: 'NOWAIT',
    note: 'Env-only by design. Set automatically per-run path: 1 for scheduled runs, startup runs, and per-drop wakes (fail fast on stale sessions, notify, continue chain); unset for the Run-Now button and per-card Run (user is at the panel, interactive prompts work). Surface this in Settings would be a footgun — the wrong value silently breaks the other path.' },
  { env: 'SHOW',          category: 'debug', label: 'SHOW' },
];

const SENSITIVE_PATTERN = /password|otpkey|token|secret|key$/i;

function maskLast4(s) {
  if (typeof s !== 'string' || !s) return '';
  if (s.length <= 4) return '•'.repeat(s.length);
  return '••••••' + s.slice(-4);
}

// Live scheduler config read — bypasses the module-level cfg so the scheduler
// loop (which lives in src/panel/panel.js) can re-read after a config save
// and reschedule without a panel restart.
export function getSchedulerConfig() {
  const s = describeConfig().effective.scheduler || {};
  // dailyStartDays: array of ints 0-6 (0 = Sun, 6 = Sat). Defensive
  // fallback to all-days if the effective value is malformed or missing
  // — matches the schema default and guards computeMainWakeMs against
  // an empty mask that somehow slipped past validation.
  let days = Array.isArray(s.dailyStartDays) ? s.dailyStartDays.filter(n => Number.isInteger(n) && n >= 0 && n <= 6) : null;
  if (!days || days.length === 0) days = [0, 1, 2, 3, 4, 5, 6];
  return {
    loop:            s.loopSeconds     ?? 0,
    dailyStartTime:  s.dailyStartTime  ?? '',
    msHours:         s.msScheduleHours ?? 0,
    msStart:         s.msScheduleStart ?? 8,
    dailyStartDays:  days,
    startJitterMin:  Number(s.startJitterMinutes) || 0,
    // Live read — the panel's cfg.ms_run_with_main_chain is a module-load
    // snapshot, so toggling it in Settings needed a restart (#189).
    msRunWithMainChain: !!describeConfig().effective.services?.microsoft?.runWithMainChain,
  };
}

// Absolute path to the config file — scheduler's fs.watch targets this.
export const CONFIG_FILE_PATH = CONFIG_FILE;

// Produce the list shown in the Environment section. `reveal=true` returns
// last-4-masked values for sensitive vars; otherwise only `{set: true|false}`
// is exposed for sensitive ones.
export function describeEnv({ reveal = false } = {}) {
  return ENV_DISPLAY.map(e => {
    const raw = process.env[e.env];
    const set = raw !== undefined && raw !== '';
    const sensitive = SENSITIVE_PATTERN.test(e.env);
    let value = null;
    if (set) {
      if (!sensitive) value = raw;
      else if (reveal) value = maskLast4(raw);
    }
    return { env: e.env, label: e.label, category: e.category, group: e.group || null, note: e.note || null, set, sensitive, value };
  });
}

export function patchConfig(patches) {
  const app = readConfigFile();
  const errors = [];
  for (const [p, value] of Object.entries(patches)) {
    const field = schemaByPath.get(p);
    if (!field) { errors.push({ path: p, error: 'unknown setting' }); continue; }
    // Fields marked readOnly are managed by dedicated endpoints
    // (e.g. panel.passwordHash flows through POST /api/auth/set-password
    // only). Reject writes via the generic PUT /api/config route so a
    // client cannot bypass bcrypt hashing / current-password verification.
    if (field.readOnly) { errors.push({ path: p, error: 'this setting is managed by a dedicated endpoint (not writable via /api/config)' }); continue; }
    if (value === null) { deleteByPath(app, p); continue; }
    if (field.type === 'number' && typeof value !== 'number') {
      errors.push({ path: p, error: 'expected number, got ' + typeof value }); continue;
    }
    if (field.type === 'boolean' && typeof value !== 'boolean') {
      errors.push({ path: p, error: 'expected boolean, got ' + typeof value }); continue;
    }
    if (field.type === 'string' && typeof value !== 'string') {
      errors.push({ path: p, error: 'expected string, got ' + typeof value }); continue;
    }
    if (field.type === 'array' && !Array.isArray(value)) {
      errors.push({ path: p, error: 'expected array, got ' + typeof value }); continue;
    }
    if (field.validate) {
      const err = field.validate(value);
      if (err) { errors.push({ path: p, error: err }); continue; }
    }
    setByPath(app, p, value);
  }
  if (errors.length === 0) writeConfigFile(app);
  return { errors };
}
