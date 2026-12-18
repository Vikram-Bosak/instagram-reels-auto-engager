// Content script – runs on YouTube Shorts, automates watching, pacing, liking, saving, subscribing, and commenting

(function() {
  'use strict';

  const CURRENT_RUNTIME_ID = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) ? chrome.runtime.id : 'yt-local';
  const EXT_VERSION = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version_name) || 'v3.8';
  const prevInst = window.__ytShortsAutoEngagerInstance;
  if (prevInst && prevInst.runtimeId === CURRENT_RUNTIME_ID && prevInst.active) {
    console.log('[YouTube Shorts Auto-Engager] Already active in this tab.');
    return;
  }
  if (prevInst && typeof prevInst.destroy === 'function') {
    try { prevInst.destroy(); } catch (e) {}
  }

  let instanceDestroyed = false;
  let hudTimerInterval = null;
  let keepAliveInterval = null;
  let keepAliveListenersAttached = false;
  let keepAlivePort = null;
  let keepAliveReconnectTimer = null;
  console.log(`[YouTube Shorts Auto-Engager ${EXT_VERSION}] Content script initialized.`);

  let isRunning = false;
  let isPaused = false;
  let pauseLockActive = false;
  let pauseLockActivatedAt = 0;
  let pauseLockInterval = null;
  const mutedByLock = new WeakSet();
  let runToken = 0;
  let loopTimeout = null;
  let activeSleepResolve = null;
  let activeSleepCheck = null;
  let shortCount = 0;
  let sessionStartedAt = null;
  let sessionEndAt = null;
  let pausedRemainingMs = null;
  let cachedSettings = null;

  // Human pacing and action gap counters
  let shortsSinceLike = 0;
  let nextLikeGap = 3;
  let shortsSinceSave = 0;
  let nextSaveGap = 5;
  let shortsSinceFollow = 0;
  let nextFollowGap = 8;
  let shortsSinceComment = 0;
  let nextCommentGap = 10;

  const sessionCounts = { reels: 0, liked: 0, saved: 0, followed: 0, commented: 0 };

  const DEFAULTS = {
    sessionDuration: 15,
    minWatchPercent: 25,
    maxWatchPercent: 80,
    scrollMin: 4000,
    scrollMax: 9000,
    likeProbability: 0.6,
    likeMinGap: 3,
    likeMaxGap: 8,
    saveProbability: 0.25,
    saveMinGap: 5,
    saveMaxGap: 12,
    followProbability: 0.15,
    followMinGap: 8,
    followMaxGap: 25,
    commentProbability: 0.1,
    commentMinGap: 10,
    commentMaxGap: 30,
    separateActions: true,
    likeHourlyMax: 100,
    saveHourlyMax: 40,
    followHourlyMax: 15,
    commentHourlyMax: 30,
    blacklist: [],
    commentTexts: []
  };

  function numOr(val, fallback) {
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function normalizeSettings(raw) {
    const merged = { ...DEFAULTS, ...(raw || {}) };
    merged.sessionDuration = Math.max(1, numOr(merged.sessionDuration, 15));
    merged.minWatchPercent = Math.max(5, Math.min(95, numOr(merged.minWatchPercent, 25)));
    merged.maxWatchPercent = Math.max(merged.minWatchPercent, Math.min(100, numOr(merged.maxWatchPercent, 80)));

    merged.likeProbability = Math.max(0, Math.min(1, numOr(merged.likeProbability, 0.6)));
    merged.saveProbability = Math.max(0, Math.min(1, numOr(merged.saveProbability, 0.25)));
    merged.followProbability = Math.max(0, Math.min(1, numOr(merged.followProbability, 0.15)));
    merged.commentProbability = Math.max(0, Math.min(1, numOr(merged.commentProbability, 0.1)));

    const fixPair = (minVal, maxVal, defMin, defMax) => {
      const a = Math.max(1, Math.round(numOr(minVal, defMin)));
      const b = Math.max(1, Math.round(numOr(maxVal, defMax)));
      return [Math.min(a, b), Math.max(a, b)];
    };
    [merged.likeMinGap, merged.likeMaxGap] = fixPair(merged.likeMinGap, merged.likeMaxGap, 3, 8);
    [merged.saveMinGap, merged.saveMaxGap] = fixPair(merged.saveMinGap, merged.saveMaxGap, 5, 12);
    [merged.followMinGap, merged.followMaxGap] = fixPair(merged.followMinGap, merged.followMaxGap, 8, 25);
    [merged.commentMinGap, merged.commentMaxGap] = fixPair(merged.commentMinGap, merged.commentMaxGap, 10, 30);

    merged.separateActions = merged.separateActions !== false;
    merged.blacklist = Array.isArray(merged.blacklist)
      ? merged.blacklist.map(s => String(s).trim().toLowerCase()).filter(Boolean)
      : [];
    merged.commentTexts = Array.isArray(merged.commentTexts)
      ? merged.commentTexts.map(s => String(s).trim()).filter(Boolean)
      : [];
    return merged;
  }

  async function getSettings() {
    try {
      const result = await chrome.storage.local.get('ig_auto_settings');
      cachedSettings = normalizeSettings(result.ig_auto_settings);
      return cachedSettings;
    } catch (e) {
      cachedSettings = normalizeSettings(cachedSettings);
      return cachedSettings;
    }
  }

  let cachedTabId = null;
  async function getMyTabId() {
    if (cachedTabId !== null) return cachedTabId;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_TAB_IDENTITY' });
      if (res && res.tabId) cachedTabId = res.tabId;
    } catch (e) {}
    return cachedTabId;
  }

  async function isAuthorizedTab(stateOrPayload) {
    const ids = stateOrPayload && Array.isArray(stateOrPayload.activeTabIds) && stateOrPayload.activeTabIds.length
      ? stateOrPayload.activeTabIds
      : (stateOrPayload && stateOrPayload.activeTabId ? [stateOrPayload.activeTabId] : []);
    if (!ids.length) return true;
    const myId = await getMyTabId();
    if (!myId) return true;
    return ids.includes(myId);
  }

  async function getState() {
    try {
      const result = await chrome.storage.local.get('ig_auto_state');
      return result.ig_auto_state || { isRunning: false };
    } catch (e) {
      return { isRunning: false };
    }
  }

  async function getStoredStats() {
    try {
      const result = await chrome.storage.local.get('ig_auto_stats');
      return result.ig_auto_stats || null;
    } catch (e) {
      return null;
    }
  }

  async function sendLog(action, detail, url) {
    try {
      await chrome.runtime.sendMessage({ type: 'LOG_EVENT', action, detail, url: url || '' });
    } catch (e) {}
  }

  async function sendAction(action, detail, url) {
    try {
      return await chrome.runtime.sendMessage({ type: 'ACTION_TAKEN', action, detail, url: url || '' });
    } catch (e) {
      return null;
    }
  }

  async function reserveSlot(action) {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'CAN_ACT', action });
      return response || { allowed: true };
    } catch (e) {
      return { allowed: true };
    }
  }

  async function releaseAct(action) {
    try {
      await chrome.runtime.sendMessage({ type: 'RELEASE_ACT', action });
    } catch (e) {}
  }

  async function requestStop(reason, isBlocked = false) {
    stop();
    hudSetStatus(`Stopped — ${reason || 'complete'}`, 'stopped');
    try {
      await chrome.runtime.sendMessage({
        type: isBlocked ? 'ACTION_BLOCKED_DETECTED' : 'REQUEST_STOP',
        reason: reason || 'stopped'
      });
    } catch (e) {}
  }

  function isOnShortsPage() {
    return window.location.pathname.startsWith('/shorts');
  }

  // --- FLOATING IN-PAGE HUD (Draggable & Position-Saved) ---
  const HUD_POS_KEY = 'yt_auto_hud_pos';
  let hudContainer = null;
  let hudEls = {};
  let hudDragCleanup = null;

  function applyClampedHudPosition(left, top) {
    if (!hudContainer) return;
    const rect = hudContainer.getBoundingClientRect();
    const w = rect.width || hudContainer.offsetWidth || 240;
    const h = rect.height || hudContainer.offsetHeight || 120;
    const maxL = Math.max(8, window.innerWidth - w - 8);
    const maxT = Math.max(8, window.innerHeight - h - 8);
    const clampedL = Math.max(8, Math.min(maxL, Math.round(left)));
    const clampedT = Math.max(8, Math.min(maxT, Math.round(top)));
    hudContainer.style.bottom = 'auto';
    hudContainer.style.right = 'auto';
    hudContainer.style.left = `${clampedL}px`;
    hudContainer.style.top = `${clampedT}px`;
    return { left: clampedL, top: clampedT };
  }

  function makeHudDraggable() {
    if (!hudContainer) return;
    if (hudDragCleanup) {
      hudDragCleanup();
      hudDragCleanup = null;
    }

    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    const onPointerDown = (e) => {
      if (!hudContainer || e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('button')) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = hudContainer.getBoundingClientRect();
      dragging = true;
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      hudContainer.style.cursor = 'grabbing';
      hudContainer.style.transition = 'none';
      applyClampedHudPosition(rect.left, rect.top);
    };

    const onPointerMove = (e) => {
      if (!dragging || !hudContainer) return;
      applyClampedHudPosition(e.clientX - offsetX, e.clientY - offsetY);
    };

    const endDrag = () => {
      if (!dragging || !hudContainer) return;
      dragging = false;
      hudContainer.style.cursor = 'grab';
      const rect = hudContainer.getBoundingClientRect();
      const pos = applyClampedHudPosition(rect.left, rect.top);
      try {
        if (pos && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ [HUD_POS_KEY]: pos });
        }
      } catch (err) {}
    };

    const onResize = () => {
      if (!hudContainer) return;
      if (hudContainer.style.top && hudContainer.style.top !== 'auto') {
        const rect = hudContainer.getBoundingClientRect();
        applyClampedHudPosition(rect.left, rect.top);
      }
    };

    hudContainer.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    window.addEventListener('resize', onResize);

    hudDragCleanup = () => {
      try { hudContainer && hudContainer.removeEventListener('pointerdown', onPointerDown); } catch (e) {}
      try { window.removeEventListener('pointermove', onPointerMove); } catch (e) {}
      try { window.removeEventListener('pointerup', endDrag); } catch (e) {}
      try { window.removeEventListener('pointercancel', endDrag); } catch (e) {}
      try { window.removeEventListener('resize', onResize); } catch (e) {}
    };

    try {
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(HUD_POS_KEY, (res) => {
          if (instanceDestroyed || !hudContainer) return;
          const pos = res && res[HUD_POS_KEY];
          if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
            applyClampedHudPosition(pos.left, pos.top);
          }
        });
      }
    } catch (e) {}
  }

  function ensureHud() {
    if (!isOnShortsPage()) {
      if (hudContainer && hudContainer.isConnected) hudContainer.style.display = 'none';
      return;
    }
    if (hudContainer && document.body && document.body.contains(hudContainer)) {
      hudContainer.style.display = 'block';
      return;
    }
    if (!document.body) return;
    try {
      hudContainer = document.createElement('div');
      hudContainer.id = 'yt-shorts-auto-engager-hud';
      hudContainer.title = 'Drag to move anywhere';
      Object.assign(hudContainer.style, {
        position: 'fixed',
        bottom: '20px',
        left: '20px',
        zIndex: '999999',
        backgroundColor: 'rgba(20, 20, 20, 0.95)',
        backdropFilter: 'blur(10px)',
        border: '1px solid rgba(255, 255, 255, 0.15)',
        borderRadius: '12px',
        padding: '12px 16px',
        color: '#fff',
        fontFamily: '-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, sans-serif',
        fontSize: '12px',
        boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
        minWidth: '230px',
        pointerEvents: 'auto',
        cursor: 'grab',
        userSelect: 'none',
        touchAction: 'none'
      });

      hudContainer.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:8px; border-bottom:1px solid #333; padding-bottom:6px;">
          <strong style="color:#ff4b4b;"><span style="opacity:0.6; color:#9ca3af; margin-right:4px;">⋮⋮</span>▶️ Shorts Engager ${EXT_VERSION}</strong>
          <div style="display:flex; align-items:center; gap:6px;">
            <button id="ytHudPauseBtn" type="button" style="display:none; pointer-events:auto; cursor:pointer; background:#f59e0b; color:#111; border:none; border-radius:999px; padding:2px 8px; font-size:10px; font-weight:700;">⏸ Pause</button>
            <span id="ytHudTimer" style="font-size:11px; color:#10b981; font-weight:700;">--:--</span>
          </div>
        </div>
        <div style="font-size:11px; margin-bottom:6px; color:#bbb;" id="ytHudStatus">Status: Idle</div>
        <div style="display:grid; grid-template-columns: repeat(5, 1fr); gap:6px; text-align:center; font-size:10px; margin-bottom:6px;">
          <div><div style="font-weight:700; font-size:13px;" id="ytHudReels">0</div>Shorts</div>
          <div><div style="font-weight:700; font-size:13px; color:#ff4b4b;" id="ytHudLiked">0</div>Like</div>
          <div><div style="font-weight:700; font-size:13px; color:#f6ad55;" id="ytHudSaved">0</div>Save</div>
          <div><div style="font-weight:700; font-size:13px; color:#3b82f6;" id="ytHudFollowed">0</div>Sub</div>
          <div><div style="font-weight:700; font-size:13px; color:#10b981;" id="ytHudCommented">0</div>Cmnt</div>
        </div>
        <div style="font-size:10px; color:#888; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:220px;" id="ytHudLog">Ready</div>
      `;

      document.body.appendChild(hudContainer);
      hudEls.status = hudContainer.querySelector('#ytHudStatus');
      hudEls.timer = hudContainer.querySelector('#ytHudTimer');
      hudEls.pauseBtn = hudContainer.querySelector('#ytHudPauseBtn');
      hudEls.reels = hudContainer.querySelector('#ytHudReels');
      hudEls.liked = hudContainer.querySelector('#ytHudLiked');
      hudEls.saved = hudContainer.querySelector('#ytHudSaved');
      hudEls.followed = hudContainer.querySelector('#ytHudFollowed');
      hudEls.commented = hudContainer.querySelector('#ytHudCommented');
      hudEls.log = hudContainer.querySelector('#ytHudLog');

      if (hudEls.pauseBtn) {
        hudEls.pauseBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          try {
            chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE', url: getActiveShortUrl() }).catch(() => {});
          } catch (err) {}
        });
      }
      makeHudDraggable();
      updateHudCounts();
    } catch (e) {}
  }

  function updateHudCounts() {
    if (hudEls.reels) hudEls.reels.textContent = sessionCounts.reels;
    if (hudEls.liked) hudEls.liked.textContent = sessionCounts.liked;
    if (hudEls.saved) hudEls.saved.textContent = sessionCounts.saved;
    if (hudEls.followed) hudEls.followed.textContent = sessionCounts.followed;
    if (hudEls.commented) hudEls.commented.textContent = sessionCounts.commented;
    if (hudEls.pauseBtn) {
      if (!isRunning) {
        hudEls.pauseBtn.style.display = 'none';
      } else {
        hudEls.pauseBtn.style.display = 'inline-block';
        if (isPaused) {
          hudEls.pauseBtn.textContent = '▶ Resume';
          hudEls.pauseBtn.style.background = '#10b981';
          hudEls.pauseBtn.style.color = '#fff';
        } else {
          hudEls.pauseBtn.textContent = '⏸ Pause';
          hudEls.pauseBtn.style.background = '#f59e0b';
          hudEls.pauseBtn.style.color = '#111';
        }
      }
    }
  }

  function hudSetStatus(text, tone) {
    ensureHud();
    if (hudEls.status) {
      hudEls.status.textContent = text;
      hudEls.status.style.color = tone === 'running' ? '#10b981' : (tone === 'paused' ? '#f59e0b' : (tone === 'stopped' ? '#ef4444' : '#bbb'));
    }
    updateHudCounts();
    console.log(`[YT Shorts Auto-Engager] Status: ${text}`);
  }

  function hudLog(kind, text) {
    ensureHud();
    if (hudEls.log) hudEls.log.textContent = `[${kind.toUpperCase()}] ${text}`;
    updateHudCounts();
    console.log(`[YT Shorts Auto-Engager ${kind}] ${text}`);
  }

  function updateHudTimer() {
    if (instanceDestroyed || !chrome.runtime || !chrome.runtime.id) {
      if (typeof destroyInstance === 'function') destroyInstance();
      return;
    }
    if (!isRunning) {
      if (hudEls.timer) {
        hudEls.timer.textContent = '--:--';
        hudEls.timer.style.color = '#10b981';
      }
      return;
    }
    if (isPaused) {
      const rem = Math.max(0, Math.floor((pausedRemainingMs || 0) / 1000));
      const mins = String(Math.floor(rem / 60)).padStart(2, '0');
      const secs = String(rem % 60).padStart(2, '0');
      if (hudEls.timer) {
        hudEls.timer.textContent = `${mins}:${secs}`;
        hudEls.timer.style.color = '#f59e0b';
      }
      return;
    }
    if (!sessionEndAt) {
      if (hudEls.timer) hudEls.timer.textContent = '--:--';
      return;
    }
    const remaining = Math.max(0, Math.floor((sessionEndAt - Date.now()) / 1000));
    const mins = String(Math.floor(remaining / 60)).padStart(2, '0');
    const secs = String(remaining % 60).padStart(2, '0');
    if (hudEls.timer) {
      hudEls.timer.textContent = `${mins}:${secs}`;
      hudEls.timer.style.color = '#10b981';
    }

    if (remaining <= 0 && isRunning && !isPaused) {
      const minsDone = cachedSettings ? cachedSettings.sessionDuration : 15;
      requestStop(`Session timer finished (${minsDone}m complete)`);
    }
  }
  hudTimerInterval = setInterval(updateHudTimer, 1000);

  function randomDelay(min, max) {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return Math.floor(Math.random() * (hi - lo + 1)) + lo;
  }

  function waitWithToken(ms, token) {
    return new Promise(resolve => {
      if (!isRunning || isPaused || token !== runToken) {
        resolve(false);
        return;
      }
      const deadline = Date.now() + Math.max(0, ms);
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (activeSleepResolve === onCancel) activeSleepResolve = null;
        if (activeSleepCheck === checkDeadline) activeSleepCheck = null;
        resolve(ok);
      };
      const checkDeadline = () => {
        if (!isRunning || isPaused || token !== runToken) {
          finish(false);
          return;
        }
        if (Date.now() >= deadline) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(isRunning && !isPaused && token === runToken), ms);
      const onCancel = () => finish(false);
      activeSleepResolve = onCancel;
      activeSleepCheck = checkDeadline;
    });
  }

  function isAlive(token) {
    return isRunning && !isPaused && token === runToken;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (hudContainer && (el === hudContainer || hudContainer.contains(el))) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
      return false;
    }
    let rect = el.getBoundingClientRect();
    if (style.display === 'contents' && el.firstElementChild) {
      rect = el.firstElementChild.getBoundingClientRect();
    }
    if (rect.width <= 1 || rect.height <= 1) return false;
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) return false;
    if (rect.right <= 0 || rect.left >= window.innerWidth) return false;
    return true;
  }

  function syntheticClick(el) {
    if (!el) return false;
    const target = el.closest('button, [role="button"], a') || el;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;

    const clientX = rect.left + rect.width / 2;
    const clientY = rect.top + rect.height / 2;
    const pointerOpts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: 1,
      clientX,
      clientY,
      screenX: clientX,
      screenY: clientY
    };
    const mouseOpts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      buttons: 1,
      clientX,
      clientY,
      screenX: clientX,
      screenY: clientY
    };
    target.dispatchEvent(new PointerEvent('pointerover', pointerOpts));
    target.dispatchEvent(new PointerEvent('pointerdown', pointerOpts));
    target.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    target.dispatchEvent(new PointerEvent('pointerup', { ...pointerOpts, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, buttons: 0 }));
    target.click();
    return true;
  }

  function dispatchKey(key, keyCode) {
    const opts = { key, code: key, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true };
    (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', opts));
    document.dispatchEvent(new KeyboardEvent('keydown', opts));
    window.dispatchEvent(new KeyboardEvent('keydown', opts));
    setTimeout(() => {
      (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keyup', opts));
      document.dispatchEvent(new KeyboardEvent('keyup', opts));
      window.dispatchEvent(new KeyboardEvent('keyup', opts));
    }, 50);
  }

  // --- SAFETY / BOT DETECTION ---
  function detectActionBlocked() {
    const href = window.location.href.toLowerCase();
    if (href.includes('accounts.google.com') || href.includes('/sorry/')) {
      return 'YouTube sign-in or verification redirect detected';
    }
    const blockPhrases = [
      "confirm you're not a bot",
      'sign in to confirm',
      'unusual traffic',
      'verify it’s you',
      "verify it's you"
    ];
    for (const dlg of document.querySelectorAll('tp-yt-paper-dialog, ytd-popup-container tp-yt-paper-dialog, div[role="dialog"]')) {
      if (!isElementVisible(dlg)) continue;
      const txt = (dlg.innerText || '').toLowerCase();
      for (const phrase of blockPhrases) {
        if (txt.includes(phrase)) {
          return `YouTube verification prompt detected ("${phrase}")`;
        }
      }
    }
    return null;
  }

  // --- YOUTUBE SHORTS CONTAINER, VIDEO, URL ---
  function getActiveShortContainer() {
    const active = document.querySelector('ytd-reel-video-renderer[is-active], .reel-video-in-sequence[is-active]');
    if (active && isElementVisible(active)) return active;

    const renderers = Array.from(document.querySelectorAll('ytd-reel-video-renderer'));
    const vh = window.innerHeight;
    let best = null;
    let bestOverlap = 0;
    for (const r of renderers) {
      const rect = r.getBoundingClientRect();
      const overlap = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = r;
      }
    }
    return best || document.querySelector('ytd-shorts') || document.body;
  }

  function findVisibleVideo(container) {
    const scope = container || getActiveShortContainer() || document;
    const videos = Array.from(scope.querySelectorAll('video'));
    const allVideos = videos.length ? videos : Array.from(document.querySelectorAll('video'));
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    let best = null;
    let bestScore = -1;
    for (const v of allVideos) {
      const rect = v.getBoundingClientRect();
      const visH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
      const visW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
      const area = visH * visW;
      if (area <= 0) continue;
      const score = area + (!v.paused && v.readyState >= 2 ? 5000 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function getActiveShortUrl() {
    const m = window.location.pathname.match(/^\/shorts\/([A-Za-z0-9_-]+)/i);
    if (m && m[1]) {
      return `https://www.youtube.com/shorts/${m[1]}`;
    }
    return window.location.href;
  }

  function getShortText(container) {
    if (!container) return '';
    return (container.innerText || '').toLowerCase();
  }

  // --- YOUTUBE SHORTS ACTION FINDERS ---
  function searchShortsButton(container, finderInRoot) {
    const primary = container || getActiveShortContainer();
    if (primary) {
      const hit = finderInRoot(primary);
      if (hit) return hit;
    }
    const shortsRoot = document.querySelector('ytd-shorts') || document;
    if (shortsRoot && shortsRoot !== primary) {
      return finderInRoot(shortsRoot);
    }
    return null;
  }

  function findLikeButton(container) {
    const selectors = [
      '#like-button button',
      'like-button-view-model button',
      'toggle-button-view-model button',
      'ytd-toggle-button-renderer#like-button button',
      'button[aria-label*="like this video" i]',
      'button[aria-label*="I like this" i]',
      'button[aria-label*="पसंद" i]',
      'button[aria-label="Like" i]'
    ];
    return searchShortsButton(container, (root) => {
      for (const sel of selectors) {
        for (const btn of root.querySelectorAll(sel)) {
          const label = (btn.getAttribute('aria-label') || '').toLowerCase();
          if (label.includes('dislike') || label.includes('नापसंद')) continue;
          if (isElementVisible(btn)) return btn;
        }
      }
      return null;
    });
  }

  function isAlreadyLiked(btn) {
    if (!btn) return false;
    if (btn.getAttribute('aria-pressed') === 'true') return true;
    const label = (btn.getAttribute('aria-label') || '').toLowerCase();
    if (label.includes('unlike') || label.includes('remove like') || label.includes('पसंद हटाएं')) return true;
    return false;
  }

  const SUB_EXACT_TEXTS = new Set([
    'subscribe', 'सदस्यता लें', 'सब्सक्राइब करें', 'suscribirse', 's’abonner', "s'abonner", 'abonnieren', 'iscriviti'
  ]);

  function findSubscribeButton(container) {
    const selectors = [
      'ytd-subscribe-button-renderer button',
      'yt-subscribe-button-view-model button',
      'button[aria-label^="Subscribe" i]'
    ];
    return searchShortsButton(container, (root) => {
      for (const sel of selectors) {
        for (const btn of root.querySelectorAll(sel)) {
          if (!isElementVisible(btn)) continue;
          const txt = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          const label = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
          if (txt.includes('subscribed') || txt.includes('सदस्यता ली') || label.startsWith('unsubscribe')) continue;
          if (SUB_EXACT_TEXTS.has(txt) || label.startsWith('subscribe')) return btn;
        }
      }
      return null;
    });
  }

  function findMoreButton(container) {
    const selectors = [
      '#menu button',
      'ytd-menu-renderer button',
      'button[aria-label*="More actions" i]',
      'button[aria-label*="Action menu" i]',
      'button[aria-label="More" i]'
    ];
    return searchShortsButton(container, (root) => {
      for (const sel of selectors) {
        for (const btn of root.querySelectorAll(sel)) {
          if (isElementVisible(btn)) return btn;
        }
      }
      return null;
    });
  }

  function findDirectSaveButton(container) {
    const selectors = [
      '#save-button button',
      'ytd-button-renderer#save-button button',
      'ytd-toggle-button-renderer#save-button button',
      'button[aria-label*="Save" i]',
      'button[aria-label*="Bookmark" i]',
      'button[aria-label*="Playlist" i]'
    ];
    return searchShortsButton(container, (root) => {
      for (const sel of selectors) {
        for (const btn of root.querySelectorAll(sel)) {
          if (isElementVisible(btn)) return btn;
        }
      }
      // Check YouTube 2026 label-under-icon view-models (e.g. "Save" text below bookmark icon)
      for (const wrapper of root.querySelectorAll('yt-button-view-model, button-view-model, ytd-button-renderer, label')) {
        if (!isElementVisible(wrapper)) continue;
        const txt = (wrapper.innerText || wrapper.textContent || '').trim().toLowerCase();
        if (txt === 'save' || txt === 'saved' || txt === 'सेव' || txt === 'सहेजें') {
          const innerBtn = wrapper.querySelector('button, [role="button"]');
          if (innerBtn && isElementVisible(innerBtn)) return innerBtn;
        }
      }
      return null;
    });
  }

  async function saveActiveShort(container, token) {
    const directBtn = findDirectSaveButton(container);
    if (directBtn) {
      syntheticClick(directBtn);
      await waitWithToken(600, token);
      // Handle playlist dialog if opened, or direct save
      return await handlePlaylistDialogIfOpen(token, true);
    }

    const moreBtn = findMoreButton(container);
    if (!moreBtn) {
      return { ok: false, reason: 'More (•••) menu button not found on this Short' };
    }

    syntheticClick(moreBtn);
    let saveMenuItem = null;
    let seenTexts = [];

    for (let i = 0; i < 10; i++) {
      await waitWithToken(150, token);
      if (!isAlive(token)) return { ok: false, reason: 'stopped' };

      const items = Array.from(document.querySelectorAll(
        'tp-yt-iron-dropdown ytd-menu-popup-renderer ytd-menu-service-item-renderer, ytd-menu-popup-renderer tp-yt-paper-item, yt-list-item-view-model, [role="menuitem"], tp-yt-iron-dropdown button'
      )).filter(isElementVisible);

      const texts = [];
      for (const item of items) {
        const txt = (item.innerText || item.textContent || '').trim().toLowerCase();
        if (txt && txt.length <= 45 && !texts.includes(txt)) texts.push(txt);
        if (!saveMenuItem && (txt.includes('save to playlist') || txt === 'save' || txt.includes('प्लेलिस्ट में सेव') || txt.includes('सेव करें')) && !txt.includes('offline') && !txt.includes('download')) {
          saveMenuItem = item;
        }
      }
      if (texts.length) seenTexts = texts;
      if (saveMenuItem) break;
    }

    if (!saveMenuItem) {
      dispatchKey('Escape', 27);
      await waitWithToken(350, token);
      const preview = seenTexts.slice(0, 6).join(', ') || 'none';
      return { ok: false, reason: `Short menu has no Save option (items: ${preview})` };
    }

    syntheticClick(saveMenuItem);
    await waitWithToken(500, token);
    return await handlePlaylistDialogIfOpen(token, false);
  }

  async function handlePlaylistDialogIfOpen(token, assumeSavedIfNoDialog) {
    let dialog = null;
    for (let i = 0; i < 12; i++) {
      if (!isAlive(token)) return { ok: false, reason: 'stopped' };
      dialog = Array.from(document.querySelectorAll(
        'ytd-add-to-playlist-renderer, tp-yt-paper-dialog, yt-sheet-view-model, div[role="dialog"]'
      )).find(el => {
        if (!isElementVisible(el)) return false;
        const txt = (el.innerText || '').toLowerCase();
        return txt.includes('save') || txt.includes('watch later') || txt.includes('playlist') || txt.includes('बाद में देखें');
      });
      if (dialog) break;
      await waitWithToken(150, token);
    }

    if (!dialog) {
      if (assumeSavedIfNoDialog) return { ok: true, reason: 'Saved Short' };
      return { ok: false, reason: 'Save playlist dialog did not open' };
    }

    const options = Array.from(dialog.querySelectorAll(
      'ytd-playlist-add-to-option-renderer, toggleable-list-item-view-model, tp-yt-paper-checkbox, [role="checkbox"], input[type="checkbox"]'
    )).filter(isElementVisible);

    // Prefer "Watch later" / "बाद में देखें", otherwise first playlist option
    let targetOpt = options.find(opt => {
      const t = (opt.innerText || opt.textContent || '').toLowerCase();
      return t.includes('watch later') || t.includes('बाद में देखें');
    }) || options[0];

    if (!targetOpt) {
      dispatchKey('Escape', 27);
      await waitWithToken(300, token);
      return { ok: false, reason: 'No playlist checkbox found in Save dialog' };
    }

    const isChecked = (el) => {
      if (!el) return false;
      if (el.checked === true) return true;
      if (el.getAttribute('aria-checked') === 'true') return true;
      if (el.hasAttribute('checked')) return true;
      const innerCheck = el.querySelector('[aria-checked="true"], input[type="checkbox"]:checked, tp-yt-paper-checkbox[checked]');
      return !!innerCheck;
    };

    let savedOk = false;
    if (isChecked(targetOpt)) {
      savedOk = true;
    } else {
      const clickTarget = targetOpt.querySelector('tp-yt-paper-checkbox, [role="checkbox"], input[type="checkbox"]') || targetOpt;
      syntheticClick(clickTarget);
      await waitWithToken(550, token);
      savedOk = isChecked(targetOpt);
    }

    // Close playlist dialog
    const closeBtn = Array.from(dialog.querySelectorAll('#close-button button, button[aria-label*="Close" i], button[aria-label*="बंद" i]'))
      .find(isElementVisible);
    if (closeBtn) {
      syntheticClick(closeBtn);
    } else {
      dispatchKey('Escape', 27);
    }
    await waitWithToken(350, token);

    return savedOk
      ? { ok: true, reason: 'Saved Short to Watch later / playlist' }
      : { ok: false, reason: 'Playlist checkbox state did not toggle' };
  }

  // --- YOUTUBE SHORTS COMMENT ---
  function findCommentButton(container) {
    const selectors = [
      '#comments-button button',
      'ytd-button-renderer#comments-button button',
      'button[aria-label*="comment" i]',
      'button[aria-label*="टिप्पणी" i]'
    ];
    return searchShortsButton(container, (root) => {
      for (const sel of selectors) {
        for (const btn of root.querySelectorAll(sel)) {
          if (isElementVisible(btn)) return btn;
        }
      }
      return null;
    });
  }

  function querySelectorAllDeep(root, selector, maxNodes = 800) {
    const results = [];
    const seen = new Set();
    const visitedRoots = new Set();
    const visit = (node) => {
      if (!node || visitedRoots.has(node) || results.length > maxNodes) return;
      visitedRoots.add(node);
      if (node.querySelectorAll) {
        try {
          for (const match of node.querySelectorAll(selector)) {
            if (!seen.has(match)) {
              seen.add(match);
              results.push(match);
            }
          }
          for (const el of node.querySelectorAll('*')) {
            if (el.shadowRoot) visit(el.shadowRoot);
          }
        } catch (e) {}
      }
    };
    visit(root || document);
    return results;
  }

  function isCommentsPanelActuallyOpen(p) {
    if (!isElementVisible(p)) return false;
    const vis = p.getAttribute('visibility');
    if (vis === 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN') return false;
    const targetId = (p.getAttribute('target-id') || '').toLowerCase();
    if (targetId && !targetId.includes('comment')) return false;

    const rect = p.getBoundingClientRect();
    if (rect.width < 150 || rect.height < 150) return false;

    // Must contain either EXPANDED state OR visible comment content/header/box
    if (vis === 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED') return true;
    const hasCommentMarkers = querySelectorAllDeep(
      p,
      '#contenteditable-root, ytd-comment-simplebox-renderer, ytd-comment-thread-renderer, #placeholder-area, #simplebox-placeholder, ytd-comments'
    ).some(isElementVisible);
    if (hasCommentMarkers) return true;

    const txt = (p.innerText || '').trim().toLowerCase();
    return txt.includes('comments') && (txt.includes('add a comment') || txt.includes('top comments') || txt.includes('newest'));
  }

  function getExpandedCommentsPanel() {
    const selectors = [
      'ytd-engagement-panel-section-list-renderer[target-id*="comments" i][visibility="ENGAGEMENT_PANEL_VISIBILITY_EXPANDED"]',
      'ytd-engagement-panel-section-list-renderer[target-id*="comments" i]',
      '#anchored-panel ytd-engagement-panel-section-list-renderer',
      'ytd-shorts #anchored-panel',
      'ytd-anchored-panel-renderer'
    ];
    for (const sel of selectors) {
      for (const p of document.querySelectorAll(sel)) {
        if (isCommentsPanelActuallyOpen(p)) return p;
      }
    }
    return null;
  }

  function isNotSearchInput(el) {
    if (!el) return false;
    if (el.id === 'search' || el.closest('#search-form, ytd-searchbox, #masthead, yt-searchbox')) return false;
    return true;
  }

  function findYtCommentInput(panel) {
    const scopes = [];
    if (panel) scopes.push(panel);
    const anchored = document.querySelector('#anchored-panel, ytd-shorts');
    if (anchored && anchored !== panel) scopes.push(anchored);
    scopes.push(document);

    const selectors = [
      '#contenteditable-root[contenteditable="true"]',
      'ytd-commentbox #contenteditable-root',
      'ytd-comment-simplebox-renderer #contenteditable-root',
      '[contenteditable="true"][aria-label*="comment" i]',
      '[contenteditable="true"][aria-placeholder*="comment" i]',
      'textarea[placeholder*="comment" i]',
      'textarea[aria-label*="comment" i]',
      'input[placeholder*="Add a comment" i]',
      'input[aria-label*="Add a comment" i]',
      'div[contenteditable="true"]',
      'textarea'
    ];
    for (const scope of scopes) {
      for (const sel of selectors) {
        const matches = scope === document ? scope.querySelectorAll(sel) : querySelectorAllDeep(scope, sel);
        for (const el of matches) {
          if (!isNotSearchInput(el)) continue;
          if (isElementVisible(el)) return el;
        }
      }
    }
    return null;
  }

  function clickYtCommentPlaceholder(panel) {
    const scopes = [];
    if (panel) scopes.push(panel);
    const anchored = document.querySelector('#anchored-panel, ytd-shorts');
    if (anchored && anchored !== panel) scopes.push(anchored);
    scopes.push(document);

    const selectors = [
      '#placeholder-area',
      '#simplebox-placeholder',
      'ytd-comment-simplebox-renderer #placeholder-area',
      'ytd-comment-simplebox-renderer',
      '[aria-label*="Add a comment" i]',
      '[placeholder*="Add a comment" i]',
      '[aria-placeholder*="Add a comment" i]'
    ];
    for (const scope of scopes) {
      for (const sel of selectors) {
        const matches = scope === document ? scope.querySelectorAll(sel) : querySelectorAllDeep(scope, sel);
        for (const el of matches) {
          if (!isNotSearchInput(el)) continue;
          if (isElementVisible(el)) {
            try { el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
            syntheticClick(el);
            return true;
          }
        }
      }
    }

    // Text-based fallback matching visible "Add a comment..." footer bar (YouTube 2026 Shorts UI)
    const searchScope = panel || anchored || document;
    for (const el of querySelectorAllDeep(searchScope, 'yt-formatted-string, span, div, p, button, [role="button"], [role="textbox"]')) {
      if (!isNotSearchInput(el) || !isElementVisible(el)) continue;
      if (el.children.length > 2) continue;
      const txt = (el.innerText || el.textContent || '').trim().toLowerCase();
      if (txt === 'add a comment...' || txt === 'add a comment' || txt.startsWith('add a comment') || txt.startsWith('टिप्पणी जोड़ें') || txt.startsWith('कमेंट जोड़ें')) {
        try { el.scrollIntoView({ block: 'nearest' }); } catch (e) {}
        const clickable = el.closest('ytd-comment-simplebox-renderer, #placeholder-area, [role="button"], button') || el;
        syntheticClick(clickable);
        return true;
      }
    }
    return false;
  }

  function findYtPostButton(panel, field) {
    const POST_TEXTS = new Set(['comment', 'post', 'reply', 'टिप्पणी', 'टिप्पणी करें', 'पोस्ट', 'comentar', 'publier']);
    const scopes = [];
    if (field) {
      const box = field.closest('ytd-commentbox, ytd-comment-simplebox-renderer, #footer, ytd-engagement-panel-section-list-renderer, #anchored-panel');
      if (box) scopes.push(box);
    }
    if (panel && !scopes.includes(panel)) scopes.push(panel);
    const anchored = document.querySelector('#anchored-panel, ytd-shorts');
    if (anchored && !scopes.includes(anchored)) scopes.push(anchored);

    const selectors = [
      '#submit-button button',
      'ytd-button-renderer#submit-button button',
      'button[aria-label="Comment" i]',
      'button[aria-label*="टिप्पणी" i]',
      'button, [role="button"]'
    ];
    for (const scope of scopes) {
      for (const sel of selectors) {
        for (const btn of querySelectorAllDeep(scope, sel)) {
          if (!isElementVisible(btn)) continue;
          if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
          if (sel !== 'button, [role="button"]') return btn;
          const t = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          const label = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
          if (POST_TEXTS.has(t) || POST_TEXTS.has(label)) return btn;
        }
      }
    }
    return null;
  }

  async function typeNaturallyYt(field, text, token) {
    try { window.focus(); } catch (e) {}
    field.focus();
    syntheticClick(field);
    await waitWithToken(250, token);
    if (!isAlive(token)) return false;

    if (field.tagName === 'TEXTAREA' || field.tagName === 'INPUT') {
      const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      let current = '';
      for (const ch of text) {
        if (!isAlive(token)) return false;
        current += ch;
        if (nativeSetter) {
          nativeSetter.call(field, current);
        } else {
          field.value = current;
        }
        field.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: ch
        }));
        await waitWithToken(randomDelay(30, 80), token);
      }
      field.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }

    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        const targetNode = field.querySelector('p') || field;
        range.selectNodeContents(targetNode);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (e) {}

    for (const ch of text) {
      if (!isAlive(token)) return false;
      const before = field.textContent || '';
      const execOk = document.execCommand('insertText', false, ch);
      const after = field.textContent || '';
      if (!execOk || after === before) {
        try {
          const dt = new DataTransfer();
          const remaining = text.slice(text.indexOf(ch));
          dt.setData('text/plain', remaining);
          field.dispatchEvent(new ClipboardEvent('paste', {
            clipboardData: dt,
            bubbles: true,
            cancelable: true
          }));
        } catch (e) {}
        field.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: text
        }));
        break;
      }
      await waitWithToken(randomDelay(30, 80), token);
    }
    return true;
  }

  async function closeYtCommentsPanel(token) {
    const panel = getExpandedCommentsPanel();
    if (!panel) return;
    const closeBtn = Array.from(panel.querySelectorAll('#visibility-button button, button[aria-label="Close" i], button[aria-label*="बंद" i]'))
      .find(isElementVisible);
    if (closeBtn) {
      syntheticClick(closeBtn);
      await waitWithToken(400, token);
      return;
    }
    dispatchKey('Escape', 27);
    await waitWithToken(350, token);
  }

  async function postShortComment(container, text, token) {
    try {
      // Check if Comments panel is ALREADY open (opened by user or left open from previous comment)
      let panel = getExpandedCommentsPanel();

      if (!panel) {
        const commentBtn = findCommentButton(container);
        if (!commentBtn) {
          hudLog('warn', 'Comment button not found');
          await sendLog('warn', 'Comment button not found on this Short', getActiveShortUrl());
          return false;
        }
        commentBtn.click();
        for (let i = 0; i < 18; i++) {
          if (!isAlive(token)) return false;
          panel = getExpandedCommentsPanel();
          if (panel) break;
          await waitWithToken(200, token);
        }
      }

      if (!panel) {
        // Fallback: check if Add a comment placeholder appeared even without panel tag match
        const placeholderAppeared = clickYtCommentPlaceholder(null);
        if (!placeholderAppeared) {
          hudLog('warn', 'Comments panel did not open');
          await sendLog('warn', 'Comments panel did not open on this Short', getActiveShortUrl());
          return false;
        }
      }

      let field = findYtCommentInput(panel);
      if (!field) {
        for (let attempt = 0; attempt < 5 && !field; attempt++) {
          clickYtCommentPlaceholder(panel);
          for (let i = 0; i < 5; i++) {
            await waitWithToken(200, token);
            if (!isAlive(token)) return false;
            field = findYtCommentInput(panel);
            if (field) break;
          }
        }
      }

      if (!field) {
        hudLog('warn', 'Comment box not found');
        await sendLog('warn', 'Comment box not found (panel stays open)', getActiveShortUrl());
        return false;
      }

      const typed = await typeNaturallyYt(field, text, token);
      if (!typed || !isAlive(token)) {
        return false;
      }

      await waitWithToken(randomDelay(400, 800), token);

      let submitBtn = null;
      for (let i = 0; i < 10; i++) {
        submitBtn = findYtPostButton(panel, field);
        if (submitBtn) break;
        await waitWithToken(150, token);
      }

      if (!submitBtn) {
        hudLog('warn', 'Comment submit button disabled/not found');
        await sendLog('warn', 'Could not find enabled Comment submit button', getActiveShortUrl());
        return false;
      }

      submitBtn.click();
      for (let i = 0; i < 12; i++) {
        await waitWithToken(200, token);
        const curVal = field.value !== undefined ? field.value : (field.textContent || '');
        if (!field.isConnected || curVal.trim() === '') break;
      }

      // Blur input so ArrowDown never gets trapped in comment box, but KEEP comments panel OPEN!
      try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}
      return true;
    } catch (e) {
      return false;
    }
  }

  // --- ADVANCE TO NEXT SHORT (Single-video safe, never double-swipes) ---
  async function advanceShort(token) {
    hudLog('info', 'Swiping up to next Short...');
    const prevUrl = window.location.href;
    const prevShortUrl = getActiveShortUrl();
    const prevActive = getActiveShortContainer();

    const didAdvance = () => {
      if (window.location.href !== prevUrl) return true;
      if (getActiveShortUrl() !== prevShortUrl) return true;
      const nowActive = getActiveShortContainer();
      if (prevActive && nowActive && nowActive !== prevActive) return true;
      return false;
    };

    const waitUntilAdvanced = async (maxMs) => {
      const steps = Math.ceil(maxMs / 150);
      for (let i = 0; i < steps; i++) {
        await waitWithToken(150, token);
        if (!isAlive(token)) return true;
        if (didAdvance()) return true;
      }
      return false;
    };

    // Method 1: Single native .click() on Next Video down button, wait up to 1.95s before any fallback
    const downBtn = Array.from(document.querySelectorAll(
      '#navigation-button-down button, ytd-shorts button[aria-label*="Next video" i], button[aria-label*="Next video" i]'
    )).find(isElementVisible);

    if (downBtn) {
      downBtn.click();
      const moved = await waitUntilAdvanced(1950);
      if (moved || !isAlive(token)) {
        await waitWithToken(350, token);
        return true;
      }
    }

    // Method 2 (only if Method 1 did NOT advance): blur comment box/panel, focus player, press ArrowDown once
    try {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      const playerFocus = document.querySelector('ytd-shorts, #shorts-player, video');
      if (playerFocus && playerFocus.focus) playerFocus.focus({ preventScroll: true });
    } catch (e) {}

    dispatchKey('ArrowDown', 40);
    const movedByKey = await waitUntilAdvanced(1650);
    if (movedByKey || !isAlive(token)) {
      await waitWithToken(350, token);
      return true;
    }

    // Method 3 (last resort): single wheel event on player container
    (document.querySelector('#shorts-container, ytd-shorts') || document.body).dispatchEvent(new WheelEvent('wheel', {
      deltaY: 800,
      bubbles: true,
      cancelable: true,
      composed: true
    }));
    const movedByWheel = await waitUntilAdvanced(1200);
    return didAdvance() || movedByWheel;
  }

  // --- HELPER: RESOLVE GAP ---
  function rollGap(minVal, maxVal, defMin, defMax) {
    const a = Math.max(1, Math.round(numOr(minVal, defMin)));
    const b = Math.max(1, Math.round(numOr(maxVal, defMax)));
    return randomDelay(Math.min(a, b), Math.max(a, b));
  }

  // --- AUTO-ENTER SHORTS FROM KEYWORD SEARCH / HOME ---
  let ytSearchEntryAttempts = 0;

  async function enterShortsFromPage(token) {
    const path = window.location.pathname.toLowerCase();
    // On YouTube search results, click Shorts filter chip if present and not selected
    if (path.startsWith('/results')) {
      for (const chip of document.querySelectorAll('yt-chip-cloud-chip-renderer, tp-yt-paper-tab, [role="tab"]')) {
        if (!isElementVisible(chip)) continue;
        const txt = (chip.innerText || chip.textContent || '').trim().toLowerCase();
        const isSel = chip.hasAttribute('selected') || chip.getAttribute('aria-selected') === 'true';
        if ((txt === 'shorts' || txt === 'शॉर्ट्स') && !isSel) {
          syntheticClick(chip);
          await waitWithToken(1200, token);
          break;
        }
      }
    }

    const shortLinks = Array.from(document.querySelectorAll(
      '#contents a[href*="/shorts/"], ytd-reel-item-renderer a[href*="/shorts/"], ytm-shorts-lockup-view-model a[href*="/shorts/"], ytd-video-renderer a[href*="/shorts/"], a[href*="/shorts/"]'
    )).filter(a => {
      if (!isElementVisible(a)) return false;
      const href = a.getAttribute('href') || '';
      return /\/shorts\/[A-Za-z0-9_-]{6,}/i.test(href);
    });

    if (shortLinks.length > 0) {
      hudLog('info', 'Opening keyword Short...');
      syntheticClick(shortLinks[0]);
      for (let i = 0; i < 12 && isAlive(token); i++) {
        await waitWithToken(250, token);
        if (isOnShortsPage()) {
          ytSearchEntryAttempts = 0;
          return true;
        }
      }
    }
    return false;
  }

  // --- PROCESS SINGLE SHORT ---
  async function processShort(token) {
    if (!isAlive(token)) return false;

    const blockedReason = detectActionBlocked();
    if (blockedReason) {
      hudLog('warn', blockedReason);
      await requestStop(blockedReason, true);
      return false;
    }

    if (!isOnShortsPage()) {
      ensureHud();
      const entered = await enterShortsFromPage(token);
      if (entered && isAlive(token)) {
        loopTimeout = setTimeout(() => processShort(token), 500);
        return false;
      }
      ytSearchEntryAttempts++;
      if (ytSearchEntryAttempts >= 3) {
        ytSearchEntryAttempts = 0;
        await sendLog('info', 'No Shorts card found on page — opening YouTube Shorts feed', window.location.href);
        window.location.href = 'https://www.youtube.com/shorts/';
        return false;
      }
      await waitWithToken(2000, token);
      if (isAlive(token)) loopTimeout = setTimeout(() => processShort(token), 300);
      return false;
    }

    ytSearchEntryAttempts = 0;

    const settings = await getSettings();
    let container = getActiveShortContainer();
    let video = findVisibleVideo(container);
    for (let i = 0; i < 8 && !video && isAlive(token); i++) {
      await waitWithToken(300, token);
      container = getActiveShortContainer();
      video = findVisibleVideo(container);
    }
    if (!isAlive(token)) return false;

    if (!video) {
      const preSkipUrl = getActiveShortUrl();
      const moved = await advanceShort(token);
      if (moved) {
        shortCount++;
        sessionCounts.reels++;
        updateHudCounts();
        await sendAction('reel', `Skipped empty Short #${shortCount}`, preSkipUrl);
        hudLog('reel', `Skipped empty Short #${shortCount}`);
      }
      if (isAlive(token)) loopTimeout = setTimeout(() => processShort(token), 400);
      return false;
    }

    ensureActiveVideoPlaying();

    for (let i = 0; i < 4 && (!Number.isFinite(video.duration) || video.duration <= 0) && isAlive(token); i++) {
      await waitWithToken(250, token);
    }
    if (!isAlive(token)) return false;

    container = getActiveShortContainer();
    const initialShortUrl = getActiveShortUrl();

    // 1. Check Blacklist Keywords
    if (settings.blacklist.length > 0) {
      const txt = getShortText(container);
      const hit = settings.blacklist.find(kw => txt.includes(kw));
      if (hit) {
        hudSetStatus(`Skipped (blacklist: ${hit})`, 'running');
        hudLog('info', `Blacklisted "${hit}" — skipping engagement`);
        await sendLog('info', `Skipped Short (blacklist keyword: "${hit}")`, initialShortUrl);
        await waitWithToken(randomDelay(1400, 2500), token);
        if (!isAlive(token)) return false;
        const moved = await advanceShort(token);
        if (!moved && !isAlive(token)) return false;
        shortCount++;
        sessionCounts.reels++;
        updateHudCounts();
        await sendAction('reel', `Skipped Short #${shortCount}`, initialShortUrl);
        hudLog('reel', `Skipped Short #${shortCount}`);
        if (isAlive(token)) loopTimeout = setTimeout(() => processShort(token), 400);
        return true;
      }
    }

    // 2. Calculate Human Watch Time Percentage
    const minPct = settings.minWatchPercent;
    const maxPct = settings.maxWatchPercent;
    let targetPct;
    const rPct = Math.random();
    if (rPct < 0.4) {
      targetPct = randomDelay(minPct, Math.min(maxPct, minPct + 15));
    } else if (rPct < 0.8) {
      targetPct = randomDelay(Math.min(maxPct, minPct + 15), Math.min(maxPct, minPct + 35));
    } else {
      targetPct = randomDelay(Math.min(maxPct, minPct + 35), maxPct);
    }

    let targetDwellMs = 6000;
    if (video && Number.isFinite(video.duration) && video.duration > 2) {
      targetDwellMs = Math.round((video.duration * (targetPct / 100)) * 1000);
      targetDwellMs = Math.max(2500, Math.min(60000, targetDwellMs));
    } else {
      targetDwellMs = randomDelay(settings.scrollMin || 4000, settings.scrollMax || 9000);
    }

    const shortStartMs = Date.now();
    hudSetStatus(`Watching ${Math.round(targetPct)}% (~${Math.round(targetDwellMs / 1000)}s)`, 'running');

    const preActWaitMs = Math.max(1000, Math.min(targetDwellMs * 0.5, randomDelay(1200, Math.max(1400, Math.round(targetDwellMs * 0.55)))));
    await waitWithToken(preActWaitMs, token);
    if (!isAlive(token)) return false;

    // 3. Decision Engine
    shortsSinceLike++;
    shortsSinceSave++;
    shortsSinceFollow++;
    shortsSinceComment++;

    const isActionEligible = (since, nextGap, maxGap, prob) => {
      if (prob <= 0) return false;
      if (maxGap <= 1) return Math.random() < prob;
      return since >= nextGap;
    };

    const wantLike = isActionEligible(shortsSinceLike, nextLikeGap, settings.likeMaxGap, settings.likeProbability);
    const wantSave = isActionEligible(shortsSinceSave, nextSaveGap, settings.saveMaxGap, settings.saveProbability);
    const wantFollow = isActionEligible(shortsSinceFollow, nextFollowGap, settings.followMaxGap, settings.followProbability);
    const wantComment = settings.commentTexts.length > 0 && isActionEligible(shortsSinceComment, nextCommentGap, settings.commentMaxGap, settings.commentProbability);

    const likeBtnCandidate = wantLike ? findLikeButton(container) : null;
    const saveCandidate = wantSave ? (findDirectSaveButton(container) || findMoreButton(container)) : null;
    const subBtnCandidate = wantFollow ? findSubscribeButton(container) : null;
    const commentBtnCandidate = wantComment ? findCommentButton(container) : null;

    const canLikeHere = !!(likeBtnCandidate && !isAlreadyLiked(likeBtnCandidate));
    const canSaveHere = !!saveCandidate;
    const canFollowHere = !!subBtnCandidate;
    const canCommentHere = !!commentBtnCandidate;

    if (wantLike && !canLikeHere) {
      const reason = !likeBtnCandidate ? 'Like button not found on this Short' : 'Short already liked';
      await sendLog('info', `Like skipped — ${reason}`, getActiveShortUrl());
      shortsSinceLike = 0;
      nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
    }
    if (wantSave && !canSaveHere) {
      await sendLog('info', 'Save skipped — Save/More button not found on this Short', getActiveShortUrl());
      shortsSinceSave = 0;
      nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
    }
    if (wantFollow && !canFollowHere) {
      await sendLog('info', 'Subscribe skipped — already subscribed or button not visible', getActiveShortUrl());
      shortsSinceFollow = 0;
      nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
    }
    if (wantComment && !canCommentHere) {
      await sendLog('info', 'Comment skipped — Comment button not found on this Short', getActiveShortUrl());
      shortsSinceComment = 0;
      nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);
    }

    const eligibleLike = wantLike && canLikeHere;
    const eligibleSave = wantSave && canSaveHere;
    const eligibleComment = wantComment && canCommentHere;
    const eligibleFollow = wantFollow && canFollowHere;

    let willLike = false;
    let willSave = false;
    let willComment = false;
    let willFollow = false;

    if (settings.separateActions) {
      const candidates = [];
      if (eligibleComment) candidates.push({ type: 'comment', overdue: shortsSinceComment >= settings.commentMaxGap, priority: 3 });
      if (eligibleSave) candidates.push({ type: 'save', overdue: shortsSinceSave >= settings.saveMaxGap, priority: 2 });
      if (eligibleLike) candidates.push({ type: 'like', overdue: shortsSinceLike >= settings.likeMaxGap, priority: 1 });

      if (candidates.length > 0) {
        candidates.sort((a, b) => (Number(b.overdue) - Number(a.overdue)) || (b.priority - a.priority));
        const chosen = candidates[0].type;
        if (chosen === 'comment') willComment = true;
        else if (chosen === 'save') willSave = true;
        else if (chosen === 'like') willLike = true;
      }
      if (eligibleFollow && !willComment) {
        willFollow = true;
      }
    } else {
      willLike = eligibleLike;
      willSave = eligibleSave;
      willComment = eligibleComment;
      willFollow = eligibleFollow;
    }

    // 4. Perform Like
    if (willLike && isAlive(token)) {
      const slot = await reserveSlot('like');
      if (!slot.allowed) {
        hudLog('warn', `Like hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `Like skipped — hourly limit reached (${slot.used}/${slot.limit})`, getActiveShortUrl());
      } else {
        await waitWithToken(randomDelay(300, 800), token);
        const btn = findLikeButton(container);
        if (btn && !isAlreadyLiked(btn) && isAlive(token)) {
          syntheticClick(btn);
          await waitWithToken(500, token);
          const refreshed = findLikeButton(container) || btn;
          if (isAlreadyLiked(refreshed)) {
            await sendAction('like', 'Liked Short', getActiveShortUrl());
            sessionCounts.liked++;
            shortsSinceLike = 0;
            nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
            hudLog('like', `Liked Short! Next gap: ${nextLikeGap}`);
          } else {
            await releaseAct('like');
            hudLog('warn', 'Short like did not register');
            await sendLog('warn', 'Short like click did not toggle state', getActiveShortUrl());
          }
        } else {
          await releaseAct('like');
        }
      }
    }

    // 5. Perform Save (Watch later / Playlist)
    if (willSave && isAlive(token)) {
      const slot = await reserveSlot('save');
      if (!slot.allowed) {
        hudLog('warn', `Save hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `Save skipped — hourly limit reached (${slot.used}/${slot.limit})`, getActiveShortUrl());
      } else {
        await waitWithToken(randomDelay(300, 800), token);
        const res = await saveActiveShort(container, token);
        if (res.ok) {
          await sendAction('save', res.reason || 'Saved Short', getActiveShortUrl());
          sessionCounts.saved++;
          shortsSinceSave = 0;
          nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
          hudLog('save', `Saved Short! Next gap: ${nextSaveGap}`);
        } else {
          await releaseAct('save');
          shortsSinceSave = 0;
          nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
          hudLog('warn', res.reason || 'Save Short failed');
          await sendLog('warn', res.reason || 'Save Short did not complete', getActiveShortUrl());
        }
      }
    }

    // 6. Perform Subscribe (mapped to Follow stats/limits)
    if (willFollow && isAlive(token)) {
      const slot = await reserveSlot('follow');
      if (!slot.allowed) {
        hudLog('warn', `Subscribe hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `Subscribe skipped — hourly limit reached (${slot.used}/${slot.limit})`, getActiveShortUrl());
      } else {
        await waitWithToken(randomDelay(300, 800), token);
        const btn = findSubscribeButton(container);
        if (btn && isAlive(token)) {
          const prevText = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          const prevLabel = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
          const subRenderer = btn.closest('ytd-subscribe-button-renderer');
          btn.click();
          await waitWithToken(800, token);
          const nowText = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          const nowLabel = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
          const isNowSub = !!(subRenderer && subRenderer.hasAttribute('subscribed'));
          if (!btn.isConnected || isNowSub || nowText !== prevText || nowLabel !== prevLabel) {
            await sendAction('follow', 'Subscribed to channel', getActiveShortUrl());
            sessionCounts.followed++;
            shortsSinceFollow = 0;
            nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
            hudLog('follow', `Subscribed! Next gap: ${nextFollowGap}`);
          } else {
            await releaseAct('follow');
            hudLog('warn', 'Subscribe click did not register');
            await sendLog('warn', 'Subscribe button state did not change', getActiveShortUrl());
          }
        } else {
          await releaseAct('follow');
        }
      }
    }

    // 7. Perform Comment
    if (willComment && isAlive(token)) {
      const slot = await reserveSlot('comment');
      if (!slot.allowed) {
        hudLog('warn', `Comment hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `Comment skipped — hourly limit reached (${slot.used}/${slot.limit})`, getActiveShortUrl());
      } else {
        const text = settings.commentTexts[Math.floor(Math.random() * settings.commentTexts.length)];
        hudLog('comment', `Typing: "${text}"`);
        const posted = await postShortComment(container, text, token);
        if (posted) {
          await sendAction('comment', `Commented on Short: "${text}"`, getActiveShortUrl());
          sessionCounts.commented++;
          shortsSinceComment = 0;
          nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);
          hudLog('comment', `Posted! Next gap: ${nextCommentGap}`);
        } else {
          await releaseAct('comment');
          shortsSinceComment = 0;
          nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);
        }
      }
    }

    const postBlocked = detectActionBlocked();
    if (postBlocked) {
      hudLog('warn', postBlocked);
      await requestStop(postBlocked, true);
      return false;
    }

    // 8. Wait remaining target watch time
    const elapsed = Date.now() - shortStartMs;
    const remainingWatchMs = Math.max(400, targetDwellMs - elapsed);
    await waitWithToken(remainingWatchMs, token);
    if (!isAlive(token)) return false;

    const watchedUrl = getActiveShortUrl() || initialShortUrl;

    // 9. Advance to next Short and immediately sync watch count
    const moved = await advanceShort(token);
    if (!moved && !isAlive(token)) return false;

    shortCount++;
    sessionCounts.reels++;
    updateHudCounts();
    await sendAction('reel', `Watched Short #${shortCount} (${Math.round(targetPct)}%)`, watchedUrl);
    hudLog('reel', `Watched Short #${shortCount}`);

    if (isAlive(token)) {
      loopTimeout = setTimeout(() => processShort(token), 400);
    }
    return true;
  }

  // --- BACKGROUND TAB PLAYBACK KEEP-ALIVE ---
  function ensureActiveVideoPlaying() {
    if (!isRunning || isPaused || pauseLockActive || instanceDestroyed) return;
    try {
      const v = findVisibleVideo();
      if (!v) return;
      if (Number.isFinite(v.playbackRate) && v.playbackRate !== 1) {
        v.playbackRate = 1;
      }
      if (v.paused && !v.ended) {
        const p = v.play();
        if (p && typeof p.catch === 'function') {
          p.catch((err) => {
            if (err && err.name === 'NotAllowedError' && !v.muted) {
              try {
                v.muted = true;
                v.play().catch(() => {});
              } catch (e2) {}
            }
          });
        }
      }
    } catch (e) {}
  }

  function openKeepAlivePort() {
    if (!isRunning || isPaused || instanceDestroyed) return;
    if (!chrome.runtime || !chrome.runtime.id || !chrome.runtime.connect) return;
    if (keepAlivePort) return;
    try {
      const port = chrome.runtime.connect({ name: 'keep-alive-port' });
      keepAlivePort = port;
      port.onMessage.addListener(() => {
        if (isRunning && !isPaused && !instanceDestroyed) {
          ensureActiveVideoPlaying();
          if (typeof activeSleepCheck === 'function') activeSleepCheck();
        }
      });
      port.onDisconnect.addListener(() => {
        if (keepAlivePort === port) keepAlivePort = null;
        if (keepAliveReconnectTimer) {
          clearTimeout(keepAliveReconnectTimer);
          keepAliveReconnectTimer = null;
        }
        if (isRunning && !isPaused && !instanceDestroyed) {
          setTimeout(openKeepAlivePort, 500);
        }
      });
      if (keepAliveReconnectTimer) clearTimeout(keepAliveReconnectTimer);
      keepAliveReconnectTimer = setTimeout(() => {
        closeKeepAlivePort();
        if (isRunning && !isPaused && !instanceDestroyed) openKeepAlivePort();
      }, 24000);
    } catch (e) {}
  }

  function closeKeepAlivePort() {
    if (keepAliveReconnectTimer) {
      clearTimeout(keepAliveReconnectTimer);
      keepAliveReconnectTimer = null;
    }
    if (keepAlivePort) {
      const p = keepAlivePort;
      keepAlivePort = null;
      try { p.disconnect(); } catch (e) {}
    }
  }

  function onVideoPausedWhileRunning(e) {
    if (!isRunning || isPaused || pauseLockActive || instanceDestroyed) return;
    const t = e && e.target;
    if (!t || t.tagName !== 'VIDEO') return;
    setTimeout(ensureActiveVideoPlaying, 40);
    setTimeout(ensureActiveVideoPlaying, 250);
  }

  function onVisibilityOrBlurKeepAlive() {
    if (!isRunning || isPaused || pauseLockActive || instanceDestroyed) return;
    setTimeout(ensureActiveVideoPlaying, 50);
    setTimeout(ensureActiveVideoPlaying, 250);
    setTimeout(ensureActiveVideoPlaying, 800);
  }

  function activateKeepAlive() {
    if (!keepAliveListenersAttached) {
      keepAliveListenersAttached = true;
      document.addEventListener('pause', onVideoPausedWhileRunning, true);
      document.addEventListener('waiting', onVideoPausedWhileRunning, true);
      document.addEventListener('stalled', onVideoPausedWhileRunning, true);
      document.addEventListener('visibilitychange', onVisibilityOrBlurKeepAlive, true);
      window.addEventListener('blur', onVisibilityOrBlurKeepAlive, true);
    }
    if (!keepAliveInterval) {
      keepAliveInterval = setInterval(() => {
        if (!isRunning || isPaused || instanceDestroyed) return;
        ensureActiveVideoPlaying();
        if (typeof activeSleepCheck === 'function') activeSleepCheck();
      }, 900);
    }
    openKeepAlivePort();
    ensureActiveVideoPlaying();
  }

  function deactivateKeepAlive() {
    closeKeepAlivePort();
    if (keepAliveInterval) {
      clearInterval(keepAliveInterval);
      keepAliveInterval = null;
    }
    if (keepAliveListenersAttached) {
      keepAliveListenersAttached = false;
      document.removeEventListener('pause', onVideoPausedWhileRunning, true);
      document.removeEventListener('waiting', onVideoPausedWhileRunning, true);
      document.removeEventListener('stalled', onVideoPausedWhileRunning, true);
      document.removeEventListener('visibilitychange', onVisibilityOrBlurKeepAlive, true);
      window.removeEventListener('blur', onVisibilityOrBlurKeepAlive, true);
    }
  }

  // --- PERSISTENT PAUSE LOCK ON STOP ---
  function clickExplicitPauseIfPlaying() {
    try {
      const v = findVisibleVideo();
      if (!v || v.paused) return;
      for (const btn of document.querySelectorAll('.ytp-play-button, button[aria-label="Pause" i], button[aria-label*="Pause (" i], [role="button"][aria-label="Pause" i]')) {
        if (!isElementVisible(btn)) continue;
        const lbl = (btn.getAttribute('aria-label') || '').toLowerCase();
        if (lbl.includes('pause') || lbl.includes('रोकें')) {
          syntheticClick(btn);
          break;
        }
      }
    } catch (e) {}
  }

  function pauseAllVideos(muteDuringLock = false) {
    try {
      for (const media of document.querySelectorAll('video, audio')) {
        try {
          if (muteDuringLock) {
            media.autoplay = false;
            if (!media.muted) {
              mutedByLock.add(media);
              media.muted = true;
            }
          }
          if (!media.paused) media.pause();
        } catch (e) {}
      }
    } catch (e) {}
  }

  function onLockedMediaPlay(e) {
    if (!pauseLockActive || isRunning) return;
    const target = e.target;
    if (!target || (target.tagName !== 'VIDEO' && target.tagName !== 'AUDIO')) return;
    try {
      target.autoplay = false;
      if (!target.muted) {
        mutedByLock.add(target);
        target.muted = true;
      }
      target.pause();
    } catch (err) {}
  }

  function onUserUnlockInteraction(e) {
    if (!pauseLockActive || !e || !e.isTrusted) return;
    if (Date.now() - pauseLockActivatedAt < 600) return;
    const tgt = e.target;
    if (tgt && tgt.closest && tgt.closest('#yt-shorts-auto-engager-hud')) return;
    if (e.type === 'keydown') {
      if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
        releasePauseLock();
      }
    } else if (e.type === 'pointerdown') {
      if (tgt && tgt.closest && tgt.closest('video, [aria-label*="Play" i], .ytp-play-button, #shorts-player, [aria-label*="Pause" i]')) {
        releasePauseLock();
      }
    }
  }

  function activatePauseLock() {
    if (pauseLockActive) {
      pauseAllVideos(true);
      return;
    }
    pauseLockActive = true;
    pauseLockActivatedAt = Date.now();
    clickExplicitPauseIfPlaying();
    pauseAllVideos(true);
    document.addEventListener('play', onLockedMediaPlay, true);
    document.addEventListener('playing', onLockedMediaPlay, true);
    document.addEventListener('canplay', onLockedMediaPlay, true);
    document.addEventListener('loadeddata', onLockedMediaPlay, true);
    document.addEventListener('pointerdown', onUserUnlockInteraction, true);
    document.addEventListener('keydown', onUserUnlockInteraction, true);
    if (pauseLockInterval) clearInterval(pauseLockInterval);
    pauseLockInterval = setInterval(() => {
      if (!pauseLockActive || isRunning) {
        releasePauseLock();
        return;
      }
      pauseAllVideos(true);
    }, 400);
  }

  function releasePauseLock() {
    pauseLockActive = false;
    if (pauseLockInterval) {
      clearInterval(pauseLockInterval);
      pauseLockInterval = null;
    }
    document.removeEventListener('play', onLockedMediaPlay, true);
    document.removeEventListener('playing', onLockedMediaPlay, true);
    document.removeEventListener('canplay', onLockedMediaPlay, true);
    document.removeEventListener('loadeddata', onLockedMediaPlay, true);
    document.removeEventListener('pointerdown', onUserUnlockInteraction, true);
    document.removeEventListener('keydown', onUserUnlockInteraction, true);
    try {
      for (const media of document.querySelectorAll('video, audio')) {
        if (mutedByLock.has(media)) {
          mutedByLock.delete(media);
          media.muted = false;
        }
      }
    } catch (e) {}
  }

  // --- START, PAUSE, RESUME & STOP HANDLERS ---
  async function start(payload) {
    if (isRunning && !isPaused) return;
    const st = await getState();
    const allowed = await isAuthorizedTab(payload && (payload.activeTabIds || payload.activeTabId) ? payload : st);
    if (!allowed) return;

    const alreadyPausedInState = !!(payload && payload.isPaused) || (!!st.isPaused && !(payload && payload.type === 'START'));

    releasePauseLock();
    isRunning = true;
    isPaused = alreadyPausedInState;
    runToken++;
    const myToken = runToken;

    const settings = payload && payload.settings ? normalizeSettings(payload.settings) : await getSettings();
    const durationMins = settings.sessionDuration;

    const storedStart = (payload && payload.startedAt) || st.startedAt;
    const storedEnd = (payload && payload.sessionEndAt) || st.sessionEndAt;
    if (alreadyPausedInState) {
      sessionStartedAt = storedStart || Date.now();
      sessionEndAt = null;
      pausedRemainingMs = (payload && payload.pausedRemainingMs) || st.pausedRemainingMs || (durationMins * 60 * 1000);
    } else if (storedEnd && storedEnd > Date.now()) {
      sessionStartedAt = storedStart || Date.now();
      sessionEndAt = storedEnd;
      pausedRemainingMs = null;
    } else if (storedEnd && storedEnd <= Date.now()) {
      await requestStop(`Session timer finished (${durationMins}m complete)`);
      return;
    } else {
      sessionStartedAt = Date.now();
      sessionEndAt = sessionStartedAt + durationMins * 60 * 1000;
      pausedRemainingMs = null;
    }

    // Sync counters with stored session stats (0 on fresh session, preserved across reloads/pauses)
    const savedStats = await getStoredStats();
    if (savedStats && sessionStartedAt && savedStats.sessionStart === sessionStartedAt) {
      shortCount = savedStats.reelsWatched || 0;
      sessionCounts.reels = savedStats.reelsWatched || 0;
      sessionCounts.liked = savedStats.liked || 0;
      sessionCounts.saved = savedStats.saved || 0;
      sessionCounts.followed = savedStats.followed || 0;
      sessionCounts.commented = savedStats.commented || 0;
    } else {
      shortCount = 0;
      sessionCounts.reels = 0;
      sessionCounts.liked = 0;
      sessionCounts.saved = 0;
      sessionCounts.followed = 0;
      sessionCounts.commented = 0;
    }

    shortsSinceLike = 0;
    nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
    shortsSinceSave = 0;
    nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
    shortsSinceFollow = 0;
    nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
    shortsSinceComment = 0;
    nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);

    ensureHud();
    updateHudCounts();
    updateHudTimer();

    if (isPaused) {
      deactivateKeepAlive();
      if (isOnShortsPage()) {
        hudSetStatus('Paused — Stay on this Short', 'paused');
        hudLog('info', `Paused at #${shortCount}`);
      }
      return;
    }

    activateKeepAlive();
    if (isOnShortsPage()) {
      hudSetStatus(`Running (${durationMins}m session)`, 'running');
      hudLog('info', `YT Shorts active (${durationMins}m)`);
      sendLog(
        'info',
        `YT Shorts (${EXT_VERSION}) active: Like ${Math.round(settings.likeProbability * 100)}%(${settings.likeMinGap}-${settings.likeMaxGap}), Save ${Math.round(settings.saveProbability * 100)}%(${settings.saveMinGap}-${settings.saveMaxGap}), Sub ${Math.round(settings.followProbability * 100)}%(${settings.followMinGap}-${settings.followMaxGap}), Comment ${Math.round(settings.commentProbability * 100)}%(${settings.commentMinGap}-${settings.commentMaxGap})`,
        getActiveShortUrl()
      );
    }

    if (loopTimeout) clearTimeout(loopTimeout);
    loopTimeout = setTimeout(() => processShort(myToken), 700);
  }

  function pauseSession(payload) {
    if (!isRunning || isPaused) return;
    isPaused = true;
    runToken++;
    if (loopTimeout) {
      clearTimeout(loopTimeout);
      loopTimeout = null;
    }
    if (activeSleepResolve) {
      const fn = activeSleepResolve;
      activeSleepResolve = null;
      fn();
    }
    pausedRemainingMs = (payload && payload.pausedRemainingMs) || Math.max(0, (sessionEndAt || Date.now()) - Date.now());
    sessionEndAt = null;
    deactivateKeepAlive();
    pauseAllVideos(false);
    if (isOnShortsPage()) {
      hudSetStatus('Paused — Stay on this Short', 'paused');
      hudLog('info', `Paused at #${shortCount} — press Resume to continue`);
    }
    updateHudTimer();
  }

  async function resumeSession(payload) {
    const st = await getState();
    const allowed = await isAuthorizedTab(payload && (payload.activeTabIds || payload.activeTabId) ? payload : st);
    if (!allowed) return;

    if (!isRunning) {
      await start({ ...st, ...(payload || {}), isPaused: false });
      return;
    }
    if (!isPaused) return;

    releasePauseLock();
    isPaused = false;
    runToken++;
    const myToken = runToken;

    const newEndAt = (payload && payload.sessionEndAt) || st.sessionEndAt || (Date.now() + (pausedRemainingMs || 60000));
    sessionEndAt = newEndAt;
    pausedRemainingMs = null;

    const savedStats = await getStoredStats();
    if (savedStats && savedStats.sessionStart === sessionStartedAt) {
      shortCount = Math.max(shortCount, savedStats.reelsWatched || 0);
      sessionCounts.reels = Math.max(sessionCounts.reels, savedStats.reelsWatched || 0);
      sessionCounts.liked = Math.max(sessionCounts.liked, savedStats.liked || 0);
      sessionCounts.saved = Math.max(sessionCounts.saved, savedStats.saved || 0);
      sessionCounts.followed = Math.max(sessionCounts.followed, savedStats.followed || 0);
      sessionCounts.commented = Math.max(sessionCounts.commented, savedStats.commented || 0);
    }

    ensureHud();
    updateHudCounts();
    updateHudTimer();
    activateKeepAlive();
    if (isOnShortsPage()) {
      hudSetStatus(`Resumed (from #${shortCount})`, 'running');
      hudLog('info', `Resumed from #${shortCount}`);
    }

    if (loopTimeout) clearTimeout(loopTimeout);
    loopTimeout = setTimeout(() => processShort(myToken), 500);
  }

  function stop() {
    isRunning = false;
    isPaused = false;
    pausedRemainingMs = null;
    runToken++;
    if (loopTimeout) {
      clearTimeout(loopTimeout);
      loopTimeout = null;
    }
    if (activeSleepResolve) {
      const fn = activeSleepResolve;
      activeSleepResolve = null;
      fn();
    }
    deactivateKeepAlive();
    activatePauseLock();
    if (isOnShortsPage()) {
      hudSetStatus('Stopped — Player off', 'stopped');
      hudLog('info', 'Stopped & Shorts player paused');
    }
    updateHudTimer();
  }

  function applyLiveSettingsUpdate(newRawSettings) {
    const s = normalizeSettings(newRawSettings);
    cachedSettings = s;
    const clampGap = (currentNext, minG, maxG) => {
      if (currentNext < minG || currentNext > maxG) {
        return randomDelay(minG, maxG);
      }
      return currentNext;
    };
    nextLikeGap = clampGap(nextLikeGap, s.likeMinGap, s.likeMaxGap);
    nextSaveGap = clampGap(nextSaveGap, s.saveMinGap, s.saveMaxGap);
    nextFollowGap = clampGap(nextFollowGap, s.followMinGap, s.followMaxGap);
    nextCommentGap = clampGap(nextCommentGap, s.commentMinGap, s.commentMaxGap);
  }

  const onMessageListener = (message, sender, sendResponse) => {
    if (instanceDestroyed) return false;
    if (message.type === 'START') {
      start(message);
      sendResponse({ success: true, running: true });
    } else if (message.type === 'PAUSE') {
      pauseSession(message);
      sendResponse({ success: true, running: true, paused: true });
    } else if (message.type === 'RESUME') {
      resumeSession(message);
      sendResponse({ success: true, running: true, paused: false });
    } else if (message.type === 'STOP') {
      stop();
      sendResponse({ success: true, running: false });
    } else if (message.type === 'KEEP_ALIVE_PING') {
      if (isRunning && !isPaused) {
        ensureActiveVideoPlaying();
        if (typeof activeSleepCheck === 'function') activeSleepCheck();
      }
      sendResponse({ ok: true });
    } else if (message.type === 'SETTINGS_UPDATED') {
      applyLiveSettingsUpdate(message.settings);
      sendResponse({ success: true });
    }
    return true;
  };
  chrome.runtime.onMessage.addListener(onMessageListener);

  const onStorageChangeListener = (changes, areaName) => {
    if (instanceDestroyed || areaName !== 'local') return;
    if (changes.ig_auto_settings && changes.ig_auto_settings.newValue) {
      applyLiveSettingsUpdate(changes.ig_auto_settings.newValue);
    }
    if (changes.ig_auto_state && changes.ig_auto_state.newValue) {
      const st = changes.ig_auto_state.newValue;
      if (!st.isRunning && isRunning) {
        stop();
      } else if (st.isRunning && !isRunning) {
        start(st);
      } else if (st.isRunning && st.isPaused && !isPaused) {
        pauseSession(st);
      } else if (st.isRunning && !st.isPaused && isPaused) {
        resumeSession(st);
      }
    }
  };
  chrome.storage.onChanged.addListener(onStorageChangeListener);

  const onYtNavigateListener = () => {
    if (!instanceDestroyed) ensureHud();
  };
  window.addEventListener('yt-navigate-finish', onYtNavigateListener);

  function destroyInstance() {
    if (instanceDestroyed) return;
    instanceDestroyed = true;
    isRunning = false;
    isPaused = false;
    runToken++;
    if (loopTimeout) {
      clearTimeout(loopTimeout);
      loopTimeout = null;
    }
    if (hudTimerInterval) {
      clearInterval(hudTimerInterval);
      hudTimerInterval = null;
    }
    if (activeSleepResolve) {
      const fn = activeSleepResolve;
      activeSleepResolve = null;
      fn();
    }
    deactivateKeepAlive();
    releasePauseLock();
    if (hudDragCleanup) {
      hudDragCleanup();
      hudDragCleanup = null;
    }
    try { chrome.runtime.onMessage.removeListener(onMessageListener); } catch (e) {}
    try { chrome.storage.onChanged.removeListener(onStorageChangeListener); } catch (e) {}
    try { window.removeEventListener('yt-navigate-finish', onYtNavigateListener); } catch (e) {}
    try {
      if (hudContainer && hudContainer.parentNode) hudContainer.parentNode.removeChild(hudContainer);
    } catch (e) {}
    if (window.__ytShortsAutoEngagerInstance === instanceObj) {
      instanceObj.active = false;
    }
  }

  const instanceObj = {
    runtimeId: CURRENT_RUNTIME_ID,
    active: true,
    destroy: destroyInstance
  };
  window.__ytShortsAutoEngagerInstance = instanceObj;

  (async () => {
    const st = await getState();
    if (instanceDestroyed) return;
    if (st.isRunning) {
      start(st);
    } else {
      ensureHud();
    }
  })();
})();
