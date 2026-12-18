// Background Service Worker for Instagram Reels & YouTube Shorts Auto-Engager
// Handles state management, session timer auto-stop, safety limits, stats, and side-panel integration.

const EXT_VERSION = (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version_name) || 'v3.8';

const STORAGE_KEYS = {
  SETTINGS: 'ig_auto_settings',
  STATS: 'ig_auto_stats',
  STATE: 'ig_auto_state',
  LIMITS: 'ig_auto_limits',
  DAILY: 'ig_auto_daily',
  LOGS: 'ig_auto_log'
};

const PREBUILT_COMMENTS = [
  "Best video 🔥",
  "Loved this! 🙌",
  "So accurate haha 😂",
  "This was actually really helpful 👌",
  "Amazing perspective ✨",
  "The editing on this is top notch 👏",
  "Watched this 3 times already lol",
  "Explained it perfectly 💯",
  "Saving this for later!",
  "Great content as always 👍",
  "Totally agree with this 👏",
  "This made my day ❤️",
  "Too good! 🔥🔥",
  "Needed to hear this today 🙌",
  "Such clean work 👌",
  "10/10 breakdown 💯",
  "Haha so true 😂",
  "Keep up the great work! 🚀",
  "Pure gold ✨",
  "Seriously underrated clip 🔥",
  "Next level creativity 👏",
  "Very well explained 👍",
  "Can't stop laughing at this 😂",
  "Spot on! 🎯",
  "Simple and effective 👌",
  "Quality content right here 💯",
  "Loved every second of this ✨",
  "Wait why is this so accurate 😂",
  "Glad this popped up on my feed 🙌",
  "No lie this actually helped a lot 👌",
  "Literally had to replay that twice 💯",
  "Instant save, this is gold 🔥",
  "Cleanest take I've seen all week 👏",
  "Respect the effort on this one 🙌",
  "Lowkey one of the best clips on here 🔥"
];

const LEGACY_HINDI_COMMENTS = new Set([
  "Bhai gazab video banayi hai 🔥",
  "Bahut sahi explanation bro! 👌",
  "Superb video brother 🙌",
  "Kamaal ka content hai bhai 👏",
  "Bilkul sahi baat kahi 💯",
  "Maza aa gaya dekh ke 😂🔥",
  "Ek number video! 👌",
  "Sahi baat hai bhai 👏",
  "Awesome reel! 🔥"
]);

function upgradeCommentListToEnglish(list) {
  const arr = Array.isArray(list) ? list.map(s => String(s).trim()).filter(Boolean) : [];
  if (arr.length === 0) return [...PREBUILT_COMMENTS];
  const hadLegacy = arr.some(c => LEGACY_HINDI_COMMENTS.has(c));
  if (!hadLegacy) return arr;
  const customOnly = arr.filter(c => !LEGACY_HINDI_COMMENTS.has(c) && !PREBUILT_COMMENTS.includes(c));
  return Array.from(new Set([...PREBUILT_COMMENTS, ...customOnly]));
}

const DEFAULT_SETTINGS = {
  // Session duration in minutes (Auto-stops when time is up)
  sessionDuration: 15,

  // Watch Time Percentage (Human Pacing)
  minWatchPercent: 25,
  maxWatchPercent: 80,
  scrollMin: 4000,
  scrollMax: 9000,

  // Action Probabilities (0 to 1)
  likeProbability: 0.6,
  saveProbability: 0.25,
  followProbability: 0.15,
  commentProbability: 0.1,

  // Action Gaps (Reels between actions)
  likeMinGap: 3,
  likeMaxGap: 8,
  saveMinGap: 5,
  saveMaxGap: 12,
  followMinGap: 8,
  followMaxGap: 25,
  commentMinGap: 10,
  commentMaxGap: 30,

  // Mutual Exclusivity (Natural behavior: like OR save OR comment)
  separateActions: true,

  // Hourly Safety Limits
  likeHourlyMax: 100,
  saveHourlyMax: 40,
  followHourlyMax: 15,
  commentHourlyMax: 30,

  blacklist: [],
  commentTexts: PREBUILT_COMMENTS,
  nicheKeyword: '',
  launchYoutube: true,
  launchInstagram: true,
  launchTiktok: true
};

const DEFAULT_STATS = {
  reelsWatched: 0,
  liked: 0,
  saved: 0,
  followed: 0,
  commented: 0,
  sessionStart: null
};

const RATE_LIMITED_ACTIONS = ['like', 'save', 'follow', 'comment'];
const DAILY_KEY_FOR = { reel: 'reels', like: 'likes', save: 'saves', follow: 'follows', comment: 'comments' };

let state = {
  isRunning: false,
  isPaused: false,
  startedAt: null,
  sessionEndAt: null,
  pausedRemainingMs: null
};

// Side Panel Configuration
if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    .catch((e) => console.error('Could not set side panel behavior:', e));
}

chrome.action.onClicked.addListener(async (tab) => {
  try {
    if (chrome.sidePanel && chrome.sidePanel.open) {
      await chrome.sidePanel.open({ windowId: tab.windowId });
    } else {
      await chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') });
    }
  } catch (e) {
    await chrome.tabs.create({ url: chrome.runtime.getURL('panel.html') });
  }
});

