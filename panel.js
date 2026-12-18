document.addEventListener('DOMContentLoaded', () => {
  // DOM refs
  const masterToggle = document.getElementById('masterToggle');
  const pauseToggle = document.getElementById('pauseToggle');
  const statusBadge = document.getElementById('statusBadge');
  const versionBadge = document.getElementById('versionBadge');
  const hint = document.getElementById('hint');
  const EXT_VERSION = (chrome.runtime && chrome.runtime.getManifest && chrome.runtime.getManifest().version_name) || 'v3.8';
  if (versionBadge) versionBadge.textContent = EXT_VERSION;

  // Keyword Niche Warm-Up elements
  const nicheKeyword = document.getElementById('nicheKeyword');
  const launchKeywordBtn = document.getElementById('launchKeywordBtn');
  const launchYoutube = document.getElementById('launchYoutube');
  const launchInstagram = document.getElementById('launchInstagram');
  const launchTiktok = document.getElementById('launchTiktok');

  // Session Timer elements
  const countdownBadge = document.getElementById('countdownBadge');
  const presetBtns = document.querySelectorAll('.preset-btn');
  const sessionDuration = document.getElementById('sessionDuration');
  const timerInfoText = document.getElementById('timerInfoText');

  // Human Watch Time elements
  const minWatchPercent = document.getElementById('minWatchPercent');
  const minWatchVal = document.getElementById('minWatchVal');
  const maxWatchPercent = document.getElementById('maxWatchPercent');
  const maxWatchVal = document.getElementById('maxWatchVal');
  const watchSummary = document.getElementById('watchSummary');

  // Gaps & Behavior
  const separateActions = document.getElementById('separateActions');
  const likeProb = document.getElementById('likeProb');
  const likeProbVal = document.getElementById('likeProbVal');
  const likeMinGap = document.getElementById('likeMinGap');
  const likeMaxGap = document.getElementById('likeMaxGap');

  const saveProb = document.getElementById('saveProb');
  const saveProbVal = document.getElementById('saveProbVal');
  const saveMinGap = document.getElementById('saveMinGap');
  const saveMaxGap = document.getElementById('saveMaxGap');

  const followProb = document.getElementById('followProb');
  const followProbVal = document.getElementById('followProbVal');
  const followMinGap = document.getElementById('followMinGap');
  const followMaxGap = document.getElementById('followMaxGap');

  const commentProb = document.getElementById('commentProb');
  const commentProbVal = document.getElementById('commentProbVal');
  const commentMinGap = document.getElementById('commentMinGap');
  const commentMaxGap = document.getElementById('commentMaxGap');

  // Safety limits
  const likeHourlyMax = document.getElementById('likeHourlyMax');
  const saveHourlyMax = document.getElementById('saveHourlyMax');
  const followHourlyMax = document.getElementById('followHourlyMax');
  const commentHourlyMax = document.getElementById('commentHourlyMax');
  const blacklist = document.getElementById('blacklist');

  // Comments Management
  const commentList = document.getElementById('commentList');
  const addCommentBtn = document.getElementById('addCommentBtn');
  const commentNote = document.getElementById('commentNote');
  const commentFileInput = document.getElementById('commentFileInput');
  const uploadCsvBtn = document.getElementById('uploadCsvBtn');
  const loadPrebuiltBtn = document.getElementById('loadPrebuiltBtn');
  const exportCommentsBtn = document.getElementById('exportCommentsBtn');
  const commentCountBadge = document.getElementById('commentCountBadge');

  // Stats elements
  const panelWatched = document.getElementById('panelWatched');
  const panelLiked = document.getElementById('panelLiked');
  const panelSaved = document.getElementById('panelSaved');
  const panelFollowed = document.getElementById('panelFollowed');
  const panelCommented = document.getElementById('panelCommented');
  const sessionTime = document.getElementById('sessionTime');

  // Quota elements
  const likeQuotaEl = document.getElementById('likeQuota');
  const saveQuotaEl = document.getElementById('saveQuota');
  const followQuotaEl = document.getElementById('followQuota');
  const commentQuotaEl = document.getElementById('commentQuota');

  const actionLog = document.getElementById('actionLog');
  const copyLogBtn = document.getElementById('copyLogBtn');
  const clearLogBtn = document.getElementById('clearLogBtn');

  function showHint(text) {
    if (!hint) return;
    hint.textContent = text;
    hint.hidden = false;
  }
  function clearHint() {
    if (!hint) return;
    hint.textContent = '';
    hint.hidden = true;
  }

  let currentState = { isRunning: false, isPaused: false, sessionEndAt: null };
  let stats = { reelsWatched: 0, liked: 0, saved: 0, followed: 0, commented: 0, sessionStart: null };
  let logEntries = [];
  let statsInterval = null;
  let loggedStats = { reelsWatched: 0, liked: 0, saved: 0, followed: 0, commented: 0 };
  let logSeeded = false;
  let settingsLoaded = false;

  function orDefault(value, fallback) {
    return value === undefined || value === null || value === '' ? fallback : value;
  }

  function intOr(el, fallback) {
    const n = parseInt(el.value, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  function commentRowValues() {
    return Array.from(commentList.querySelectorAll('input'))
      .map(i => i.value.trim())
      .filter(Boolean);
  }

  function updateCommentCountBadge() {
    const count = commentRowValues().length;
    if (commentCountBadge) {
      commentCountBadge.textContent = `${count} comment${count === 1 ? '' : 's'}`;
    }
  }

  function addCommentRow(text, focus, afterRow) {
    const row = document.createElement('div');
    row.className = 'comment-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = 'e.g. Best reel! 🔥';
    input.value = text || '';
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'comment-remove';
    remove.textContent = '×';
    remove.title = 'Remove this comment';
    remove.setAttribute('aria-label', 'Remove this comment');
    row.appendChild(input);
    row.appendChild(remove);
    if (afterRow && afterRow.nextSibling) {
      commentList.insertBefore(row, afterRow.nextSibling);
    } else {
      commentList.appendChild(row);
    }
    if (focus) input.focus();
    updateCommentCountBadge();
  }

  function renderCommentRows(texts) {
    commentList.textContent = '';
    texts.forEach(t => addCommentRow(t, false));
    if (!commentList.children.length) addCommentRow('', false);
    updateCommentCountBadge();
  }

  function updateWatchSummary() {
    const minP = parseInt(minWatchPercent.value, 10);
    const maxP = parseInt(maxWatchPercent.value, 10);
    if (minP > maxP) minWatchPercent.value = maxP;
    minWatchVal.textContent = minWatchPercent.value + '%';
    maxWatchVal.textContent = maxWatchPercent.value + '%';
    watchSummary.textContent = `प्रत्येक रील को रैंडमली ${minWatchPercent.value}% से ${maxWatchPercent.value}% देखकर ही स्वाइप किया जाएगा।`;
  }

  function updateTimerUI(mins) {
    presetBtns.forEach(b => {
      if (parseInt(b.dataset.mins, 10) === mins) b.classList.add('active');
      else b.classList.remove('active');
    });
    if (timerInfoText) {
      timerInfoText.textContent = `एक बार स्टार्ट करने पर यह ठीक ${mins} मिनट चलेगा और अपने आप बंद हो जाएगा।`;
    }
    if (!currentState.isRunning) {
      const formatted = `${String(mins).padStart(2, '0')}:00`;
      if (countdownBadge) countdownBadge.textContent = formatted;
      if (sessionTime) sessionTime.textContent = formatted;
    }
  }

  function updateCommentNote() {
    if (!commentNote) return;
    const prob = parseFloat(commentProb.value) || 0;
    const texts = commentRowValues().length;
    if (prob > 0 && texts === 0) {
      commentNote.textContent = '⚠️ कोई कमेंट टेक्स्ट नहीं है — नीचे कुछ कमेंट्स जोड़ें या CSV अपलोड करें!';
      commentNote.className = 'field-note warn';
    } else if (prob === 0 && texts > 0) {
      commentNote.textContent = `${texts} कमेंट्स तैयार हैं, लेकिन Probability 0% है।`;
      commentNote.className = 'field-note warn';
    } else if (prob > 0) {
      commentNote.textContent = `कुल ${texts} कमेंट्स में से रैंडमली प्रत्येक ${commentMinGap.value}-${commentMaxGap.value} रील्स के बाद नेचुरल टाइपिंग के साथ कमेंट पोस्ट होगा।`;
      commentNote.className = 'field-note';
    } else {
      commentNote.textContent = 'कमेंटिंग बंद है (0%)।';
      commentNote.className = 'field-note';
    }
    updateCommentCountBadge();
  }

  // Load settings
  async function loadSettings() {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'GET_SETTINGS' });
      const settings = (response && response.settings) || {};

      const durationMins = orDefault(settings.sessionDuration, 15);
      sessionDuration.value = durationMins;
      updateTimerUI(durationMins);

      minWatchPercent.value = orDefault(settings.minWatchPercent, 25);
      maxWatchPercent.value = orDefault(settings.maxWatchPercent, 80);
      updateWatchSummary();

      separateActions.checked = settings.separateActions !== false;

      likeProb.value = orDefault(settings.likeProbability, 0.6) * 100;
      likeProbVal.textContent = Math.round(likeProb.value) + '%';
      likeMinGap.value = orDefault(settings.likeMinGap, 3);
      likeMaxGap.value = orDefault(settings.likeMaxGap, 8);

      saveProb.value = orDefault(settings.saveProbability, 0.25) * 100;
      saveProbVal.textContent = Math.round(saveProb.value) + '%';
      saveMinGap.value = orDefault(settings.saveMinGap, 5);
      saveMaxGap.value = orDefault(settings.saveMaxGap, 12);

      followProb.value = orDefault(settings.followProbability, 0.15) * 100;
      followProbVal.textContent = Math.round(followProb.value) + '%';
      followMinGap.value = orDefault(settings.followMinGap, 8);
      followMaxGap.value = orDefault(settings.followMaxGap, 25);

      commentProb.value = orDefault(settings.commentProbability, 0.1) * 100;
      commentProbVal.textContent = Math.round(commentProb.value) + '%';
      commentMinGap.value = orDefault(settings.commentMinGap, 10);
      commentMaxGap.value = orDefault(settings.commentMaxGap, 30);

      likeHourlyMax.value = orDefault(settings.likeHourlyMax, 100);
      saveHourlyMax.value = orDefault(settings.saveHourlyMax, 40);
      followHourlyMax.value = orDefault(settings.followHourlyMax, 15);
      commentHourlyMax.value = orDefault(settings.commentHourlyMax, 30);
      blacklist.value = (settings.blacklist || []).join(', ');
      if (nicheKeyword) nicheKeyword.value = settings.nicheKeyword || '';
      if (launchYoutube) launchYoutube.checked = settings.launchYoutube !== false;
      if (launchInstagram) launchInstagram.checked = settings.launchInstagram !== false;
      if (launchTiktok) launchTiktok.checked = settings.launchTiktok !== false;

      renderCommentRows(settings.commentTexts || []);
      updateCommentNote();
      settingsLoaded = true;
    } catch (e) {
      console.error('Failed to load settings:', e);
    }
  }

  function normalizeGapPair(minEl, maxEl, fallbackMin, fallbackMax) {
    let minV = Math.max(1, intOr(minEl, fallbackMin));
    let maxV = Math.max(1, intOr(maxEl, fallbackMax));
    if (minV > maxV) {
      maxV = minV;
      maxEl.value = maxV;
    }
    return [minV, maxV];
  }

  function collectSettingsFromUI() {
    const minWatch = Math.max(10, Math.min(95, intOr(minWatchPercent, 25)));
    const maxWatch = Math.max(minWatch, Math.min(100, intOr(maxWatchPercent, 80)));
    const [lMin, lMax] = normalizeGapPair(likeMinGap, likeMaxGap, 3, 8);
    const [sMin, sMax] = normalizeGapPair(saveMinGap, saveMaxGap, 5, 12);
    const [fMin, fMax] = normalizeGapPair(followMinGap, followMaxGap, 8, 25);
    const [cMin, cMax] = normalizeGapPair(commentMinGap, commentMaxGap, 10, 30);

    return {
      sessionDuration: Math.max(1, intOr(sessionDuration, 15)),
      minWatchPercent: minWatch,
      maxWatchPercent: maxWatch,
      separateActions: separateActions.checked,

      likeProbability: Math.max(0, Math.min(1, parseFloat(likeProb.value) / 100)),
      likeMinGap: lMin,
      likeMaxGap: lMax,

      saveProbability: Math.max(0, Math.min(1, parseFloat(saveProb.value) / 100)),
      saveMinGap: sMin,
      saveMaxGap: sMax,

      followProbability: Math.max(0, Math.min(1, parseFloat(followProb.value) / 100)),
      followMinGap: fMin,
      followMaxGap: fMax,

      commentProbability: Math.max(0, Math.min(1, parseFloat(commentProb.value) / 100)),
      commentMinGap: cMin,
      commentMaxGap: cMax,

      likeHourlyMax: intOr(likeHourlyMax, 100),
      saveHourlyMax: intOr(saveHourlyMax, 40),
      followHourlyMax: intOr(followHourlyMax, 15),
      commentHourlyMax: intOr(commentHourlyMax, 30),
      blacklist: blacklist.value.split(',').map(s => s.trim()).filter(Boolean),
      commentTexts: commentRowValues(),
      nicheKeyword: nicheKeyword ? nicheKeyword.value.trim() : '',
      launchYoutube: launchYoutube ? launchYoutube.checked : true,
      launchInstagram: launchInstagram ? launchInstagram.checked : true,
      launchTiktok: launchTiktok ? launchTiktok.checked : true
    };
  }

  // Debounced & flushable save
  let saveTimeout = null;
  async function persistSettingsNow() {
    if (!settingsLoaded) return;
    try {
      const settings = collectSettingsFromUI();
      await chrome.runtime.sendMessage({ type: 'SET_SETTINGS', settings });
    } catch (e) {
      console.error('Failed to save settings:', e);
    }
  }

  function saveSettings() {
    if (saveTimeout) clearTimeout(saveTimeout);
    saveTimeout = setTimeout(() => {
      saveTimeout = null;
      persistSettingsNow();
    }, 250);
  }

  async function flushSaveSettings() {
    if (saveTimeout) {
      clearTimeout(saveTimeout);
      saveTimeout = null;
    }
    await persistSettingsNow();
  }

  // Preset button clicks
  presetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const mins = parseInt(btn.dataset.mins, 10);
      sessionDuration.value = mins;
      updateTimerUI(mins);
      saveSettings();
    });
  });

  sessionDuration.addEventListener('input', () => {
    const mins = intOr(sessionDuration, 15);
    updateTimerUI(mins);
    saveSettings();
  });

  function parseCommentsFileContent(content) {
    const items = [];
    let cur = '';
    let inQuotes = false;

    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      if (inQuotes) {
        if (ch === '"' && content[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',' || ch === '\n' || ch === '\r') {
          const trimmed = cur.trim();
          if (trimmed && !trimmed.startsWith('//') && !trimmed.startsWith('#')) {
            items.push(trimmed);
          }
          cur = '';
        } else {
          cur += ch;
        }
      }
    }
    const last = cur.trim();
    if (last && !last.startsWith('//') && !last.startsWith('#')) {
      items.push(last);
    }
    if (items.length > 1 && /^(comment|comments)$/i.test(items[0])) {
      items.shift();
    }
    return items;
  }

  // CSV / TXT File Handling
  uploadCsvBtn.addEventListener('click', () => commentFileInput.click());

  commentFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (event) => {
      const content = String(event.target.result || '');
      const lines = parseCommentsFileContent(content);

      if (lines.length === 0) {
        showHint('फ़ाइल में कोई वैध कमेंट नहीं मिला।');
        return;
      }

      const existing = commentRowValues();
      const combined = Array.from(new Set([...existing, ...lines]));
      renderCommentRows(combined);
      await persistSettingsNow();
      updateCommentNote();
      showHint(`सफलतापूर्वक ${lines.length} नए कमेंट्स जोड़ दिए गए! (कुल: ${combined.length})`);
      commentFileInput.value = '';
    };
    reader.readAsText(file);
  });

  loadPrebuiltBtn.addEventListener('click', async () => {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_PREBUILT_COMMENTS' });
      if (res && res.comments && res.comments.length > 0) {
        const legacyHindi = new Set([
          'Bhai gazab video banayi hai 🔥',
          'Bahut sahi explanation bro! 👌',
          'Superb video brother 🙌',
          'Kamaal ka content hai bhai 👏',
          'Bilkul sahi baat kahi 💯',
          'Maza aa gaya dekh ke 😂🔥',
          'Ek number video! 👌',
          'Sahi baat hai bhai 👏'
        ]);
        const existing = commentRowValues().filter(c => !legacyHindi.has(c));
        const combined = Array.from(new Set([...res.comments, ...existing]));
        renderCommentRows(combined);
        await persistSettingsNow();
        updateCommentNote();
        showHint(`${res.comments.length} अमेरिकन इंग्लिश प्रीबिल्ट कमेंट्स लोड हो गए!`);
      }
    } catch (e) {
      showHint('प्रीबिल्ट कमेंट्स लोड करने में समस्या आई।');
    }
  });

  exportCommentsBtn.addEventListener('click', () => {
    const comments = commentRowValues();
    if (comments.length === 0) {
      showHint('एक्सपोर्ट करने के लिए कोई कमेंट नहीं है।');
      return;
    }
    const csvContent = "data:text/csv;charset=utf-8," + comments.map(c => `"${c.replace(/"/g, '""')}"`).join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", "instagram_comments.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  });

  function renderCountdown(remainingSeconds) {
    if (remainingSeconds <= 0 && currentState.isRunning) {
      // Session finished
      if (countdownBadge) countdownBadge.textContent = '00:00';
      if (sessionTime) sessionTime.textContent = '00:00';
      return;
    }
    const mins = String(Math.floor(remainingSeconds / 60)).padStart(2, '0');
    const secs = String(remainingSeconds % 60).padStart(2, '0');
    const timeStr = `${mins}:${secs}`;
    if (countdownBadge) countdownBadge.textContent = timeStr;
    if (sessionTime) sessionTime.textContent = timeStr;
  }

  function renderQuota(el, label, quota) {
    if (!el || !quota) return;
    const unlimited = quota.limit === null || quota.limit === undefined || quota.limit === Infinity;
    el.textContent = `${label}: ${quota.used} / ${unlimited ? '∞' : quota.limit}`;
    if (!unlimited && quota.used >= quota.limit) {
      el.classList.add('maxed');
    } else {
      el.classList.remove('maxed');
    }
  }

  function updateUI(st, statsData, remainingSec) {
    currentState = st;
    if (statsData) stats = statsData;

    if (st.isRunning) {
      masterToggle.textContent = 'Stop';
      masterToggle.className = 'master-btn running';
      if (st.isPaused) {
        statusBadge.textContent = 'Paused ⏸️';
        statusBadge.className = 'status-badge paused';
        if (pauseToggle) {
          pauseToggle.hidden = false;
          pauseToggle.textContent = '▶️ Resume';
          pauseToggle.className = 'pause-btn resumed';
        }
      } else {
        statusBadge.textContent = 'Running';
        statusBadge.className = 'status-badge running';
        if (pauseToggle) {
          pauseToggle.hidden = false;
          pauseToggle.textContent = '⏸️ Pause';
          pauseToggle.className = 'pause-btn';
        }
      }
      renderCountdown(remainingSec !== undefined ? remainingSec : 0);
    } else {
      masterToggle.textContent = 'Start';
      masterToggle.className = 'master-btn';
      if (pauseToggle) {
        pauseToggle.hidden = true;
      }
      if (st.sessionComplete) {
        statusBadge.textContent = 'Session Complete ✅';
        statusBadge.className = 'status-badge running';
      } else {
        statusBadge.textContent = 'Stopped';
        statusBadge.className = 'status-badge stopped';
      }
      const dur = intOr(sessionDuration, 15);
      renderCountdown(dur * 60);
    }

    panelWatched.textContent = stats.reelsWatched || 0;
    panelLiked.textContent = stats.liked || 0;
    panelSaved.textContent = stats.saved || 0;
    panelFollowed.textContent = stats.followed || 0;
    panelCommented.textContent = stats.commented || 0;
  }

  async function refreshState() {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'REQUEST_STATE' });
      if (response) {
        updateUI(
          {
            isRunning: response.isRunning,
            isPaused: response.isPaused,
            sessionEndAt: response.sessionEndAt,
            sessionComplete: response.sessionComplete
          },
          response.stats,
          response.remainingSeconds
        );
        renderQuota(likeQuotaEl, 'Likes this hour', response.likeQuota);
        renderQuota(saveQuotaEl, 'Saves this hour', response.saveQuota);
        renderQuota(followQuotaEl, 'Follows this hour', response.followQuota);
        renderQuota(commentQuotaEl, 'Comments this hour', response.commentQuota);
        if (Array.isArray(response.logs)) {
          logEntries = response.logs.slice(0, 1000);
          renderLog();
        }
      }
    } catch (e) {
      console.error('Refresh state error:', e);
    }
  }

  async function togglePause() {
    try {
      clearHint();
      if (!currentState.isRunning) return;
      const response = await chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE' });
      if (response && !response.error) {
        await refreshState();
        if (response.isPaused) {
          showHint('⏸️ सेशन इसी वीडियो पर पॉज़ हो गया है! आप यहाँ रुककर देख सकते हैं और Resume दबाने पर गिनती वहीं से आगे बढ़ेगी।');
        } else {
          showHint('▶️ सेशन वहीं से दोबारा शुरू हो गया है!');
        }
      }
    } catch (e) {
      console.error('Pause toggle error:', e);
      showHint('Error: ' + e.message);
    }
  }

  async function toggleRun() {
    try {
      clearHint();
      const starting = !currentState.isRunning;

      // Flush any unsaved settings from the UI before starting/stopping
      await flushSaveSettings();

      // Find all Instagram, YouTube, and TikTok tabs
      const tabs = await chrome.tabs.query({
        url: [
          'https://*.instagram.com/*',
          'https://instagram.com/*',
          'https://*.youtube.com/*',
          'https://youtube.com/*',
          'https://*.tiktok.com/*',
          'https://tiktok.com/*'
        ]
      });

      if (starting && tabs.length === 0) {
        showHint('⚠️ YouTube, Instagram या TikTok खुला नहीं है। ऊपर कीवर्ड डालकर "Open & Start" दबाएँ या साइट खोलें।');
        return;
      }

      const response = await chrome.runtime.sendMessage({ type: 'TOGGLE_RUN' });
      if (response) {
        if (response.isRunning) {
          loggedStats = { reelsWatched: 0, liked: 0, saved: 0, followed: 0, commented: 0 };
          lastLogsSignature = '';
        }
        await refreshState();
        if (starting) {
          const count = Array.isArray(response.activeTabIds) ? response.activeTabIds.length : 1;
          showHint(`🚀 सेशन शुरू (${count} प्लेटफॉर्म टैब)! ठीक ${response.durationMins || 15} मिनट बाद बंद होगा।`);
        } else {
          showHint('⏹️ ऑटोमेशन रोक दिया गया है।');
        }
      }
    } catch (e) {
      console.error('Toggle error:', e);
      showHint('Error: ' + e.message);
    }
  }

  async function launchKeywordWarmup() {
    try {
      clearHint();
      const kw = nicheKeyword ? nicheKeyword.value.trim() : '';
      const platforms = {
        youtube: launchYoutube ? launchYoutube.checked : true,
        instagram: launchInstagram ? launchInstagram.checked : true,
        tiktok: launchTiktok ? launchTiktok.checked : true
      };
      if (!platforms.youtube && !platforms.instagram && !platforms.tiktok) {
        showHint('⚠️ कम से कम एक प्लेटफॉर्म (YouTube, Instagram या TikTok) चुनें।');
        return;
      }
      await flushSaveSettings();
      const response = await chrome.runtime.sendMessage({
        type: 'LAUNCH_KEYWORD_WARMUP',
        keyword: kw,
        platforms
      });
      if (response && response.isRunning) {
        loggedStats = { reelsWatched: 0, liked: 0, saved: 0, followed: 0, commented: 0 };
        lastLogsSignature = '';
        await refreshState();
        const names = (response.launchedPlatforms || []).join(', ');
        const kwText = kw ? `"${kw}"` : 'Default Feed';
        showHint(`🚀 ${kwText} अब ${names} पर खुलकर ऑटो-वार्म अप शुरू हो गया है!`);
      }
    } catch (e) {
      console.error('Keyword launch error:', e);
      showHint('Error: ' + e.message);
    }
  }

  function addLogEntry(action, detail) {
    const time = new Date().toLocaleTimeString();
    const entry = { time, action, detail };
    logEntries.unshift(entry);
    if (logEntries.length > 50) logEntries.pop();
    renderLog();
  }

  const LOG_CLASS_FOR = {
    like: 'action-like',
    save: 'action-save',
    follow: 'action-follow',
    comment: 'action-comment',
    reel: 'action-reel',
    warn: 'action-like',
    info: 'action-reel'
  };

  let lastLogsSignature = '';

  function formatShortReelLabel(url) {
    const igMatch = url.match(/instagram\.com\/(?:reel|reels|p)\/([A-Za-z0-9_-]+)/i);
    if (igMatch && igMatch[1]) {
      const code = igMatch[1].length > 10 ? igMatch[1].slice(0, 10) + '…' : igMatch[1];
      return `🔗 IG:${code}`;
    }
    const ytMatch = url.match(/youtube\.com\/shorts\/([A-Za-z0-9_-]+)/i);
    if (ytMatch && ytMatch[1]) {
      const code = ytMatch[1].length > 10 ? ytMatch[1].slice(0, 10) + '…' : ytMatch[1];
      return `🔗 YT:${code}`;
    }
    const ttMatch = url.match(/tiktok\.com\/@[^/]+\/video\/(\d+)/i);
    if (ttMatch && ttMatch[1]) {
      const code = ttMatch[1].length > 10 ? ttMatch[1].slice(0, 10) + '…' : ttMatch[1];
      return `🔗 TT:${code}`;
    }
    return '🔗 Open Video';
  }

  function renderLog(force = false) {
    const sig = logEntries.map(e => e.id || `${e.time}|${e.action}|${e.detail}|${e.url || ''}`).join('\n');
    if (!force && sig === lastLogsSignature) return;
    lastLogsSignature = sig;

    actionLog.textContent = '';
    for (const entry of logEntries) {
      const row = document.createElement('div');
      row.className = 'log-entry';

      const time = document.createElement('span');
      time.className = 'time';
      time.textContent = entry.time;
      row.appendChild(time);

      const kind = document.createElement('span');
      kind.className = LOG_CLASS_FOR[entry.action] || 'action-reel';
      kind.textContent = String(entry.action).toUpperCase();
      row.appendChild(kind);

      if (entry.detail) {
        const detail = document.createElement('span');
        detail.className = 'log-detail';
        detail.textContent = ' ' + entry.detail;
        row.appendChild(detail);
      }

      if (entry.url && /^https:\/\/((www|m|vm)\.)?(instagram\.com|youtube\.com|tiktok\.com)\//i.test(entry.url)) {
        const link = document.createElement('a');
        link.className = 'log-link';
        link.href = entry.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.title = entry.url;
        link.textContent = formatShortReelLabel(entry.url);
        link.addEventListener('click', (e) => {
          e.preventDefault();
          chrome.tabs.create({ url: entry.url });
        });
        row.appendChild(document.createTextNode(' '));
        row.appendChild(link);
      }

      actionLog.appendChild(row);
    }
  }

  async function pollStats() {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'REQUEST_STATE' });
      if (response && response.stats) {
        stats = response.stats;
        if (Array.isArray(response.logs)) {
          logEntries = response.logs.slice(0, 1000);
          renderLog();
        } else {
          const bump = (key, kind) => {
            const after = stats[key] || 0;
            if (logSeeded) {
              const before = loggedStats[key] || 0;
              for (let i = Math.max(before, after - 20); i < after; i++) addLogEntry(kind, '');
            }
            loggedStats[key] = after;
          };
          bump('liked', 'like');
          bump('saved', 'save');
          bump('followed', 'follow');
          bump('commented', 'comment');
          bump('reelsWatched', 'reel');
          logSeeded = true;
        }
        updateUI(
          {
            isRunning: response.isRunning,
            isPaused: response.isPaused,
            sessionEndAt: response.sessionEndAt,
            sessionComplete: response.sessionComplete
          },
          stats,
          response.remainingSeconds
        );
        renderQuota(likeQuotaEl, 'Likes this hour', response.likeQuota);
        renderQuota(saveQuotaEl, 'Saves this hour', response.saveQuota);
        renderQuota(followQuotaEl, 'Follows this hour', response.followQuota);
        renderQuota(commentQuotaEl, 'Comments this hour', response.commentQuota);
      }
    } catch (e) {}
  }

  function startPolling() {
    if (statsInterval) clearInterval(statsInterval);
    statsInterval = setInterval(pollStats, 1000);
  }

  // Event Listeners
  masterToggle.addEventListener('click', toggleRun);
  if (pauseToggle) pauseToggle.addEventListener('click', togglePause);
  if (launchKeywordBtn) launchKeywordBtn.addEventListener('click', launchKeywordWarmup);
  if (nicheKeyword) {
    nicheKeyword.addEventListener('input', saveSettings);
    nicheKeyword.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        launchKeywordWarmup();
      }
    });
  }
  if (launchYoutube) launchYoutube.addEventListener('change', saveSettings);
  if (launchInstagram) launchInstagram.addEventListener('change', saveSettings);
  if (launchTiktok) launchTiktok.addEventListener('change', saveSettings);

  minWatchPercent.addEventListener('input', () => {
    updateWatchSummary();
    saveSettings();
  });
  maxWatchPercent.addEventListener('input', () => {
    updateWatchSummary();
    saveSettings();
  });

  separateActions.addEventListener('change', saveSettings);

  likeProb.addEventListener('input', () => {
    likeProbVal.textContent = Math.round(likeProb.value) + '%';
    saveSettings();
  });
  likeMinGap.addEventListener('input', saveSettings);
  likeMaxGap.addEventListener('input', saveSettings);
  likeMinGap.addEventListener('change', saveSettings);
  likeMaxGap.addEventListener('change', saveSettings);

  saveProb.addEventListener('input', () => {
    saveProbVal.textContent = Math.round(saveProb.value) + '%';
    saveSettings();
  });
  saveMinGap.addEventListener('input', saveSettings);
  saveMaxGap.addEventListener('input', saveSettings);
  saveMinGap.addEventListener('change', saveSettings);
  saveMaxGap.addEventListener('change', saveSettings);

  followProb.addEventListener('input', () => {
    followProbVal.textContent = Math.round(followProb.value) + '%';
    saveSettings();
  });
  followMinGap.addEventListener('input', saveSettings);
  followMaxGap.addEventListener('input', saveSettings);
  followMinGap.addEventListener('change', saveSettings);
  followMaxGap.addEventListener('change', saveSettings);

  commentProb.addEventListener('input', () => {
    commentProbVal.textContent = Math.round(commentProb.value) + '%';
    updateCommentNote();
    saveSettings();
  });
  commentMinGap.addEventListener('input', () => {
    updateCommentNote();
    saveSettings();
  });
  commentMaxGap.addEventListener('input', () => {
    updateCommentNote();
    saveSettings();
  });
  commentMinGap.addEventListener('change', saveSettings);
  commentMaxGap.addEventListener('change', saveSettings);

  commentList.addEventListener('input', (e) => {
    if (e.target.matches('input')) { updateCommentNote(); saveSettings(); }
  });
  commentList.addEventListener('click', (e) => {
    if (!e.target.matches('.comment-remove')) return;
    e.target.closest('.comment-row').remove();
    if (!commentList.children.length) addCommentRow('', false);
    updateCommentNote();
    saveSettings();
  });
  commentList.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('input')) {
      e.preventDefault();
      addCommentRow('', true, e.target.closest('.comment-row'));
    }
  });

  addCommentBtn.addEventListener('click', () => addCommentRow('', true));

  likeHourlyMax.addEventListener('input', saveSettings);
  saveHourlyMax.addEventListener('input', saveSettings);
  followHourlyMax.addEventListener('input', saveSettings);
  commentHourlyMax.addEventListener('input', saveSettings);
  likeHourlyMax.addEventListener('change', saveSettings);
  saveHourlyMax.addEventListener('change', saveSettings);
  followHourlyMax.addEventListener('change', saveSettings);
  commentHourlyMax.addEventListener('change', saveSettings);
  blacklist.addEventListener('input', saveSettings);

  function buildCopyLogText() {
    const header = [
      `=== Reels & Shorts Auto-Engager (${EXT_VERSION}) — Action Log ===`,
      `Copied At: ${new Date().toLocaleString()}`,
      `Stats: Reels/Shorts=${stats.reelsWatched || 0} | Liked=${stats.liked || 0} | Saved=${stats.saved || 0} | Followed/Sub=${stats.followed || 0} | Commented=${stats.commented || 0}`,
      '--------------------------------------------------'
    ];

    if (!logEntries.length) {
      header.push('(No log entries yet)');
      return header.join('\n');
    }

    const lines = logEntries.map(entry => {
      const kind = String(entry.action || 'info').toUpperCase();
      const parts = [`[${entry.time || ''}] [${kind}]`];
      if (entry.detail) parts.push(entry.detail);
      if (entry.url) parts.push(`| ${entry.url}`);
      return parts.join(' ');
    });

    const engaged = logEntries.filter(
      e => e.url && ['like', 'save', 'follow', 'comment'].includes(String(e.action).toLowerCase())
    );
    const summary = [];
    if (engaged.length) {
      summary.push('');
      summary.push('--- Engaged Video Links ---');
      for (const e of engaged) {
        const extra = e.detail ? ` (${e.detail})` : '';
        summary.push(`[${String(e.action).toUpperCase()}]${extra}: ${e.url}`);
      }
    }

    return [...header, ...lines, ...summary].join('\n');
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (e) {}
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  if (copyLogBtn) {
    copyLogBtn.addEventListener('click', async () => {
      const text = buildCopyLogText();
      const ok = await copyTextToClipboard(text);
      if (ok) {
        const orig = copyLogBtn.textContent;
        copyLogBtn.textContent = '✅ Copied!';
        copyLogBtn.classList.add('copied');
        showHint(`📋 ${logEntries.length} लॉग एंट्रीज़ और वीडियो लिंक्स क्लिपबोर्ड पर कॉपी हो गए!`);
        setTimeout(() => {
          copyLogBtn.textContent = '📋 Copy All';
          copyLogBtn.classList.remove('copied');
        }, 2000);
      } else {
        showHint('⚠️ कॉपी करने में समस्या आई।');
      }
    });
  }

  if (clearLogBtn) {
    clearLogBtn.addEventListener('click', async () => {
      try {
        await chrome.runtime.sendMessage({ type: 'CLEAR_LOGS' });
        logEntries = [];
        lastLogsSignature = '';
        renderLog(true);
        showHint('🗑️ Action Log साफ़ कर दिया गया है।');
      } catch (e) {}
    });
  }

  // Initialize
  loadSettings();
  refreshState();
  startPolling();
});
