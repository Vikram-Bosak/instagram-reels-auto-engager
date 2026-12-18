// Content script – runs on Instagram, automates Reels watching, pacing, liking, saving, following, and commenting

(function() {
  'use strict';

  const CURRENT_RUNTIME_ID = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id) ? chrome.runtime.id : 'ig-local';
  const EXT_VERSION = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version_name) || 'v3.8';
  const prevInst = window.__igAutoEngagerInstance;
  if (prevInst && prevInst.runtimeId === CURRENT_RUNTIME_ID && prevInst.active) {
    console.log('[Instagram Reels Auto-Engager] Already active in this tab.');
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
  console.log(`[Instagram Reels Auto-Engager ${EXT_VERSION}] Content script initialized.`);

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
  let reelCount = 0;
  let sessionStartedAt = null;
  let sessionEndAt = null;
  let pausedRemainingMs = null;
  let cachedSettings = null;

  // Realistic human pacing and action gap counters
  let reelsSinceLike = 0;
  let nextLikeGap = 3;
  let reelsSinceSave = 0;
  let nextSaveGap = 5;
  let reelsSinceFollow = 0;
  let nextFollowGap = 8;
  let reelsSinceComment = 0;
  let nextCommentGap = 10;

  const sessionCounts = { reels: 0, liked: 0, saved: 0, followed: 0, commented: 0 };

  const DEFAULTS = {
    sessionDuration: 15, // minutes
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
  const HUD_POS_KEY = 'ig_auto_hud_pos';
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
      hudContainer.id = 'ig-auto-engager-hud';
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
          <strong style="background: linear-gradient(45deg, #f09433, #dc2743); -webkit-background-clip: text; -webkit-text-fill-color: transparent;"><span style="opacity:0.6; -webkit-text-fill-color:#9ca3af; margin-right:4px;">⋮⋮</span>📱 Reels Engager ${EXT_VERSION}</strong>
          <div style="display:flex; align-items:center; gap:6px;">
            <button id="hudPauseBtn" type="button" style="display:none; pointer-events:auto; cursor:pointer; background:#f59e0b; color:#111; border:none; border-radius:999px; padding:2px 8px; font-size:10px; font-weight:700;">⏸ Pause</button>
            <span id="hudTimer" style="font-size:11px; color:#10b981; font-weight:700;">--:--</span>
          </div>
        </div>
        <div style="font-size:11px; margin-bottom:6px; color:#bbb;" id="hudStatus">Status: Idle</div>
        <div style="display:grid; grid-template-columns: repeat(5, 1fr); gap:6px; text-align:center; font-size:10px; margin-bottom:6px;">
          <div><div style="font-weight:700; font-size:13px;" id="hudReels">0</div>Reels</div>
          <div><div style="font-weight:700; font-size:13px; color:#ff4b4b;" id="hudLiked">0</div>Like</div>
          <div><div style="font-weight:700; font-size:13px; color:#f6ad55;" id="hudSaved">0</div>Save</div>
          <div><div style="font-weight:700; font-size:13px; color:#3b82f6;" id="hudFollowed">0</div>Follow</div>
          <div><div style="font-weight:700; font-size:13px; color:#10b981;" id="hudCommented">0</div>Cmnt</div>
        </div>
        <div style="font-size:10px; color:#888; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:220px;" id="hudLog">Ready</div>
      `;

      document.body.appendChild(hudContainer);
      hudEls.status = hudContainer.querySelector('#hudStatus');
      hudEls.timer = hudContainer.querySelector('#hudTimer');
      hudEls.pauseBtn = hudContainer.querySelector('#hudPauseBtn');
      hudEls.reels = hudContainer.querySelector('#hudReels');
      hudEls.liked = hudContainer.querySelector('#hudLiked');
      hudEls.saved = hudContainer.querySelector('#hudSaved');
      hudEls.followed = hudContainer.querySelector('#hudFollowed');
      hudEls.commented = hudContainer.querySelector('#hudCommented');
      hudEls.log = hudContainer.querySelector('#hudLog');

      if (hudEls.pauseBtn) {
        hudEls.pauseBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          try {
            const vid = findVisibleVideo();
            const c = vid ? getActiveReelContainer(vid) : null;
            chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE', url: getActiveReelUrl(c, vid) }).catch(() => {});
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
    console.log(`[Reels Auto-Engager] Status: ${text}`);
  }

  function hudLog(kind, text) {
    ensureHud();
    if (hudEls.log) hudEls.log.textContent = `[${kind.toUpperCase()}] ${text}`;
    updateHudCounts();
    console.log(`[Reels Auto-Engager ${kind}] ${text}`);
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
      console.log('[Reels Auto-Engager] Timer reached 00:00! Auto-stopping session.');
      requestStop(`Session timer finished (${minsDone}m complete)`);
    }
  }
  hudTimerInterval = setInterval(updateHudTimer, 1000);

  function isOnReelsPage() {
    const path = window.location.pathname;
    return path.includes('/reel') || path === '/' || path.includes('/explore') || !!findVisibleVideo();
  }

  function randomDelay(min, max) {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return Math.floor(Math.random() * (hi - lo + 1)) + lo;
  }

  function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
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

  // --- SAFETY / ACTION BLOCKED DETECTION ---
  function detectActionBlocked() {
    const path = window.location.pathname.toLowerCase();
    if (path.includes('/challenge') || path.includes('/accounts/suspended') || path.includes('/accounts/login')) {
      return `Safety redirect detected (${path})`;
    }
    const blockPhrases = [
      'action blocked',
      'try again later',
      'we restrict certain activity',
      'suspicious activity',
      "confirm you're human",
      'confirm you are human',
      'help us confirm',
      'unusual activity'
    ];
    const dialogs = document.querySelectorAll('div[role="dialog"], div[role="alertdialog"]');
    for (const dlg of dialogs) {
      if (!isElementVisible(dlg)) continue;
      const txt = (dlg.innerText || '').toLowerCase();
      for (const phrase of blockPhrases) {
        if (txt.includes(phrase)) {
          return `Instagram safety prompt detected ("${phrase}")`;
        }
      }
    }
    return null;
  }

  // --- NATURAL SYNTHETIC CLICK ---
  function syntheticClick(el) {
    if (!el) return false;
    const target = el.closest('button, [role="button"]') || el;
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

  // --- VISIBILITY & DOM HELPERS ---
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

  function getSvgLabels(el) {
    const labels = [];
    const push = (s) => {
      if (s && typeof s === 'string') {
        const clean = s.trim().toLowerCase();
        if (clean) labels.push(clean);
      }
    };
    if (!el) return labels;
    push(el.getAttribute && el.getAttribute('aria-label'));
    if (el.tagName && el.tagName.toLowerCase() === 'svg') {
      const title = el.querySelector('title');
      if (title) push(title.textContent);
    }
    if (el.querySelectorAll) {
      for (const svg of el.querySelectorAll('svg')) {
        push(svg.getAttribute('aria-label'));
        const title = svg.querySelector('title');
        if (title) push(title.textContent);
      }
    }
    return labels;
  }

  function isLargeIcon(el) {
    const svg = el.tagName && el.tagName.toLowerCase() === 'svg' ? el : el.querySelector && el.querySelector('svg');
    if (!svg) return true;
    const rect = svg.getBoundingClientRect();
    // Ignore tiny 12x12 comment-like hearts; reel action icons are >= 16px
    return rect.width >= 16 && rect.height >= 16;
  }

  function findVisibleVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (!videos.length) return null;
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
      // Prefer video with largest visible area, slight bonus if actively playing
      const score = area + (!v.paused && v.readyState >= 2 ? 5000 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function hasAnyActionIcon(node) {
    if (!node) return false;
    for (const svg of node.querySelectorAll('svg')) {
      const labels = getSvgLabels(svg);
      for (const l of labels) {
        if (
          l === 'like' || l === 'unlike' || l === 'comment' ||
          l.includes('पसंद') || l.includes('टिप्पणी') ||
          l === 'me gusta' || l === 'curtir' || l === "j'aime"
        ) {
          return true;
        }
      }
    }
    return false;
  }

  function getActiveReelContainer(video) {
    const v = video || findVisibleVideo();
    if (!v) {
      return document.querySelector('article[role="presentation"]') || document.querySelector('main') || document.body;
    }

    let node = v.parentElement;
    let bestSingleVideo = v.parentElement;
    let bestWithActions = null;

    for (let i = 0; i < 24 && node && node !== document.body && node !== document.documentElement; i++) {
      if (node.tagName === 'NAV' || node.querySelector('nav')) {
        break;
      }
      const videoCount = node.querySelectorAll('video').length;
      if (videoCount > 1) {
        break; // Reached multi-reel feed wrapper
      }
      bestSingleVideo = node;
      if (hasAnyActionIcon(node)) {
        if (!bestWithActions) {
          bestWithActions = node;
        } else {
          // Allow climbing one or two levels if still single-video and not MAIN,
          // in case Save or Follow sits in a sibling column of the same reel card.
          const rect = node.getBoundingClientRect();
          if (node.tagName !== 'MAIN' && rect.height <= window.innerHeight * 1.25) {
            bestWithActions = node;
          }
        }
      }
      if (node.tagName === 'MAIN' || node.tagName === 'ARTICLE') break;
      node = node.parentElement;
    }

    return bestWithActions || bestSingleVideo || document.querySelector('main') || document.body;
  }

  function getReelText(container) {
    if (!container) return '';
    return (container.innerText || '').toLowerCase();
  }

  function extractReelUrlFromPath(pathOrHref) {
    if (!pathOrHref || typeof pathOrHref !== 'string') return '';
    const m = pathOrHref.match(/\/(?:reel|reels|p)\/([A-Za-z0-9_-]+)/i);
    if (!m || !m[1]) return '';
    const code = m[1];
    const ignored = new Set(['audio', 'videos', 'popular', 'effects', 'saved', 'explore']);
    if (ignored.has(code.toLowerCase()) || code.length < 5) return '';
    return `https://www.instagram.com/reel/${code}/`;
  }

  function getActiveReelUrl(container, video) {
    if (container && container.querySelectorAll) {
      for (const a of container.querySelectorAll('a[href]')) {
        const u = extractReelUrlFromPath(a.getAttribute('href') || '');
        if (u) return u;
      }
    }
    const fromLoc = extractReelUrlFromPath(window.location.pathname);
    if (fromLoc) return fromLoc;

    if (video) {
      const vRect = video.getBoundingClientRect();
      for (const a of document.querySelectorAll('a[href*="/reel/"], a[href*="/reels/"], a[href*="/p/"]')) {
        if (!isElementVisible(a) || a.closest('nav')) continue;
        const aRect = a.getBoundingClientRect();
        if (aRect.bottom < vRect.top - 100 || aRect.top > vRect.bottom + 100) continue;
        const u = extractReelUrlFromPath(a.getAttribute('href') || '');
        if (u) return u;
      }
    }
    return window.location.href;
  }

  function pickClosestVisibleButton(candidates, video) {
    const valid = candidates.filter(btn => {
      if (!btn || !isElementVisible(btn)) return false;
      if (btn.closest('nav')) return false;
      if (btn.closest('div[role="dialog"]') && !video?.closest('div[role="dialog"]')) return false;
      return true;
    });
    if (!valid.length) return null;
    if (!video) return valid[0];

    const vRect = video.getBoundingClientRect();
    const vCenterY = (vRect.top + vRect.bottom) / 2;
    let best = null;
    let bestDist = Infinity;
    for (const btn of valid) {
      const bRect = btn.getBoundingClientRect();
      // Must overlap roughly with the active reel's vertical band
      if (bRect.bottom < vRect.top - 120 || bRect.top > vRect.bottom + 120) continue;
      const bCenterY = (bRect.top + bRect.bottom) / 2;
      const dist = Math.abs(bCenterY - vCenterY);
      if (dist < bestDist) {
        bestDist = dist;
        best = btn;
      }
    }
    return best || valid[0];
  }

  function searchButtonWithFallback(container, video, finderInRoot) {
    if (container) {
      const inContainer = finderInRoot(container, video);
      if (inContainer) return inContainer;
    }
    const fallbackRoot = document.querySelector('main') || document.body;
    if (fallbackRoot && fallbackRoot !== container) {
      return finderInRoot(fallbackRoot, video);
    }
    return null;
  }

  // --- ACTION BUTTON FINDERS ---
  const LIKE_EXACT_OR_WORDS = [
    'like', 'unlike', 'me gusta', 'ya no me gusta', 'curtir', 'não curtir',
    "j'aime", "je n'aime plus", 'je n’aime plus', 'gefällt mir', 'gefällt mir nicht mehr',
    'mi piace', 'non mi piace più', 'पसंद करें', 'पसंद', 'पसंद निकालें', 'पसंद हटाएं',
    'beğen', 'beğenmekten vazgeç', 'нравится', 'не нравится', 'いいね！'
  ];
  const UNLIKE_WORDS = [
    'unlike', 'ya no me gusta', 'não curtir', "je n'aime plus", 'je n’aime plus',
    'gefällt mir nicht mehr', 'non mi piace più', 'पसंद निकालें', 'पसंद हटाएं',
    'beğenmekten vazgeç', 'не нравится'
  ];

  function findLikeButton(container, video) {
    return searchButtonWithFallback(container, video, (root, vid) => {
      const matches = [];
      const seen = new Set();
      const checkCandidate = (el) => {
        if (!el || seen.has(el)) return;
        seen.add(el);
        if (!isElementVisible(el) || !isLargeIcon(el)) return;
        const labels = getSvgLabels(el);
        if (labels.some(l => LIKE_EXACT_OR_WORDS.includes(l))) {
          matches.push(el);
          return;
        }
        // SVG Heart path fallback
        for (const path of el.querySelectorAll('svg path')) {
          const d = path.getAttribute('d') || '';
          if (d.includes('M16.792') || d.includes('34.6 6.1') || d.includes('34.6 3.1') || d.includes('12 21.35')) {
            matches.push(el);
            break;
          }
        }
      };
      for (const el of root.querySelectorAll('button, [role="button"], [tabindex="0"]')) {
        checkCandidate(el);
      }
      for (const svg of root.querySelectorAll('svg[aria-label]')) {
        const clickable = svg.closest('button, [role="button"], [tabindex="0"]') || svg.parentElement;
        checkCandidate(clickable);
      }
      return pickClosestVisibleButton(matches, vid);
    });
  }

  function isAlreadyLiked(likeBtn) {
    if (!likeBtn) return false;
    const labels = getSvgLabels(likeBtn);
    if (labels.some(l => UNLIKE_WORDS.includes(l))) return true;

    for (const svgEl of likeBtn.querySelectorAll('svg, svg path')) {
      const fill = (svgEl.getAttribute('fill') || svgEl.style.fill || '').toLowerCase();
      const color = (svgEl.getAttribute('color') || getComputedStyle(svgEl).color || '').toLowerCase();
      if (
        fill.includes('rgb(255, 48, 64)') || fill.includes('#ff3040') ||
        fill.includes('rgb(237, 73, 86)') || fill.includes('#ed4956') ||
        color.includes('rgb(255, 48, 64)') || color.includes('rgb(237, 73, 86)')
      ) {
        return true;
      }
    }
    return false;
  }

  const SAVE_SUBSTRINGS = [
    'save', 'bookmark', 'guardar', 'salvar', 'enregistrer', 'speichern', 'salva',
    'सहेज', 'सेव', 'kaydet', 'сохранить', '保存'
  ];
  const SAVED_WORDS = [
    'saved', 'remove', 'remove from saved', 'unsave', 'eliminar', 'remover', 'supprimer',
    'entfernen', 'rimuovi', 'सहेजा गया', 'हटाएं', 'kaldır', 'удалить'
  ];

  function findSaveButton(container, video) {
    return searchButtonWithFallback(container, video, (root, vid) => {
      const matches = [];
      const seen = new Set();
      const checkCandidate = (el) => {
        if (!el || seen.has(el)) return;
        seen.add(el);
        if (!isElementVisible(el) || !isLargeIcon(el)) return;
        const labels = getSvgLabels(el);
        const isBookmarkSvg = Array.from(el.querySelectorAll('svg path, svg polygon')).some(node => {
          const d = node.getAttribute('d') || node.getAttribute('points') || '';
          return d.includes('20 21') || d.includes('12 13.44') || d.includes('M20 22') || d.includes('M19 21') || d.includes('M18 21') || d.includes('M17.5 2');
        });
        const hasSaveLabel = labels.some(l => SAVE_SUBSTRINGS.some(sub => l.includes(sub)));
        if (isBookmarkSvg || hasSaveLabel) {
          matches.push(el);
        }
      };

      for (const el of root.querySelectorAll('button, [role="button"], [tabindex="0"]')) {
        checkCandidate(el);
      }
      for (const svg of root.querySelectorAll('svg[aria-label]')) {
        const clickable = svg.closest('button, [role="button"], [tabindex="0"]') || svg.parentElement;
        checkCandidate(clickable);
      }
      return pickClosestVisibleButton(matches, vid);
    });
  }

  function isAlreadySaved(saveBtn) {
    if (!saveBtn) return false;
    const labels = getSvgLabels(saveBtn);
    if (labels.some(l => SAVED_WORDS.some(w => l === w || l.includes('remove from saved') || l.includes('saved')))) {
      return true;
    }
    for (const node of saveBtn.querySelectorAll('svg path[d*="M20 22"], svg path[d*="M19 21"], svg path[d*="M18 21"], svg polygon')) {
      const fill = (node.getAttribute('fill') || '').toLowerCase();
      if (node.tagName.toLowerCase() === 'polygon') {
        if (fill && fill !== 'none') return true;
      } else if (node.getAttribute('d')?.includes('M20 22') && fill !== 'none') {
        return true;
      }
    }
    return false;
  }

  function findMoreButton(container, video) {
    return searchButtonWithFallback(container, video, (root, vid) => {
      const matches = [];
      for (const el of root.querySelectorAll('button, [role="button"], [tabindex="0"]')) {
        if (!isElementVisible(el) || !isLargeIcon(el)) continue;
        const labels = getSvgLabels(el);
        if (labels.some(l => l === 'more' || l === 'more options' || l.includes('more option') || l.includes('अधिक'))) {
          matches.push(el);
        }
      }
      return pickClosestVisibleButton(matches, vid);
    });
  }

  async function saveViaMoreMenu(container, video, token) {
    const moreBtn = findMoreButton(container, video);
    if (!moreBtn) {
      return { ok: false, reason: 'No Save button or More (•••) button on this reel' };
    }

    syntheticClick(moreBtn);
    let saveItem = null;
    let alreadySavedItem = null;
    let seenTexts = [];

    for (let i = 0; i < 8; i++) {
      await waitWithToken(150, token);
      if (!isAlive(token)) return { ok: false, reason: 'stopped' };

      const menuItems = Array.from(document.querySelectorAll(
        'div[role="dialog"] button, div[role="dialog"] [role="button"], div[role="dialog"] [tabindex="0"], div[role="dialog"] a, div[role="menu"] [role="menuitem"], div[role="menu"] button, [role="menuitem"], button, [role="button"], div[role="dialog"] div, div[role="dialog"] span'
      )).filter(el => {
        if (!isElementVisible(el) || el.closest('nav')) return false;
        const tag = el.tagName.toLowerCase();
        if ((tag === 'div' || tag === 'span') && !el.getAttribute('role') && !el.hasAttribute('tabindex')) {
          return el.children.length === 0;
        }
        return true;
      });

      const texts = [];
      for (const item of menuItems) {
        const txt = (item.innerText || item.textContent || '').trim().toLowerCase();
        if (txt && txt.length <= 40 && !texts.includes(txt)) texts.push(txt);
        if (!saveItem && (txt === 'save' || txt === 'save reel' || txt === 'save post' || txt === 'save video' || txt === 'add to saved' || txt === 'bookmark' || txt === 'सहेजें' || txt === 'सेव करें')) {
          saveItem = item;
        } else if (!alreadySavedItem && (txt === 'unsave' || txt === 'saved' || txt === 'remove from saved' || txt === 'सहेजा गया')) {
          alreadySavedItem = item;
        }
      }
      if (texts.length) seenTexts = texts;
      if (saveItem || alreadySavedItem) break;
    }

    if (saveItem) {
      syntheticClick(saveItem);
      await waitWithToken(550, token);
      return { ok: true, reason: 'Saved via More menu' };
    }

    dispatchKey('Escape', 27);
    await waitWithToken(350, token);
    if (alreadySavedItem) {
      return { ok: false, alreadySaved: true, reason: 'Reel was already saved' };
    }
    const preview = seenTexts.slice(0, 6).join(', ') || 'none';
    return { ok: false, reason: `More menu has no Save option (items: ${preview})` };
  }

  const FOLLOW_EXACT_TEXTS = new Set([
    'follow', 'फ़ॉलो करें', 'फ़ॉलो', 'seguir', 'suivre', 'folgen', 'segui', 'takip et', 'подписаться', 'フォローする'
  ]);

  function findFollowButton(container, video) {
    return searchButtonWithFallback(container, video, (root, vid) => {
      const matches = [];
      for (const btn of root.querySelectorAll('button, [role="button"]')) {
        if (!isElementVisible(btn)) continue;
        const rawText = (btn.innerText || btn.textContent || '').replace(/[•·]/g, ' ').trim().toLowerCase();
        const ariaLabel = (btn.getAttribute('aria-label') || '').trim().toLowerCase();

        // Skip outer wrapper elements that contain another nested Follow button
        const hasNestedFollow = Array.from(btn.querySelectorAll('button, [role="button"]')).some(child => {
          const ct = (child.innerText || child.textContent || '').replace(/[•·]/g, ' ').trim().toLowerCase();
          return FOLLOW_EXACT_TEXTS.has(ct);
        });
        if (hasNestedFollow) continue;

        if (FOLLOW_EXACT_TEXTS.has(rawText)) {
          matches.push(btn);
        } else if (ariaLabel.startsWith('follow ') && !rawText.includes('following') && !rawText.includes('requested')) {
          matches.push(btn);
        }
      }
      return pickClosestVisibleButton(matches, vid);
    });
  }

  const COMMENT_SUBSTRINGS = [
    'comment', 'comentar', 'commenter', 'kommentieren', 'commenta',
    'टिप्पणी', 'कमेंट', 'yorum', 'коммент', 'コメント'
  ];

  function findCommentButton(container, video) {
    return searchButtonWithFallback(container, video, (root, vid) => {
      const matches = [];
      const seen = new Set();
      const checkCandidate = (el) => {
        if (!el || seen.has(el)) return;
        seen.add(el);
        if (!isElementVisible(el) || !isLargeIcon(el)) return;
        const labels = getSvgLabels(el);
        const hasCommentLabel = labels.some(l =>
          COMMENT_SUBSTRINGS.some(sub => l.includes(sub)) &&
          !l.includes('turn off') && !l.includes('disable') && !l.includes('hide')
        );
        if (hasCommentLabel) {
          matches.push(el);
          return;
        }
        for (const path of el.querySelectorAll('svg path')) {
          const d = path.getAttribute('d') || '';
          if (d.includes('M20.656') || d.includes('M12 20.5')) {
            matches.push(el);
            break;
          }
        }
      };

      for (const el of root.querySelectorAll('button, [role="button"], [tabindex="0"]')) {
        checkCandidate(el);
      }
      for (const svg of root.querySelectorAll('svg[aria-label]')) {
        const clickable = svg.closest('button, [role="button"], [tabindex="0"]') || svg.parentElement;
        checkCandidate(clickable);
      }
      return pickClosestVisibleButton(matches, vid);
    });
  }

  // --- RELIABLE SWIPE / ADVANCE MECHANISM ---
  function scrollableAncestor(el) {
    let node = el;
    while (node && node !== document.body) {
      const overflowY = getComputedStyle(node).overflowY;
      if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 10) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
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

  async function advanceReel(token) {
    hudLog('info', 'Swiping up to next reel...');
    const prevVideo = findVisibleVideo();
    const prevSrc = prevVideo ? (prevVideo.currentSrc || prevVideo.src || '') : '';
    const prevTop = prevVideo ? prevVideo.getBoundingClientRect().top : 0;
    const prevUrl = window.location.href;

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

    // Method 1: Click Instagram's Next/Down button if visible
    const nextButtons = [
      ...document.querySelectorAll('button[aria-label*="Next" i], button[aria-label*="Down" i], div[role="button"][aria-label*="Next" i], div[role="button"][aria-label*="Down" i]'),
      ...document.querySelectorAll('svg[aria-label*="Next" i], svg[aria-label*="Down" i]')
    ].map(el => el.closest('button, [role="button"]') || el).filter(isElementVisible);

    if (nextButtons.length > 0) {
      nextButtons[0].click();
      const moved = await waitUntilAdvanced(1650);
      if (moved || !isAlive(token)) {
        await waitWithToken(350, token);
        return true;
      }
    }

    // Method 2: ArrowDown (or ArrowRight inside Explore/Search modal dialogs)
    if (document.querySelector('div[role="dialog"]')) {
      dispatchKey('ArrowRight', 39);
      const movedByRight = await waitUntilAdvanced(1400);
      if (movedByRight || !isAlive(token)) {
        await waitWithToken(350, token);
        return didAdvance() || movedByRight;
      }
    }

    dispatchKey('ArrowDown', 40);
    const movedByKey = await waitUntilAdvanced(1500);
    if (movedByKey || !isAlive(token)) {
      await waitWithToken(350, token);
      return didAdvance() || movedByKey;
    }

    // Method 3: Scrollable container & window scroll first (instant when tab hidden to avoid rAF throttling)
    const video = findVisibleVideo();
    const scroller = video ? scrollableAncestor(video) : null;
    const scrollBehavior = document.hidden ? 'auto' : 'smooth';
    if (scroller) {
      scroller.scrollBy({ top: scroller.clientHeight || window.innerHeight, behavior: scrollBehavior });
    } else {
      window.scrollBy({ top: window.innerHeight * 0.95, behavior: scrollBehavior });
    }
    const movedByScroll = await waitUntilAdvanced(1200);
    if (movedByScroll || !isAlive(token)) {
      await waitWithToken(300, token);
      return didAdvance() || movedByScroll;
    }

    (document.querySelector('main') || document.body).dispatchEvent(new WheelEvent('wheel', {
      deltaY: 900,
      bubbles: true,
      cancelable: true,
      composed: true
    }));

    const movedByWheel = await waitUntilAdvanced(1200);
    return didAdvance() || movedByWheel;
  }

  // --- POST COMMENT ---
  function isSearchField(el) {
    if (!el) return true;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'search' || type === 'hidden') return true;
    const meta = [
      el.getAttribute('aria-label') || '',
      el.getAttribute('placeholder') || '',
      el.getAttribute('aria-placeholder') || '',
      el.getAttribute('name') || '',
      el.getAttribute('id') || ''
    ].join(' ').toLowerCase();
    return meta.includes('search') || meta.includes('खोज');
  }

  function readCleanFieldText(el) {
    if (!el || !el.isConnected) return '';
    const raw = (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')
      ? String(el.value || '')
      : String(el.innerText !== undefined ? el.innerText : (el.textContent || ''));
    const clean = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    const lower = clean.toLowerCase();
    if (/^(add a comment|add comment|write a comment|टिप्पणी जोड़ें|कमेंट जोड़ें)\.{0,3}$/.test(lower)) {
      return '';
    }
    return clean;
  }

  function findCommentInput() {
    const primarySelectors = [
      'textarea[aria-label*="comment" i]',
      'textarea[placeholder*="comment" i]',
      'input[aria-label*="comment" i]',
      'input[placeholder*="comment" i]',
      'textarea[aria-label*="टिप्पणी" i]',
      'textarea[placeholder*="टिप्पणी" i]',
      'input[aria-label*="टिप्पणी" i]',
      'input[placeholder*="टिप्पणी" i]',
      '[contenteditable="true"][aria-label*="comment" i]',
      '[contenteditable="true"][aria-placeholder*="comment" i]',
      '[contenteditable="true"][data-placeholder*="comment" i]',
      '[contenteditable="true"][aria-label*="टिप्पणी" i]'
    ];
    for (const sel of primarySelectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isElementVisible(el) || el.closest('nav') || isSearchField(el)) continue;
        return el;
      }
    }

    const secondarySelectors = [
      '[contenteditable="true"][data-lexical-editor="true"]',
      '[contenteditable="true"][role="textbox"]',
      'div.notranslate[contenteditable="true"]',
      'div[role="dialog"] textarea',
      'div[role="dialog"] input[type="text"]',
      'div[role="dialog"] [contenteditable="true"]',
      'form textarea',
      'form input[type="text"]'
    ];
    for (const sel of secondarySelectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isElementVisible(el) || el.closest('nav') || isSearchField(el)) continue;
        return el;
      }
    }
    return null;
  }

  function findPostButton(field) {
    if (!field || !field.isConnected) return null;
    const POST_TEXTS = new Set([
      'post', 'पोस्ट करें', 'पोस्ट', 'publicar', 'publier', 'posten', 'pubblica', 'send', 'भेजें', 'paylaş', 'опубликовать'
    ]);
    const isPostCandidate = (b) => {
      if (!isElementVisible(b)) return false;
      if (b.disabled || b.getAttribute('aria-disabled') === 'true' || b.getAttribute('tabindex') === '-1') return false;
      const style = getComputedStyle(b);
      if (style.pointerEvents === 'none') return false;
      const t = (b.innerText || b.textContent || '').trim().toLowerCase();
      const label = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      const svgLabels = getSvgLabels(b);
      return (
        b.type === 'submit' ||
        POST_TEXTS.has(t) ||
        POST_TEXTS.has(label) ||
        svgLabels.some(l => POST_TEXTS.has(l))
      );
    };

    // Climb outward up to 14 levels from field (don't get trapped inside a <form> if Post sits beside it)
    let p = field.parentElement;
    for (let i = 0; i < 14 && p && p !== document.body && p !== document.documentElement; i++) {
      for (const btn of p.querySelectorAll('button, [role="button"], [tabindex="0"]')) {
        if (isPostCandidate(btn)) return btn;
      }
      if (p.tagName === 'MAIN') break;
      p = p.parentElement;
    }

    const dialog = field.closest('div[role="dialog"]');
    if (dialog) {
      for (const btn of dialog.querySelectorAll('button, [role="button"], [tabindex="0"]')) {
        if (isPostCandidate(btn)) return btn;
      }
    }
    return null;
  }

  function clickCommentPlaceholderIfAny() {
    const phrases = ['add a comment', 'टिप्पणी जोड़ें', 'कमेंट जोड़ें'];
    for (const el of document.querySelectorAll('div[role="button"], button, span, div')) {
      if (!isElementVisible(el) || el.closest('nav')) continue;
      if (el.children.length > 2) continue;
      const t = (el.innerText || el.textContent || '').trim().toLowerCase();
      if (phrases.some(p => t.startsWith(p))) {
        syntheticClick(el);
        return true;
      }
    }
    return false;
  }

  async function typeInMainWorld(field, text) {
    if (!field || !field.isConnected) return { ok: false };
    const targetId = `ae_ig_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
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

  async function typeNaturally(field, text, token) {
    let activeField = field;
    try { window.focus(); } catch (e) {}
    activeField.focus();
    syntheticClick(activeField);
    await waitWithToken(250, token);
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
      const proto = activeField.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      let current = '';
      for (const ch of text) {
        if (!isAlive(token)) return { ok: false, field: activeField };
        if (!activeField.isConnected) {
          const reFound = findCommentInput();
          if (!reFound) break;
          activeField = reFound;
        }
        current += ch;
        if (nativeSetter) {
          nativeSetter.call(activeField, current);
        } else {
          activeField.value = current;
        }
        activeField.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: ch
        }));
        await waitWithToken(randomDelay(25, 65), token);
      }
      if (!activeField.isConnected) {
        activeField = findCommentInput() || activeField;
      }
      // Sync React's MAIN-world _valueTracker so React always accepts the value and renders Post button
      const mainRes = await typeInMainWorld(activeField, text);
      return { ok: hasExpectedText(activeField) || !!(mainRes && mainRes.ok), field: activeField };
    }

    // contenteditable (Lexical / Draft.js): try execCommand when tab is active, then MAIN-world paste/beforeinput
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        const targetNode = activeField.querySelector('p, span[data-text="true"], [data-contents="true"]') || activeField;
        range.selectNodeContents(targetNode);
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

    if (execFailed || !hasExpectedText(activeField)) {
      const currentPartial = readCleanFieldText(activeField);
      if (currentPartial && !currentPartial.toLowerCase().includes(prefix)) {
        // Clear partial broken text before MAIN insertion if needed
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

  async function closeCommentDrawer(commentBtn, token) {
    const closeSelectors = [
      'div[role="dialog"] button[aria-label*="Close" i]',
      'div[role="dialog"] [role="button"][aria-label*="Close" i]',
      'div[role="dialog"] svg[aria-label*="Close" i]',
      'svg[aria-label="Close"]',
      'svg[aria-label="बंद करें"]'
    ];
    for (const sel of closeSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        const btn = el.closest('button, [role="button"]') || el;
        if (isElementVisible(btn)) {
          syntheticClick(btn);
          await waitWithToken(450, token);
          if (!findCommentInput()) return;
        }
      }
    }
    dispatchKey('Escape', 27);
    await waitWithToken(400, token);
    if (findCommentInput() && commentBtn && isElementVisible(commentBtn)) {
      syntheticClick(commentBtn);
      await waitWithToken(400, token);
    }
  }

  async function postComment(container, video, text, token) {
    const reelUrl = getReelUrl();
    const commentBtn = findCommentButton(container, video);
    let field = findCommentInput();
    let openedByUs = false;

    try {
      if (!field) {
        if (!commentBtn) {
          hudLog('warn', 'Comment button not found');
          await sendLog('warn', 'Comment button not found on this reel', reelUrl);
          return false;
        }
        syntheticClick(commentBtn);
        openedByUs = true;

        // Wait up to 3.6s for comment input box to appear (clicking placeholder if present)
        let clickedPlaceholder = false;
        for (let i = 0; i < 18; i++) {
          if (!isAlive(token)) return false;
          field = findCommentInput();
          if (field) break;
          if ((i === 2 || i === 6) && !clickedPlaceholder) {
            clickedPlaceholder = clickCommentPlaceholderIfAny();
          }
          await waitWithToken(200, token);
        }
      }

      if (!field) {
        hudLog('warn', 'Comment input box not found');
        await sendLog('warn', 'Comment input box did not open on Instagram reel', reelUrl);
        if (openedByUs) await closeCommentDrawer(commentBtn, token);
        return false;
      }

      const typedRes = await typeNaturally(field, text, token);
      if (!isAlive(token)) {
        if (openedByUs) await closeCommentDrawer(commentBtn, token);
        return false;
      }
      field = (typedRes && typedRes.field) || field;

      const textInBox = readCleanFieldText(field);
      if (!typedRes || !typedRes.ok || !textInBox) {
        hudLog('warn', 'Comment text did not register');
        await sendLog('warn', 'Instagram comment box did not accept typed text', reelUrl);
        if (openedByUs) await closeCommentDrawer(commentBtn, token);
        return false;
      }

      await waitWithToken(randomDelay(450, 800), token);

      // Wait up to 2.4s for Post button to appear/enable
      let postBtn = null;
      for (let i = 0; i < 16; i++) {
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

      // Strictly verify that the previously populated input box cleared or detached
      let submitted = false;
      for (let i = 0; i < 15; i++) {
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
        if (i === 4 && postBtn && isElementVisible(postBtn)) {
          postBtn.click();
        }
      }

      if (openedByUs) {
        await closeCommentDrawer(commentBtn, token);
      } else {
        try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}
      }

      if (!submitted) {
        hudLog('warn', postBtn ? 'Comment did not submit' : 'Post comment button not found');
        await sendLog('warn', postBtn ? 'Instagram comment did not clear after clicking Post' : 'Could not find Post button for Instagram comment', reelUrl);
        return false;
      }
      return true;
    } catch (e) {
      if (openedByUs) await closeCommentDrawer(commentBtn, token);
      return false;
    }
  }

  // --- HELPER: RESOLVE GAP ---
  function rollGap(minVal, maxVal, defMin, defMax) {
    const a = Math.max(1, Math.round(numOr(minVal, defMin)));
    const b = Math.max(1, Math.round(numOr(maxVal, defMax)));
    return randomDelay(Math.min(a, b), Math.max(a, b));
  }

  // --- AUTO-ENTER REELS FROM KEYWORD SEARCH / EXPLORE / HOME ---
  let igSearchEntryAttempts = 0;

  async function enterReelFromExploreOrSearch(token) {
    const path = window.location.pathname.toLowerCase();
    // Click Reels filter tab on search/explore if present
    for (const tab of document.querySelectorAll('[role="tab"], main a[href*="/reels/"]')) {
      if (!isElementVisible(tab)) continue;
      const t = (tab.innerText || tab.textContent || '').trim().toLowerCase();
      if ((t === 'reels' || t === 'रील्स') && tab.getAttribute('aria-selected') !== 'true') {
        syntheticClick(tab);
        await waitWithToken(1000, token);
        break;
      }
    }

    const reelLinks = Array.from(document.querySelectorAll(
      'main a[href*="/reel/"], main a[href*="/p/"], a[href*="/reel/"]'
    )).filter(a => isElementVisible(a) && !a.closest('nav'));

    if (reelLinks.length > 0 && (path.includes('/explore') || path.includes('/search') || path.includes('/tags'))) {
      hudLog('info', 'Opening keyword reel...');
      syntheticClick(reelLinks[0]);
      for (let i = 0; i < 10 && isAlive(token); i++) {
        await waitWithToken(300, token);
        if (findVisibleVideo()) {
          igSearchEntryAttempts = 0;
          return true;
        }
      }
    }

    // If on home feed without reels player, click Reels nav link as fallback
    const reelsNav = Array.from(document.querySelectorAll('a[href="/reels/"], a[href^="/reels/"]')).find(isElementVisible);
    if (reelsNav && igSearchEntryAttempts >= 2) {
      syntheticClick(reelsNav);
      await waitWithToken(1200, token);
      return true;
    }
    return false;
  }

  // --- PROCESS SINGLE REEL ---
  async function processReel(token) {
    if (!isAlive(token)) return false;

    const blockedReason = detectActionBlocked();
    if (blockedReason) {
      hudLog('warn', blockedReason);
      await requestStop(blockedReason, true);
      return false;
    }

    const settings = await getSettings();

    // Wait briefly if video is still transitioning into view
    let video = findVisibleVideo();
    for (let i = 0; i < 8 && !video && isAlive(token); i++) {
      await waitWithToken(300, token);
      video = findVisibleVideo();
    }

    if (!isAlive(token)) return false;

    if (!video) {
      const entered = await enterReelFromExploreOrSearch(token);
      if (entered) {
        if (isAlive(token)) loopTimeout = setTimeout(() => processReel(token), 500);
        return false;
      }
      igSearchEntryAttempts++;
      if (!isOnReelsPage()) {
        if (igSearchEntryAttempts >= 3) {
          igSearchEntryAttempts = 0;
          await sendLog('info', 'Opening Instagram Reels feed', window.location.href);
          window.location.href = 'https://www.instagram.com/reels/';
          return false;
        }
        hudSetStatus('Opening Reels...', 'running');
        hudLog('info', 'Locating Reels video...');
        await waitWithToken(2000, token);
        if (isAlive(token)) loopTimeout = setTimeout(() => processReel(token), 200);
        return false;
      }
      // On feed/reels without a video currently centered: scroll down and count if we advanced
      const preSkipUrl = getActiveReelUrl(null, null);
      const moved = await advanceReel(token);
      if (moved) {
        reelCount++;
        sessionCounts.reels++;
        updateHudCounts();
        await sendAction('reel', `Skipped empty slot #${reelCount}`, preSkipUrl);
        hudLog('reel', `Skipped empty slot #${reelCount}`);
      }
      if (isAlive(token)) loopTimeout = setTimeout(() => processReel(token), 400);
      return false;
    }

    igSearchEntryAttempts = 0;
    ensureActiveVideoPlaying();

    // Wait briefly for video.duration metadata if not yet ready
    for (let i = 0; i < 4 && (!Number.isFinite(video.duration) || video.duration <= 0) && isAlive(token); i++) {
      await waitWithToken(250, token);
    }
    if (!isAlive(token)) return false;

    const container = getActiveReelContainer(video);
    const getReelUrl = () => getActiveReelUrl(container, video);
    const initialReelUrl = getReelUrl();

    // 1. Check Blacklist Keywords
    if (settings.blacklist.length > 0) {
      const reelText = getReelText(container);
      const hit = settings.blacklist.find(kw => reelText.includes(kw));
      if (hit) {
        hudSetStatus(`Skipped (blacklist: ${hit})`, 'running');
        hudLog('info', `Blacklisted "${hit}" — skipping engagement`);
        await sendLog('info', `Skipped reel (blacklist keyword: "${hit}")`, initialReelUrl);
        await waitWithToken(randomDelay(1400, 2500), token);
        if (!isAlive(token)) return false;
        const moved = await advanceReel(token);
        if (!moved && !isAlive(token)) return false;
        reelCount++;
        sessionCounts.reels++;
        updateHudCounts();
        await sendAction('reel', `Skipped reel #${reelCount}`, initialReelUrl);
        hudLog('reel', `Skipped reel #${reelCount}`);
        if (isAlive(token)) loopTimeout = setTimeout(() => processReel(token), 400);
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

    const reelStartMs = Date.now();
    hudSetStatus(`Watching ${Math.round(targetPct)}% (~${Math.round(targetDwellMs / 1000)}s)`, 'running');

    // Watch initial portion naturally before engaging (minimum 1s so DOM settles)
    const preActWaitMs = Math.max(1000, Math.min(targetDwellMs * 0.5, randomDelay(1200, Math.max(1400, Math.round(targetDwellMs * 0.55)))));
    await waitWithToken(preActWaitMs, token);
    if (!isAlive(token)) return false;

    // 3. Human Action Gaps & Decision Engine
    reelsSinceLike++;
    reelsSinceSave++;
    reelsSinceFollow++;
    reelsSinceComment++;

    const likeProb = settings.likeProbability;
    const saveProb = settings.saveProbability;
    const followProb = settings.followProbability;
    const commentProb = settings.commentProbability;
    const commentTexts = settings.commentTexts;

    const isActionEligible = (reelsSince, nextGap, maxGap, prob) => {
      if (prob <= 0) return false;
      if (maxGap <= 1) return Math.random() < prob;
      return reelsSince >= nextGap;
    };

    const wantLike = isActionEligible(reelsSinceLike, nextLikeGap, settings.likeMaxGap, likeProb);
    const wantSave = isActionEligible(reelsSinceSave, nextSaveGap, settings.saveMaxGap, saveProb);
    const wantFollow = isActionEligible(reelsSinceFollow, nextFollowGap, settings.followMaxGap, followProb);
    const wantComment = commentTexts.length > 0 && isActionEligible(reelsSinceComment, nextCommentGap, settings.commentMaxGap, commentProb);

    const likeBtnCandidate = wantLike ? findLikeButton(container, video) : null;
    const saveBtnCandidate = wantSave ? findSaveButton(container, video) : null;
    const moreBtnCandidate = (wantSave && !saveBtnCandidate) ? findMoreButton(container, video) : null;
    const followBtnCandidate = wantFollow ? findFollowButton(container, video) : null;
    const commentBtnCandidate = wantComment ? findCommentButton(container, video) : null;

    const canLikeHere = !!(likeBtnCandidate && !isAlreadyLiked(likeBtnCandidate));
    const canSaveHere = !!((saveBtnCandidate && !isAlreadySaved(saveBtnCandidate)) || moreBtnCandidate);
    const canFollowHere = !!followBtnCandidate;
    const canCommentHere = !!(commentBtnCandidate || findCommentInput());

    if (wantLike && !canLikeHere) {
      const reason = !likeBtnCandidate ? 'Like button not found on this reel' : 'reel already liked';
      await sendLog('info', `Like skipped — ${reason}`, initialReelUrl);
      reelsSinceLike = 0;
      nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
    }
    if (wantSave && !canSaveHere) {
      await sendLog('info', 'Save skipped — Save/More button not found on this reel', initialReelUrl);
      reelsSinceSave = 0;
      nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
    }
    if (wantFollow && !canFollowHere) {
      await sendLog('info', 'Follow skipped — already following or Follow button not visible', initialReelUrl);
      reelsSinceFollow = 0;
      nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
    }
    if (wantComment && !canCommentHere) {
      await sendLog('info', 'Comment skipped — Comment button not found on this reel', initialReelUrl);
      reelsSinceComment = 0;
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
      // Pick at most ONE primary action per reel, prioritizing overdue/rarer actions so Like doesn't starve Save/Comment
      const candidates = [];
      if (eligibleComment) candidates.push({ type: 'comment', overdue: reelsSinceComment >= settings.commentMaxGap, priority: 3 });
      if (eligibleSave) candidates.push({ type: 'save', overdue: reelsSinceSave >= settings.saveMaxGap, priority: 2 });
      if (eligibleLike) candidates.push({ type: 'like', overdue: reelsSinceLike >= settings.likeMaxGap, priority: 1 });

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

    // 4. Perform Like (with hourly quota enforcement & verification)
    if (willLike && isAlive(token)) {
      const slot = await reserveSlot('like');
      if (!slot.allowed) {
        hudLog('warn', `Like hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `Like skipped — hourly limit reached (${slot.used}/${slot.limit})`);
      } else {
        await waitWithToken(randomDelay(300, 800), token);
        const btn = findLikeButton(container, video);
        if (btn && !isAlreadyLiked(btn) && isAlive(token)) {
          syntheticClick(btn);
          await waitWithToken(450, token);
          const refreshedBtn = findLikeButton(container, video) || btn;
          if (isAlreadyLiked(refreshedBtn)) {
            await sendAction('like', 'Liked reel', getReelUrl() || initialReelUrl);
            sessionCounts.liked++;
            reelsSinceLike = 0;
            nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
            hudLog('like', `Liked! Next gap: ${nextLikeGap} reels`);
          } else {
            await releaseAct('like');
            hudLog('warn', 'Like click did not register');
            await sendLog('warn', 'Like click did not toggle button state', getReelUrl() || initialReelUrl);
          }
        } else {
          await releaseAct('like');
        }
      }
    }

    // 5. Perform Save (direct button or More-menu fallback, with hourly quota enforcement & verification)
    if (willSave && isAlive(token)) {
      const slot = await reserveSlot('save');
      if (!slot.allowed) {
        hudLog('warn', `Save hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `Save skipped — hourly limit reached (${slot.used}/${slot.limit})`, getReelUrl() || initialReelUrl);
      } else {
        await waitWithToken(randomDelay(300, 800), token);
        const btn = findSaveButton(container, video);
        let savedOk = false;
        let saveFailReason = 'Save action did not complete on this reel';

        if (btn && !isAlreadySaved(btn) && isAlive(token)) {
          const beforeHtml = btn.innerHTML;
          const btnDesc = `<${btn.tagName.toLowerCase()} label="${getSvgLabels(btn).join(',')}">`;
          syntheticClick(btn);
          await waitWithToken(750, token);
          const refreshedBtn = findSaveButton(container, video) || btn;
          savedOk = isAlreadySaved(refreshedBtn) || (refreshedBtn.innerHTML !== beforeHtml);
          if (!savedOk) {
            saveFailReason = `Direct Save ${btnDesc} clicked but state unchanged`;
          }
        } else if (!btn && isAlive(token)) {
          const menuRes = await saveViaMoreMenu(container, video, token);
          savedOk = menuRes.ok;
          saveFailReason = menuRes.reason || saveFailReason;
        } else if (btn && isAlreadySaved(btn)) {
          saveFailReason = 'Reel was already saved';
        }

        if (savedOk) {
          await sendAction('save', 'Saved reel', getReelUrl() || initialReelUrl);
          sessionCounts.saved++;
          reelsSinceSave = 0;
          nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
          hudLog('save', `Saved! Next gap: ${nextSaveGap} reels`);
        } else {
          await releaseAct('save');
          reelsSinceSave = 0;
          nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
          hudLog('warn', saveFailReason);
          await sendLog('warn', saveFailReason, getReelUrl() || initialReelUrl);
        }
      }
    }

    // 6. Perform Follow (with hourly quota enforcement & verification)
    if (willFollow && isAlive(token)) {
      const slot = await reserveSlot('follow');
      if (!slot.allowed) {
        hudLog('warn', `Follow hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `Follow skipped — hourly limit reached (${slot.used}/${slot.limit})`, getReelUrl() || initialReelUrl);
      } else {
        await waitWithToken(randomDelay(300, 800), token);
        const btn = findFollowButton(container, video);
        if (btn && isAlive(token)) {
          const prevText = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          syntheticClick(btn);
          await waitWithToken(500, token);
          const nowText = (btn.innerText || btn.textContent || '').trim().toLowerCase();
          if (!btn.isConnected || nowText !== prevText) {
            await sendAction('follow', 'Followed creator', getReelUrl() || initialReelUrl);
            sessionCounts.followed++;
            reelsSinceFollow = 0;
            nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
            hudLog('follow', `Followed! Next gap: ${nextFollowGap} reels`);
          } else {
            await releaseAct('follow');
            hudLog('warn', 'Follow click did not register');
            await sendLog('warn', 'Follow button state did not change', getReelUrl() || initialReelUrl);
          }
        } else {
          await releaseAct('follow');
        }
      }
    }

    // 7. Perform Comment (with hourly quota enforcement & natural typing)
    if (willComment && isAlive(token)) {
      const slot = await reserveSlot('comment');
      if (!slot.allowed) {
        hudLog('warn', `Comment hourly limit reached (${slot.used}/${slot.limit})`);
        await sendLog('warn', `Comment skipped — hourly limit reached (${slot.used}/${slot.limit})`, getReelUrl() || initialReelUrl);
      } else {
        const text = commentTexts[Math.floor(Math.random() * commentTexts.length)];
        hudLog('comment', `Typing: "${text}"`);
        const posted = await postComment(container, video, text, token);
        if (posted) {
          await sendAction('comment', `Commented: "${text}"`, getReelUrl() || initialReelUrl);
          sessionCounts.commented++;
          reelsSinceComment = 0;
          nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);
          hudLog('comment', `Posted! Next gap: ${nextCommentGap} reels`);
        } else {
          await releaseAct('comment');
          reelsSinceComment = 0;
          nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);
        }
      }
    }

    // Post-action block check
    const postBlocked = detectActionBlocked();
    if (postBlocked) {
      hudLog('warn', postBlocked);
      await requestStop(postBlocked, true);
      return false;
    }

    // 8. Wait remaining target watch time
    const elapsed = Date.now() - reelStartMs;
    const remainingWatchMs = Math.max(400, targetDwellMs - elapsed);
    await waitWithToken(remainingWatchMs, token);
    if (!isAlive(token)) return false;

    const watchedReelUrl = getReelUrl() || initialReelUrl;

    // 9. Advance / Swipe Up and immediately sync watch count
    const moved = await advanceReel(token);
    if (!moved && !isAlive(token)) return false;

    reelCount++;
    sessionCounts.reels++;
    updateHudCounts();
    await sendAction('reel', `Watched reel #${reelCount} (${Math.round(targetPct)}%)`, watchedReelUrl);
    hudLog('reel', `Watched reel #${reelCount}`);

    // Schedule next reel loop
    if (isAlive(token)) {
      loopTimeout = setTimeout(() => processReel(token), 400);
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
      // Proactively cycle port every 24s before Chrome MV3 30s idle disconnect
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

    // Sync counters with stored session stats (0 on brand-new session, preserved across reloads/pauses)
    const savedStats = await getStoredStats();
    if (savedStats && sessionStartedAt && savedStats.sessionStart === sessionStartedAt) {
      reelCount = savedStats.reelsWatched || 0;
      sessionCounts.reels = savedStats.reelsWatched || 0;
      sessionCounts.liked = savedStats.liked || 0;
      sessionCounts.saved = savedStats.saved || 0;
      sessionCounts.followed = savedStats.followed || 0;
      sessionCounts.commented = savedStats.commented || 0;
    } else {
      reelCount = 0;
      sessionCounts.reels = 0;
      sessionCounts.liked = 0;
      sessionCounts.saved = 0;
      sessionCounts.followed = 0;
      sessionCounts.commented = 0;
    }

    reelsSinceLike = 0;
    nextLikeGap = rollGap(settings.likeMinGap, settings.likeMaxGap, 3, 8);
    reelsSinceSave = 0;
    nextSaveGap = rollGap(settings.saveMinGap, settings.saveMaxGap, 5, 12);
    reelsSinceFollow = 0;
    nextFollowGap = rollGap(settings.followMinGap, settings.followMaxGap, 8, 25);
    reelsSinceComment = 0;
    nextCommentGap = rollGap(settings.commentMinGap, settings.commentMaxGap, 10, 30);

    ensureHud();
    updateHudCounts();
    updateHudTimer();

    if (isPaused) {
      deactivateKeepAlive();
      hudSetStatus('Paused — Stay on this reel', 'paused');
      hudLog('info', `Paused at #${reelCount}`);
      return;
    }

    activateKeepAlive();
    hudSetStatus(`Running (${durationMins}m session)`, 'running');
    hudLog('info', `Started (${durationMins}m) — L:${Math.round(settings.likeProbability * 100)}% S:${Math.round(settings.saveProbability * 100)}% F:${Math.round(settings.followProbability * 100)}% C:${Math.round(settings.commentProbability * 100)}%`);
    sendLog(
      'info',
      `Active rules (${EXT_VERSION}): Like ${Math.round(settings.likeProbability * 100)}%(${settings.likeMinGap}-${settings.likeMaxGap}), Save ${Math.round(settings.saveProbability * 100)}%(${settings.saveMinGap}-${settings.saveMaxGap}), Follow ${Math.round(settings.followProbability * 100)}%(${settings.followMinGap}-${settings.followMaxGap}), Comment ${Math.round(settings.commentProbability * 100)}%(${settings.commentMinGap}-${settings.commentMaxGap}), Comments:${settings.commentTexts.length}`
    );

    if (loopTimeout) clearTimeout(loopTimeout);
    loopTimeout = setTimeout(() => processReel(myToken), 700);
  }

  function pauseSession(payload) {
    if (!isRunning) return;
    if (isPaused) return;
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
    hudSetStatus('Paused — Stay on this reel', 'paused');
    hudLog('info', `Paused at #${reelCount} — press Resume to continue`);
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
      reelCount = Math.max(reelCount, savedStats.reelsWatched || 0);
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
    hudSetStatus(`Resumed (from #${reelCount})`, 'running');
    hudLog('info', `Resumed from #${reelCount}`);

    if (loopTimeout) clearTimeout(loopTimeout);
    loopTimeout = setTimeout(() => processReel(myToken), 500);
  }

  function clickExplicitPauseIfPlaying() {
    try {
      const v = findVisibleVideo();
      if (!v || v.paused) return;
      for (const el of document.querySelectorAll('button[aria-label="Pause" i], [role="button"][aria-label="Pause" i], svg[aria-label="Pause" i]')) {
        const btn = el.closest('button, [role="button"]') || el;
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
    if (tgt && tgt.closest && tgt.closest('#ig-auto-engager-hud')) return;
    if (e.type === 'keydown') {
      if (e.key === ' ' || e.key === 'k' || e.key === 'K') {
        releasePauseLock();
      }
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
    hudLog('info', 'Stopped & video player paused');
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

  // Listen for background / panel messages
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

  // React to storage changes as a backup sync channel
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
    if (window.__igAutoEngagerInstance === instanceObj) {
      instanceObj.active = false;
    }
  }

  const instanceObj = {
    runtimeId: CURRENT_RUNTIME_ID,
    active: true,
    destroy: destroyInstance
  };
  window.__igAutoEngagerInstance = instanceObj;

  // Check state on page load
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