// Storage helper
async function initializeStorage() {
  const settings = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  if (!settings[STORAGE_KEYS.SETTINGS]) {
    await chrome.storage.local.set({
      [STORAGE_KEYS.SETTINGS]: { ...DEFAULT_SETTINGS, americanCommentsV35: true }
    });
  } else {
    const merged = { ...DEFAULT_SETTINGS, ...settings[STORAGE_KEYS.SETTINGS] };
    if (!merged.americanCommentsV35 || !merged.commentTexts || merged.commentTexts.length === 0) {
      merged.commentTexts = upgradeCommentListToEnglish(merged.commentTexts);
      merged.americanCommentsV35 = true;
    }
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: merged });
  }

  const stats = await chrome.storage.local.get(STORAGE_KEYS.STATS);
  if (!stats[STORAGE_KEYS.STATS]) {
    await chrome.storage.local.set({ [STORAGE_KEYS.STATS]: DEFAULT_STATS });
  }

  const storedState = await chrome.storage.local.get(STORAGE_KEYS.STATE);
  if (!storedState[STORAGE_KEYS.STATE]) {
    await chrome.storage.local.set({ [STORAGE_KEYS.STATE]: { isRunning: false, isPaused: false } });
  } else {
    state.isRunning = storedState[STORAGE_KEYS.STATE].isRunning || false;
    state.isPaused = storedState[STORAGE_KEYS.STATE].isPaused || false;
    state.startedAt = storedState[STORAGE_KEYS.STATE].startedAt || null;
    state.sessionEndAt = storedState[STORAGE_KEYS.STATE].sessionEndAt || null;
    state.pausedRemainingMs = storedState[STORAGE_KEYS.STATE].pausedRemainingMs || null;
  }
}

// Rolling 1-hour window pruner
function pruneTimestamps(timestamps) {
  const oneHourAgo = Date.now() - 60 * 60 * 1000;
  return (timestamps || []).filter(ts => ts > oneHourAgo);
}

async function readLimits() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.LIMITS);
  const data = res[STORAGE_KEYS.LIMITS] || {};
  return {
    like: pruneTimestamps(data.like || []),
    save: pruneTimestamps(data.save || []),
    follow: pruneTimestamps(data.follow || []),
    comment: pruneTimestamps(data.comment || [])
  };
}

async function writeLimits(limits) {
  await chrome.storage.local.set({ [STORAGE_KEYS.LIMITS]: limits });
}

async function getSettings() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.SETTINGS);
  const merged = { ...DEFAULT_SETTINGS, ...(res[STORAGE_KEYS.SETTINGS] || {}) };
  if (!merged.americanCommentsV35) {
    merged.commentTexts = upgradeCommentListToEnglish(merged.commentTexts);
    merged.americanCommentsV35 = true;
    await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: merged });
  }
  return merged;
}

function hourlyLimitFor(settings, actionType) {
  const toLimit = (val, fallback) => {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  if (actionType === 'like') return toLimit(settings.likeHourlyMax, DEFAULT_SETTINGS.likeHourlyMax);
  if (actionType === 'save') return toLimit(settings.saveHourlyMax, DEFAULT_SETTINGS.saveHourlyMax);
  if (actionType === 'follow') return toLimit(settings.followHourlyMax, DEFAULT_SETTINGS.followHourlyMax);
  if (actionType === 'comment') return toLimit(settings.commentHourlyMax, DEFAULT_SETTINGS.commentHourlyMax);
  return 0;
}

const MAX_LOG_ENTRIES = 1000;
async function readLogs() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.LOGS);
  return Array.isArray(res[STORAGE_KEYS.LOGS]) ? res[STORAGE_KEYS.LOGS] : [];
}

