// Content script – runs on TikTok, automates keyword search playback, pacing, liking, favoriting/saving, following, and commenting

(function() {
  'use strict';

  const CURRENT_RUNTIME_ID = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) ? chrome.runtime.id : 'tt-local';
  const EXT_VERSION = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version_name) || 'v3.8';
  const prevInst = window.__ttAutoEngagerInstance;
  if (prevInst && prevInst.runtimeId === CURRENT_RUNTIME_ID && prevInst.active) {
    console.log('[TikTok Auto-Engager] Already active in this tab.');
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
  console.log(`[TikTok Auto-Engager ${EXT_VERSION}] Content script initialized.`);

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
  let videoCount = 0;
  let sessionStartedAt = null;
  let sessionEndAt = null;
  let pausedRemainingMs = null;
  let cachedSettings = null;
  let searchEntryAttempts = 0;

  let videosSinceLike = 0;
  let nextLikeGap = 3;
  let videosSinceSave = 0;
  let nextSaveGap = 5;
  let videosSinceFollow = 0;
  let nextFollowGap = 8;
  let videosSinceComment = 0;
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

  // --- FLOATING IN-PAGE HUD (Draggable & Position-Saved) ---
  const HUD_POS_KEY = 'tt_auto_hud_pos';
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
    if (hudContainer && document.body && document.body.contains(hudContainer)) return;
    if (!document.body) return;
    try {
      hudContainer = document.createElement('div');
      hudContainer.id = 'tt-auto-engager-hud';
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
          <strong style="color:#25f4ee;"><span style="opacity:0.6; color:#9ca3af; margin-right:4px;">⋮⋮</span>🎵 TikTok Engager ${EXT_VERSION}</strong>
          <div style="display:flex; align-items:center; gap:6px;">
            <button id="ttHudPauseBtn" type="button" style="display:none; pointer-events:auto; cursor:pointer; background:#f59e0b; color:#111; border:none; border-radius:999px; padding:2px 8px; font-size:10px; font-weight:700;">⏸ Pause</button>
            <span id="ttHudTimer" style="font-size:11px; color:#10b981; font-weight:700;">--:--</span>
          </div>
        </div>
        <div style="font-size:11px; margin-bottom:6px; color:#bbb;" id="ttHudStatus">Status: Idle</div>
        <div style="display:grid; grid-template-columns: repeat(5, 1fr); gap:6px; text-align:center; font-size:10px; margin-bottom:6px;">
          <div><div style="font-weight:700; font-size:13px;" id="ttHudReels">0</div>Videos</div>
          <div><div style="font-weight:700; font-size:13px; color:#ff4b4b;" id="ttHudLiked">0</div>Like</div>
          <div><div style="font-weight:700; font-size:13px; color:#f6ad55;" id="ttHudSaved">0</div>Save</div>
          <div><div style="font-weight:700; font-size:13px; color:#3b82f6;" id="ttHudFollowed">0</div>Follow</div>
          <div><div style="font-weight:700; font-size:13px; color:#10b981;" id="ttHudCommented">0</div>Cmnt</div>
        </div>
        <div style="font-size:10px; color:#888; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:220px;" id="ttHudLog">Ready</div>
      `;

      document.body.appendChild(hudContainer);
      hudEls.status = hudContainer.querySelector('#ttHudStatus');
      hudEls.timer = hudContainer.querySelector('#ttHudTimer');
      hudEls.pauseBtn = hudContainer.querySelector('#ttHudPauseBtn');
      hudEls.reels = hudContainer.querySelector('#ttHudReels');
      hudEls.liked = hudContainer.querySelector('#ttHudLiked');
      hudEls.saved = hudContainer.querySelector('#ttHudSaved');
      hudEls.followed = hudContainer.querySelector('#ttHudFollowed');
      hudEls.commented = hudContainer.querySelector('#ttHudCommented');
      hudEls.log = hudContainer.querySelector('#ttHudLog');

      if (hudEls.pauseBtn) {
        hudEls.pauseBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          try {
            chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE', url: getActiveTikTokUrl() }).catch(() => {});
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
    console.log(`[TikTok Auto-Engager] Status: ${text}`);
  }

  function hudLog(kind, text) {
    ensureHud();
    if (hudEls.log) hudEls.log.textContent = `[${kind.toUpperCase()}] ${text}`;
    updateHudCounts();
    console.log(`[TikTok Auto-Engager ${kind}] ${text}`);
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
        if (Date.now() >= deadline) finish(true);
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
      bubbles: true, cancelable: true, composed: true, view: window,
      pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1,
      clientX, clientY, screenX: clientX, screenY: clientY
    };
    const mouseOpts = {
      bubbles: true, cancelable: true, composed: true, view: window,
      button: 0, buttons: 1, clientX, clientY, screenX: clientX, screenY: clientY
    };
    try { target.dispatchEvent(new PointerEvent('pointerdown', pointerOpts)); } catch (e) {}
    try { target.dispatchEvent(new MouseEvent('mousedown', mouseOpts)); } catch (e) {}
    try { target.dispatchEvent(new PointerEvent('pointerup', pointerOpts)); } catch (e) {}
    try { target.dispatchEvent(new MouseEvent('mouseup', mouseOpts)); } catch (e) {}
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

  // --- SAFETY / CAPTCHA DETECTION ---
  function detectActionBlocked() {
    const href = window.location.href.toLowerCase();
    if (href.includes('/login') && !href.includes('/search') && !href.includes('/foryou')) {
      return 'TikTok login redirect detected';
    }
    const blockPhrases = [
      'drag the puzzle',
      'verify to continue',
      'select two objects',
      'maximum number of attempts',
      'too fast',
      'account suspended'
    ];
    for (const dlg of document.querySelectorAll('[id*="captcha"], [class*="captcha"], div[role="dialog"], div[role="alertdialog"]')) {
      if (!isElementVisible(dlg)) continue;
      const txt = (dlg.innerText || '').toLowerCase();
      if ((dlg.id || '').toLowerCase().includes('captcha') || (dlg.className || '').toString().toLowerCase().includes('captcha')) {
        return 'TikTok verification / captcha prompt detected';
      }
      for (const phrase of blockPhrases) {
        if (txt.includes(phrase)) {
          return `TikTok safety prompt detected ("${phrase}")`;
        }
      }
    }
    return null;
  }

  // --- TIKTOK CONTAINER, VIDEO & URL ---
  function findVisibleVideo(scopeRoot) {
    const root = scopeRoot || document;
    const videos = Array.from(root.querySelectorAll('video'));
    const vh = window.innerHeight;
    const vw = window.innerWidth;
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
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

  function getActiveTikTokContainer(video) {
    const browseModal = document.querySelector('[data-e2e="browse-video"]')?.closest('[role="dialog"], [class*="DivBrowserModeContainer"]') ||
      document.querySelector('[class*="DivBrowserModeContainer"]');
    if (browseModal && isElementVisible(browseModal)) return browseModal;

    const v = video || findVisibleVideo();
    if (!v) return document.querySelector('main') || document.body;

    let node = v.parentElement;
    let bestSingle = v.parentElement;
    for (let i = 0; i < 20 && node && node !== document.body; i++) {
      if (node.querySelectorAll('video').length > 1) break;
      bestSingle = node;
      if (node.matches('[data-e2e="recommend-list-item-container"], article, [class*="DivItemContainer"]')) {
        return node;
      }
      node = node.parentElement;
    }
    return bestSingle || document.querySelector('main') || document.body;
  }

  function getActiveTikTokUrl(container) {
    const hrefMatch = window.location.href.match(/https:\/\/(?:www\.)?tiktok\.com\/@[^/]+\/video\/\d+/i);
    if (hrefMatch) return hrefMatch[0];
    const scope = container || document;
    for (const a of scope.querySelectorAll('a[href*="/video/"]')) {
      const href = a.getAttribute('href') || '';
      const abs = href.startsWith('http') ? href : `https://www.tiktok.com${href}`;
      const m = abs.match(/https:\/\/(?:www\.)?tiktok\.com\/@[^/?#]+\/video\/\d+/i);
      if (m) return m[0];
    }
    return window.location.href;
  }

  function getVideoText(container) {
    if (!container) return '';
    return (container.innerText || '').toLowerCase();
  }

  // --- KEYWORD SEARCH -> OPEN FIRST VIDEO PLAYER ---
  function isInSearchGridWithoutPlayer() {
    const path = window.location.pathname.toLowerCase();
    if (!path.includes('/search') && !path.includes('/tag')) return false;
    const browse = document.querySelector('[data-e2e="browse-like-icon"], [data-e2e="browse-video"], [data-e2e="arrow-right"]');
    if (browse && isElementVisible(browse)) return false;
    return !findVisibleVideo();
  }

  async function enterVideoFromSearchOrFeed(token) {
    // Switch to Videos tab on /search if visible
    const tabs = Array.from(document.querySelectorAll('[role="tab"], a[href*="/search/video"], [data-e2e="search-tab-video"]'));
    for (const tab of tabs) {
      if (!isElementVisible(tab)) continue;
      const t = (tab.innerText || tab.textContent || '').trim().toLowerCase();
      if ((t === 'videos' || t === 'video') && tab.getAttribute('aria-selected') !== 'true') {
        syntheticClick(tab);
        await waitWithToken(1000, token);
        break;
      }
    }

    const candidates = Array.from(document.querySelectorAll(
      '[data-e2e="search_video-item"] a[href*="/video/"], [data-e2e="search_top-item"] a[href*="/video/"], [data-e2e="search_video-item"], [data-e2e="challenge-item"] a[href*="/video/"], main a[href*="/video/"]'
    )).filter(isElementVisible);

    if (candidates.length > 0) {
      hudLog('info', 'Opening keyword video...');
      syntheticClick(candidates[0]);
      for (let i = 0; i < 10 && isAlive(token); i++) {
        await waitWithToken(300, token);
        if (findVisibleVideo()) {
          searchEntryAttempts = 0;
          return true;
        }
      }
    }
    return false;
  }

  // --- TIKTOK ACTION FINDERS ---
  function searchTikTokButton(container, selectors) {
    const roots = [container, document].filter(Boolean);
    for (const root of roots) {
      for (const sel of selectors) {
        for (const el of root.querySelectorAll(sel)) {
          const btn = el.closest('button, [role="button"]') || el;
          if (isElementVisible(btn)) return btn;
        }
      }
    }
    return null;
  }

  function findLikeButton(container) {
    return searchTikTokButton(container, [
      'button:has([data-e2e="like-icon"])',
      'button:has([data-e2e="browse-like-icon"])',
      '[data-e2e="like-icon"]',
      '[data-e2e="browse-like-icon"]',
      'button[aria-label*="Like video" i]',
      'button[aria-label="Like" i]'
    ]);
  }

  function isAlreadyLiked(btn) {
    if (!btn) return false;
    if (btn.getAttribute('aria-pressed') === 'true') return true;
    const lbl = (btn.getAttribute('aria-label') || '').toLowerCase();
    if (lbl.includes('unlike') || lbl.includes('remove like')) return true;
    for (const svg of btn.querySelectorAll('svg, svg path, span')) {
      const fill = (svg.getAttribute('fill') || svg.style.fill || '').toLowerCase();
      const color = (getComputedStyle(svg).color || '').toLowerCase();
      if (fill.includes('#fe2c55') || fill.includes('rgb(254, 44, 85)') || color.includes('rgb(254, 44, 85)')) {
        return true;
      }
    }
    return false;
  }

  function findSaveButton(container) {
    return searchTikTokButton(container, [
      'button:has([data-e2e="favorite-icon"])',
      'button:has([data-e2e="browse-favorite-icon"])',
      '[data-e2e="favorite-icon"]',
      '[data-e2e="browse-favorite-icon"]',
      'button[aria-label*="Add to Favorites" i]',
      'button[aria-label*="Favorite" i]',
      'button[aria-label*="Bookmark" i]'
    ]);
  }

  function isAlreadySaved(btn) {
    if (!btn) return false;
    if (btn.getAttribute('aria-pressed') === 'true') return true;
    const lbl = (btn.getAttribute('aria-label') || '').toLowerCase();
    if (lbl.includes('remove from favorites') || lbl.includes('unfavorite') || lbl.includes('saved')) return true;
    for (const svg of btn.querySelectorAll('svg, svg path, span')) {
      const fill = (svg.getAttribute('fill') || svg.style.fill || '').toLowerCase();
      const color = (getComputedStyle(svg).color || '').toLowerCase();
      if (fill.includes('#face15') || fill.includes('rgb(250, 206, 21)') || color.includes('rgb(250, 206, 21)')) {
        return true;
      }
    }
    return false;
  }

  function findFollowButton(container) {
    const selectors = [
      'button[data-e2e="follow-button"]',
      'button[data-e2e="browse-follow"]',
      '[data-e2e="follow-button"] button',
      '[data-e2e="browse-follow"] button'
    ];
    for (const root of [container, document]) {
      if (!root) continue;
      for (const sel of selectors) {
        for (const btn of root.querySelectorAll(sel)) {
          if (!isElementVisible(btn)) continue;
          const txt = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          if (txt === 'follow') return btn;
        }
      }
      for (const btn of root.querySelectorAll('button')) {
        if (!isElementVisible(btn)) continue;
        const txt = (btn.innerText || btn.textContent || '').trim().toLowerCase();
        if (txt === 'follow') return btn;
      }
    }
    return null;
  }

  function findCommentButton(container) {
    return searchTikTokButton(container, [
      'button:has([data-e2e="comment-icon"])',
      'button:has([data-e2e="browse-comment-icon"])',
      '[data-e2e="comment-icon"]',
      '[data-e2e="browse-comment-icon"]',
      'button[aria-label*="comment" i]'
    ]);
  }

  function isSearchInput(el) {
    if (!el) return true;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'search' || type === 'hidden') return true;
    const meta = [
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || '',
      el.getAttribute('data-placeholder') || '',
      el.getAttribute('name') || ''
    ].join(' ').toLowerCase();
    return meta.includes('search');
  }

  function readCleanFieldText(el) {
    if (!el || !el.isConnected) return '';
    const raw = (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')
      ? String(el.value || '')
      : String(el.innerText !== undefined ? el.innerText : (el.textContent || ''));
    const clean = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    const lower = clean.toLowerCase();
    if (/^(add comment|add a comment|write a comment)\.{0,3}$/.test(lower)) return '';
    return clean;
  }

  function clickTikTokCommentPlaceholder() {
    const triggers = document.querySelectorAll(
      '[data-e2e="comment-input"], .public-DraftEditorPlaceholder-root, [data-e2e="comment-placeholder"]'
    );
    for (const el of triggers) {
      if (!isElementVisible(el)) continue;
      syntheticClick(el);
      return true;
    }
    for (const el of document.querySelectorAll('div, span')) {
      if (!isElementVisible(el) || el.children.length > 2) continue;
      const t = (el.innerText || el.textContent || '').trim().toLowerCase();
      if (t === 'add comment...' || t === 'add comment' || t === 'add a comment...') {
        syntheticClick(el);
        return true;
      }
    }
    return false;
  }

  function findCommentInput() {
    const selectors = [
      '[data-e2e="comment-input"] [contenteditable="true"]',
      '[data-e2e="comment-input"] div[role="textbox"]',
      'div.public-DraftEditor-content[contenteditable="true"]',
      '[data-e2e="comment-input"] textarea',
      '[data-e2e="comment-input"] input[type="text"]',
      '[contenteditable="true"][aria-label*="comment" i]',
      '[contenteditable="true"][aria-placeholder*="comment" i]',
      '[contenteditable="true"][data-placeholder*="comment" i]',
      'input[placeholder*="comment" i]',
      'textarea[placeholder*="comment" i]'
    ];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isElementVisible(el) || isSearchInput(el)) continue;
        return el;
      }
    }
    return null;
  }

  function isPostButtonEnabled(btn) {
    if (!btn || !isElementVisible(btn)) return false;
    if (btn.disabled) return false;
    if (btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('data-disabled') === 'true') return false;
    if (typeof btn.className === 'string' && /disabled/i.test(btn.className)) return false;
    const style = getComputedStyle(btn);
    if (style.pointerEvents === 'none' || style.cursor === 'not-allowed') return false;
    return true;
  }

  function findPostButton(field) {
    const selectors = [
      '[data-e2e="comment-post"]',
      'div[data-e2e="comment-input"] ~ button',
      'div[data-e2e="comment-input"] ~ [role="button"]',
      'button[aria-label*="Post" i]'
    ];
    if (field && field.isConnected) {
      let p = field.parentElement;
      for (let i = 0; i < 8 && p && p !== document.body; i++) {
        for (const sel of selectors) {
          for (const btn of p.querySelectorAll(sel)) {
            if (isPostButtonEnabled(btn)) return btn;
          }
        }
        for (const btn of p.querySelectorAll('div[role="button"], button, div[data-e2e="comment-post"]')) {
          if (!isPostButtonEnabled(btn)) continue;
          const t = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          if (t === 'post') return btn;
        }
        p = p.parentElement;
      }
    }
    for (const sel of selectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (isPostButtonEnabled(btn)) return btn;
      }
    }
    for (const btn of document.querySelectorAll('div[role="button"], button')) {
      if (!isPostButtonEnabled(btn)) continue;
      const t = (btn.innerText || btn.textContent || '').trim().toLowerCase();
      if (t === 'post') return btn;
    }
    return null;
  }

  async function typeInMainWorld(field, text) {
    if (!field || !field.isConnected) return { ok: false };
    const targetId = `ae_tt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    field.setAttribute('data-ae-comment-target', targetId);
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'MAIN_TYPE_COMMENT',
        targetId,
        text
      });
      return res || { ok: false };
    } catch (e) {
      return { ok: false };
    } finally {
      try {
        if (field.isConnected) field.removeAttribute('data-ae-comment-target');
        document.querySelectorAll(`[data-ae-comment-target="${targetId}"]`).forEach(n => n.removeAttribute('data-ae-comment-target'));
      } catch (e) {}
    }
  }

  async function typeCommentText(field, text, token) {
    let activeField = field;
    const inputWrap = activeField.closest('[data-e2e="comment-input"]');
    if (inputWrap) syntheticClick(inputWrap);
    try { window.focus(); } catch (e) {}
    activeField.focus();
    syntheticClick(activeField);
    await waitWithToken(260, token);
    if (!isAlive(token)) return { ok: false, field: activeField };

    if (!activeField.isConnected) {
      const reFound = findCommentInput();
      if (!reFound) return { ok: false, field: activeField };
      activeField = reFound;
      activeField.focus();
    }

    const prefix = text.slice(0, Math.min(4, text.length)).toLowerCase();
    const hasExpectedText = (node) => {
      const cur = readCleanFieldText(node).toLowerCase();
      return cur.length > 0 && (cur.includes(prefix) || cur.length >= Math.min(3, text.length));
    };

    if (activeField.tagName === 'TEXTAREA' || activeField.tagName === 'INPUT') {
      const mainRes = await typeInMainWorld(activeField, text);
      return { ok: hasExpectedText(activeField) || !!(mainRes && mainRes.ok), field: activeField };
    }

    // Place caret inside Draft.js / Lexical inner editable leaf before trying execCommand
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        const leaf = activeField.querySelector('span[data-text="true"], [data-offset-key], [data-contents="true"], p') || activeField;
        range.selectNodeContents(leaf);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch (e) {}

    let execFailed = false;
    for (let idx = 0; idx < text.length; idx++) {
      if (!isAlive(token)) return { ok: false, field: activeField };
      const ch = text[idx];
      const before = readCleanFieldText(activeField);
      let execOk = false;
      try { execOk = document.execCommand('insertText', false, ch); } catch (e) {}
      const after = readCleanFieldText(activeField);
      if (!execOk || after === before) {
        execFailed = true;
        break;
      }
      await waitWithToken(randomDelay(25, 65), token);
    }

    // If background-tab execCommand failed (or Draft.js didn't receive full string), use MAIN-world Draft.js paste/beforeinput
    if (execFailed || !hasExpectedText(activeField)) {
      const currentPartial = readCleanFieldText(activeField);
      if (currentPartial && !currentPartial.toLowerCase().includes(prefix)) {
        try {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(activeField);
            sel.removeAllRanges();
            sel.addRange(range);
            document.execCommand('delete', false);
          }
        } catch (e) {}
      }
      const mainRes = await typeInMainWorld(activeField, text);
      if (!activeField.isConnected) {
        activeField = findCommentInput() || activeField;
      }
      return { ok: hasExpectedText(activeField) || !!(mainRes && mainRes.ok), field: activeField };
    }

    return { ok: hasExpectedText(activeField), field: activeField };
  }

  async function postTikTokComment(container, text, token) {
    const videoUrl = getActiveTikTokUrl(container);
    let field = findCommentInput();
    if (!field) {
      clickTikTokCommentPlaceholder();
      await waitWithToken(250, token);
      field = findCommentInput();
    }
    if (!field) {
      const commentBtn = findCommentButton(container);
      if (commentBtn) {
        syntheticClick(commentBtn);
        for (let i = 0; i < 14; i++) {
          await waitWithToken(220, token);
          if (!isAlive(token)) return false;
          field = findCommentInput();
          if (field) break;
          if (i === 3) clickTikTokCommentPlaceholder();
        }
      }
    }

    if (!field) {
      hudLog('warn', 'Comment box not found');
      await sendLog('warn', 'Comment box not found on this TikTok video', videoUrl);
      return false;
    }

    try {
      const typedRes = await typeCommentText(field, text, token);
      if (!isAlive(token)) return false;
      field = (typedRes && typedRes.field) || field;

      const textInBox = readCleanFieldText(field);
      if (!typedRes || !typedRes.ok || !textInBox) {
        hudLog('warn', 'Comment text did not register');
        await sendLog('warn', 'TikTok comment box did not accept typed text', videoUrl);
        return false;
      }

      await waitWithToken(randomDelay(400, 750), token);
      let postBtn = null;
      for (let i = 0; i < 14; i++) {
        postBtn = findPostButton(field);
        if (postBtn) break;
        await waitWithToken(150, token);
      }

      if (postBtn) {
        syntheticClick(postBtn);
      } else {
        field.focus();
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        field.dispatchEvent(new KeyboardEvent('keypress', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        field.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      }

      // Strictly verify the comment input cleared after posting (never return fake true)
      let submitted = false;
      for (let i = 0; i < 16; i++) {
        await waitWithToken(200, token);
        if (!field.isConnected) {
          submitted = true;
          break;
        }
        const curVal = readCleanFieldText(field);
        if (curVal === '') {
          submitted = true;
          break;
        }
        if (i === 5 && postBtn && isElementVisible(postBtn)) {
          postBtn.click();
        }
      }

      try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}

      if (!submitted) {
        hudLog('warn', postBtn ? 'TikTok comment did not submit' : 'Post button not found/enabled');
        await sendLog('warn', postBtn ? 'TikTok comment did not clear after clicking Post' : 'Could not find enabled Post button on TikTok comment', videoUrl);
        return false;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  // --- ADVANCE TO NEXT TIKTOK VIDEO ---
  async function advanceTikTok(token) {
    hudLog('info', 'Swiping up to next TikTok...');
    const prevUrl = window.location.href;
    const prevVideo = findVisibleVideo();
    const prevSrc = prevVideo ? (prevVideo.currentSrc || prevVideo.src || '') : '';
    const prevTop = prevVideo ? prevVideo.getBoundingClientRect().top : 0;

    const didAdvance = () => {
      if (window.location.href !== prevUrl) return true;
      const nowVideo = findVisibleVideo();
      if (!nowVideo) return false;
      if (prevVideo && nowVideo !== prevVideo) return true;
      const nowSrc = nowVideo.currentSrc || nowVideo.src || '';
      if (prevSrc && nowSrc && nowSrc !== prevSrc) return true;
      if (prevVideo && Math.abs(nowVideo.getBoundingClientRect().top - prevTop) > 150) return true;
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

    // Method 1: Next / Down button
    const nextBtn = Array.from(document.querySelectorAll(
      'button[data-e2e="arrow-right"], button[aria-label*="Go to next video" i], button[data-e2e="feed-nav-next"], button[aria-label*="Next video" i], button[aria-label*="Down" i]'
    )).find(isElementVisible);
    if (nextBtn) {
      nextBtn.click();
      const moved = await waitUntilAdvanced(1650);
      if (moved || !isAlive(token)) {
        await waitWithToken(350, token);
        return didAdvance() || moved;
      }
    }

    // Method 2: ArrowDown key
    try {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    } catch (e) {}
    dispatchKey('ArrowDown', 40);
    const movedByKey = await waitUntilAdvanced(1500);
    if (movedByKey || !isAlive(token)) {
      await waitWithToken(350, token);
      return didAdvance() || movedByKey;
    }

    // Method 3: Scroll / Wheel fallback
    window.scrollBy({ top: window.innerHeight * 0.95, behavior: document.hidden ? 'auto' : 'smooth' });
    const movedByScroll = await waitUntilAdvanced(1200);
    if (movedByScroll || !isAlive(token)) {
      await waitWithToken(300, token);
      return didAdvance() || movedByScroll;
    }

    document.body.dispatchEvent(new WheelEvent('wheel', {
      deltaY: 900, bubbles: true, cancelable: true, composed: true
    }));
    const movedByWheel = await waitUntilAdvanced(1200);
    return didAdvance() || movedByWheel;
  }

  function rollGap(minVal, maxVal, defMin, defMax) {
    const a = Math.max(1, Math.round(numOr(minVal, defMin)));
    const b = Math.max(1, Math.round(numOr(maxVal, defMax)));
    return randomDelay(Math.min(a, b), Math.max(a, b));
  }

  // --- PROCESS SINGLE TIKTOK VIDEO ---
  async function processVideo(token) {
    if (!isAlive(token)) return false;

    const blockedReason = detectActionBlocked();
    if (blockedReason) {
      hudLog('warn', blockedReason);
      await requestStop(blockedReason, true);
      return false;
    }

    const settings = await getSettings();

    // If we landed on TikTok search / hashtag page, click into the first video player automatically
    if (isInSearchGridWithoutPlayer()) {
      const entered = await enterVideoFromSearchOrFeed(token);
      if (!entered && isAlive(token)) {
        searchEntryAttempts++;
        if (searchEntryAttempts >= 3) {
          searchEntryAttempts = 0;
          await sendLog('info', 'No playable TikTok search card found — opening For You feed', window.location.href);
          window.location.href = 'https://www.tiktok.com/foryou';
          return false;
        }
        await waitWithToken(1800, token);
        if (isAlive(token)) loopTimeout = setTimeout(() => processVideo(token), 400);
        return false;
      }
    }

    let video = findVisibleVideo();
    for (let i = 0; i < 8 && !video && isAlive(token); i++) {
      await waitWithToken(300, token);
      video = findVisibleVideo();
    }
    if (!isAlive(token)) return false;

    if (!video) {
      const entered = await enterVideoFromSearchOrFeed(token);
      if (!entered) {
        const preSkipUrl = getActiveTikTokUrl();
        const moved = await advanceTikTok(token);
        if (moved) {
          videoCount++;
          sessionCounts.reels++;
          updateHudCounts();
          await sendAction('reel', `Skipped empty TikTok #${videoCount}`, preSkipUrl);
          hudLog('reel', `Skipped empty TikTok #${videoCount}`);
        }
      }
      if (isAlive(token)) loopTimeout = setTimeout(() => processVideo(token), 400);
      return false;
    }

    searchEntryAttempts = 0;
    ensureActiveVideoPlaying();

    for (let i = 0; i < 4 && (!Number.isFinite(video.duration) || video.duration <= 0) && isAlive(token); i++) {
      await waitWithToken(250, token);
    }
    if (!isAlive(token)) return false;

    const container = getActiveTikTokContainer(video);
    const getUrl = () => getActiveTikTokUrl(container);
    const initialUrl = getUrl();

    // 1. Check Blacklist Keywords
    if (settings.blacklist.length > 0) {
      const txt = getVideoText(container);
      const hit = settings.blacklist.find(kw => txt.includes(kw));
      if (hit) {
        hudSetStatus(`Skipped (blacklist: ${hit})`, 'running');
        hudLog('info', `Blacklisted "${hit}" — skipping engagement`);
        await sendLog('info', `Skipped TikTok (blacklist keyword: "${hit}")`, initialUrl);
        await waitWithToken(randomDelay(1400, 2500), token);
        if (!isAlive(token)) return false;
        const moved = await advanceTikTok(token);
        if (!moved && !isAlive(token)) return false;
        videoCount++;
        sessionCounts.reels++;
        updateHudCounts();
        await sendAction('reel', `Skipped TikTok #${videoCount}`, initialUrl);
        hudLog('reel', `Skipped TikTok #${videoCount}`);
        if (isAlive(token)) loopTimeout = setTimeout(() => processVideo(token), 400);
        return true;
      }
    }

    // 2. Human Watch Time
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

    const startMs = Date.now();
    hudSetStatus(`Watching ${Math.round(targetPct)}% (~${Math.round(targetDwellMs / 1000)}s)`, 'running');

    const preActWaitMs = Math.max(1000, Math.min(targetDwellMs * 0.5, randomDelay(1200, Math.max(1400, Math.round(targetDwellMs * 0.55)))));
    await waitWithToken(preActWaitMs, token);
    if (!isAlive(token)) return false;

    // 3. Decision Engine
    videosSinceLike++;
    videosSinceSave++;
    videosSinceFollow++;
    videosSinceComment++;

    const isActionEligible = (since, nextGap, maxGap, prob) => {
      if (prob <= 0) return false;
      if (maxGap <= 1) return Math.random() < prob;
      return since >= nextGap;
    };

    const wantLike = isActionEligible(videosSinceLike, nextLikeGap, settings.likeMaxGap, settings.likeProbability);
    const wantSave = isActionEligible(videosSinceSave, nextSaveGap, settings.saveMaxGap, settings.saveProbability);
    const wantFollow = isActionEligible(videosSinceFollow, nextFollowGap, settings.followMaxGap, settings.followProbability);
    const wantComment = settings.commentTexts.length > 0 && isActionEligible(videosSinceComment, nextCommentGap, settings.commentMaxGap, settings.commentProbability);

    const likeBtnCandidate = wantLike ? findLikeButton(container) : null;
    const saveBtnCandidate = wantSave ? findSaveButton(container) : null;
    const followBtnCandidate = wantFollow ? findFollowButton(container) : null;
    const commentBtnCandidate = wantComment ? findCommentButton(container) : null;

    const canLikeHere = !!(likeBtnCandidate && !isAlreadyLiked(likeBtnCandidate));
    const canSaveHere = !!(saveBtnCandidate && !isAlreadySaved(saveBtnCandidate));
    const canFollowHere = !!followBtnCandidate;
    const canCommentHere = !!(commentBtnCandidate || findCommentInput());

    if (wantLike && !canLikeHere) {
      await sendLog('info', `TikTok Like skipped — ${!likeBtnCandidate ? 'Like button not found' : 'already liked'}`, initialUrl);
      videosSinceLike = 0;
      nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
    }
    if (wantSave && !canSaveHere) {
      await sendLog('info', `TikTok Save skipped — ${!saveBtnCandidate ? 'Favorite button not found' : 'already saved'}`, initialUrl);
      videosSinceSave = 0;
      nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
    }
    if (wantFollow && !canFollowHere) {
      await sendLog('info', 'TikTok Follow skipped — already following or button not visible', initialUrl);
      videosSinceFollow = 0;
      nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
    }
    if (wantComment && !canCommentHere) {
      await sendLog('info', 'TikTok Comment skipped — Comment button not found', initialUrl);
      videosSinceComment = 0;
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
      if (eligibleComment) candidates.push({ type: 'comment', overdue: videosSinceComment >= settings.commentMaxGap, priority: 3 });
      if (eligibleSave) candidates.push({ type: 'save', overdue: videosSinceSave >= settings.saveMaxGap, priority: 2 });
      if (eligibleLike) candidates.push({ type: 'like', overdue: videosSinceLike >= settings.likeMaxGap, priority: 1 });
      if (candidates.length > 0) {
        candidates.sort((a, b) => (Number(b.overdue) - Number(a.overdue)) || (b.priority - a.priority));
        const chosen = candidates[0].type;
        if (chosen === 'comment') willComment = true;
        else if (chosen === 'save') willSave = true;
        else if (chosen === 'like') willLike = true;
      }
      if (eligibleFollow && !willComment) willFollow = true;
    } else {
      willLike = eligibleLike;
      willSave = eligibleSave;
      willComment = eligibleComment;
      willFollow = eligibleFollow;
    }

    // 4. Like
    if (willLike && isAlive(token)) {
      const slot = await reserveSlot('like');
      if (!slot.allowed) {
        hudLog('warn', `Like hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `TikTok Like skipped — hourly limit (${slot.used}/${slot.limit})`, getUrl());
      } else {
        await waitWithToken(randomDelay(300, 750), token);
        const btn = findLikeButton(container);
        if (btn && !isAlreadyLiked(btn) && isAlive(token)) {
          syntheticClick(btn);
          await waitWithToken(500, token);
          const refreshed = findLikeButton(container) || btn;
          if (isAlreadyLiked(refreshed)) {
            await sendAction('like', 'Liked TikTok', getUrl() || initialUrl);
            sessionCounts.liked++;
            videosSinceLike = 0;
            nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
            hudLog('like', `Liked TikTok! Next gap: ${nextLikeGap}`);
          } else {
            await releaseAct('like');
            await sendLog('warn', 'TikTok Like click did not register', getUrl() || initialUrl);
          }
        } else {
          await releaseAct('like');
        }
      }
    }

    // 5. Save / Favorite
    if (willSave && isAlive(token)) {
      const slot = await reserveSlot('save');
      if (!slot.allowed) {
        hudLog('warn', `Save hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `TikTok Save skipped — hourly limit (${slot.used}/${slot.limit})`, getUrl());
      } else {
        await waitWithToken(randomDelay(300, 750), token);
        const btn = findSaveButton(container);
        if (btn && !isAlreadySaved(btn) && isAlive(token)) {
          syntheticClick(btn);
          await waitWithToken(600, token);
          const refreshed = findSaveButton(container) || btn;
          if (isAlreadySaved(refreshed)) {
            await sendAction('save', 'Saved TikTok', getUrl() || initialUrl);
            sessionCounts.saved++;
            videosSinceSave = 0;
            nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
            hudLog('save', `Saved TikTok! Next gap: ${nextSaveGap}`);
          } else {
            await releaseAct('save');
            videosSinceSave = 0;
            nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
            await sendLog('warn', 'TikTok Favorite click did not register', getUrl() || initialUrl);
          }
        } else {
          await releaseAct('save');
        }
      }
    }

    // 6. Follow
    if (willFollow && isAlive(token)) {
      const slot = await reserveSlot('follow');
      if (!slot.allowed) {
        hudLog('warn', `Follow hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `TikTok Follow skipped — hourly limit (${slot.used}/${slot.limit})`, getUrl());
      } else {
        await waitWithToken(randomDelay(300, 750), token);
        const btn = findFollowButton(container);
        if (btn && isAlive(token)) {
          const prevText = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          syntheticClick(btn);
          await waitWithToken(650, token);
          const nowText = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          if (!btn.isConnected || nowText !== prevText) {
            await sendAction('follow', 'Followed TikTok creator', getUrl() || initialUrl);
            sessionCounts.followed++;
            videosSinceFollow = 0;
            nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
            hudLog('follow', `Followed! Next gap: ${nextFollowGap}`);
          } else {
            await releaseAct('follow');
            await sendLog('warn', 'TikTok Follow button state did not change', getUrl() || initialUrl);
          }
        } else {
          await releaseAct('follow');
        }
      }
    }

    // 7. Comment
    if (willComment && isAlive(token)) {
      const slot = await reserveSlot('comment');
      if (!slot.allowed) {
        hudLog('warn', `Comment hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `TikTok Comment skipped — hourly limit (${slot.used}/${slot.limit})`, getUrl());
      } else {
        const text = settings.commentTexts[Math.floor(Math.random() * settings.commentTexts.length)];
        hudLog('comment', `Typing: "${text}"`);
        const posted = await postTikTokComment(container, text, token);
        if (posted) {
          await sendAction('comment', `Commented on TikTok: "${text}"`, getUrl() || initialUrl);
          sessionCounts.commented++;
          videosSinceComment = 0;
          nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);
          hudLog('comment', `Posted! Next gap: ${nextCommentGap}`);
        } else {
          await releaseAct('comment');
          videosSinceComment = 0;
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

    // 8. Finish Watch Dwell
    const elapsed = Date.now() - startMs;
    const remainingWatchMs = Math.max(400, targetDwellMs - elapsed);
    await waitWithToken(remainingWatchMs, token);
    if (!isAlive(token)) return false;

    const watchedUrl = getUrl() || initialUrl;

    // 9. Advance & Update Count
    const moved = await advanceTikTok(token);
    if (!moved && !isAlive(token)) return false;

    videoCount++;
    sessionCounts.reels++;
    updateHudCounts();
    await sendAction('reel', `Watched TikTok #${videoCount} (${Math.round(targetPct)}%)`, watchedUrl);
    hudLog('reel', `Watched TikTok #${videoCount}`);

    if (isAlive(token)) {
      loopTimeout = setTimeout(() => processVideo(token), 400);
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
      for (const btn of document.querySelectorAll('button[aria-label*="Pause" i], [data-e2e="video-pause"], div[aria-label*="Pause" i]')) {
        if (isElementVisible(btn)) {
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
    if (tgt && tgt.closest && tgt.closest('#tt-auto-engager-hud')) return;
    if (e.type === 'keydown') {
      if (e.key === ' ' || e.key === 'k' || e.key === 'K') releasePauseLock();
    } else if (e.type === 'pointerdown') {
      if (tgt && tgt.closest && tgt.closest('video, [aria-label*="Play" i], [aria-label*="Pause" i]')) {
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
    searchEntryAttempts = 0;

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

    const savedStats = await getStoredStats();
    if (savedStats && sessionStartedAt && savedStats.sessionStart === sessionStartedAt) {
      videoCount = savedStats.reelsWatched || 0;
      sessionCounts.reels = savedStats.reelsWatched || 0;
      sessionCounts.liked = savedStats.liked || 0;
      sessionCounts.saved = savedStats.saved || 0;
      sessionCounts.followed = savedStats.followed || 0;
      sessionCounts.commented = savedStats.commented || 0;
    } else {
      videoCount = 0;
      sessionCounts.reels = 0;
      sessionCounts.liked = 0;
      sessionCounts.saved = 0;
      sessionCounts.followed = 0;
      sessionCounts.commented = 0;
    }

    videosSinceLike = 0;
    nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
    videosSinceSave = 0;
    nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
    videosSinceFollow = 0;
    nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
    videosSinceComment = 0;
    nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);

    ensureHud();
    updateHudCounts();
    updateHudTimer();

    if (isPaused) {
      deactivateKeepAlive();
      hudSetStatus('Paused — Stay on this video', 'paused');
      hudLog('info', `Paused at #${videoCount}`);
      return;
    }

    activateKeepAlive();
    hudSetStatus(`Running (${durationMins}m session)`, 'running');
    hudLog('info', `TikTok active (${durationMins}m)`);
    sendLog(
      'info',
      `TikTok (${EXT_VERSION}) active: Like ${Math.round(settings.likeProbability * 100)}%(${settings.likeMinGap}-${settings.likeMaxGap}), Save ${Math.round(settings.saveProbability * 100)}%(${settings.saveMinGap}-${settings.saveMaxGap}), Follow ${Math.round(settings.followProbability * 100)}%(${settings.followMinGap}-${settings.followMaxGap}), Comment ${Math.round(settings.commentProbability * 100)}%(${settings.commentMinGap}-${settings.commentMaxGap})`,
      getActiveTikTokUrl()
    );

    if (loopTimeout) clearTimeout(loopTimeout);
    loopTimeout = setTimeout(() => processVideo(myToken), 800);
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
    hudSetStatus('Paused — Stay on this video', 'paused');
    hudLog('info', `Paused at #${videoCount} — press Resume to continue`);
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
      videoCount = Math.max(videoCount, savedStats.reelsWatched || 0);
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
    hudSetStatus(`Resumed (from #${videoCount})`, 'running');
    hudLog('info', `Resumed from #${videoCount}`);

    if (loopTimeout) clearTimeout(loopTimeout);
    loopTimeout = setTimeout(() => processVideo(myToken), 500);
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
    hudSetStatus('Stopped — Player off', 'stopped');
    hudLog('info', 'Stopped & TikTok player paused');
    updateHudTimer();
  }

  function applyLiveSettingsUpdate(newRawSettings) {
    const s = normalizeSettings(newRawSettings);
    cachedSettings = s;
    const clampGap = (currentNext, minG, maxG) => {
      if (currentNext < minG || currentNext > maxG) return randomDelay(minG, maxG);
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
    try {
      if (hudContainer && hudContainer.parentNode) hudContainer.parentNode.removeChild(hudContainer);
    } catch (e) {}
    if (window.__ttAutoEngagerInstance === instanceObj) {
      instanceObj.active = false;
    }
  }

  const instanceObj = {
    runtimeId: CURRENT_RUNTIME_ID,
    active: true,
    destroy: destroyInstance
  };
  window.__ttAutoEngagerInstance = instanceObj;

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
