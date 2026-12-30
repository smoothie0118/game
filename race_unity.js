/*!
 * 宗鑫傳說 — Unity 賽車 WebGL 整合層（v1.1）
 * 職責：
 *   1. 延遲載入 Unity WebGL（玩家進入賽車才下載），放在獨立容器 #unityrace 內，不覆蓋其他頁面
 *   2. HTML ↔ Unity 雙向通訊：StartRace / ExitRace / SelectCar / SelectTrack / UpdateSettings / RaceFinished / LoadingProgress / Input
 *   3. 顯示實際下載大小與百分比；Unity 建置不存在或載入失敗時，自動退回原本的 JS 賽車（不影響任何既有功能）
 *   4. 手機控制：以 HTML/SVG 圖示按鈕 + Pointer Events 實作多指同時操作（Unity OnGUI 按鈕無法多指），
 *      透過 Input 訊息把方向／油門／煞車／漂移／氮氣送進 Unity；並顯示起步蓄力條與綠飄／紅飄集氣條。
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
  var container = null, canvas = null, ui = null, ctl = null;
  var ready = false;
  var opts = null;          // { onExit, player }
  var pendingStart = null;  // StartRace payload（等 Unity Ready 後送出）
  var fallbackFn = null;
  var dataTotal = 0;
  var telemetry = null;     // 最近一次 Telemetry（供外部/HUD 使用）
  var state = 'idle';
  var session = 0;          // 每次 start() 遞增；exit() 也遞增以取消進行中的載入（避免退出後才 fallback 進舊賽車）
  var parked = null;        // 載入中被取消的容器（先隱藏保留 canvas，等 Unity 初始化完成再 Quit 並移除，避免對已移除 canvas 操作造成錯誤）
  var keys = { left: false, right: false, gas: false, brake: false, drift: false, nitro: false };

  // ── 圖示（精細 SVG，不用文字按鈕）──
  var ICON = {
    left: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M13.2 5.4 6.6 12l6.6 6.6"/><path d="M19.4 5.4 12.8 12l6.6 6.6" opacity=".5"/></svg>',
    right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10.8 5.4 17.4 12l-6.6 6.6"/><path d="M4.6 5.4 11.2 12l-6.6 6.6" opacity=".5"/></svg>',
    gas: '<svg viewBox="0 0 24 24"><path d="M9.3 3.1h5.4c1.15 0 2.05.85 2.15 1.95l1.1 12.75c.13 1.55-1.05 2.9-2.6 2.9H8.65c-1.55 0-2.73-1.35-2.6-2.9L7.15 5.05C7.25 3.95 8.15 3.1 9.3 3.1z" fill="currentColor"/><path d="M9.1 8.1h5.8M9.6 11.7h4.8M10.1 15.3h3.8" stroke="#231605" stroke-width="1.55" stroke-linecap="round"/><path d="M19.3 8.2l1.5-1.6M19.7 12h2M19.3 15.8l1.5 1.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" opacity=".75"/></svg>',
    brake: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85"><circle cx="12" cy="12" r="7.4"/><circle cx="12" cy="12" r="2.9" opacity=".85"/><circle cx="12" cy="7.7" r=".95" fill="currentColor" stroke="none"/><circle cx="12" cy="16.3" r=".95" fill="currentColor" stroke="none"/><circle cx="7.7" cy="12" r=".95" fill="currentColor" stroke="none"/><circle cx="16.3" cy="12" r=".95" fill="currentColor" stroke="none"/><path d="M18.5 6.1a9.3 9.3 0 0 1 2 6.2" stroke-width="2.4" stroke-linecap="round"/></svg>',
    drift: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.15" stroke-linecap="round"><path d="M4.4 18.2c4.3-.5 4.7-6.2 8.4-7.4 2.6-.85 4 .55 6.9-2.5"/><path d="M8.1 20.3c3.6-.9 4-5.6 7.2-6.8 2.2-.8 3.4.15 5.7-1.9" opacity=".55"/><circle cx="5.1" cy="13.3" r="1.05" fill="currentColor" stroke="none"/><circle cx="8.5" cy="10" r=".85" fill="currentColor" stroke="none" opacity=".7"/><circle cx="11.6" cy="7.4" r=".7" fill="currentColor" stroke="none" opacity=".5"/></svg>',
    nitro: '<svg viewBox="0 0 24 24"><path d="M12.5 2.4c3.8 3.8 6.5 6.7 6.5 10.9a6.9 6.9 0 0 1-13.8 0c0-2.1.9-3.8 2.3-5.3.4 1.5 1.1 2.4 2.2 2.9-.3-3.1.3-5.9 2.8-8.5z" fill="currentColor"/><path d="M12.2 11.1c1.8 1.9 2.8 3.2 2.8 5a2.9 2.9 0 0 1-5.8 0c0-1 .4-1.8 1-2.5.3.7.8 1.1 1.5 1.3-.2-1.4 0-2.5.5-3.8z" fill="#0a1730" opacity=".55"/></svg>'
  };

  // ── 樣式（自帶，不改動原網頁 CSS）──
  function injectStyle() {
    if (document.getElementById('unityrace-css')) return;
    var st = document.createElement('style');
    st.id = 'unityrace-css';
    st.textContent =
      '#unityrace{position:absolute;inset:0;z-index:40;background:#0b0f18;display:flex;align-items:center;justify-content:center;font-family:system-ui,"PingFang TC","Microsoft JhengHei",sans-serif;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}' +
      '#unityrace canvas{width:100%;height:100%;display:block;background:#000;touch-action:none}' +
      '#unityrace .ur-load{position:absolute;inset:0;z-index:43;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:radial-gradient(circle at 50% 35%,#16223c,#070a12 70%);color:#fff;padding:24px;text-align:center;transition:opacity .25s}' +
      '#unityrace .ur-load.hide{opacity:0;pointer-events:none}' +
      '#unityrace .ur-title{font:900 19px/1.3 system-ui;color:#ffe6b0;letter-spacing:1px}' +
      '#unityrace .ur-sub{font:600 12px/1.5 system-ui;opacity:.75}' +
      '#unityrace .ur-bar{width:min(340px,78vw);height:10px;border-radius:6px;background:rgba(255,255,255,.15);overflow:hidden;box-shadow:inset 0 1px 3px rgba(0,0,0,.45)}' +
      '#unityrace .ur-bar i{display:block;height:100%;width:0;border-radius:6px;background:linear-gradient(90deg,#ffd27a,#4fe3c1);transition:width .15s linear}' +
      '#unityrace .ur-info{font:800 13px/1.2 ui-monospace,Menlo,monospace;color:#ffd27a}' +
      '#unityrace .ur-file{font:600 11px/1.2 system-ui;opacity:.65}' +
      '#unityrace .ur-exit{position:absolute;right:12px;top:calc(12px + env(safe-area-inset-top,0px));z-index:45;padding:7px 13px;border-radius:20px;border:1px solid rgba(255,255,255,.35);background:rgba(10,14,24,.55);color:#fff;font:800 13px system-ui;cursor:pointer;touch-action:manipulation}' +
      '#unityrace .ur-exit:active{background:rgba(255,255,255,.2)}' +
      // 控制層
      '#unityrace .ur-ctl{position:absolute;inset:0;z-index:42;pointer-events:none;opacity:0;transition:opacity .18s}' +
      '#unityrace .ur-ctl.on{opacity:1}' +
      '#unityrace .ur-ctl button{pointer-events:auto;touch-action:none;-webkit-tap-highlight-color:transparent;outline:none;font:inherit}' +
      '#unityrace .ur-btn{position:relative;width:68px;height:68px;border-radius:50%;padding:0;margin:0;border:1.5px solid rgba(255,255,255,.34);background:radial-gradient(120% 120% at 30% 18%,rgba(255,255,255,.28),rgba(14,22,40,.68) 64%);box-shadow:0 6px 18px rgba(0,0,0,.4),inset 0 1px 0 rgba(255,255,255,.28);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);color:#e9f1ff;display:flex;align-items:center;justify-content:center;transition:transform .07s,box-shadow .12s,background .12s,border-color .12s}' +
      '#unityrace .ur-btn svg{width:60%;height:60%;display:block;filter:drop-shadow(0 2px 4px rgba(0,0,0,.55));pointer-events:none}' +
      '#unityrace .ur-btn.on{transform:scale(.93);border-color:rgba(255,255,255,.9);background:radial-gradient(120% 120% at 30% 18%,rgba(255,255,255,.45),rgba(18,28,48,.8) 66%);box-shadow:0 0 22px rgba(255,255,255,.35),0 4px 12px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.5)}' +
      '#unityrace .ur-steer{width:70px;height:70px;border-radius:24px}' +
      '#unityrace .ur-steer.on{border-color:#7fe9ff;box-shadow:0 0 22px rgba(90,210,255,.6),inset 0 1px 0 rgba(255,255,255,.5);background:radial-gradient(120% 120% at 30% 18%,rgba(120,225,255,.5),rgba(10,30,50,.78) 68%);color:#eaffff}' +
      '#unityrace .ur-gas{width:96px;height:96px;border-color:rgba(255,210,122,.7);color:#ffe2a6;background:radial-gradient(120% 120% at 30% 18%,rgba(255,225,160,.38),rgba(34,24,8,.62) 64%);box-shadow:0 8px 22px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.32),0 0 0 4px rgba(255,200,100,.12)}' +
      '#unityrace .ur-gas svg{width:56%;height:56%}' +
      '#unityrace .ur-gas.on{border-color:#ffd27a;background:radial-gradient(120% 120% at 30% 18%,rgba(255,230,160,.7),rgba(120,66,10,.82) 70%);box-shadow:0 0 30px rgba(255,190,80,.7),0 4px 14px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.55)}' +
      '#unityrace .ur-brake{color:#ff9d9d;border-color:rgba(255,125,125,.5)}' +
      '#unityrace .ur-brake.on{border-color:#ff7a7a;color:#fff;background:radial-gradient(120% 120% at 30% 18%,rgba(255,140,140,.55),rgba(50,12,14,.8) 68%);box-shadow:0 0 22px rgba(255,80,80,.65),inset 0 1px 0 rgba(255,255,255,.45)}' +
      '#unityrace .ur-drift{color:#ffd98a;border-color:rgba(255,200,100,.5)}' +
      '#unityrace .ur-drift.on{border-color:#ffcf6a;box-shadow:0 0 22px rgba(255,190,80,.6),inset 0 1px 0 rgba(255,255,255,.45)}' +
      '#unityrace .ur-drift.t1{border-color:#5dff9e;color:#c8ffe0;box-shadow:0 0 24px rgba(80,255,150,.65),inset 0 1px 0 rgba(255,255,255,.45)}' +
      '#unityrace .ur-drift.t2{border-color:#ff5a5a;color:#ffc4c4;box-shadow:0 0 26px rgba(255,70,70,.8),inset 0 1px 0 rgba(255,255,255,.45)}' +
      '#unityrace .ur-nitro{color:#a9d4ff;border-color:rgba(110,170,255,.55)}' +
      '#unityrace .ur-nitro.on{border-color:#7fb6ff;background:radial-gradient(120% 120% at 30% 18%,rgba(120,180,255,.55),rgba(10,22,54,.82) 68%);box-shadow:0 0 24px rgba(90,160,255,.7),inset 0 1px 0 rgba(255,255,255,.45)}' +
      '#unityrace .ur-nitro.mini{border-color:#ffd27a;color:#ffe6b0;animation:urPulse .75s ease-in-out infinite}' +
      '@keyframes urPulse{0%,100%{box-shadow:0 0 16px rgba(255,200,90,.45),inset 0 1px 0 rgba(255,255,255,.4)}50%{box-shadow:0 0 30px rgba(255,205,95,.95),inset 0 1px 0 rgba(255,255,255,.6)}}' +
      '#unityrace .ur-badge{position:absolute;right:-4px;top:-4px;min-width:24px;height:22px;padding:0 5px;border-radius:11px;background:#0c1424;border:1px solid rgba(255,255,255,.4);color:#ffe6b0;font:800 11px/20px system-ui;text-align:center;box-shadow:0 2px 6px rgba(0,0,0,.5)}' +
      '#unityrace .ur-left{position:absolute;left:max(12px,env(safe-area-inset-left,0px));bottom:calc(18px + env(safe-area-inset-bottom,0px));display:flex;gap:10px;align-items:flex-end}' +
      '#unityrace .ur-right{position:absolute;right:max(12px,env(safe-area-inset-right,0px));bottom:calc(18px + env(safe-area-inset-bottom,0px));display:grid;grid-template-columns:68px 96px;grid-template-rows:68px 96px;gap:10px;align-items:end;justify-items:center}' +
      '#unityrace .ur-right .ur-gas{grid-column:2;grid-row:2}' +
      '#unityrace .ur-right .ur-brake{grid-column:1;grid-row:2;align-self:end}' +
      '#unityrace .ur-right .ur-drift{grid-column:1;grid-row:1}' +
      '#unityrace .ur-right .ur-nitro{grid-column:2;grid-row:1;justify-self:center;align-self:end}' +
      // 起步蓄力條
      '#unityrace .ur-start{position:absolute;left:50%;bottom:calc(206px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);width:min(250px,66vw);padding:8px 12px 9px;border-radius:14px;background:rgba(6,10,20,.55);border:1px solid rgba(255,255,255,.18);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);opacity:0;transition:opacity .15s;pointer-events:none}' +
      '#unityrace .ur-start.on{opacity:1}' +
      '#unityrace .ur-start .bar{position:relative;height:12px;border-radius:7px;background:rgba(255,255,255,.14);overflow:hidden;box-shadow:inset 0 1px 3px rgba(0,0,0,.5)}' +
      '#unityrace .ur-start .zone{position:absolute;top:0;bottom:0;left:62%;width:24%;background:linear-gradient(180deg,#5dffa0,#1e9c5c);opacity:.9}' +
      '#unityrace .ur-start .fill{position:absolute;top:0;bottom:0;left:0;width:0;background:linear-gradient(90deg,rgba(255,255,255,.65),rgba(255,255,255,.95));border-right:2px solid #fff}' +
      '#unityrace .ur-start .txt{margin-top:5px;text-align:center;font:700 11px/1.3 system-ui;color:#e8f1ff;white-space:nowrap}' +
      '#unityrace .ur-start.good .txt{color:#7dffb2}' +
      '#unityrace .ur-start.hot .txt{color:#ff8a8a}' +
      '#unityrace .ur-start.hot .bar{box-shadow:0 0 12px rgba(255,80,80,.7),inset 0 1px 3px rgba(0,0,0,.5)}' +
      // 綠飄／紅飄集氣條
      '#unityrace .ur-dg{position:absolute;left:max(14px,env(safe-area-inset-left,0px));bottom:calc(104px + env(safe-area-inset-bottom,0px));width:132px;padding:6px 9px 7px;border-radius:12px;background:rgba(6,10,20,.5);border:1px solid rgba(255,255,255,.16);opacity:0;transition:opacity .15s;pointer-events:none}' +
      '#unityrace .ur-dg.on{opacity:1}' +
      '#unityrace .ur-dg .lbl{display:block;font:800 11px/1.2 system-ui;color:#8dffbe;letter-spacing:1px;margin-bottom:4px}' +
      '#unityrace .ur-dg.red .lbl{color:#ff8a8a}' +
      '#unityrace .ur-dg .bar{height:7px;border-radius:4px;background:rgba(255,255,255,.14);overflow:hidden}' +
      '#unityrace .ur-dg .fill{display:block;height:100%;width:0;border-radius:4px;background:linear-gradient(90deg,#3ddc84,#b6ffd6);transition:width .08s linear}' +
      '#unityrace .ur-dg.red .fill{background:linear-gradient(90deg,#ff5a5a,#ffc2a8)}';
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

    // 控制層（HTML/SVG 圖示按鈕 + 多指 Pointer Events）
    ctl = document.createElement('div');
    ctl.className = 'ur-ctl';
    ctl.innerHTML =
      '<div class="ur-start"><div class="bar"><i class="zone"></i><b class="fill"></b></div><div class="txt">按住油門蓄力，綠區鬆開＝完美起步</div></div>' +
      '<div class="ur-dg"><span class="lbl">綠飄</span><div class="bar"><i class="fill"></i></div></div>' +
      '<div class="ur-left">' +
      '<button type="button" class="ur-btn ur-steer" data-k="left" aria-label="左轉">' + ICON.left + '</button>' +
      '<button type="button" class="ur-btn ur-steer" data-k="right" aria-label="右轉">' + ICON.right + '</button>' +
      '</div>' +
      '<div class="ur-right">' +
      '<button type="button" class="ur-btn ur-drift" data-k="drift" aria-label="漂移">' + ICON.drift + '</button>' +
      '<button type="button" class="ur-btn ur-nitro" data-k="nitro" aria-label="氮氣">' + ICON.nitro + '<i class="ur-badge">×1</i></button>' +
      '<button type="button" class="ur-btn ur-brake" data-k="brake" aria-label="煞車">' + ICON.brake + '</button>' +
      '<button type="button" class="ur-btn ur-gas" data-k="gas" aria-label="油門">' + ICON.gas + '</button>' +
      '</div>';

    var btns = ctl.querySelectorAll('button[data-k]');
    for (var i = 0; i < btns.length; i++) bindBtn(btns[i], btns[i].getAttribute('data-k'));

    container.appendChild(canvas);
    container.appendChild(ctl);
    container.appendChild(ui);
    container.appendChild(btn);
    host.appendChild(container);
    return container;
  }

  // 每個按鈕獨立追蹤 pointerId：多指可同時按住不同按鈕（油門＋方向＋漂移…）
  function bindBtn(btn, k) {
    var pid = null;
    function down(e) {
      e.preventDefault();
      if (pid !== null) return;
      pid = e.pointerId;
      try { btn.setPointerCapture(pid); } catch (_) { }
      keys[k] = true;
      btn.classList.add('on');
      pushInput();
    }
    function up(e) {
      if (pid === null || (e && e.pointerId !== undefined && e.pointerId !== pid)) return;
      pid = null;
      keys[k] = false;
      btn.classList.remove('on');
      pushInput();
    }
    btn.addEventListener('pointerdown', down);
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
    btn.addEventListener('lostpointercapture', up);
    btn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    btn.addEventListener('dragstart', function (e) { e.preventDefault(); });
  }

  function clearKeys() {
    keys.left = keys.right = keys.gas = keys.brake = keys.drift = keys.nitro = false;
    if (ctl) {
      var on = ctl.querySelectorAll('.ur-btn.on');
      for (var i = 0; i < on.length; i++) on[i].classList.remove('on');
    }
  }

  function pushInput() {
    if (!inst) return;
    send({
      type: 'Input',
      steer: (keys.right ? 1 : 0) - (keys.left ? 1 : 0),
      throttle: !!keys.gas,
      brake: !!keys.brake,
      drift: !!keys.drift,
      nitro: !!keys.nitro
    });
  }

  function setControlsVisible(v) {
    if (!ctl) return;
    if (v) ctl.classList.add('on');
    else {
      if (ctl.classList.contains('on')) { clearKeys(); pushInput(); }
      ctl.classList.remove('on');
    }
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
    container = null; canvas = null; ui = null; ctl = null;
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

  // 啟動 Unity（同一個 bootPromise 只建立一個實例；取消載入時由 exit() 接手 Quit 與移除容器）
  function boot(cv) {
    if (inst) return Promise.resolve(inst);
    if (bootPromise) return bootPromise;
    var p = new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () { if (!settled) { settled = true; reject(new Error('Unity 載入逾時')); } }, CFG.bootTimeoutMs);
      function finish(fn, v) { if (settled) return; settled = true; clearTimeout(timer); fn(v); }
      resolveLayout().then(function (layout) {
        if (!layout) throw new Error('找不到 Unity 建置檔（unity/Build）');
        applyLayout(layout);
        return probeSize([CFG.config.dataUrl, CFG.config.frameworkUrl, CFG.config.codeUrl]);
      }).then(function (n) {
        dataTotal = n;
        if (container && canvas === cv) setProgress(0, 0, dataTotal, '下載 Unity WebGL 模組…');
        return loadScript(CFG.loaderUrl);
      }).then(function () {
        if (typeof window.createUnityInstance !== 'function') throw new Error('createUnityInstance 不存在');
        return window.createUnityInstance(cv, CFG.config, function (pr) {
          if (container && canvas === cv) setProgress(pr, pr * dataTotal, dataTotal, '下載 Unity WebGL 模組…');
        });
      }).then(function (u) {
        finish(resolve, u);
      }).catch(function (e) { finish(reject, e); });
    });
    bootPromise = p;
    p.then(function (u) {
      if (bootPromise === p) bootPromise = null;
      inst = u;
    }, function () { if (bootPromise === p) bootPromise = null; });
    return p;
  }

  // ── JS → Unity ──
  function send(obj) {
    if (!inst) return false;
    try { inst.SendMessage('RaceRoot', 'OnJsMessage', JSON.stringify(obj)); return true; }
    catch (e) { if (window.console) console.warn('[UnityRace] send failed', e); return false; }
  }

  // ── Unity → JS ──
  function onUnityMessage(json) {
    if (!container) return; // 已退出：忽略殘留訊息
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
        if (m.state === 'idle') { hideLoading(); setControlsVisible(false); }
        else if (m.state === 'countdown' || m.state === 'racing') setControlsVisible(true);
        else setControlsVisible(false);
        renderTelemetry();
        break;
      case 'Telemetry':
        telemetry = m;
        renderTelemetry();
        if (opts && typeof opts.onTelemetry === 'function') { try { opts.onTelemetry(m); } catch (e) { } }
        break;
      case 'RaceFinished':
        state = 'finished';
        setControlsVisible(false);
        if (opts && typeof opts.onFinished === 'function') { try { opts.onFinished(m.results || []); } catch (e) { } }
        break;
      case 'ExitDone':
        cleanupAfterExit();
        break;
    }
  }

  // 用遙測資料更新 HTML 儀表（起步蓄力、綠飄／紅飄、小噴提示、氮氣數量）
  function renderTelemetry() {
    if (!ctl) return;
    var t = telemetry || {};
    var n2o = ctl.querySelector('.ur-nitro'), badge = n2o ? n2o.querySelector('.ur-badge') : null;
    if (n2o && badge) {
      var hasMini = (t.mini || 0) > 0;
      n2o.classList.toggle('mini', hasMini);
      badge.textContent = hasMini ? '小噴' : '×' + Math.floor(t.nitro || 0);
    }
    var dr = ctl.querySelector('.ur-drift');
    if (dr) { dr.classList.toggle('t1', t.driftTier === 1); dr.classList.toggle('t2', t.driftTier === 2); }
    var dg = ctl.querySelector('.ur-dg');
    if (dg) {
      var showDrift = (t.driftTier || 0) > 0 || ((t.gas || 0) > 0.5 && state === 'racing');
      dg.classList.toggle('on', !!showDrift);
      dg.classList.toggle('red', t.driftTier === 2);
      var df = dg.querySelector('.fill'); if (df) df.style.width = Math.max(0, Math.min(100, t.gas || 0)) + '%';
      var dl = dg.querySelector('.lbl'); if (dl) dl.textContent = t.driftTier === 2 ? '紅飄' : '綠飄';
    }
    var sg = ctl.querySelector('.ur-start');
    if (sg) {
      var showStart = state === 'countdown' || (state === 'racing' && (t.startPhase || 0) < 2);
      sg.classList.toggle('on', !!showStart);
      if (showStart) {
        var c = Math.max(0, Math.min(1, t.startCharge || 0));
        var sf = sg.querySelector('.fill'); if (sf) sf.style.width = (c * 100).toFixed(1) + '%';
        var good = c >= 0.62 && c <= 0.86;
        var hot = (t.startOverheat || 0) > 0 || c > 0.98;
        var msg = '按住油門蓄力，綠區鬆開＝完美起步';
        if (hot) msg = '胎溫過熱！起步變慢';
        else if (state === 'racing' && good) msg = '就是現在！鬆開油門';
        else if (good) msg = '綠區！準備鬆開油門';
        var st = sg.querySelector('.txt'); if (st) st.textContent = msg;
        sg.classList.toggle('good', good && !hot);
        sg.classList.toggle('hot', hot);
      }
    }
  }

  function cleanupAfterExit() {
    var cb = opts && opts.onExit;
    var had = !!(inst || container || state !== 'idle');
    var u = inst;
    var oldC = container;
    inst = null; bootPromise = null; ready = false; pendingStart = null; dataTotal = 0; telemetry = null;
    clearKeys();
    state = 'idle';
    container = null; canvas = null; ui = null; ctl = null;
    var removeOld = function () { if (oldC && oldC.parentNode) oldC.parentNode.removeChild(oldC); };
    if (u && typeof u.Quit === 'function') {
      // 等 Unity 真正結束後再移除容器（避免 Emscripten 清理事件監聽時對已移除的 canvas 報警告）
      try {
        var q = u.Quit();
        if (q && typeof q.then === 'function') { q.then(removeOld, removeOld); setTimeout(removeOld, 800); }
        else removeOld();
      } catch (e) { removeOld(); }
    } else removeOld();
    if (had && typeof cb === 'function') { try { cb(); } catch (e) { console.error(e); } }
  }

  function exit() {
    if (state === 'loading' || !inst) {
      session++;
      if (state === 'loading' && bootPromise && container && canvas) {
        // 載入中退出：先把容器隱藏保留 canvas（避免 Unity 初始化時對已移除的 canvas 報錯），
        // 等載入完成後立刻 Quit 並移除；同時立刻回到原本的賽車選單，且不觸發舊版 JS 賽車 fallback。
        var c = container;
        parked = { container: c, canvas: canvas, ui: ui, ctl: ctl };
        c.id = 'unityrace-old'; c.style.display = 'none';
        container = null; canvas = null; ui = null; ctl = null;
        clearKeys();
        var cb = opts && opts.onExit;
        pendingStart = null; telemetry = null; state = 'idle';
        if (typeof cb === 'function') { try { cb(); } catch (e) { console.error(e); } }
        bootPromise.then(function (u) {
          if (!parked || parked.container !== c) return; // 已被重新採用
          try { if (typeof u.Quit === 'function') { var q = u.Quit(); if (q && q.catch) q.catch(function () { }); } } catch (e) { }
          if (c.parentNode) c.parentNode.removeChild(c);
          parked = null; inst = null; dataTotal = 0;
        }, function () {
          if (!parked || parked.container !== c) return;
          if (c.parentNode) c.parentNode.removeChild(c);
          parked = null; dataTotal = 0;
        });
        return;
      }
      cleanupAfterExit();
      return;
    }
    send({ type: 'ExitRace' });
    // 若 Unity 無回應（例如尚未 Ready），1.2 秒後強制清理
    var my = session;
    setTimeout(function () { if (my === session && (inst || container)) { session++; cleanupAfterExit(); } }, 1200);
  }

  function start(list, fallback, options) {
    opts = options || {};
    fallbackFn = fallback;
    var my = ++session;
    pendingStart = {
      type: 'StartRace',
      config: {
        laps: 3, track: 'street',
        cars: (list || []).map(function (c) {
          return { id: String(c.id), name: c.n || '車手', pet: (c.p && c.p[0]) || 'fox', color: '', isBot: !!c.bot };
        })
      }
    };
    clearKeys();
    if (parked) {
      // 重新採用剛才取消、但 Unity 仍在載入中的容器（同一個 canvas，不重建實例）
      container = parked.container; canvas = parked.canvas; ui = parked.ui; ctl = parked.ctl;
      parked = null;
      container.id = 'unityrace'; container.style.display = '';
    } else {
      ensureContainer();
    }
    setControlsVisible(false);
    showLoading();
    setProgress(0, 0, dataTotal || 0, '準備下載 Unity WebGL 模組…');
    state = 'loading';
    boot(canvas).then(function () {
      // Unity 已載入；等待 Ready 訊息（onUnityMessage 內送出 pendingStart）
    }).catch(function (e) {
      if (my !== session) return; // 使用者已按退出取消：不要退回舊版賽車
      if (window.console) console.warn('[UnityRace] Unity 無法載入，改用內建賽車：', e && e.message || e);
      var fb = fallbackFn;
      inst = null; bootPromise = null; ready = false; pendingStart = null; state = 'fallback';
      clearKeys();
      destroyContainer();
      if (typeof fb === 'function') fb();
    });
  }

  window.UnityRace = {
    version: '1.1',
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