async function appendLog(action, detail, url) {
  const logs = await readLogs();
  const safeUrl = (typeof url === 'string' && /^https:\/\/((www|m|vm)\.)?(instagram\.com|youtube\.com|tiktok\.com)\//i.test(url)) ? url : '';
  logs.unshift({
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    time: new Date().toLocaleTimeString(),
    action: String(action || 'info'),
    detail: String(detail || ''),
    url: safeUrl
  });
  if (logs.length > MAX_LOG_ENTRIES) logs.length = MAX_LOG_ENTRIES;
  await chrome.storage.local.set({ [STORAGE_KEYS.LOGS]: logs });
  return logs;
}

let limitLock = Promise.resolve();
function withLimitLock(fn) {
  const next = limitLock.then(fn, fn);
  limitLock = next.catch(() => {});
  return next;
}

let statsLock = Promise.resolve();
function withStatsLock(fn) {
  const next = statsLock.then(fn, fn);
  statsLock = next.catch(() => {});
  return next;
}

function localDateString() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function readDaily() {
  const today = localDateString();
  const res = await chrome.storage.local.get(STORAGE_KEYS.DAILY);
  const data = res[STORAGE_KEYS.DAILY] || {};
  if (data.date !== today) {
    return { date: today, reels: 0, likes: 0, saves: 0, follows: 0, comments: 0 };
  }
  return data;
}

async function writeDaily(daily) {
  await chrome.storage.local.set({ [STORAGE_KEYS.DAILY]: daily });
}

async function getDailyQuotas() {
  const daily = await readDaily();
  return {
    tier: 'pro',
    quotas: {
      reels: { used: daily.reels || 0, limit: Infinity },
      likes: { used: daily.likes || 0, limit: Infinity },
      saves: { used: daily.saves || 0, limit: Infinity },
      follows: { used: daily.follows || 0, limit: Infinity },
      comments: { used: daily.comments || 0, limit: Infinity }
    }
  };
}

async function getQuota(actionType) {
  const settings = await getSettings();
  const limits = await readLimits();
  const timestamps = limits[actionType] || [];
  const limit = hourlyLimitFor(settings, actionType);
  const allowed = timestamps.length < limit;
  return { allowed, used: timestamps.length, limit };
}

function reserveAction(actionType) {
  return withLimitLock(async () => {
    const hourlyTracked = RATE_LIMITED_ACTIONS.includes(actionType);
    const dailyKey = DAILY_KEY_FOR[actionType];
    if (!hourlyTracked && !dailyKey) {
      return { allowed: false, used: 0, limit: 0, reason: 'unknown-action' };
    }

    const daily = await readDaily();
    const settings = await getSettings();
    let limits = null;
    let timestamps = null;
    let hourlyLimit = 0;

    if (hourlyTracked) {
      hourlyLimit = hourlyLimitFor(settings, actionType);
      limits = await readLimits();
      timestamps = limits[actionType];
      if (timestamps.length >= hourlyLimit) {
        await writeLimits(limits);
        return {
          allowed: false,
          reason: 'hourly',
          tier: 'pro',
          used: timestamps.length,
          limit: hourlyLimit,
          dailyUsed: dailyKey ? daily[dailyKey] : 0,
          dailyLimit: Infinity
        };
      }
    }

    if (hourlyTracked && limits) {
      timestamps.push(Date.now());
      await writeLimits(limits);
    }
    if (dailyKey) {
      daily[dailyKey] = (Number(daily[dailyKey]) || 0) + 1;
      await writeDaily(daily);
    }

    return {
      allowed: true,
      tier: 'pro',
      used: hourlyTracked ? timestamps.length : daily[dailyKey],
      limit: hourlyTracked ? hourlyLimit : Infinity,
      dailyUsed: dailyKey ? daily[dailyKey] : 0,
      dailyLimit: Infinity
    };
  });
}

function releaseAction(actionType) {
  return withLimitLock(async () => {
    const limits = await readLimits();
    const timestamps = limits[actionType];
    let released = false;
    if (timestamps && timestamps.length > 0) {
      timestamps.pop();
      await writeLimits(limits);
      released = true;
    }
    const dailyKey = DAILY_KEY_FOR[actionType];
    if (dailyKey) {
      const daily = await readDaily();
      if ((daily[dailyKey] || 0) > 0) {
        daily[dailyKey] -= 1;
        await writeDaily(daily);
      }
    }
    return released;
  });
}

function updateStats(actionType) {
  return withStatsLock(async () => {
    const res = await chrome.storage.local.get(STORAGE_KEYS.STATS);
    const stats = { ...DEFAULT_STATS, ...(res[STORAGE_KEYS.STATS] || {}) };
    if (actionType === 'reel') stats.reelsWatched = (stats.reelsWatched || 0) + 1;
    else if (actionType === 'like') stats.liked = (stats.liked || 0) + 1;
    else if (actionType === 'save') stats.saved = (stats.saved || 0) + 1;
    else if (actionType === 'follow') stats.followed = (stats.followed || 0) + 1;
    else if (actionType === 'comment') stats.commented = (stats.commented || 0) + 1;
    await chrome.storage.local.set({ [STORAGE_KEYS.STATS]: stats });
    return stats;
  });
}

const IG_TAB_URLS = ['https://*.instagram.com/*', 'https://instagram.com/*'];
const YT_TAB_URLS = ['https://*.youtube.com/*', 'https://youtube.com/*'];
const TT_TAB_URLS = ['https://*.tiktok.com/*', 'https://tiktok.com/*'];
const ALL_TARGET_URLS = [...IG_TAB_URLS, ...YT_TAB_URLS, ...TT_TAB_URLS];

function getPlatformForUrl(url) {
  if (typeof url !== 'string') return null;
  if (/^https:\/\/([^/]+\.)?youtube\.com\//i.test(url)) return 'youtube';
  if (/^https:\/\/([^/]+\.)?instagram\.com\//i.test(url)) return 'instagram';
  if (/^https:\/\/([^/]+\.)?tiktok\.com\//i.test(url)) return 'tiktok';
  return null;
}

function buildKeywordUrlForPlatform(platform, keyword) {
  const clean = String(keyword || '').trim();
  const q = encodeURIComponent(clean);
  if (platform === 'youtube') {
    return clean
      ? `https://www.youtube.com/results?search_query=${q}&sp=EgIYAQ%3D%3D`
      : 'https://www.youtube.com/shorts/';
  }
  if (platform === 'instagram') {
    return clean
      ? `https://www.instagram.com/explore/search/keyword/?q=${q}`
      : 'https://www.instagram.com/reels/';
  }
  if (platform === 'tiktok') {
    return clean
      ? `https://www.tiktok.com/search/video?q=${q}`
      : 'https://www.tiktok.com/foryou';
  }
  return '';
}

async function setTabKeepAlive(tabId, modeOrEnabled) {
  if (!tabId || !chrome.scripting || !chrome.scripting.executeScript) return;
  const mode = typeof modeOrEnabled === 'string'
    ? modeOrEnabled
    : (modeOrEnabled ? 'keep-alive' : 'neutral');
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: (targetMode) => {
        window.__autoEngagerKeepAlive = targetMode === 'keep-alive';
        window.__autoEngagerStopLock = targetMode === 'stop-lock';
        if (targetMode === 'stop-lock') {
          window.__autoEngagerStopLockTime = Date.now();
        }

        // Guard HTMLMediaElement.prototype.play once so site React/YouTube loops cannot auto-resume
        // playback after session completion until the user explicitly hits Play / Space / k.
        if (!window.__autoEngagerPlayGuarded) {
          window.__autoEngagerPlayGuarded = true;
          try {
            const origPlay = HTMLMediaElement.prototype.play;
            HTMLMediaElement.prototype.play = function(...args) {
              if (window.__autoEngagerStopLock) {
                try {
                  this.autoplay = false;
                  this.pause();
                } catch (e) {}
                return Promise.resolve();
              }
              return origPlay.apply(this, args);
            };
          } catch (err) {}
        }

        if (!window.__autoEngagerStopUnlockInstalled) {
          window.__autoEngagerStopUnlockInstalled = true;
          const onMainUnlock = (e) => {
            if (!window.__autoEngagerStopLock || !e || !e.isTrusted) return;
            if (Date.now() - (window.__autoEngagerStopLockTime || 0) < 600) return;
            const tgt = e.target;
            if (tgt && tgt.closest && tgt.closest('#ig-auto-engager-hud, #yt-shorts-auto-engager-hud, #tt-auto-engager-hud')) return;
            if (e.type === 'keydown') {
              if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
                window.__autoEngagerStopLock = false;
              }
            } else if (e.type === 'pointerdown') {
              if (tgt && tgt.closest && tgt.closest('video, [aria-label*="Play" i], .ytp-play-button, #shorts-player, [aria-label*="Pause" i]')) {
                window.__autoEngagerStopLock = false;
              }
            }
          };
          document.addEventListener('pointerdown', onMainUnlock, true);
          document.addEventListener('keydown', onMainUnlock, true);
        }

        // Lightweight near-silent WebAudio keep-alive prevents Chromium from throttling timers
        // or suspending background video playback when switching tabs.
        const syncAudioKeepAlive = () => {
          try {
            if (window.__autoEngagerKeepAlive) {
              if (!window.__autoEngagerAudioCtx) {
                const AudioCtx = window.AudioContext || window.webkitAudioContext;
                if (AudioCtx) {
                  const ctx = new AudioCtx();
                  const osc = ctx.createOscillator();
                  const gain = ctx.createGain();
                  osc.type = 'sine';
                  osc.frequency.value = 180;
                  gain.gain.value = 0.00005;
                  osc.connect(gain);
                  gain.connect(ctx.destination);
                  osc.start();
                  window.__autoEngagerAudioCtx = ctx;
                }
              }
              if (window.__autoEngagerAudioCtx && window.__autoEngagerAudioCtx.state === 'suspended') {
                window.__autoEngagerAudioCtx.resume().catch(() => {});
              }
            } else if (window.__autoEngagerAudioCtx && window.__autoEngagerAudioCtx.state === 'running') {
              window.__autoEngagerAudioCtx.suspend().catch(() => {});
            }
          } catch (err) {}
        };

        if (!window.__autoEngagerKeepAliveInstalled) {
          window.__autoEngagerKeepAliveInstalled = true;
          try {
            const docProto = Document.prototype;
            const origHiddenDesc = Object.getOwnPropertyDescriptor(docProto, 'hidden');
            const origVisDesc = Object.getOwnPropertyDescriptor(docProto, 'visibilityState');
            const origHasFocus = typeof document.hasFocus === 'function' ? document.hasFocus.bind(document) : null;
            if (origHiddenDesc && origHiddenDesc.get && origHiddenDesc.configurable) {
              Object.defineProperty(document, 'hidden', {
                configurable: true,
                get() {
                  if (window.__autoEngagerKeepAlive) return false;
                  return origHiddenDesc.get.call(document);
                }
              });
            }
            if (origVisDesc && origVisDesc.get && origVisDesc.configurable) {
              Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                get() {
                  if (window.__autoEngagerKeepAlive) return 'visible';
                  return origVisDesc.get.call(document);
                }
              });
            }
            if (origHasFocus) {
              document.hasFocus = function() {
                if (window.__autoEngagerKeepAlive) return true;
                return origHasFocus();
              };
            }
            const blockWhenActive = (e) => {
              if (window.__autoEngagerKeepAlive) {
                e.stopImmediatePropagation();
                syncAudioKeepAlive();
              }
            };
            document.addEventListener('visibilitychange', blockWhenActive, true);
            document.addEventListener('webkitvisibilitychange', blockWhenActive, true);
            window.addEventListener('blur', blockWhenActive, true);
            window.addEventListener('focusout', blockWhenActive, true);
            document.addEventListener('play', syncAudioKeepAlive, true);
          } catch (err) {}
        }

        syncAudioKeepAlive();

        if (targetMode === 'stop-lock') {
          try {
            const ytPlayer = document.querySelector('#movie_player');
            if (ytPlayer && typeof ytPlayer.pauseVideo === 'function') {
              ytPlayer.pauseVideo();
            }
          } catch (e) {}
          try {
            for (const m of document.querySelectorAll('video, audio')) {
              m.autoplay = false;
              m.muted = true;
              if (!m.paused) m.pause();
            }
          } catch (e) {}
        }
      },
      args: [mode]
    });
  } catch (e) {}
}

