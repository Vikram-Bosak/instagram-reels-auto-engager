# Changelog — Reels & Shorts Auto-Engager

Every release is tagged in Git so you can easily inspect changes or restore/revert to any previous version.

---

## v3.8 (Current)
- **Fix: Reliable Instagram & TikTok Commenting (`background.js`, `content.js`, `tiktok_content.js`)**:
  - Added a `MAIN`-world comment insertion helper (`MAIN_TYPE_COMMENT` / `insertCommentTextInMainWorld`) using native React `_valueTracker` syncing, `ClipboardEvent('paste')`, `document.execCommand`, `InputEvent('beforeinput')`, and React `onPaste` so Instagram (Lexical / React) and TikTok (Draft.js / React) comment editors actually receive typed text and enable the **Post** button — even when running in background tabs.
  - Removed `field.textContent += ch` corruption in `tiktok_content.js`, added placeholder clicking (`clickTikTokCommentPlaceholder`), enabled-state checks for TikTok's Post button (`isPostButtonEnabled`), and strict post verification so neither Instagram nor TikTok ever increments `Commented` unless the comment input actually clears/submits.
  - Fixed Instagram `findCommentInput()` (excluding search inputs and checking if the comment popup is already open before clicking the Comment icon) and `findPostButton()` (climbing past nested `<form>` wrappers up to 14 levels).
  - Increased `MAX_LOG_ENTRIES` to `1000` so multi-platform sessions never evict earlier comment logs.

---

## v3.7 (Tag `v3.7` — `f923138`)
- **Full 3-Platform Simultaneous Warm-Up (YouTube Shorts + Instagram Reels + TikTok)**:
  - Added full **TikTok** automation (`tiktok_content.js`) with Like, Save/Favorite, Follow, Comment, watch pacing, random gaps, blacklist, Captcha/safety block auto-stop, draggable HUD (`#tt-auto-engager-hud`), background tab keep-alive, and session-end pause lock.
  - Replaced single-tab `activeTabId` exclusion in `background.js` with per-platform `activeTabIds` (`pickTargetTabIds()` picks 1 YouTube + 1 Instagram + 1 TikTok tab simultaneously) so warming up all 3 platforms in the same browser no longer stops Instagram or TikTok when YouTube is running.
- **One-Click Niche Keyword Launcher (`🎯 Keyword Niche Warm-Up`)**:
  - Added `#nicheKeyword`, platform checkboxes (`YouTube Shorts`, `Instagram Reels`, `TikTok`), and `🚀 Open & Start` (`LAUNCH_KEYWORD_WARMUP`) in `panel.html` / `panel.js` / `background.js`.
  - Entering a keyword and clicking **Open & Start** opens/updates that topic across all selected platforms and automatically clicks into Shorts (`youtube_content.js`), Reels (`content.js`), and TikTok videos (`tiktok_content.js`) to begin playing and engaging hands-free.

---

## v3.6 (Tag `v3.6` — `1e03969`)
- **Movable / Draggable Floating Stats HUD (`content.js`, `youtube_content.js`)**:
  - Made the in-page floating stats pop-up box (`#ig-auto-engager-hud` and `#yt-shorts-auto-engager-hud`) freely draggable anywhere on the screen (`cursor: grab` / `⋮⋮` drag handle) so it never hides video content or timers.
  - Added automatic viewport clamping (including window resize) and persistent position storage (`ig_auto_hud_pos`, `yt_auto_hud_pos` in `chrome.storage.local`) while keeping the inline `⏸ Pause` / `▶ Resume` button clickable.

---

## v3.5 (Tag `v3.5` — `2507873`)
- **Fix: Video Still Playing After Session Completion**:
  - Added a `MAIN`-world media playback lock (`window.__autoEngagerStopLock`) inside `setTabKeepAlive(tabId, 'stop-lock')` in `background.js` that guards `HTMLMediaElement.prototype.play`, calls YouTube `#movie_player.pauseVideo()`, and mutes/pauses all `<video>`/`<audio>` elements immediately on session expiry or Stop.
  - Added `clickExplicitPauseIfPlaying()` to `youtube_content.js`, removed the `isOnShortsPage()` gate around `activatePauseLock()` in `stop()`, and added `canplay` / `loadeddata` capture listeners so newly buffered Reels/Shorts cannot auto-play after a session completes.
  - Restricted `onUserUnlockInteraction` in both `content.js` and `youtube_content.js` (and `MAIN`-world unlock) so clicking back into a tab or blank space never unlocks playback — only an explicit user click on the video/Play button or pressing `Space`/`k` unlocks it.
- **American English Default Comments**:
  - Replaced all Hindi/Hinglish strings in `PREBUILT_COMMENTS` (`background.js`) with 35 natural American English comments tailored for US Instagram Reels and YouTube Shorts audiences.
  - Added automatic one-time migration (`upgradeCommentListToEnglish`) in `initializeStorage` and `getSettings` (plus cleanup in `panel.js` `Load Prebuilt Comments`) so existing installations seamlessly upgrade legacy Hindi default comments to American English while keeping custom English comments intact.

---

