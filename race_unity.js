/*!
 * 宗鑫傳說 — Unity 賽車 WebGL 整合層（v1.0）
 * 職責：
 *   1. 延遲載入 Unity WebGL（玩家進入賽車才下載），放在獨立容器 #unityrace 內，不覆蓋其他頁面
 *   2. HTML ↔ Unity 雙向通訊：StartRace / ExitRace / SelectCar / SelectTrack / UpdateSettings / RaceFinished / LoadingProgress
 *   3. 顯示實際下載大小與百分比；Unity 建置不存在或載入失敗時，自動退回原本的 JS 賽車（不影響任何既有功能）
 * 使用：window.UnityRace.start(list, fallbackFn, { onExit, player })
 */
(function () {
  'use strict';

  // Unity 建置可能出現兩種目錄結構（依 BuildWebGL 輸出方式），啟動時自動偵測
  var LAYOUTS = [
    { loader: 'unity/Build/Build/Build.loader.js', data: 'unity/Build/Build/Build.data.unityweb', fw: 'unity/Build/Build/Build.framework.js.unityweb', wasm: 'unity/Build/Build/Build.wasm.unityweb', sa: 'unity/Build/StreamingAssets' },
    { loader: 'unity/Build/Build/Build.loader.js', data: 'unity/Build/Build/Build.data', fw: 'unity/Build/Build/Build.framework.js', wasm: 'unity/Build/Build/Build.wasm', sa: 'unity/Build/StreamingAssets' },
    { loader: 'unity/Build/unity.loader.js', data: 'unity/Build/unity.data', fw: 'unity/Build/unity.framework.js', wasm: 'unity/Build/unity.wasm', sa: 'unity/Build/StreamingAssets' },
    { loader: 'unity/Build/Build/unity.loader.js', data: 'unity/Build/Build/unity.data', fw: 'unity/Build/Build/unity.framework.js', wasm: 'unity/Build/Build/unity.wasm', sa: 'unity/Build/StreamingAssets' }
  ];
  var CFG = {
    loaderUrl: LAYOUTS[0].loader,
    buildDir: 'unity/Build/',
    config: {
      dataUrl: LAYOUTS[0].data,
      frameworkUrl: LAYOUTS[0].fw,
      codeUrl: LAYOUTS[0].wasm,
      streamingAssetsUrl: LAYOUTS[0].sa,
      companyName: 'ZongXin',
      productName: 'LingPetRace',
      productVersion: '1.0', autoSyncPersistentDataPath: true
    },
    bootTimeoutMs: 120000
  };

  function applyLayout(l) {
    CFG.loaderUrl = l.loader;
    CFG.config.dataUrl = l.data; CFG.config.frameworkUrl = l.fw; CFG.config.codeUrl = l.wasm; CFG.config.streamingAssetsUrl = l.sa;
  }

  // 依序探測哪一組檔案存在（HEAD 200），全部不存在則回傳 null → 觸發 fallback
  function resolveLayout() {
    var i = 0;
    function tryNext() {
      if (i >= LAYOUTS.length) return Promise.resolve(null);
      var l = LAYOUTS[i++];
      if (!window.fetch) { applyLayout(l); return Promise.resolve(l); }
      return fetch(l.loader, { method: 'HEAD' }).then(function (r) { return r.ok ? l : tryNext(); }).catch(function () { return tryNext(); });
    }
    return tryNext();
  }

  var inst = null;          // UnityInstance
  var bootPromise = null;   // 進行中的載入
  var container = null, canvas = null, ui = null;
  var ready = false;
  var opts = null;          // { onExit, player }
  var pendingStart = null;  // StartRace payload（等 Unity Ready 後送出）
  var fallbackFn = null;
  var dataTotal = 0;
  var telemetry = null;     // 最近一次 Telemetry（供外部/HUD 使用）
  var state = 'idle';

  // ── 樣式（自帶，不改動原網頁 CSS）──
  function injectStyle() {
    if (document.getElementById('unityrace-css')) return;
    var st = document.createElement('style');
    st.id = 'unityrace-css';
    st.textContent =
      '#unityrace{position:absolute;inset:0;z-index:40;background:#0b0f18;display:flex;align-items:center;justify-content:center;font-family:system-ui,"PingFang TC","Microsoft JhengHei",sans-serif}' +
      '#unityrace canvas{width:100%;height:100%;display:block;background:#000}' +
      '#unityrace .ur-load{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:radial-gradient(circle at 50% 35%,#16223c,#070a12 70%);color:#fff;padding:24px;text-align:center;transition:opacity .25s}' +
      '#unityrace .ur-load.hide{opacity:0;pointer-events:none}' +
      '#unityrace .ur-title{font:900 19px/1.3 system-ui;color:#ffe6b0;letter-spacing:1px}' +
      '#unityrace .ur-sub{font:600 12px/1.5 system-ui;opacity:.75}' +
      '#unityrace .ur-bar{width:min(340px,78vw);height:10px;border-radius:6px;background:rgba(255,255,255,.15);overflow:hidden;box-shadow:inset 0 1px 3px rgba(0,0,0,.45)}' +
      '#unityrace .ur-bar i{display:block;height:100%;width:0;border-radius:6px;background:linear-gradient(90deg,#ffd27a,#4fe3c1);transition:width .15s linear}' +
      '#unityrace .ur-info{font:800 13px/1.2 ui-monospace,Menlo,monospace;color:#ffd27a}' +
      '#unityrace .ur-file{font:600 11px/1.2 system-ui;opacity:.65}' +
      '#unityrace .ur-exit{position:absolute;right:12px;top:calc(12px + env(safe-area-inset-top,0px));z-index:45;padding:7px 13px;border-radius:20px;border:1px solid rgba(255,255,255,.35);background:rgba(10,14,24,.55);color:#fff;font:800 13px system-ui;cursor:pointer}' +
      '#unityrace .ur-exit:active{background:rgba(255,255,255,.2)}';
    document.head.appendChild(st);
  }

  function ensureContainer() {
    if (container && document.body.contains(container)) return container;
    injectStyle();
    var host = document.getElementById('race') || document.body;
    container = document.createElement('div');
    container.id = 'unityrace';
    canvas = document.createElement('canvas');
    canvas.id = 'unity-canvas';
    canvas.width = 1280; canvas.height = 720;
    canvas.tabIndex = 0;
    ui = document.createElement('div');
    ui.className = 'ur-load';
    ui.innerHTML = '<div class="ur-title">載入 Unity 賽車模組</div>' +
      '<div class="ur-bar"><i></i></div>' +
      '<div class="ur-info">0.0 MB / 0.0 MB（0%）</div>' +
      '<div class="ur-file">準備下載…</div>' +
      '<div class="ur-sub">首次載入需下載 Unity WebGL 模組，之後會使用瀏覽器快取</div>';
    var btn = document.createElement('button');
    btn.className = 'ur-exit'; btn.type = 'button'; btn.textContent = '✕ 退出';
    btn.onclick = function () { exit(); };
    container.appendChild(canvas);
    container.appendChild(ui);
    container.appendChild(btn);
    host.appendChild(container);
    return container;
  }

  function setProgress(p, gotBytes, totalBytes, fileText) {
    if (!ui) return;
    p = Math.max(0, Math.min(1, p || 0));
    var bar = ui.querySelector('.ur-bar i'), info = ui.querySelector('.ur-info'), file = ui.querySelector('.ur-file');
    if (bar) bar.style.width = (p * 100).toFixed(1) + '%';
    var total = totalBytes || dataTotal || 0;
    var got = gotBytes != null ? gotBytes : p * total;
    if (info) info.textContent = total > 0
      ? (got / 1048576).toFixed(1) + ' MB / ' + (total / 1048576).toFixed(1) + ' MB（' + Math.round(p * 100) + '%）'
      : Math.round(p * 100) + '%';
    if (file && fileText) file.textContent = fileText;
  }

  function hideLoading() { if (ui) ui.classList.add('hide'); }
  function showLoading() { if (ui) ui.classList.remove('hide'); }

  function destroyContainer() {
    if (container && container.parentNode) container.parentNode.removeChild(container);
    container = null; canvas = null; ui = null;
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('無法載入 ' + src)); };
      document.head.appendChild(s);
    });
  }

  // 以 HEAD 取得 data / framework / wasm 三個檔案的總大小（顯示 MB 用）
  function probeSize(urls) {
    if (!window.fetch) return Promise.resolve(0);
    var list = Array.isArray(urls) ? urls : [urls];
    return Promise.all(list.map(function (u) {
      return fetch(u, { method: 'HEAD' }).then(function (r) {
        var n = parseInt(r.headers.get('content-length') || '0', 10);
        return isFinite(n) ? n : 0;
      }).catch(function () { return 0; });
    })).then(function (arr) { var t = 0; for (var i = 0; i < arr.length; i++) t += arr[i]; return t; });
  }

  function boot() {
    if (inst) return Promise.resolve(inst);
    if (bootPromise) return bootPromise;
    bootPromise = new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () { if (!settled) { settled = true; reject(new Error('Unity 載入逾時')); } }, CFG.bootTimeoutMs);
      resolveLayout().then(function (layout) {
        if (!layout) throw new Error('找不到 Unity 建置檔（unity/Build）');
        applyLayout(layout);
        return probeSize([CFG.config.dataUrl, CFG.config.frameworkUrl, CFG.config.codeUrl]);
      }).then(function (n) {
        dataTotal = n;
        setProgress(0, 0, dataTotal, '下載 Unity WebGL 模組…');
        return loadScript(CFG.loaderUrl);
      }).then(function () {
        if (typeof window.createUnityInstance !== 'function') throw new Error('createUnityInstance 不存在');
        return window.createUnityInstance(canvas, CFG.config, function (p) {
          setProgress(p, p * dataTotal, dataTotal, '下載 Unity WebGL 模組…');
        });
      }).then(function (u) {
        if (settled) return;
        settled = true; clearTimeout(timer);
        inst = u; state = 'loaded';
        resolve(u);
      }).catch(function (e) {
        if (settled) return;
        settled = true; clearTimeout(timer);
        reject(e);
      });
    }).catch(function (e) { bootPromise = null; throw e; });
    return bootPromise;
  }

  // ── JS → Unity ──
  function send(obj) {
    if (!inst) return false;
    try { inst.SendMessage('RaceRoot', 'OnJsMessage', JSON.stringify(obj)); return true; }
    catch (e) { if (window.console) console.warn('[UnityRace] send failed', e); return false; }
  }

  // ── Unity → JS ──
  function onUnityMessage(json) {
    var m;
    try { m = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { return; }
    if (!m || !m.type) return;
    switch (m.type) {
      case 'Ready':
        ready = true; state = 'ready';
        hideLoading();
        if (opts && opts.player) send({ type: 'SetPlayer', player: opts.player });
        send({ type: 'UpdateSettings', settings: { quality: (opts && opts.quality) || 'high', weather: (opts && opts.weather) || 'clear', volume: 1, shadows: true } });
        if (pendingStart) { var p = pendingStart; pendingStart = null; send(p); }
        break;
      case 'LoadingProgress':
        setProgress(m.progress || 0, null, 0, 'Unity 初始化中…');
        break;
      case 'RaceState':
        state = m.state || state;
        if (m.state === 'idle') { hideLoading(); }
        break;
      case 'Telemetry':
        telemetry = m;
        if (opts && typeof opts.onTelemetry === 'function') { try { opts.onTelemetry(m); } catch (e) { } }
        break;
      case 'RaceFinished':
        state = 'finished';
        if (opts && typeof opts.onFinished === 'function') { try { opts.onFinished(m.results || []); } catch (e) { } }
        break;
      case 'ExitDone':
        cleanupAfterExit();
        break;
    }
  }

  function cleanupAfterExit() {
    var cb = opts && opts.onExit;
    try { if (inst && typeof inst.Quit === 'function') { var q = inst.Quit(); if (q && q.catch) q.catch(function () { }); } } catch (e) { }
    inst = null; bootPromise = null; ready = false; pendingStart = null; state = 'idle'; dataTotal = 0;
    destroyContainer();
    if (typeof cb === 'function') { try { cb(); } catch (e) { console.error(e); } }
  }

  function exit() {
    if (!inst) { cleanupAfterExit(); return; }
    send({ type: 'ExitRace' });
    // 若 Unity 無回應（例如尚未 Ready），1 秒後強制清理
    setTimeout(function () { if (inst || container) cleanupAfterExit(); }, 1200);
  }

  function start(list, fallback, options) {
    opts = options || {};
    fallbackFn = fallback;
    pendingStart = {
      type: 'StartRace',
      config: {
        laps: 3, track: 'street',
        cars: (list || []).map(function (c) {
          return { id: String(c.id), name: c.n || '車手', pet: (c.p && c.p[0]) || 'fox', color: '', isBot: !!c.bot };
        })
      }
    };
    ensureContainer();
    showLoading();
    setProgress(0, 0, 0, '準備下載 Unity WebGL 模組…');
    state = 'loading';
    boot().then(function () {
      // Unity 已載入；等待 Ready 訊息（onUnityMessage 內送出 pendingStart）
    }).catch(function (e) {
      if (window.console) console.warn('[UnityRace] Unity 無法載入，改用內建賽車：', e && e.message || e);
      var fb = fallbackFn;
      inst = null; bootPromise = null; ready = false; pendingStart = null; state = 'fallback';
      destroyContainer();
      if (typeof fb === 'function') fb();
    });
  }

  window.UnityRace = {
    version: '1.0',
    start: start,
    exit: exit,
    send: send,
    selectCar: function (id) { return send({ type: 'SelectCar', id: id }); },
    selectTrack: function (track) { return send({ type: 'SelectTrack', track: track }); },
    updateSettings: function (settings) { return send({ type: 'UpdateSettings', settings: settings || {} }); },
    isLoaded: function () { return !!inst; },
    isReady: function () { return ready; },
    getState: function () { return state; },
    getTelemetry: function () { return telemetry; },
    _onUnityMessage: onUnityMessage,
    _config: CFG
  };
})();