async function broadcastState(overrideType = null) {
  const stored = await chrome.storage.local.get([STORAGE_KEYS.STATE, STORAGE_KEYS.SETTINGS]);
  const stateObj = stored[STORAGE_KEYS.STATE] || {};
  const isRunning = stateObj.isRunning || false;
  const isPaused = stateObj.isPaused || false;
  const activeTabId = stateObj.activeTabId || null;
  const activeTabIds = Array.isArray(stateObj.activeTabIds) && stateObj.activeTabIds.length
    ? stateObj.activeTabIds
    : (activeTabId ? [activeTabId] : []);
  const settings = { ...DEFAULT_SETTINGS, ...(stored[STORAGE_KEYS.SETTINGS] || {}) };
  const stopReason = stateObj.reason || '';
  const shouldStopLock = !isRunning && !!stopReason;

  const tabs = await chrome.tabs.query({ url: ALL_TARGET_URLS });
  for (const tab of tabs) {
    const shouldRunHere = isRunning && (activeTabIds.length === 0 || activeTabIds.includes(tab.id));
    let msgType = 'STOP';
    if (shouldRunHere) {
      msgType = overrideType || (isPaused ? 'PAUSE' : 'START');
    }
    const mode = shouldRunHere
      ? (isPaused ? 'neutral' : 'keep-alive')
      : (shouldStopLock ? 'stop-lock' : 'neutral');
    setTabKeepAlive(tab.id, mode);
    chrome.tabs.sendMessage(tab.id, {
      type: msgType,
      isRunning: shouldRunHere,
      isPaused: shouldRunHere ? isPaused : false,
      stopLock: !shouldRunHere && shouldStopLock,
      reason: stopReason || null,
      activeTabId,
      activeTabIds,
      nicheKeyword: stateObj.nicheKeyword || settings.nicheKeyword || '',
      startedAt: stateObj.startedAt || null,
      sessionEndAt: stateObj.sessionEndAt || null,
      pausedRemainingMs: stateObj.pausedRemainingMs || null,
      settings
    }).catch(() => {});
  }
}

async function pickTargetTabIds() {
  const chosen = [];
  try {
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const allTabs = await chrome.tabs.query({ url: ALL_TARGET_URLS });
    for (const platform of ['youtube', 'instagram', 'tiktok']) {
      const activeMatch = activeTabs.find(t => t.id && getPlatformForUrl(t.url) === platform);
      if (activeMatch) {
        chosen.push(activeMatch.id);
        continue;
      }
      const platformTabs = allTabs.filter(t => t.id && getPlatformForUrl(t.url) === platform);
      if (platformTabs.length) {
        const preferred = platformTabs.find(t => /\/(reels|reel|shorts|explore|search|video|foryou)/i.test(t.url || '')) || platformTabs[0];
        if (preferred && preferred.id) chosen.push(preferred.id);
      }
    }
  } catch (e) {}
  return chosen;
}