## v3.4 (Tag `v3.4` — `a16411b`)
- **Fix: Background Tab Playback Slowdown & Stopping**:
  - Added a persistent MV3 `chrome.runtime.connect` (`keep-alive-port`) channel between content scripts (`content.js`, `youtube_content.js`) and `background.js`, auto-reconnecting every 24s before Chrome's 30s service worker timeout, plus a 30s `keepAlivePulse` alarm backup.
  - Upgraded `setTabKeepAlive(tabId, enabled)` (`world: 'MAIN'`) to keep `document.hasFocus()` returning `true`, suppress `focusout`/`blur`/`visibilitychange` while running, and manage an inaudible low-gain (`0.00005`) `AudioContext` oscillator (suspended immediately on Pause/Stop) to prevent Chromium background tab timer throttling and video track freeze.
  - Enforced `playbackRate = 1` and resumed playback on `waiting` / `stalled` / `pause` events while running, and switched `advanceReel` scroll behavior in `content.js` to `'auto'` when `document.hidden` is true so `requestAnimationFrame` throttling never stalls smooth scrolling.
- **GitHub Page & Direct Download**:
  - Created `docs/index.html` GitHub Pages landing page with extension feature list, installation guide, version history, and direct download link (`docs/downloads/instagram-reels-auto-engager-v3.4.zip`).

---

## v3.3 (Tag `v3.3` — `46f06bd`)
- **Accurate Watch Count & Zero Lost Increments**:
  - Wrapped `updateStats` and session stats resets in a promise mutex (`withStatsLock`) in `background.js` so concurrent `ACTION_TAKEN` updates never drop a reel/like/save/follow/comment count.
  - Updated `advanceReel` (`content.js`) and `advanceShort` (`youtube_content.js`) to avoid firing competing fallback scrolls in Method 3 and return whether advancement succeeded (`moved`).
  - Synced `reelCount` / `shortCount` and `hudReels` immediately upon swiping (including skipped/empty slots and across Pause/Resume or page reloads via `ig_auto_stats` sync) so the watch count stays accurate at every reel (`#8 -> #9 -> #10 ...`).
- **Background Tab Auto-Play Keep-Alive**:
  - Added `setTabKeepAlive(tabId, enabled)` (`world: 'MAIN'`) in `background.js` plus `KEEP_ALIVE_PING` every 2s so switching to another browser tab keeps the active Reel/Short playing and prevents `visibilitychange`/`blur` auto-pausing or background timer stalls while running.
  - Added capture-phase media watchdog (`activateKeepAlive`) in `content.js` and `youtube_content.js` to resume video playback and check `waitWithToken` deadlines automatically if throttled in a background tab.
- **Pause / Resume System on Specific Reel**:
  - Added `⏸️ Pause` / `▶️ Resume` controls in the Side Panel (`panel.html`, `panel.css`, `panel.js`) and inside the in-page floating HUD (`#hudPauseBtn` / `#ytHudPauseBtn`) backed by `TOGGLE_PAUSE` in `background.js`.
  - Pausing freezes the countdown timer (`pausedRemainingMs`), pauses playback without locking manual controls, keeps you on that exact reel/Short, and preserves all stats/logs/gaps so `Resume` continues counting seamlessly from where you left off.

---

## v3.2 (Tag `v3.2` — `b46c6d6`)
- **Version Tracking System**:
  - Updated extension manifest to `version: "3.2.0"` (`version_name: "v3.2"`).
  - Added visible `v3.2` badge in Side Panel header (`panel.html`), in-page HUD headers (`content.js`, `youtube_content.js`), Session Start log (`background.js`), and Copy All export header (`panel.js`).
  - Added `CHANGELOG.md` for version-by-version rollback tracking.
- **Fix: Watching Only / Actions Not Firing & Diagnostics**:
  - Replaced static `window.__igAutoEngagerLoaded` / `window.__ytShortsAutoEngagerLoaded` boolean guards with runtime-ID instance teardown (`destroyInstance()`), so reloading or updating the extension immediately replaces stale content scripts on open tabs without dead extension-context errors.
  - Fixed `TOGGLE_RUN` storage write order in `background.js` (reset `STATS` and `LOGS` before writing `STATE.isRunning = true`) so `storage.onChanged` startup logs cannot race with log clearing.
  - Added `settingsLoaded` guard in `panel.js` so settings cannot be saved over with pre-load DOM defaults if Start is clicked early.
  - Added `wantLike && !canLikeHere` logging and gap reset in both `content.js` and `youtube_content.js` so Like skips are always logged with the reel/Short URL instead of failing silently.
  - Hardened `findLikeButton` in `content.js` (scanning `[tabindex="0"]` and `svg[aria-label]`) and added `searchShortsButton` root fallback + `toggle-button-view-model button` / Hindi aria-label support in `youtube_content.js`.

---

## Prior Milestones (Pre-v3.2 Git History)
- `dc9c715`: Reset Session Stats, HUD counters, and Action Log to `0` when starting a new session (while keeping hourly safety limits).
- `302caaf`: Fixed false-positive closed Comments panel detection on YouTube Shorts so auto-open works reliably.
- `5b8258a`: Fixed double-swipe skipping (`waitUntilAdvanced` polling), kept YouTube Comments panel open after commenting, and restricted automation to a single active tab (`GET_TAB_IDENTITY`).
- `a52c39b`: Supported comma-separated, line-by-line, and quoted CSV comment uploads.
- `7a2dbb7`: Added one-click `📋 Copy All` and `🗑️ Clear` buttons beside Action Log with engaged video links summary.
- `739bdf6`: Fixed YouTube Shorts 2026 Comments panel footer (`Add a comment...`), Shadow DOM lookup, and Save button label detection.
- `82b7e62`: Added YouTube Shorts support (`youtube_content.js`) alongside Instagram Reels with clickable video links and pause-on-stop lock.
- `852368d`: Added clickable reel video links in Action Log for Like, Save, Follow, Comment, and Watched entries.
