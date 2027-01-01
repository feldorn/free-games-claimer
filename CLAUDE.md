# CLAUDE.md — session-bootstrap for feldorn/free-games-claimer

## What this is

- **feldorn/free-games-claimer** — Chris's actively-maintained fork of the upstream `vogler/free-games-claimer` (dev branch).
- Automated free-game claimer + rewards farmer for Amazon Prime Gaming, Epic Games Store, FAB, GOG, Steam, plus Microsoft Rewards points; watch-only notifiers for IndieGala, PSN, Xbox, Fanatical, Humble, Lenovo Legion Key Drops, Ubisoft.
- Ships an always-on control panel at :7080 (Sessions / Stats / Schedule / Logs / Discoveries / Alerts / Settings tabs) plus noVNC at :6080 for manual captcha/login handoff.
- Node.js + patchright (anti-detect Chromium) inside a Docker container, driven by `src/panel/panel.js` (the panel + scheduler engine).
- Upstream is largely dormant on the game-claiming code — Chris's fork is feature-lead against every fgc-alike found in 2025-2026. Contributor `mateusfn98` has landed 5 refactoring PRs (#125, #136, #138, #139, #140).

## Who's Chris

- GitHub: `feldorn`. Runs the code as a self-hoster on a Linux/Docker box.
- Tests changes by pulling from GitHub → GHCR builds a new `:latest` → he pulls into his live container. See "Release rhythm" for the loop.
- Rare exceptions: for large multi-file features he'll authorize local hot-patches (`fgc-local:vX.Y.Z-test` image) before pushing.
- Prefers push-to-git for testing, one clean commit per logical change, small PRs.

## Current live state (update at end of each session)