async function pickTargetTabId() {
  const ids = await pickTargetTabIds();
  return ids.length ? ids[0] : null;
}

async function broadcastSettings(settings) {
  const tabs = await chrome.tabs.query({ url: ALL_TARGET_URLS });
  for (const tab of tabs) {
    chrome.tabs.sendMessage(tab.id, {
      type: 'SETTINGS_UPDATED',
      settings
    }).catch(() => {});
  }
}

// Session Timer Watchdog & Background Tab Keep-Alive: Checks every 2 seconds
async function checkSessionExpiry() {
  const storedState = await chrome.storage.local.get(STORAGE_KEYS.STATE);
  const currState = storedState[STORAGE_KEYS.STATE] || {};
  if (currState.isRunning && !currState.isPaused) {
    if (currState.sessionEndAt && Date.now() >= currState.sessionEndAt) {
      console.log('Session duration reached. Auto-stopping automation.');
      await chrome.storage.local.set({
        [STORAGE_KEYS.STATE]: {
          isRunning: false,
          isPaused: false,
          startedAt: null,
          sessionEndAt: null,
          pausedRemainingMs: null,
          reason: 'session-complete'
        }
      });
      state.isRunning = false;
      state.isPaused = false;
      state.startedAt = null;
      state.sessionEndAt = null;
      state.pausedRemainingMs = null;
      chrome.alarms.clear('sessionExpiry').catch(() => {});
      await appendLog('info', 'Session timer complete — auto-stopped.');
      await broadcastState();
      return;
    }
    const targetIds = Array.isArray(currState.activeTabIds) && currState.activeTabIds.length
      ? currState.activeTabIds
      : (currState.activeTabId ? [currState.activeTabId] : []);
    for (const tid of targetIds) {
      setTabKeepAlive(tid, 'keep-alive');
      chrome.tabs.sendMessage(tid, { type: 'KEEP_ALIVE_PING' }).catch(() => {});
    }
  }
}
setInterval(checkSessionExpiry, 2000);

// Alarm to prune hourly limits periodically, wake on session expiry, and pulse background tabs
chrome.alarms.create('pruneHourly', { periodInMinutes: 10 });
chrome.alarms.create('keepAlivePulse', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'pruneHourly') {
    withLimitLock(async () => {
      await writeLimits(await readLimits());
    });
  } else if (alarm.name === 'sessionExpiry' || alarm.name === 'keepAlivePulse') {
    checkSessionExpiry();
  }
});

// Persistent port listener keeps MV3 service worker & background tab synced cleanly
if (chrome.runtime && chrome.runtime.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== 'keep-alive-port') return;
    const pingTimer = setInterval(() => {
      try {
        port.postMessage({ type: 'PING', ts: Date.now() });
      } catch (e) {
        clearInterval(pingTimer);
      }
      checkSessionExpiry();
    }, 1500);
    port.onDisconnect.addListener(() => {
      clearInterval(pingTimer);
    });
    port.onMessage.addListener(() => {});
  });
}

async function insertCommentTextInMainWorld(tabId, targetId, text) {
  if (!tabId || !targetId || !chrome.scripting || !chrome.scripting.executeScript) {
    return { ok: false, reason: 'unavailable' };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async (tId, commentText) => {
        const el = document.querySelector('[data-ae-comment-target="' + tId + '"]');
        if (!el) return { ok: false, reason: 'target-not-found' };

        const readClean = (node) => {
          if (!node) return '';
          if (node.tagName === 'TEXTAREA' || node.tagName === 'INPUT') {
            return String(node.value || '').trim();
          }
          return String(node.innerText !== undefined ? node.innerText : (node.textContent || ''))
            .replace(/[\u200B-\u200D\uFEFF]/g, '')
            .trim();
        };

        const prefix = String(commentText || '').slice(0, Math.min(4, String(commentText || '').length)).toLowerCase();
        const isMeaningful = (val) => {
          if (!val) return false;
          const lower = val.toLowerCase();
          if (/^(add a comment|add comment|write a comment|टिप्पणी जोड़ें|कमेंट जोड़ें)\.{0,3}$/.test(lower)) return false;
          return (prefix && lower.includes(prefix)) || val.length >= Math.min(3, String(commentText || '').length);
        };

        const sleep = (ms) => new Promise(r => setTimeout(r, ms));
        try { window.focus(); } catch (e) {}
        try { el.focus(); el.click(); } catch (e) {}
        await sleep(80);

        if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          const prevVal = el.value || '';
          if (nativeSetter) nativeSetter.call(el, commentText);
          else el.value = commentText;
          if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
            el._valueTracker.setValue(prevVal === commentText ? '' : prevVal);
          }
          try {
            el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: commentText }));
          } catch (e) {}
          try {
            el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: commentText }));
          } catch (e) {
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
          el.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(100);
          const cur = readClean(el);
          return { ok: isMeaningful(cur), method: 'main-react-input', text: cur };
        }

        const placeCaret = () => {
          try {
            el.focus();
            const sel = window.getSelection();
            if (sel) {
              const range = document.createRange();
              const anchor = el.querySelector('span[data-text="true"], [data-offset-key], [data-contents="true"], p') || el;
              range.selectNodeContents(anchor);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          } catch (e) {}
        };

        // 1) ClipboardEvent('paste') — handled natively by Draft.js (TikTok) and Lexical (Instagram) even in unfocused tabs
        placeCaret();
        let pasteDt = null;
        try {
          pasteDt = new DataTransfer();
          pasteDt.setData('text/plain', commentText);
          el.dispatchEvent(new ClipboardEvent('paste', {
            clipboardData: pasteDt,
            bubbles: true,
            cancelable: true,
            composed: true
          }));
        } catch (e) {}
        await sleep(140);
        let cur = readClean(el);
        if (isMeaningful(cur)) return { ok: true, method: 'main-paste', text: cur };

        // 2) document.execCommand('insertText')
        placeCaret();
        try {
          document.execCommand('insertText', false, commentText);
        } catch (e) {}
        await sleep(110);
        cur = readClean(el);
        if (isMeaningful(cur)) return { ok: true, method: 'main-exec', text: cur };

        // 3) beforeinput + input (Lexical / Slate / ProseMirror)
        placeCaret();
        try {
          const dt2 = new DataTransfer();
          dt2.setData('text/plain', commentText);
          el.dispatchEvent(new InputEvent('beforeinput', {
            bubbles: true,
            cancelable: true,
            composed: true,
            inputType: 'insertText',
            data: commentText,
            dataTransfer: dt2
          }));
          el.dispatchEvent(new InputEvent('input', {
            bubbles: true,
            cancelable: false,
            composed: true,
            inputType: 'insertText',
            data: commentText
          }));
        } catch (e) {}
        await sleep(120);
        cur = readClean(el);
        if (isMeaningful(cur)) return { ok: true, method: 'main-beforeinput', text: cur };

        // 4) Direct React onPaste prop invocation if DOM synthetic paste was ignored
        try {
          const dt3 = pasteDt || new DataTransfer();
          if (!pasteDt) dt3.setData('text/plain', commentText);
          const candidates = [el, el.parentElement, el.closest('[data-e2e="comment-input"]')].filter(Boolean);
          for (const node of candidates) {
            const propsKey = Object.keys(node).find(k => k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$'));
            const props = propsKey ? node[propsKey] : null;
            if (props && typeof props.onPaste === 'function') {
              placeCaret();
              props.onPaste({
                clipboardData: dt3,
                target: el,
                currentTarget: node,
                preventDefault() {},
                stopPropagation() {},
                nativeEvent: { clipboardData: dt3 }
              });
              await sleep(140);
              cur = readClean(el);
              if (isMeaningful(cur)) return { ok: true, method: 'main-react-onpaste', text: cur };
            }
          }
        } catch (e) {}

        return { ok: false, reason: 'insert-did-not-update-dom', text: readClean(el) };
      },
      args: [targetId, String(text || '')]
    });
    return (results && results[0] && results[0].result) || { ok: false, reason: 'no-result' };
  } catch (e) {
    return { ok: false, reason: String(e && e.message || e) };
  }
}

