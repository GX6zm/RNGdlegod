// ==UserScript==
// @name         RNGdle 游客模式自动刷高分
// @namespace    https://www.rngdle.com/
// @version      1.0.0
// @description  未登录/无痕游客模式下自动循环 Roll，达到目标 EP 分数立即停止并展示官方开奖结果
// @match        https://www.rngdle.com/
// @match        https://www.rngdle.com/?*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const LS_DATE = 'rngdle_guest_roll_date';
  const LS_DATA = 'rngdle_guest_roll_data';
  const SS_AUTO = 'rngdle_tm_autoroll';
  const SS_CFG = 'rngdle_tm_cfg';
  const SS_STATS = 'rngdle_tm_stats';

  const PRESETS = [
    { label: 'Rare (P75)', score: 10074 },
    { label: 'Epic (P90)', score: 22293 },
    { label: 'Anomaly (P95)', score: 35469 },
    { label: 'Mythic (P99)', score: 162292 },
    { label: 'P99.9', score: 1054023 },
    { label: 'P99.99', score: 13996627 },
  ];

  const DEFAULT_CFG = {
    targetScore: 162292,
    batchSize: 20,
    collapsed: false,
  };

  function loadJson(storage, key, fallback) {
    try {
      const raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJson(storage, key, val) {
    try {
      storage.setItem(key, JSON.stringify(val));
    } catch {
      // ignore storage quota errors
    }
  }

  const savedCfg = loadJson(sessionStorage, SS_CFG, {});
  const cfg = {
    targetScore:
      Number.isFinite(Number(savedCfg.targetScore)) && Number(savedCfg.targetScore) > 0
        ? Math.floor(Number(savedCfg.targetScore))
        : DEFAULT_CFG.targetScore,
    batchSize:
      Number.isFinite(Number(savedCfg.batchSize)) && Number(savedCfg.batchSize) >= 1
        ? Math.min(200, Math.floor(Number(savedCfg.batchSize)))
        : DEFAULT_CFG.batchSize,
    collapsed: Boolean(savedCfg.collapsed),
  };

  const savedStats = loadJson(sessionStorage, SS_STATS, null);
  let stats = savedStats || {
    attempts: 0,
    startTime: 0,
    bestScore: -1,
    bestNumber: null,
  };

  let running = false;
  let rafId = null;
  let fallbackTimer = null;
  let titleFlashTimer = null;
  const originalTitle = document.title;
  let cachedOnRoll = null;
  let modeLabel = '待机';
  let statusText = '等待开始';
  let hitInfo = null;

  function persistCfg() {
    saveJson(sessionStorage, SS_CFG, cfg);
  }

  function persistStats() {
    saveJson(sessionStorage, SS_STATS, stats);
  }

  function clearGuestStorage() {
    localStorage.removeItem(LS_DATE);
    localStorage.removeItem(LS_DATA);
  }

  function readGuestRoll() {
    try {
      const raw = localStorage.getItem(LS_DATA);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || typeof data.totalScore !== 'number') return null;
      return data;
    } catch {
      return null;
    }
  }

  function getRollButton() {
    return document.querySelector('button.roll-button-charged');
  }

  function extractOnRollFromButton(btn) {
    if (!btn) return null;
    const keys = Object.keys(btn);
    const fiberKey = keys.find(
      (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')
    );
    if (!fiberKey) return null;

    let node = btn[fiberKey];
    for (let i = 0; i < 8 && node; i++) {
      if (node.memoizedProps && typeof node.memoizedProps.onRoll === 'function') {
        return node.memoizedProps.onRoll;
      }
      node = node.return;
    }
    return null;
  }

  function captureOnRoll() {
    const btn = getRollButton();
    if (!btn) return false;
    const fn = extractOnRollFromButton(btn);
    if (fn) {
      cachedOnRoll = fn;
      return true;
    }
    return false;
  }

  function stopTitleFlash() {
    if (titleFlashTimer) {
      clearInterval(titleFlashTimer);
      titleFlashTimer = null;
    }
    document.title = originalTitle;
  }

  function startTitleFlash(score) {
    stopTitleFlash();
    let toggle = false;
    titleFlashTimer = setInterval(() => {
      toggle = !toggle;
      document.title = toggle ? `🎉 命中 ${score.toLocaleString()} EP!` : originalTitle;
    }, 700);
  }

  function playHitBeep() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1046.5, ctx.currentTime + 0.14);
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
      setTimeout(() => {
        ctx.close().catch(() => {});
      }, 500);
    } catch {
      // ignore autoplay / audio errors
    }
  }

  function formatNumber(n) {
    if (n === null || n === undefined || n < 0) return '-';
    return Number(n).toLocaleString();
  }

  function getElapsedSeconds() {
    if (!stats.startTime) return 0;
    return Math.max(0.001, (Date.now() - stats.startTime) / 1000);
  }

  function stopAutoRoll(message, clearAutoFlag = true) {
    running = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (clearAutoFlag) {
      sessionStorage.removeItem(SS_AUTO);
    }
    if (message) {
      statusText = message;
    }
    modeLabel = '待机';
    renderUI();
  }

  function handleHit(data) {
    const elapsed = getElapsedSeconds().toFixed(2);
    const badgeCount = Array.isArray(data.badges) ? data.badges.length : 0;
    hitInfo = {
      number: data.number,
      score: data.totalScore,
      badgeCount,
      attempts: stats.attempts,
      elapsed,
    };
    persistStats();
    stopAutoRoll(`已命中目标分数！(${formatNumber(data.totalScore)} EP)`, true);
    startTitleFlash(data.totalScore);
    playHitBeep();
  }

  function runFastBatch() {
    if (!running) return;
    if (typeof cachedOnRoll !== 'function') {
      captureOnRoll();
    }
    if (typeof cachedOnRoll !== 'function') {
      startFallbackReloadFlow();
      return;
    }

    modeLabel = '极速模式 (React Fiber)';
    statusText = '正在刷分...';

    const count = cfg.batchSize;
    for (let i = 0; i < count; i++) {
      clearGuestStorage();
      try {
        const ret = cachedOnRoll();
        if (ret && typeof ret.catch === 'function') {
          ret.catch(() => {});
        }
      } catch (err) {
        stopAutoRoll(`调用 Roll 失败: ${err?.message || err}`, true);
        return;
      }

      const data = readGuestRoll();
      if (!data) {
        stopAutoRoll('未检测到游客本地数据，可能处于登录状态，已自动停止', true);
        return;
      }

      stats.attempts += 1;
      if (data.totalScore > stats.bestScore) {
        stats.bestScore = data.totalScore;
        stats.bestNumber = data.number;
      }

      if (data.totalScore >= cfg.targetScore) {
        handleHit(data);
        return;
      }
    }

    persistStats();
    renderUI();
    rafId = requestAnimationFrame(runFastBatch);
  }

  function startFallbackReloadFlow() {
    if (!running) return;
    const btn = getRollButton();
    if (!btn) {
      sessionStorage.setItem(SS_AUTO, '1');
      persistStats();
      clearGuestStorage();
      statusText = '未找到 Roll 按钮，正在清空游客记录并刷新...';
      modeLabel = '重置中';
      renderUI();
      location.reload();
      return;
    }

    modeLabel = '兼容模式 (刷新重试)';
    statusText = '未获取到 React Fiber，使用点击+刷新模式...';
    renderUI();

    clearGuestStorage();
    btn.click();

    fallbackTimer = setTimeout(() => {
      if (!running) return;
      const data = readGuestRoll();
      if (!data) {
        stopAutoRoll('未检测到游客本地数据，可能处于登录状态，已自动停止', true);
        return;
      }

      stats.attempts += 1;
      if (data.totalScore > stats.bestScore) {
        stats.bestScore = data.totalScore;
        stats.bestNumber = data.number;
      }
      persistStats();

      if (data.totalScore >= cfg.targetScore) {
        handleHit(data);
        return;
      }

      sessionStorage.setItem(SS_AUTO, '1');
      statusText = `本次 ${formatNumber(data.totalScore)} EP，准备刷新重试...`;
      renderUI();

      fallbackTimer = setTimeout(() => {
        if (!running) return;
        clearGuestStorage();
        location.reload();
      }, 150);
    }, 80);
  }

  function startAutoRoll(isResume = false) {
    stopTitleFlash();
    hitInfo = null;
    running = true;

    if (!isResume) {
      stats = {
        attempts: 0,
        startTime: Date.now(),
        bestScore: -1,
        bestNumber: null,
      };
      persistStats();
    } else if (!stats.startTime) {
      stats.startTime = Date.now();
      persistStats();
    }

    captureOnRoll();

    if (typeof cachedOnRoll === 'function') {
      sessionStorage.removeItem(SS_AUTO);
      renderUI();
      rafId = requestAnimationFrame(runFastBatch);
      return;
    }

    const btn = getRollButton();
    if (!btn) {
      sessionStorage.setItem(SS_AUTO, '1');
      persistStats();
      clearGuestStorage();
      modeLabel = '重置中';
      statusText = '当前已 Roll 过，正在清空游客记录并刷新...';
      renderUI();
      location.reload();
      return;
    }

    startFallbackReloadFlow();
  }

  // ---- UI ----
  const style = document.createElement('style');
  style.textContent = `
    #rngdle-tm-panel {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 2147483647;
      width: 288px;
      background: rgba(18, 18, 22, 0.94);
      color: #f4f4f5;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 12px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px;
      line-height: 1.45;
      backdrop-filter: blur(8px);
      overflow: hidden;
      user-select: none;
    }
    #rngdle-tm-panel.collapsed {
      width: auto;
    }
    #rngdle-tm-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      background: rgba(255, 255, 255, 0.05);
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      cursor: pointer;
    }
    #rngdle-tm-panel.collapsed #rngdle-tm-header {
      border-bottom: none;
    }
    #rngdle-tm-title {
      font-weight: 700;
      font-size: 12px;
      color: #fafafa;
      white-space: nowrap;
    }
    #rngdle-tm-toggle {
      background: transparent;
      border: none;
      color: #a1a1aa;
      font-size: 12px;
      cursor: pointer;
      padding: 0 2px;
    }
    #rngdle-tm-toggle:hover {
      color: #fff;
    }
    #rngdle-tm-body {
      padding: 10px 12px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    #rngdle-tm-panel.collapsed #rngdle-tm-body {
      display: none;
    }
    .rngdle-tm-presets {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .rngdle-tm-chip {
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.06);
      color: #e4e4e7;
      border-radius: 6px;
      padding: 3px 6px;
      font-size: 11px;
      cursor: pointer;
      transition: background 0.12s, border-color 0.12s;
    }
    .rngdle-tm-chip:hover {
      background: rgba(255, 255, 255, 0.14);
    }
    .rngdle-tm-chip.active {
      background: #7c3aed;
      border-color: #a78bfa;
      color: #fff;
      font-weight: 600;
    }
    .rngdle-tm-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .rngdle-tm-row label {
      color: #d4d4d8;
      white-space: nowrap;
    }
    .rngdle-tm-row input {
      width: 132px;
      background: rgba(0, 0, 0, 0.35);
      border: 1px solid rgba(255, 255, 255, 0.18);
      border-radius: 6px;
      color: #fff;
      padding: 4px 8px;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
      outline: none;
    }
    .rngdle-tm-row input:focus {
      border-color: #a78bfa;
    }
    .rngdle-tm-actions {
      display: flex;
      gap: 6px;
    }
    .rngdle-tm-btn {
      flex: 1;
      border: none;
      border-radius: 7px;
      padding: 7px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 0.12s, transform 0.08s;
    }
    .rngdle-tm-btn:active {
      transform: scale(0.98);
    }
    #rngdle-tm-start {
      background: #22c55e;
      color: #052e16;
    }
    #rngdle-tm-start.running {
      background: #ef4444;
      color: #fff;
    }
    #rngdle-tm-reset {
      background: rgba(255, 255, 255, 0.1);
      color: #e4e4e7;
    }
    #rngdle-tm-reset:hover {
      background: rgba(255, 255, 255, 0.18);
    }
    #rngdle-tm-stats {
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid rgba(255, 255, 255, 0.07);
      border-radius: 8px;
      padding: 7px 9px;
      font-variant-numeric: tabular-nums;
      color: #d4d4d8;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    #rngdle-tm-status {
      color: #a1a1aa;
      font-size: 11px;
      word-break: break-word;
    }
    #rngdle-tm-hit {
      background: rgba(34, 197, 94, 0.14);
      border: 1px solid rgba(34, 197, 94, 0.45);
      color: #bbf7d0;
      border-radius: 8px;
      padding: 7px 9px;
      font-variant-numeric: tabular-nums;
      display: none;
    }
    #rngdle-tm-hit.show {
      display: block;
    }
  `;
  document.head.appendChild(style);

  const panel = document.createElement('div');
  panel.id = 'rngdle-tm-panel';
  if (cfg.collapsed) panel.classList.add('collapsed');

  panel.innerHTML = `
    <div id="rngdle-tm-header">
      <span id="rngdle-tm-title">🎲 RNGdle 游客刷分</span>
      <button id="rngdle-tm-toggle" type="button" title="折叠/展开">${cfg.collapsed ? '展开' : '收起'}</button>
    </div>
    <div id="rngdle-tm-body">
      <div class="rngdle-tm-presets" id="rngdle-tm-presets"></div>
      <div class="rngdle-tm-row">
        <label for="rngdle-tm-target">目标分数 (EP)</label>
        <input id="rngdle-tm-target" type="number" min="1" step="1" />
      </div>
      <div class="rngdle-tm-row">
        <label for="rngdle-tm-batch">每帧次数</label>
        <input id="rngdle-tm-batch" type="number" min="1" max="200" step="1" />
      </div>
      <div class="rngdle-tm-actions">
        <button id="rngdle-tm-start" class="rngdle-tm-btn" type="button">开始</button>
        <button id="rngdle-tm-reset" class="rngdle-tm-btn" type="button">清空游客记录并刷新</button>
      </div>
      <div id="rngdle-tm-stats">
        <div>模式：<strong id="rngdle-tm-mode">待机</strong></div>
        <div>次数：<span id="rngdle-tm-attempts">0</span> ｜ 速度：<span id="rngdle-tm-speed">0</span> 次/秒</div>
        <div>最高：<span id="rngdle-tm-best">-</span></div>
        <div id="rngdle-tm-status">等待开始</div>
      </div>
      <div id="rngdle-tm-hit"></div>
    </div>
  `;
  document.body.appendChild(panel);

  const elPresets = panel.querySelector('#rngdle-tm-presets');
  const elTarget = panel.querySelector('#rngdle-tm-target');
  const elBatch = panel.querySelector('#rngdle-tm-batch');
  const elStart = panel.querySelector('#rngdle-tm-start');
  const elReset = panel.querySelector('#rngdle-tm-reset');
  const elToggle = panel.querySelector('#rngdle-tm-toggle');
  const elHeader = panel.querySelector('#rngdle-tm-header');
  const elMode = panel.querySelector('#rngdle-tm-mode');
  const elAttempts = panel.querySelector('#rngdle-tm-attempts');
  const elSpeed = panel.querySelector('#rngdle-tm-speed');
  const elBest = panel.querySelector('#rngdle-tm-best');
  const elStatus = panel.querySelector('#rngdle-tm-status');
  const elHit = panel.querySelector('#rngdle-tm-hit');

  const presetButtons = PRESETS.map((p) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'rngdle-tm-chip';
    b.textContent = p.label;
    b.title = `>= ${p.score.toLocaleString()} EP`;
    b.addEventListener('click', () => {
      cfg.targetScore = p.score;
      elTarget.value = String(p.score);
      persistCfg();
      renderUI();
    });
    elPresets.appendChild(b);
    return { score: p.score, el: b };
  });

  elTarget.value = String(cfg.targetScore);
  elBatch.value = String(cfg.batchSize);

  elTarget.addEventListener('input', () => {
    const v = Math.floor(Number(elTarget.value));
    if (Number.isFinite(v) && v > 0) {
      cfg.targetScore = v;
      persistCfg();
      renderPresetHighlight();
    }
  });

  elBatch.addEventListener('input', () => {
    const v = Math.floor(Number(elBatch.value));
    if (Number.isFinite(v) && v >= 1) {
      cfg.batchSize = Math.min(200, v);
      persistCfg();
    }
  });

  elHeader.addEventListener('click', () => {
    cfg.collapsed = !cfg.collapsed;
    panel.classList.toggle('collapsed', cfg.collapsed);
    elToggle.textContent = cfg.collapsed ? '展开' : '收起';
    persistCfg();
  });

  elStart.addEventListener('click', () => {
    if (running) {
      stopAutoRoll('已手动停止', true);
    } else {
      const targetVal = Math.floor(Number(elTarget.value));
      const batchVal = Math.floor(Number(elBatch.value));
      if (!Number.isFinite(targetVal) || targetVal <= 0) {
        statusText = '请输入有效的目标分数';
        renderUI();
        return;
      }
      cfg.targetScore = targetVal;
      cfg.batchSize = Number.isFinite(batchVal) ? Math.max(1, Math.min(200, batchVal)) : 20;
      elBatch.value = String(cfg.batchSize);
      persistCfg();
      startAutoRoll(false);
    }
  });

  elReset.addEventListener('click', () => {
    stopAutoRoll('正在清空...', true);
    sessionStorage.removeItem(SS_STATS);
    clearGuestStorage();
    location.reload();
  });

  function renderPresetHighlight() {
    for (const item of presetButtons) {
      item.el.classList.toggle('active', item.score === cfg.targetScore);
    }
  }

  function renderUI() {
    renderPresetHighlight();
    elStart.textContent = running ? '停止' : '开始';
    elStart.classList.toggle('running', running);
    elMode.textContent = modeLabel;
    elAttempts.textContent = formatNumber(stats.attempts);
    const elapsed = getElapsedSeconds();
    const speed = stats.attempts > 0 && elapsed > 0 ? Math.round(stats.attempts / elapsed) : 0;
    elSpeed.textContent = formatNumber(speed);
    elBest.textContent =
      stats.bestScore >= 0
        ? `${formatNumber(stats.bestScore)} EP (#${stats.bestNumber})`
        : '-';
    elStatus.textContent = statusText;

    if (hitInfo) {
      elHit.classList.add('show');
      elHit.innerHTML =
        `<strong>🎉 已命中目标！</strong><br>` +
        `数字：<strong>${hitInfo.number}</strong> ｜ 分数：<strong>${formatNumber(hitInfo.score)} EP</strong><br>` +
        `徽章：${hitInfo.badgeCount} 个 ｜ 耗时：${hitInfo.elapsed}s ｜ 共 ${formatNumber(hitInfo.attempts)} 次`;
    } else {
      elHit.classList.remove('show');
      elHit.innerHTML = '';
    }
  }

  // 监听 Roll 按钮挂载以捕获 React Fiber onRoll
  const observer = new MutationObserver(() => {
    if (!cachedOnRoll && captureOnRoll()) {
      if (sessionStorage.getItem(SS_AUTO) === '1' && !running) {
        sessionStorage.removeItem(SS_AUTO);
        startAutoRoll(true);
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // 初始化检测与自动恢复
  captureOnRoll();
  if (sessionStorage.getItem(SS_AUTO) === '1') {
    const checkResume = () => {
      if (running) return;
      if (captureOnRoll()) {
        sessionStorage.removeItem(SS_AUTO);
        startAutoRoll(true);
      } else if (getRollButton()) {
        sessionStorage.removeItem(SS_AUTO);
        startAutoRoll(true);
      }
    };
    setTimeout(checkResume, 300);
    setTimeout(checkResume, 1200);
    statusText = '正在等待页面加载并恢复刷分...';
  }

  renderUI();
})();