- **Version shipped:** v2.13.20 (2027-01-01, live): Epic captcha trace (`src/epic-captcha.js`): logs what matched, page + frames, screenshots in `data/screenshots/epic-games/captcha/` (shown / cleared), time until gone; claim flow unchanged. Two captchas cleared ~2 min after the warning with no solve seen, cause unknown, trace untested on a real captcha (#226). v2.13.19 (2026-12-30): GOG used-code check accepts a year / "... Edition" suffix (`src/gog-titles.js`), wrongly expired entries corrected the next time a Prime GOG code is pending, Prime logs GOG's answer on an unknown redeem response (no live GOG redeem tested); signed-out AliExpress error no longer raises the report banner (#212/#225). v2.13.18 (2026-12-28): FAB signs in through Epic's account switcher in runs (#223) and in the panel's `checkLogin()`; Joybuy login buttons found by `data-exp` tracking id, login wait checks the URL path, not `returnUrl` (#224), captcha path untested. v2.13.17 (2026-12-28): Sessions card rechecked after a manual run that signs in (#221); Steam skips already-notified Key Giveaways (#222). v2.13.16 (2026-12-28): Epic phrases moved to one file per language, 14 languages (`src/locales/epic/*.js`, combined by `src/locales/epic.js`, docs/TRANSLATIONS.md), built on PR #220; no real claim seen yet on this code, checkout wording confirmed only for en/de/es, EU right-of-withdrawal button text missing for fr/it/pl. v2.13.15 (2026-12-26): panel cookie import window, its parts and button renamed so ad blocker cookie-notice lists (AdGuard `###cookieModal`) don't hide it (#219). v2.13.14 (2026-12-24): Prime `dumpHeaderMissing()`: when Luna shows neither the sign-in button nor the account name after a reload, save a screenshot + log address, title, visible buttons/links (tag, aria-label), hidden "Sign in" count and page text, then a clear error (#218; diagnostic only, `button:has-text("Sign in")` in prime-gaming.js + sites.js checkLogin unchanged until a report shows the real element). v2.13.13 (2026-12-22): PR #215 merged (NinjaArmy36): MS closes the "About <section>" react-aria dialog (`section[role=dialog]:visible`, `src/ms-dom.js closeNewUiDialog`) after expanding a collapsed section + on card-click retry, right-edge toggle click (#213); entrypoint no longer `chown -R` data/ — a find changes only non-PUID:PGID entries and prunes fgc-owned Chromium cache dirs, `launchContext` caps `--disk-cache-size` at 100 MB (#217, 5+ min starts killed by healthcheck). v2.13.12 (2026-12-21): MS new-UI sections rendered as collapsed react-aria Disclosures (panel `hidden="until-found"`, unlabelled `button[slot="trigger"]`) are expanded via the panel's `aria-controls` trigger, keyed off the panel's `hidden` attr (not aria-expanded); card click failures log Playwright's last call-log step (`clickErrorDetail`) (#213, NinjaArmy36). v2.13.11 (2026-12-18): panel `syncLiveSiteUrls()` refreshes `cfg.pg_base_url` from `describeConfig()` before cookie import / Check / login browser / `/api/state`, so a Luna base URL saved in Settings (e.g. luna.amazon.co.uk) applies without a restart; Prime cookie mismatch error names the Amazon store and points at the setting (#211). v2.13.10 (2026-12-18): Steam run summary reports `failed` (was missing entirely) + notify trigger matches `failed: <reason>`. v2.13.9 (2026-12-18): Epic per-game `failed: <reason>` statuses (CTA never loaded, nav transient, age gate) now count in the run summary failed total + trigger the action notification (`isFailedStatus`); they were logged ✗ but reported failed=0. v2.13.8 (2026-12-18): Epic GamerPower loop queues only /p/ or /bundles/ product URLs (`src/epic-url.js`), mobile giveaways resolved to the /mobile landing page and failed `CTA never loaded` (#210, fix by amphoterism). v2.13.7 (2026-12-16): AE missions open the Earn more coins panel to load the list (PR #209, isthevao). v2.13.6 (2026-12-16): MS session check, missing ME widget + `"balance":"$undefined"` in the rewards.bing.com RSC = logged out, numeric balance = logged in (#203/#202). v2.13.5 (2026-12-16; writable layer 387MB → 125kB): entrypoint fixes from #207/#208 (thedavidweng) — chmod -R of ms-playwright only when fgc cannot read/exec it (was copying ~390MB into the overlay upper layer every start), vncserver `-noxstartup` + ratpoison launched after xdpyinfo succeeds (TurboVNC 1s xstartup race + autokill took Xvnc down), background ratpoison retry up to 10 min when X needs >30s. v2.13.4 (2026-12-15): Joybuy ported from #206 (Blackbol) — JOYBUY_NAV retry on transport errors, redesigned-login native clicks (whole-label, visible), card-text signed state via CARD_SIGNED_RX (card only, exact phrases); untested live (no Joybuy account). v2.13.3 (2026-12-15): Minimal dark greys pinned to the #204 design (#205, thedavidweng); image build downloads Chromium in a native-arch `browsers` stage (PLAYWRIGHT_HOST_PLATFORM_OVERRIDE) because arm64 downloads under QEMU ECONNRESET; low-memory troubleshooting note (#181 closed, OOM-killer). v2.13.2 (2026-12-14): Sessions_Encrypted also blanked in the shared profile (Chrome 158+ tab restore, ported from #191). v2.13.1 (2026-12-14): built-in themes vary accents (Daylight blue, Catppuccin mauve, Minimal dark grey status text), new `--ok-text` "Status text" anchor. v2.13.0 (2026-12-14): panel themes — Settings → Appearance picker / editor / CSS themes, every color/font/size/radius a CSS variable (`src/panel/theme-tokens.js`, `theme-derive.js` OKLCH derivation from 9 anchors, `theme-store.js` built-ins + `data/themes/`, `appearance-client.js`), built-ins Default/Minimal dark/Daylight/Catppuccin Frappé/Gruvbox Material, `?theme=default` escape hatch, docs/THEMES.md; prompted by #204 (thedavidweng). Default look verified pixel-identical vs main via screenshot harness. v2.12.48 (2026-12-14): collapsed Sessions glyph colors. v2.12.47 (2026-12-14): Fanatical watcher reads homepage promotions API (`src/fanatical-parse.js`; old /en/free-games-keys is 404). v2.12.46 (2026-12-12): Epic region-lock page ("unavailable for your platform or region", GamerPower games not sold in the account's region) detected during the CTA wait → skip `unavailable in your region` instead of `CTA never loaded` failure (`src/epic-region.js`, #200). v2.12.45 (2026-12-11, live): Humble summary `on page` = all priced products (was free count). v2.12.44 (2026-12-11): Humble watcher reads store-front product cards (`src/humble-parse.js`) after Humble's Next.js store rebuild killed /store/search + /store/api/search, explicit `baselined` flag in humble-bundle-watch.json; Epic `dumpCtaMissing()` screenshot + page dump when the Get button never loads (#200). v2.12.43 (2026-12-10; builds were workflow_dispatch after another "Actions disabled" block, Chris cleared it): Epic holiday mystery games use productSlug instead of the placeholder `holidaysale-mysterygameN` urlSlug, unrevealed ones skipped (#200, fix by amphoterism). v2.12.42 (2026-12-10): failed-apprise / network diagnostics recorded before v2.12.38 are re-flagged transient at startup + banner skips them by message; runner sub-section names (Mobile/Desktop/Steam Points Shop) map to site ids via SECTION_SITE_ALIASES so success sweeps clear them (#199). v2.12.41 (2026-12-08): FAB owned check no longer fooled by "Saved in My Library" badges on other listings' cards (visible Buy now/Add to My Library = not owned; claim-confirm + free badge scoped via `src/fab-dom.js`, #154). v2.12.40 (2026-12-06): entrypoint `chmod go-w /etc/turbovncserver-security.conf` (TurboVNC 3.3.2 refuses group/world-writable config, Unraid presents it 777, #197). v2.12.39 (2026-12-04): Joybuy check-in on the redesigned page (CheckInCard/CalenderCard, "Pointer" button, no checkInState in source; disabled button = signed, balance/button change confirms the click, #192). v2.12.38 (2026-12-03): Joybuy logs page state + screenshot when check-in state is unknown (#192/#193); failed apprise delivery no longer raises the report banner (`isNotifyDeliveryErrorMessage`, notify pill) and the apprise argv is redacted whatever the scheme (#194-#196). v2.12.37 (2026-11-19, live): MS_RUN_WITH_MAIN_CHAIN no longer overrides LOOP/START_TIME (chain follows the user's schedule, MS inline with MS_SKIP_WINDOW=1; runWithMainChain live-read), new opt-in `START_JITTER` random start delay (#189). v2.12.36 (2026-11-19, live): opt-in `EG_NOTIFY_ONLY` (Epic finds free games + notifies, never clicks Get, #187); panel PRIME_PENDING_TERMINAL_RX no longer treats GOG `retries exhausted` as terminal (runner kept notifying, Alerts hid them, #188/#155). v2.12.35 (2026-11-15, live; builds were workflow_dispatch after a temporary "Actions disabled" block). GHCR pruned to 2.12.21+ the same day — never delete untagged versions blindly, they are the per-arch parts of multi-arch tags. Shared profile `data/browser` now keeps session cookies (`src/profile-prefs.js`, restore_on_startup=1 + Sessions as empty file, #183); Epic screenshots best-effort 15s; scheduler day-mask steps daily + MS window change repicks today (#184); AliExpress logged-out detect by `aecoin-loginButton` class (#185). v2.12.34 (2026-11-10). MS Rewards: per-search wall-clock watchdog (`withWatchdog`, 4 min) — a wedged renderer hung search #30 for 12h with Playwright's 60s timeout never firing (#181); watchdog hit aborts searches, `Target crashed` now fatal, context.close bounded 30s. v2.12.33 (2026-11-06). Epic: once a captcha is seen, checkout steps (iframe wait, Add-to-library click, `claimSuccessRace`) re-run via `withCaptchaGrace` for up to `EG_CAPTCHA_WAIT_MIN` (default 3) instead of failing at the 60s step timeout. v2.12.32 (2026-11-06). Ported sellwanger's closed-unmerged PR #178: Prime Legacy Games link by href + code saved first, external claim click = one combined `.or()` locator (pre-click settled check structural markers only), per-game try/catch, bounded scroll/screenshots/DLC; Epic captcha retry locale-portable, side watchers 30s (`SIDE_WAIT`), CTA 30s + one reload, fetch timeouts. v2.12.31 (2026-11-06). Epic: mature-content Continue click bounded to 15s; a disabled gate now skips that game (screenshot `_gate_`) instead of killing the whole Epic run (#180). v2.12.30 (2026-11-02). Merged PR #177 (isthevao): AliExpress optional coin-page reads capped at 3s (was ~3 min idle/run); opt-in `AE_MISSIONS` does coin-paying browse missions + daily quiz (`src/aliexpress-missions.js`, test/aliexpress-missions.js). v2.12.29: log.skip renders a dim `–` instead of red ✗ (✗ reserved for real failures; panel LEADING_MARKERS_RE gains `–•`). v2.12.28: MS new-UI card diagnostic re-queries via `page.locator(selector).nth(i)` — evaluate() on a detached handle rejected inside patchright (DOM.describeNode) as an unhandled rejection and killed the MS run (10-27). v2.12.27 (2026-11-02). Epic: Free Now tile wait now `.first().waitFor({state:'attached'})` — `.last().waitFor()` (visible) timed out on a present, visible tile since ~10-30, so every run waited the full timeout and falsely logged "No free games available in your region"; warning now only when page + API both empty. v2.12.26: wait capped 15s when promotions API answered, API-only free slugs appended to the claim list, GamerPower dedupe by slug. v2.12.25 (2026-11-02). Epic: frame-agnostic `isCaptchaShowing()` catches the pre-checkout "One more step" hCaptcha wall (checkout iframe never loads), pushes solve-now, joins in-run captcha retry; retry pass also pushes on a repeat captcha. v2.12.24 (2026-10-31). MS Rewards: Playwright TimeoutError now recoverable in `isRecoverableMsNavError`, dashboard reloads use domcontentloaded, card/bonus passes can't skip searches, notify flags an early-stopped desktop session (#175). Prime: missing external code → `claimed, code not found` + continue instead of AggregateError killing the run (#174). v2.12.23 (2026-10-28): Epic runner + checkLogin click the remembered account on Epic's account switcher (`resumeEpicAccountSwitcher`, `[role=button][data-account-id]`, #163); cookie fallback counts EPIC_SESSION_AP. v2.12.22: Joybuy daily JoyPoints check-in (PR #166, Blackbol; registry `joybuy` claimOrder 5.5, opt-in). v2.12.21: Rejected Epic session reason now includes Epic's errorCode (`accountProbeErrorCode`, #163). v2.12.20: Settings array inputs (quality.appliesTo) split on /[,s]+/ after the PANEL_HTML double escape pass, so epic-games/steam never saved (#173); now /[, ]+/. v2.12.19: websockify started without `-D` (daemonize closes fds up to hard RLIMIT_NOFILE, ~1e9 on LXC = 10+ min dead noVNC, #172); logs to data/websockify.log. v2.12.18: AliExpress redesigned coin page: checked-in state markers (`aecoin-today-checked` / `aecoin-isTodayChecked`, need `.first()`), balance from `query.user.coin.num` (#170/#171). v2.12.17: Failed Epic cookie import now flags a missing `EPIC_SESSION_AP` (path /id session cookie that store-tab exports never include) and points at exporting from /id/api/account. v2.12.16: Epic Check/run now verify the session with Epic itself via read-only GET `/id/api/account` (200 live / 401 dead / else fall back to cookies), `src/epic-session.js`. v2.12.15: #160 Prime locale fixes. Check `package.json` and latest git tag.
- **Container:** `ghcr.io/feldorn/free-games-claimer:latest`, running from `~/docker/docker-compose.yml`. Compose service name = `free-games-claimer`.
- **Open PRs:** none. #221/#222 (Spectyy) merged 2026-12-28 as v2.13.17, #223/#224 (Spectyy) as v2.13.18. #220 (50P15, Spanish Epic labels) merged 2026-12-28 as v2.13.16, asked them to confirm a full es-ES claim. #215 (NinjaArmy36, MS About box) merged 2026-12-22 as v2.13.13 + our :visible follow-up. #209 (isthevao, AE missions) merged 2026-12-16 as v2.13.7. #203 (thedavidweng, MS session check) merged 2026-12-16 as v2.13.6 with our RSC-balance follow-up, closed #202. #208 (thedavidweng, entrypoint) merged 2026-12-16 as v2.13.5, #207 closed by it. #205 (thedavidweng, Minimal dark greys) merged 2026-12-15 as v2.13.3. #206 (Blackbol, Joybuy) closed 2026-12-15, ported with tightening as v2.13.4. #190/#191 (leandrobattochio, real Google Chrome) closed 2026-12-14: Chrome in the image (size + redistribution), AE low value, #191 goal unproven; Sessions_Encrypted fix ported as v2.13.2. #204 (thedavidweng redesign) closed 2026-12-14, superseded by the v2.13.0 theme system; their palette = Minimal dark. #178/#179 (sellwanger) self-closed within a minute on 2026-11-03 — opened here by mistake; #178 ported as v2.12.32, #179 was a rebrand of their copy. Sweeps must also list recently CLOSED PRs (`gh pr list --state all`), these were missed.
- **Open issues:** rolling. See `gh issue list --state open` and the 2-week close rule below. As of 2027-01-01: open #226 (atulrnt, Epic captcha on every claim, asked for v2.13.20 log + screenshots, → 2027-01-15), #225 (→ 2027-01-13), #212 (→ 2027-01-04). As of 2026-12-30: open #225 (mvicari, AliExpress session expired, login steps given, → 2027-01-13), #212 (→ 2027-01-04). As of 2026-12-28: open #212 only (→ 2027-01-04); #219 closed by reporter 12-28 (fix confirmed). As of 2026-12-26: open #219 (fixed v2.13.15, asked reporter to confirm, clock → 2027-01-09), #212 (→ 2027-01-04); #217 closed by reporter 12-25 (fix confirmed). As of 2026-12-24: open #217 (clock → 2027-01-05), #212 (→ 2027-01-04); #198/#199 closed not-planned 12-24 (2-week silent); no new issues; #218 (h1nnak, Prime, self-closed 12-23) = password changed, logged out, but the page's "Sign in" wasn't matched by our selector, cause unconfirmed. As of 2026-12-23: open #217, #212, #198, #199; #216 closed completed (expired Prime login, reporter confirmed), #214 closed by reporter, #213 closed by the #215 merge (collapsed path still unconfirmed live); #198/#199 approved to close not planned 12-24 if still silent. As of 2026-12-22: new #216 (Diego6696, Prime session expired, login steps given) + #217 (xh43k, slow startup, fixed v2.13.13, asked to confirm), clocks → 2027-01-05; #213 asked for collapsed-path lines on v2.13.13. As of 2026-12-21: open #213 (MS collapsed Daily set, fixed v2.13.12, asked NinjaArmy36 for first-run lines), #212 (TJWhiteStar, AliExpress session expired, login steps given), #214 (h1nnak, Epic region = account country, informational) — all clocks → 2027-01-04; #198/#199 (clock → 12-24). #210 closed completed 12-21 (fix confirmed live), #211 closed by reporter 12-19. #200 closed completed 12-18 (mystery game claimed live), #196 closed not-planned 12-18. As of 2026-12-03: #192 (Joybuy check-in state undetermined; #193 closed dup) + #196 (fl-99 apprise exit 1 from own apprise-api server; #194/#195 closed dup) open, replied 12-03; #189 closed not-planned 12-03 (2-week silent). (#181 closed not-planned 11-26, #180 11-20, both 2-week silent; #187/#188 closed by reporters 11-19). #186 (multi-account) closed not-planned 2026-11-17, see Declined features. #185 closed by reporter. #182 closed dup of #180; #183/#184 closed completed (v2.12.35); #174/#175 closed not-planned 2026-11-15 (2-week silent). #192 closed completed 12-06 (h1nnak confirmed v2.12.39 fix). Clocks: #196 → 12-17. #199 (jeeftor, legacy apprise entry still bannered) fixed v2.12.42, replied 12-10, clock → 12-24. #154 closed completed 12-10 (SkyDontFall confirmed v2.12.41). #200 (amphoterism, Epic mystery-game false failure) fixed v2.12.43, replied 12-10; h1nnak 12-11 reported unrelated `CTA never loaded` on 2 GamerPower games (region?), v2.12.44 captures it, replied 12-11, open until a mystery day passes (12-17), clock → 12-25. #201 (holiday-mode schedule override) closed not-planned 12-10, see Declined features. #198 (Sourceshard, Xbox watcher apprise→ntfy exit 1, v2.12.37) replied 12-10, clock → 12-24. #197 (Unraid TurboVNC 777) fixed in v2.12.40, closed by reporter leppermesiah 12-06 (confirmed clean start).
- **v2.12 backlog:** shipped as helper infrastructure only, awaiting live-account data collection. Plan file at `~/.claude/plans/v2.12-live-account-followups.md`.

## Operating model in one paragraph

You are working directly on Chris's repo. When you make a code change: edit locally → `git commit` (push to `main` via `git push origin main` when he asks) → tag `vX.Y.Z` → push tag → GHCR CI builds `:latest` and `:vX.Y.Z` images (~10-12 min) → Chris's compose auto-pulls or you run `docker compose pull free-games-claimer && docker compose up -d free-games-claimer` at `~/docker/`. Branch protection blocks force-push to `main`; use `git revert` if you need to undo something shipped. The user's docker daemon is on this same host — you can `docker` freely without SSH.

## Repo layout (post-PR #139, since 2026-08-04)

```
src/
  panel/panel.js         ← THE monolith. ~9500 lines. Panel HTTP server,
                           HTML template, scheduler loops, run orchestration.
                           Was `interactive-login.js` in the repo root pre-#139.
  platforms/             ← per-site runner scripts, spawned as child processes
    prime-gaming.js  epic-games.js  fab.js  gog.js  steam.js
    microsoft.js  ubisoft.js  aliexpress.js  fanatical.js
    humble-bundle.js  lenovo-gaming.js
    indiegala.js  psn-watcher.js  xbox-watcher.js  (all v2.11.0 new)
  sites.js              ← THE SITE REGISTRY. Single source of truth for every
                           service (id, script path, claimOrder, coverage badge,
                           configFields, checkLogin, defaultActive). Every panel
                           feature that touches "the list of services" reads
                           this. Adding a new site = one registry entry + one
                           runner file.
  config.js             ← flat `cfg` object built at module load from
                           env vars + data/config.json. Read via `import { cfg }`.
                           Beware stale snapshots — see landmine list.
  app-config.js         ← Settings-panel plumbing: describeConfig(),
                           patchConfig() writes data/config.json, schema.
  paths.js              ← DATA_DIR/ROOT_DIR/dataDir()/rootDir()/platformFile()
                           (PR #140). Zero local imports — safe for
                           bootstrap-cycle callers.
  util.js               ← notify(), log, jsonDb, matchKey, stripGpTail,
                           datetime, handleSIGINT, notifications-journal writer.
  browser.js            ← launchContext factory + gotoWithRetry helper.
  gamerpower.js         ← GamerPower + FGF discovery source loaders.
  freegamefindings.js   ← Reddit r/FreeGameFindings JSON API.
  discoveries.js        ← unified watcher-state loader for Discoveries tab
                           (folds watcher state files into aggregation pipeline).
  captcha.js            ← 2Captcha helper (opt-in; call sites not wired).
  pending-steam-keys.js ← Prime → Steam auto-redeem queue.
  github-watch.js       ← in-panel GitHub-reply alerts (v2.8.70).

test/                   ← minimal: currently just claim-cmd.js
docs/                   ← docs the panel and README link to
data/                   ← runtime state (mounted volume). NOT in repo.
```

## Key runtime data files (`data/` inside the container, bind-mounted from `~/docker/free-games-claimer/`)

- `config.json` — user's Settings-tab overrides
- `epic-games.json`, `gog.json`, `steam.json`, `prime-gaming.json`, `fab.json` — per-service claim DBs (`{user: {game_id: {title, status, time, ...}}}`)
- `scheduler-state.json` — main-chain last-completion timestamp + pause state
- `ms-schedule-today.json` — MS Rewards random-pick within today's window
- `discoveries-state.json` — user's ignore/manually-claimed markers
- `notifications-log.json` — v2.11.0+ notification journal (rolling 500)
- `pending-steam-keys.json` — Prime → Steam auto-redeem queue
- `*-watch.json` — per-watcher tracked-items state (indiegala, psn, xbox, fanatical, humble-bundle, lenovo-gaming, ubisoft)

## Release rhythm

1. **Edit + commit locally.** One clean commit per logical change, imperative subject, body explains why.
2. **`git push origin main`.** Branch-protected — no force-push. Use `git revert` to unshipped.
3. **`git tag vX.Y.Z && git push origin vX.Y.Z`.** ALWAYS tag releases — the update-check banner reads `/tags`, without a pushed tag users never see the update. Filed in `feedback_always_tag_releases`.
4. **Wait for GHCR builds.** Both `main` and the tag trigger separate ~10-12 min builds. `gh run list --limit 3` shows status. Watch with `gh run watch <id> --exit-status --interval 60 &` (backgrounded).
5. **Pull + recreate the local container** when green:
   ```
   cd ~/docker && docker compose pull free-games-claimer && docker compose up -d free-games-claimer
   sleep 6 && docker logs free-games-claimer 2>&1 | grep "Free Games Claimer v" | tail -1
   ```
6. **CHANGELOG entry required** for every user-visible change. `## What's new in X.Y.Z` at the top, explains the *why* not just the *what*.
7. **Version = single-sourced from `package.json`**. Never hardcode elsewhere. Filed in `feedback_single_version_source`.

## Issue queue workflow

Sweep with:
```
gh pr list --state all --limit 10 --json number,title,state,updatedAt   # closed-unmerged PRs too (#178 missed)
gh issue list --state open --json number,title,createdAt,comments --limit 40
gh issue list --state all --limit 12 --json number,title,state,author,createdAt,closedAt   # self-closed issues too (#218 missed)
gh api repos/feldorn/free-games-claimer/issues/comments?sort=created&direction=desc
gh api graphql -f query='query { repository(owner:"feldorn",name:"free-games-claimer") { discussions(first:20, orderBy:{field:UPDATED_AT,direction:DESC}) { nodes { number title updatedAt author{login} comments(last:1){nodes{author{login} createdAt}} } } } }'
```

**Sweeps MUST include Discussions.** `gh issue list` doesn't show them. Missed JxPv2's D#46 for 5 weeks by relying on issue-only sweeps. Filed in `feedback_sweep_includes_discussions`.

**2-week silent-reporter close rule (standing convention).** For each open issue, compute `daysSilent` from last non-`feldorn` comment (or issue creation if the reporter never replied). At 14 days silent, close with a wrap-up comment recapping the diagnosis and offering to re-open on recurrence. Use `--reason "not planned"` on `gh issue close`. When posting the close comment, ALWAYS include the specific diagnosis so the record survives and future duplicates can be de-duped. If OTHER users (not the original reporter) are actively engaged (see #127 with Steggl), the 2-week clock is against the ISSUE's staleness, not the original reporter's silence — evaluate whether the recent engagement is productive; if yes, don't close.

**When triaging a new report,** always check the reporter's account age via `gh api users/<login> --jq '{created_at, public_repos, followers}'`. Fresh throwaway accounts posting ZIP attachments = phishing pattern. Never open the attachment; minimize as SPAM via GraphQL if warranted. Filed in `feedback_verify_comment_authors`.

## Declined features (point new requests at these answers)

- **Multiple accounts per service in one container** — declined 2026-11-17 (#4, #186). Reasons: the whole panel assumes one account per service (Sessions, stale-session alerts, Stats, pending redeems, notifications, the shared `data/browser` profile), so it's a lot of complexity; several Epic accounts claiming back-to-back from one IP raises captcha/detection risk; only a handful of people have asked. Supported answer = one container per account, documented in README "Multiple accounts" (own volume + ports, untick Active on unused services, different `START_TIME`, own `BASE_PATH`/`PUBLIC_URL`). Close duplicates as not planned with a link to that section.
- **Branded Google Chrome in the image** — declined 2026-12-14 (#190, #191). Baking Chrome into every amd64 image costs a few hundred MB for an opt-in few use, and Google Chrome's terms don't clearly allow redistributing it in a public image (Playwright's images ship Chromium for this reason). Only reconsider as an on-demand download at container start into the data volume, gated by the opt-in, and only with more than one affected user.
- **Holiday mode / time-boxed schedule override** — declined 2026-12-10 (#201). The scheduler assumes daily runs, which already catch every daily Epic mystery game; a dated override + Schedule-tab UI + Epic-driven suggestions is a lot of surface for weekly-schedule users two weeks a year. Answer: tick every Start day for the sale.
- **Claiming permanently free (0 €) Epic DLCs / extras** — declined 2026-12-21 (#214, h1nnak, linked a mydealz "Epic Games Gratis-DLCs & Extras" collection thread). Reasons: most need the base game (Epic shows "Requires base game", already skipped); one checkout per add-on means far more hCaptcha + bot-detection exposure, which also endangers the weekly giveaways; no deadline, so nothing is missed by claiming by hand; no reliable source (Epic publishes no list, community threads are hand-kept, store search for 0 € add-ons is fragile). Time-limited DLC via GamerPower stays covered.

## Landmines (do not repeat these — file pointers in `~/.claude/projects/-home-chris-Projects-free-games-claimer/memory/`)

These have all bitten the codebase. Read the memory file before touching the corresponding surface:

- **PANEL_HTML is a giant backtick template literal** (`feedback_panel_html_no_backticks`). Regex escapes (`\d`, `\s`, `\/`) get eaten by template evaluation — double them (`\\d`, `\\s`, `\\/`). Bare backticks in comments or strings terminate PANEL_HTML early — Node crashes at import. Regex inside a client string building an HTML attribute goes through TWO escape passes (needs `\\\\s`, or avoid escapes; #173). Regressed 5 times so far.
- **`disabled` attribute means different things pre- vs post-click** (`feedback_disabled_state_context`). Pre-click = state signal (already-owned). Post-click = loading spinner. Never use `disabled` as a success signal in a post-click race.
- **Diagnostic-scanner `script` is a DISPLAY name, not a site id** (`feedback_diag_script_is_display_name`). `_currentSection` is captured from `─── Section (vN) ───` headers → `"Epic Games"`. `lastRunSuccess`, `sites.js`, per-service DBs all use kebab-case ids (`"epic-games"`). `toLowerCase()` does NOT bridge the gap. Use `_resolveSiteIdFromScript()` or the stored `siteId`. Broke Tier-2 auto-dismiss for 68 days (v2.8.78 → v2.12.5).
- **MS Store redeem is client-side buynowui, not the old PrepareRedeem API** (`project_ms_store_buynowui_flow`). Watch iframe URL slug transitions (`redeemnow` → `redeem-confirm` → `redeem-success`). Validation is silent — an invalid or consumed code just refuses to enable the Next button, no error network response to hook.
- **`PG_RETRY_PENDING` retry-path assumes consumed on silent refusal** (`project_pg_retry_pending_semantics`). `isRetry:true` + validation timeout + no body-text hint → mark `claimed and redeemed`. Do NOT tighten this to require explicit evidence — regresses the auto-heal for the common case. Fresh-code first attempt stays conservative.
- **Stale `cfg` in the panel** (`feedback_stale_cfg_use_describeconfig`). `cfg` is a module-load snapshot. Panel readers must live-read via `describeConfig().effective`. Subprocesses (spawned scrapers) are fine — they start with fresh `cfg`. Registry getters over `cfg` (Prime `loginUrl`) are stale in the panel too: refresh via `syncLiveSiteUrls()` (#211).
- **`stripGpTail` multi-word Giveaway variants** (`feedback_stripgptail_multi_word_giveaway`). Regex must accept `(Steam) Key Giveaway`, `(Epic Games) Beta Giveaway`, `Giveaways` (plural). Bug shape: silently missed dedupes.
- **No local shadows of shared helpers** (`feedback_no_local_shadow_of_shared_helper`). If `src/util.js` exports it, import it — never redefine locally. Silent divergence causes daily notify loops.
- **PANEL_HTML data via `${JSON.stringify(...)}`** (`feedback_panel_html_template_substitution`). Node-only symbols crash client JS. Wrap helper calls inside PANEL_HTML explicitly.
- **`Playwright error string is a comma-list literal**, not alternation form (`feedback_playwright_error_regex_traps`). Guard on `"Target page, context or browser has been closed"` verbatim + `"Target crashed"` for arm64 renderer.
- **Pushover strips HTML** (`feedback_pushover_bare_domains`). No `<a href>`. Put full URL as literal plain text. Use `"GOG"` not `"gog.com"` (auto-linkifies to homepage). Regressed 3+ times.
- **Sweep both code paths on locator fixes** (`feedback_check_both_code_paths`). Per-script `auth()` + `src/sites.js checkLogin()` are separate paths. Missed once, cost a follow-up v2.8.37.
- **`disabled` PANEL_HTML native `confirm()`/`alert()`/`prompt()`** (`feedback_no_native_confirm`). Auto-cancels under pop-up blockers / iframe / noVNC. Use custom modals.
- **`docker cp` doesn't reload the running panel** (`feedback_docker_cp_no_reload`). Files on disk ≠ in-memory Node module. Rebuild image or restart process. Syntax-check ≠ hot-patched.
- **Missed runs need manual recovery, not auto-fire** (`feedback_missed_runs_manual_recovery`). Past-target wakes mark missed and rely on user's manual trigger.
- **Notify-only over auto-claim for fragile UIs** (`feedback_notify_only_pattern`). New storefronts get watcher + apprise, not scripted claim.
- **Opt-in for changes affecting existing deploys** (`feedback_opt_in_for_existing_deploys`). Default = old behavior, env flag opts into the new.
- **Composite time inputs, not raw seconds** (`feedback_composite_time_inputs`). UI uses d/h/m boxes; storage stays seconds.
- **Schedule UI must match runtime** (`feedback_schedule_displays_match_runtime`). Don't show LOOP when MS-anchored; surface time+window always.
- **Independent timing → independent scheduler loops** (`feedback_independent_schedules`). No lock on shared state.
- **Aggregate log lines**, don't per-item spam mature libraries (`feedback_aggregate_log_verbosity`). Reserve ✗ for real failures.
- **stripGpTail must be shared helper**, and the panel had a local shadow that silently diverged for 6+ days causing a daily-notify loop — check both places (v2.10.1 fix).
- **Verify GraphQL discussion IDs same-session** (`feedback_verify_graphql_discussion_id`). Reused IDs leak comments to random repos.
- **Check jsconfig before removing @types/\*** (`feedback_check_jsconfig_before_removing_devdeps`). `checkJs:true` uses them even with no runtime import.
- **`data/browser` is ONE profile shared by Epic, Prime, GOG, Steam, FAB, Ubisoft, watchers, MS desktop** (AliExpress/Joybuy/mobile have their own). A per-site profile tweak is impossible: Prime/GOG launch it before Epic. Profile-level fixes go in `launchContext()` keyed on `cfg.dir.browser` (#183).
- **`gh issue list updatedAt` is ambiguous** (`feedback_issue_list_updated_ambiguous`). Always check actual last commenter, not just the timestamp.

## Key project-context files (also in memory dir)

- `project_upstream_state` — vogler resumed EG patches 2026-06-04 after 5-month gap; P-Adamiec Python Remaster is real; Discussion #587 is canonical v2.0.x rollup link.
- `project_phase0_engine_refactor` — engine refactor (issue #11) shipped, framework validated through 2.2.0; Humble + Fanatical added on new framework with zero engine touches.
- `project_issue2_slider` — v2.8.55 AliExpress slider awareness fix (`awaitUserCaptchaSolve`); downstream work gated on marker data.
- `project_ms_rewards_new_ui` — Tailwind rewrite (`#dailyset` on /dashboard, `#exploreonbing` on /earn), `.rotate-180` chevron for collapse state, `.bg-statusSuccessRewardsBg` for locale-portable completed detection, mobile earning REMOVED (skip pre-login via sessionSawNewUi from desktop).
- `project_claim_script_order` — Prime FIRST (its Prime→GOG/Epic/LG keys redeem same-day), MS LAST (internal wait-until-window). Ordered via `claimOrder` field in registry.
- `project_steam_db_and_dlc_guard` — Steam DB shape + DLC-without-base-game skip via `.game_area_dlc_bubble` (v2.8.77).
- `project_transient_diagnostic_filter` — v2.8.78 Tier-2. Count:1 + prior success → transientLikely, banner suppressed, auto-dismissed on next success.
- `project_gh_reply_alerts` — v2.8.70 anonymous REST poll by `github.username`, no PAT, silent no-op when unset.
- `project_alerts_and_diagnostic_flow` — 5 sections (Pending redeems / Stale sessions / Discoveries / GitHub replies / Errors) fed by `/api/alerts/summary` + `/api/diagnostics/list`.
- `project_v212_deferred` — MS quizzes/punch/streak + CAPTCHA wiring; plan file at `~/.claude/plans/v2.12-live-account-followups.md`.

## User's local infrastructure

- Compose file: `~/docker/docker-compose.yml` (66KB, multi-service stack). `free-games-claimer` service around line 1697.
- `.env` at `~/docker/.env` sourced by compose. Includes `DOCKER_DIR=/home/chris/docker`, `PUID`, `PGID`, `TZ`, `NOTIFY` (Pushover URL), `EG_*`, `PG_*` credentials.
- Data volume bind-mount: `/home/chris/docker/free-games-claimer/:/fgc/data`.
- Reverse proxy: SWAG at `media.feldorn.com/free-games/` (subfolder proxy). Config nuances filed in `reference_swag_subfolder` + `reference_npm_novnc_asset_caching`.
- Container name: `free-games-claimer`.

## Convention hits (do these on every session)

- **Never commit** the untracked `restart_claude.sh` at repo root. Stage files explicitly, not `git add .`. Filed in `project_feedback_file`.
- **Push to git for testing** — no long-lived local-only edits. Chris's live container pulls from `:latest`. Filed in `feedback_commit_and_push`.
- **Commit message body ends with `Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>`.**
- **Every release tags AND pushes the tag.** Users see the update-check banner only if a tag exists.
- **CHANGELOG entry** in same commit as the change.
- **Aggregate log lines** on repeat-every-run patterns (per `feedback_aggregate_log_verbosity`). Individual-item lines only when the item needs action.
- **`gh` for GitHub operations**, not curl to the REST API directly.

## Reference: current site registry (as of v2.11.9)

- Claimers (auto-claim): `prime-gaming` (order 2), `gog` (2.5), `epic-games` (3), `fab` (3.5), `steam` (4), `aliexpress` (5, deprecating).
- Watchers (notify-only): `ubisoft` (6), `humble-bundle` (7), `fanatical` (8), `psn-watcher` (8.3), `xbox-watcher` (8.4), `indiegala` (8.5).
- Points/coins: `microsoft` (9 — runs last because internal wait-until-window), `microsoft-mobile` (sub-service of microsoft).
- Watch-only scheduled: `lenovo-gaming` (10 — dynamic per-drop wakes).

## Reference: env vars added in v2.11.0

`PG_STEAM_AUTOREDEEM`, `INDIEGALA_ACTIVE`, `PSN_ACTIVE`, `XBOX_ACTIVE`, `INDIEGALA_PAGE_URL`, `CAPTCHA_PROVIDER`, `CAPTCHA_API_KEY`, `STEAM_POINTS_SHOP_WEEKLY`.

## Reference: env vars added in v2.12.x

`PG_RETRY_PENDING` (v2.12.3) — opt-in; re-attempts stuck MS Store / Xbox codes in `data/prime-gaming.json` after each Prime run. Requires both a `.env` entry AND a matching `- PG_RETRY_PENDING=${PG_RETRY_PENDING:-}` line in the compose file's `environment:` block (compose doesn't propagate `.env` implicitly).

## Session hygiene

- **Start of session:** read `project_current_status` memory FIRST — it's the rolling handoff doc with shipped version, in-flight forks, open issue queue, and recent decisions. Then `git status` for uncommitted work; `gh pr list && gh issue list` for anything new since the status snapshot.
- **Continuously during the session (not just at end):** update `project_current_status` on every ship, every issue close/open, every fork or background task spawned, every multi-turn decision. Also update this file's "Current live state" block when the shipped version, open-PR count, or landmine list changes. See `feedback_always_record_current_status`.
- **New landmine hit:** file it in memory AND add one bullet to the Landmines section here.