// Message listener
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === 'ACTION_TAKEN') {
        const updatedStats = await updateStats(message.action);
        if (message.detail) {
          await appendLog(message.action, message.detail, message.url);
        }
        sendResponse({ success: true, stats: updatedStats });
      }
      else if (message.type === 'LOG_EVENT') {
        await appendLog(message.action || 'info', message.detail || '', message.url);
        sendResponse({ success: true });
      }
      else if (message.type === 'CLEAR_LOGS') {
        await chrome.storage.local.set({ [STORAGE_KEYS.LOGS]: [] });
        sendResponse({ success: true });
      }
      else if (message.type === 'RELEASE_ACT') {
        const released = await releaseAction(message.action);
        sendResponse({ released });
      }
      else if (message.type === 'CAN_ACT') {
        const quota = await reserveAction(message.action);
        sendResponse(quota);
      }
      else if (message.type === 'REQUEST_STATE') {
        await checkSessionExpiry();
        const settings = await getSettings();
        const stats = await chrome.storage.local.get(STORAGE_KEYS.STATS);
        const storedState = await chrome.storage.local.get(STORAGE_KEYS.STATE);
        const currentStateObj = storedState[STORAGE_KEYS.STATE] || {};
        const logs = await readLogs();

        const likeQuota = await getQuota('like');
        const saveQuota = await getQuota('save');
        const followQuota = await getQuota('follow');
        const commentQuota = await getQuota('comment');
        const daily = await getDailyQuotas();

        let remainingSeconds = 0;
        if (currentStateObj.isRunning) {
          if (currentStateObj.isPaused) {
            remainingSeconds = Math.max(0, Math.floor((currentStateObj.pausedRemainingMs || 0) / 1000));
          } else if (currentStateObj.sessionEndAt) {
            remainingSeconds = Math.max(0, Math.floor((currentStateObj.sessionEndAt - Date.now()) / 1000));
          }
        }

        sendResponse({
          version: EXT_VERSION,
          isRunning: currentStateObj.isRunning || false,
          isPaused: currentStateObj.isPaused || false,
          pausedRemainingMs: currentStateObj.pausedRemainingMs || null,
          startedAt: currentStateObj.startedAt || null,
          sessionEndAt: currentStateObj.sessionEndAt || null,
          remainingSeconds,
          sessionComplete: currentStateObj.reason === 'session-complete',
          stopReason: currentStateObj.reason || null,
          stats: { ...DEFAULT_STATS, ...(stats[STORAGE_KEYS.STATS] || {}) },
          settings,
          logs,
          likeAllowed: likeQuota.allowed,
          saveAllowed: saveQuota.allowed,
          followAllowed: followQuota.allowed,
          commentAllowed: commentQuota.allowed,
          likeQuota,
          saveQuota,
          followQuota,
          commentQuota,
          tier: 'pro',
          dailyQuotas: daily.quotas
        });
      }
      else if (message.type === 'GET_TAB_IDENTITY') {
        sendResponse({ tabId: sender && sender.tab ? sender.tab.id : null });
      }
      else if (message.type === 'MAIN_TYPE_COMMENT') {
        const tabId = sender && sender.tab ? sender.tab.id : null;
        const result = await insertCommentTextInMainWorld(tabId, message.targetId, message.text);
        sendResponse(result);
      }
      else if (message.type === 'GET_TIER') {
        sendResponse({ tier: 'pro', freeSessionMaxMinutes: 0 });
      }
      else if (message.type === 'TOGGLE_PAUSE') {
        const storedState = await chrome.storage.local.get([STORAGE_KEYS.STATE, STORAGE_KEYS.STATS]);
        const currState = storedState[STORAGE_KEYS.STATE] || {};
        if (!currState.isRunning) {
          sendResponse({ isRunning: false, isPaused: false, error: 'No active session to pause' });
          return;
        }
        const currStats = { ...DEFAULT_STATS, ...(storedState[STORAGE_KEYS.STATS] || {}) };
        const willPause = !currState.isPaused;
        const activeTabIds = Array.isArray(currState.activeTabIds) && currState.activeTabIds.length
          ? currState.activeTabIds
          : (currState.activeTabId ? [currState.activeTabId] : await pickTargetTabIds());
        const activeTabId = currState.activeTabId || activeTabIds[0] || null;

        if (willPause) {
          const remainingMs = Math.max(1000, (currState.sessionEndAt || Date.now()) - Date.now());
          state.isRunning = true;
          state.isPaused = true;
          state.sessionEndAt = null;
          state.pausedRemainingMs = remainingMs;
          chrome.alarms.clear('sessionExpiry').catch(() => {});

          await chrome.storage.local.set({
            [STORAGE_KEYS.STATE]: {
              ...currState,
              isRunning: true,
              isPaused: true,
              activeTabId,
              activeTabIds,
              sessionEndAt: null,
              pausedRemainingMs: remainingMs,
              reason: 'paused'
            }
          });
          await appendLog('info', `Paused at #${currStats.reelsWatched || 0} (${Math.ceil(remainingMs / 1000)}s left)`, message.url || '');
          await broadcastState('PAUSE');
          sendResponse({ isRunning: true, isPaused: true, pausedRemainingMs: remainingMs });
        } else {
          const remainingMs = Math.max(1000, Number(currState.pausedRemainingMs) || (Math.max(1, Number(currState.durationMins) || 15) * 60 * 1000));
          const newEndAt = Date.now() + remainingMs;
          state.isRunning = true;
          state.isPaused = false;
          state.sessionEndAt = newEndAt;
          state.pausedRemainingMs = null;
          chrome.alarms.create('sessionExpiry', { when: newEndAt });

          await chrome.storage.local.set({
            [STORAGE_KEYS.STATE]: {
              ...currState,
              isRunning: true,
              isPaused: false,
              activeTabId,
              activeTabIds,
              sessionEndAt: newEndAt,
              pausedRemainingMs: null,
              reason: null
            }
          });
          await appendLog('info', `Resumed session (continuing from #${currStats.reelsWatched || 0})`, message.url || '');
          await injectIntoOpenTabs();
          await broadcastState('RESUME');
          sendResponse({ isRunning: true, isPaused: false, sessionEndAt: newEndAt });
        }
      }
      else if (message.type === 'LAUNCH_KEYWORD_WARMUP') {
        const keyword = String(message.keyword || '').trim();
        const reqPlatforms = message.platforms || {};
        const useYt = reqPlatforms.youtube !== false;
        const useIg = reqPlatforms.instagram !== false;
        const useTt = reqPlatforms.tiktok !== false;
        const chosenPlatforms = [];
        if (useYt) chosenPlatforms.push('youtube');
        if (useIg) chosenPlatforms.push('instagram');
        if (useTt) chosenPlatforms.push('tiktok');
        if (!chosenPlatforms.length) chosenPlatforms.push('youtube', 'instagram', 'tiktok');

        const existingSettings = await getSettings();
        const updatedSettings = {
          ...existingSettings,
          nicheKeyword: keyword,
          launchYoutube: chosenPlatforms.includes('youtube'),
          launchInstagram: chosenPlatforms.includes('instagram'),
          launchTiktok: chosenPlatforms.includes('tiktok')
        };
        await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: updatedSettings });
        await broadcastSettings(updatedSettings);

        const durationMins = Math.max(1, Number(updatedSettings.sessionDuration) || 15);
        const startedAt = Date.now();
        const sessionEndAt = startedAt + durationMins * 60 * 1000;

        const allTabs = await chrome.tabs.query({ url: ALL_TARGET_URLS });
        const activeTabIds = [];
        for (const platform of chosenPlatforms) {
          const targetUrl = buildKeywordUrlForPlatform(platform, keyword);
          const existing = allTabs.find(t => t.id && getPlatformForUrl(t.url) === platform);
          try {
            if (existing && chrome.tabs.update) {
              const updated = await chrome.tabs.update(existing.id, { url: targetUrl });
              activeTabIds.push((updated && updated.id) || existing.id);
            } else if (chrome.tabs.create) {
              const created = await chrome.tabs.create({ url: targetUrl, active: activeTabIds.length === 0 });
              if (created && created.id) activeTabIds.push(created.id);
            }
          } catch (tabErr) {
            console.error('Failed opening platform tab:', platform, tabErr);
          }
        }
        const activeTabId = activeTabIds[0] || null;

        state.isRunning = true;
        state.isPaused = false;
        state.startedAt = startedAt;
        state.sessionEndAt = sessionEndAt;
        state.pausedRemainingMs = null;

        await withStatsLock(async () => {
          await chrome.storage.local.set({
            [STORAGE_KEYS.STATS]: { ...DEFAULT_STATS, sessionStart: startedAt },
            [STORAGE_KEYS.LOGS]: []
          });
        });
        chrome.alarms.create('sessionExpiry', { when: sessionEndAt });
        const labelKw = keyword ? `"${keyword}"` : 'Default feed';
        await appendLog('info', `Warm-up started (${EXT_VERSION}, ${durationMins}m) • ${labelKw} -> ${chosenPlatforms.join(', ')}`);

        await chrome.storage.local.set({
          [STORAGE_KEYS.STATE]: {
            isRunning: true,
            isPaused: false,
            activeTabId,
            activeTabIds,
            nicheKeyword: keyword,
            startedAt,
            sessionEndAt,
            pausedRemainingMs: null,
            durationMins,
            reason: null
          }
        });

        await injectIntoOpenTabs();
        await broadcastState();

        sendResponse({
          isRunning: true,
          isPaused: false,
          startedAt,
          sessionEndAt,
          durationMins,
          activeTabIds,
          launchedPlatforms: chosenPlatforms
        });
      }
      else if (message.type === 'TOGGLE_RUN') {
        const currentState = await chrome.storage.local.get(STORAGE_KEYS.STATE);
        const willRun = !(currentState[STORAGE_KEYS.STATE] || {}).isRunning;
        const settings = await getSettings();

        const durationMins = Math.max(1, Number(settings.sessionDuration) || 15);
        const startedAt = willRun ? Date.now() : null;
        const sessionEndAt = willRun ? (startedAt + durationMins * 60 * 1000) : null;
        const activeTabIds = willRun ? await pickTargetTabIds() : [];
        const activeTabId = activeTabIds[0] || null;

        state.isRunning = willRun;
        state.isPaused = false;
        state.startedAt = startedAt;
        state.sessionEndAt = sessionEndAt;
        state.pausedRemainingMs = null;

        if (willRun && sessionEndAt) {
          // Fresh session: reset Session Stats to 0 and clear old Action Log BEFORE updating state
          // so storage.onChanged listeners never race with log clearing.
          await withStatsLock(async () => {
            await chrome.storage.local.set({
              [STORAGE_KEYS.STATS]: { ...DEFAULT_STATS, sessionStart: startedAt },
              [STORAGE_KEYS.LOGS]: []
            });
          });
          chrome.alarms.create('sessionExpiry', { when: sessionEndAt });
          await appendLog('info', `Session started (${EXT_VERSION}, ${durationMins}m, ${activeTabIds.length} tab${activeTabIds.length === 1 ? '' : 's'})`);
        } else {
          chrome.alarms.clear('sessionExpiry').catch(() => {});
          await appendLog('info', 'Session stopped by user');
          await withStatsLock(async () => {
            const stats = await chrome.storage.local.get(STORAGE_KEYS.STATS);
            const currentStats = { ...DEFAULT_STATS, ...(stats[STORAGE_KEYS.STATS] || {}) };
            currentStats.sessionStart = null;
            await chrome.storage.local.set({ [STORAGE_KEYS.STATS]: currentStats });
          });
        }

        await chrome.storage.local.set({
          [STORAGE_KEYS.STATE]: {
            isRunning: willRun,
            isPaused: false,
            activeTabId,
            activeTabIds,
            nicheKeyword: settings.nicheKeyword || '',
            startedAt,
            sessionEndAt,
            pausedRemainingMs: null,
            durationMins,
            reason: willRun ? null : 'user-stopped'
          }
        });

        // Ensure content script is injected and ready in all open tabs
        await injectIntoOpenTabs();
        await broadcastState();

        sendResponse({
          isRunning: willRun,
          isPaused: false,
          startedAt,
          sessionEndAt,
          durationMins,
          activeTabIds
        });
      }
      else if (message.type === 'GET_STATS') {
        const stats = await chrome.storage.local.get(STORAGE_KEYS.STATS);
        sendResponse({ stats: stats[STORAGE_KEYS.STATS] || DEFAULT_STATS });
      }
      else if (message.type === 'SET_SETTINGS') {
        const existing = await getSettings();
        const merged = { ...DEFAULT_SETTINGS, ...existing, ...(message.settings || {}) };
        await chrome.storage.local.set({ [STORAGE_KEYS.SETTINGS]: merged });
        await broadcastSettings(merged);
        sendResponse({ success: true, settings: merged });
      }
      else if (message.type === 'GET_SETTINGS') {
        const settings = await getSettings();
        sendResponse({ settings });
      }
      else if (message.type === 'GET_PREBUILT_COMMENTS') {
        sendResponse({ comments: PREBUILT_COMMENTS });
      }
      else if (message.type === 'REQUEST_STOP' || message.type === 'ACTION_BLOCKED_DETECTED') {
        console.log('Stopping automation loop:', message.reason || 'manual/blocked');
        state.isRunning = false;
        state.isPaused = false;
        state.startedAt = null;
        state.sessionEndAt = null;
        state.pausedRemainingMs = null;
        chrome.alarms.clear('sessionExpiry').catch(() => {});

        await chrome.storage.local.set({
          [STORAGE_KEYS.STATE]: {
            isRunning: false,
            isPaused: false,
            startedAt: null,
            sessionEndAt: null,
            pausedRemainingMs: null,
            reason: message.reason || 'stopped'
          }
        });
        await appendLog(message.type === 'ACTION_BLOCKED_DETECTED' ? 'warn' : 'info', message.reason || 'Stopped');
        await broadcastState();
        sendResponse({ stopped: true });
      }
      else {
        sendResponse({ error: 'Unknown message type' });
      }
    } catch (err) {
      console.error('Background message error:', err);
      sendResponse({ error: err.message });
    }
  })();
  return true;
});

// Inject content script into any Instagram, YouTube, or TikTok tabs that are already open
function scriptFileForPlatform(platform) {
  if (platform === 'youtube') return 'youtube_content.js';
  if (platform === 'tiktok') return 'tiktok_content.js';
  return 'content.js';
}

async function injectIntoOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ALL_TARGET_URLS });
    await Promise.all(tabs.map(tab => {
      if (!tab.id || !tab.url) return Promise.resolve();
      const platform = getPlatformForUrl(tab.url);
      if (!platform) return Promise.resolve();
      return chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: [scriptFileForPlatform(platform)]
      }).catch(() => {});
    }));
  } catch (e) {
    console.error('Tab injection failed:', e);
  }
}

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    if (changeInfo.status !== 'complete' || !tab || !tab.url) return;
    const platform = getPlatformForUrl(tab.url);
    if (!platform) return;
    const stored = await chrome.storage.local.get(STORAGE_KEYS.STATE);
    const curr = stored[STORAGE_KEYS.STATE] || {};
    if (!curr.isRunning) return;
    const allowedIds = Array.isArray(curr.activeTabIds) && curr.activeTabIds.length
      ? curr.activeTabIds
      : (curr.activeTabId ? [curr.activeTabId] : []);
    if (allowedIds.length && !allowedIds.includes(tabId)) return;

    await chrome.scripting.executeScript({
      target: { tabId },
      files: [scriptFileForPlatform(platform)]
    }).catch(() => {});
    await broadcastState();
  });
}

chrome.runtime.onInstalled.addListener(() => {
  initializeStorage();
  injectIntoOpenTabs();
});

chrome.runtime.onStartup.addListener(() => {
  initializeStorage();
});
