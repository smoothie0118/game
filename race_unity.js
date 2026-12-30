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
    bootTimeoutMs: 600000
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
  var lastStart = null;
  var lastTune = null;
  var resultBox = null;
  var opts = null;          // { onExit, player }
  var CAM_LABELS = { chase: '追尾', hood: '引擎蓋', cockpit: '駕駛艙' };
  var gfxSettings = { quality: 'high', weather: 'clear', volume: 1, shadows: true, camera: 'chase' };
  function pushSettings() {
    if (!inst) return false;
    return send({ type: 'UpdateSettings', settings: { quality: gfxSettings.quality, weather: gfxSettings.weather, volume: gfxSettings.volume, shadows: gfxSettings.shadows !== false, camera: gfxSettings.camera || 'chase' } });
  }
  var pendingStart = null;  // StartRace payload（等 Unity Ready 後送出）
  var fallbackFn = null;
  var dataTotal = 0;
  var telemetry = null;     // 最近一次 Telemetry（供外部/HUD 使用）
  var state = 'idle';
  var session = 0;          // 每次 start() 遞增；exit() 也遞增以取消進行中的載入（避免退出後才 fallback 進舊賽車）
  var parked = null;        // 載入中被取消的容器（先隱藏保留 canvas，等 Unity 初始化完成再 Quit 並移除，避免對已移除 canvas 操作造成錯誤）
  var keys = { left: false, right: false, gas: false, brake: false, drift: false, nitro: false };

  // ── 按鍵回饋音（WebAudio 即時合成，pointerdown 為使用者手勢可直接播音）──
  var actx = null;
  function tick(kind) {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!actx) actx = new AC();
      if (actx.state === 'suspended') actx.resume();
      var t = actx.currentTime;
      var f = kind === 'nitro' ? 560 : kind === 'drift' ? 330 : kind === 'gas' ? 250 : kind === 'brake' ? 170 : 430;
      var o = actx.createOscillator(), g = actx.createGain();
      o.type = 'triangle';
      o.frequency.setValueAtTime(f, t);
      o.frequency.exponentialRampToValueAtTime(f * 1.45, t + 0.045);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.075, t + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.065);
      o.connect(g); g.connect(actx.destination);
      o.start(t); o.stop(t + 0.08);
    } catch (e) { }
  }

  // ── 圖示（精細 SVG，不用文字按鈕）──
  var ICON = {
    left: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13.2 5.4 6.6 12l6.6 6.6"/><path d="M19.4 5.4 12.8 12l6.6 6.6" opacity=".55"/></svg>',
    right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M10.8 5.4 17.4 12l-6.6 6.6"/><path d="M4.6 5.4 11.2 12l-6.6 6.6" opacity=".55"/></svg>',
    // 直立油門踏板（帶防滑點，與參考圖一致）
    gas: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="6.5" y="2.8" width="11" height="18.4" rx="3.4" fill="currentColor" fill-opacity=".16"/><path d="M9 6.8h6M9 10.2h6M9 13.6h6M9 17h6" stroke-width="1.5"/><path d="M8.4 21.4h7.2" opacity=".6"/></svg>',
    // 煞車碟
    brake: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="7.4"/><circle cx="12" cy="12" r="2.8"/><circle cx="12" cy="7.7" r=".9" fill="currentColor" stroke="none"/><circle cx="12" cy="16.3" r=".9" fill="currentColor" stroke="none"/><circle cx="7.7" cy="12" r=".9" fill="currentColor" stroke="none"/><circle cx="16.3" cy="12" r=".9" fill="currentColor" stroke="none"/><path d="M18.5 6.1a9.3 9.3 0 0 1 2 6.2" stroke-width="2.3" stroke-linecap="round"/></svg>',
    // 手煞車／漂移（拉桿＋胎痕）
    drift: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 17.5c3.8-.6 4.4-5.6 7.6-6.8 2.2-.8 3.6.4 6.2-2.2"/><path d="M8 20c3.4-.8 4-5.2 6.8-6.4 2-.8 3.2.2 5.2-1.6" opacity=".55"/><path d="M4.5 4.5h9.5a2 2 0 0 1 2 2v2.2" stroke-width="2.2"/><circle cx="16" cy="9.6" r="1.3" fill="currentColor" stroke="none"/></svg>',
    nitro: '<svg viewBox="0 0 24 24"><path d="M12.5 2.4c3.8 3.8 6.5 6.7 6.5 10.9a6.9 6.9 0 0 1-13.8 0c0-2.1.9-3.8 2.3-5.3.4 1.5 1.1 2.4 2.2 2.9-.3-3.1.3-5.9 2.8-8.5z" fill="currentColor"/><path d="M12.2 11.1c1.8 1.9 2.8 3.2 2.8 5a2.9 2.9 0 0 1-5.8 0c0-1 .4-1.8 1-2.5.3.7.8 1.1 1.5 1.3-.2-1.4 0-2.5.5-3.8z" fill="#0a1730" opacity=".55"/></svg>'
  };;

  // ── 樣式（自帶，不改動原網頁 CSS）──
  function injectStyle() {
    if (document.getElementById('unityrace-css')) return;
    var st = document.createElement('style');
    st.id = 'unityrace-css';
    st.textContent =
      '#unityrace{position:fixed;inset:0;z-index:9999;background:#0b0f18;display:flex;align-items:center;justify-content:center;font-family:system-ui,"PingFang TC","Microsoft JhengHei",sans-serif;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}' +
      '#unityrace canvas{width:100%;height:100%;display:block;background:#000;touch-action:none}' +
      '#unityrace .ur-load{position:absolute;inset:0;z-index:43;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:radial-gradient(circle at 50% 35%,#16223c,#070a12 70%);color:#fff;padding:24px;text-align:center;transition:opacity .25s}' +
      '#unityrace .ur-load.hide{opacity:0;pointer-events:none}' +
      '#unityrace .ur-title{font:900 19px/1.3 system-ui;color:#ffe6b0;letter-spacing:1px}' +
      '#unityrace .ur-sub{font:600 12px/1.5 system-ui;opacity:.75}' +
      '#unityrace .ur-bar{width:min(340px,78vw);height:10px;border-radius:6px;background:rgba(255,255,255,.15);overflow:hidden;box-shadow:inset 0 1px 3px rgba(0,0,0,.45)}' +
      '#unityrace .ur-bar i{display:block;height:100%;width:0;border-radius:6px;background:linear-gradient(90deg,#ffd27a,#4fe3c1);transition:width .15s linear}' +
      '#unityrace .ur-info{font:800 13px/1.2 ui-monospace,Menlo,monospace;color:#ffd27a}' +
      '#unityrace .ur-file{font:600 11px/1.2 system-ui;opacity:.65}' +
      '#unityrace .ur-exit{position:absolute;right:12px;top:calc(12px + env(safe-area-inset-top,0px));z-index:45;padding:6px 11px;border-radius:16px;border:1px solid rgba(255,255,255,.3);background:rgba(10,14,24,.5);color:#fff;font:800 12px system-ui;cursor:pointer;touch-action:manipulation}' +
      // 主控層（1:1 參考截圖 HUD）
      '#unityrace .ur-ctl{position:absolute;inset:0;z-index:42;pointer-events:none;opacity:0;transition:opacity .18s;font-family:system-ui,-apple-system,"PingFang TC","Microsoft JhengHei",sans-serif;color:#fff}' +
      '#unityrace .ur-ctl.on{opacity:1}' +
      '#unityrace .ur-ctl button{pointer-events:auto;touch-action:none;-webkit-tap-highlight-color:transparent;outline:none;font:inherit;padding:0;margin:0;color:#fff;display:flex;align-items:center;justify-content:center}' +
      '#unityrace .ur-ctl button svg{width:56%;height:56%;display:block;filter:drop-shadow(0 2px 4px rgba(0,0,0,.5));pointer-events:none}' +
      '#unityrace .ur-ctl .tl{position:absolute;left:10px;top:calc(8px + env(safe-area-inset-top,0px));display:flex;flex-direction:column;text-shadow:0 1px 3px rgba(0,0,0,.7)}' +
      '#unityrace .ur-ctl .tl .r1{display:flex;align-items:center;gap:5px}' +
      '#unityrace .ur-ctl .pct{font:900 13px/1 system-ui;background:#ffd84a;color:#17181c;padding:2px 5px;border-radius:4px;text-shadow:none;letter-spacing:.3px}' +
      '#unityrace .ur-ctl .tot{font:800 12px/1 ui-monospace,Menlo,monospace;letter-spacing:.2px}' +
      '#unityrace .ur-ctl .lapnow{font:900 24px/1.05 ui-monospace,Menlo,monospace;margin-top:2px}' +
      '#unityrace .ur-ctl .name{font:900 16px/1.15 system-ui;margin-top:1px}' +
      '#unityrace .ur-ctl .city{font:600 10.5px/1.2 system-ui;opacity:.86}' +
      '#unityrace .ur-ctl .tc{position:absolute;left:50%;top:calc(76px + env(safe-area-inset-top,0px));transform:translateX(-50%);display:flex;align-items:stretch;background:linear-gradient(180deg,rgba(20,24,32,.62),rgba(8,10,16,.72));border:1px solid rgba(255,255,255,.16);border-radius:9px;overflow:hidden;box-shadow:0 4px 14px rgba(0,0,0,.35)}' +
      '#unityrace .ur-ctl .tc .c{padding:3px 6px;text-align:center;min-width:31px}' +
      '#unityrace .ur-ctl .tc .c b{display:block;font:900 16px/1.1 ui-monospace,Menlo,monospace;letter-spacing:.2px}' +
      '#unityrace .ur-ctl .tc .c i{display:block;font:600 8px/1.3 system-ui;opacity:.72;font-style:normal;letter-spacing:.4px}' +
      '#unityrace .ur-ctl .tc .c.hi{background:linear-gradient(180deg,rgba(255,216,74,.22),rgba(255,216,74,.06))}' +
      '#unityrace .ur-ctl .tc .c.hi b{color:#ffd84a}' +
      '#unityrace .ur-ctl .dbar{position:absolute;left:50%;top:calc(112px + env(safe-area-inset-top,0px));transform:translateX(-50%);width:176px;height:9px;border-radius:5px;background:rgba(10,12,18,.62);border:1px solid rgba(255,255,255,.2);overflow:hidden}' +
      '#unityrace .ur-ctl .dbar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#3ddc84,#b6ffd6);transition:width .08s linear}' +
      '#unityrace .ur-ctl .dbar.red i{background:linear-gradient(90deg,#ff4d4d,#ffb0a0)}' +
      '#unityrace .ur-ctl .dbar span{position:absolute;right:5px;top:-1px;font:800 8px/10px system-ui;color:#fff;text-shadow:0 1px 2px #000}' +
      '#unityrace .ur-ctl .tr{position:absolute;right:10px;top:calc(54px + env(safe-area-inset-top,0px));width:100px;text-align:right;text-shadow:0 1px 3px rgba(0,0,0,.7)}' +
      '#unityrace .ur-ctl .tr .rk{display:flex;align-items:baseline;justify-content:flex-end;gap:3px}' +
      '#unityrace .ur-ctl .tr .rk b{font:900 24px/1 system-ui}' +
      '#unityrace .ur-ctl .tr .rk span{font:800 13px/1 system-ui;opacity:.9}' +
      '#unityrace .ur-ctl .tr .rk i{font:700 10px/1 system-ui;opacity:.78;font-style:normal;margin-right:2px}' +
      '#unityrace .ur-ctl .bd{margin-top:3px;display:flex;flex-direction:column;gap:1.5px;align-items:flex-end}' +
      '#unityrace .ur-ctl .bd .row{display:flex;gap:5px;align-items:center;font:700 10px/1.4 ui-monospace,Menlo,monospace;padding:1px 6px;border-radius:5px;background:rgba(8,12,20,.46);backdrop-filter:blur(4px)}' +
      '#unityrace .ur-ctl .bd .row.me{background:rgba(255,216,74,.32)}' +
      '#unityrace .ur-ctl .bd .row .n{max-width:72px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:system-ui}' +
      '#unityrace .ur-ctl .bd .row .g{opacity:.92;min-width:26px;text-align:right}' +
      '#unityrace .ur-ctl .vmap{position:absolute;left:10px;top:calc(110px + env(safe-area-inset-top,0px));width:104px;height:104px;border-radius:50%;border:2px solid rgba(255,255,255,.55);background:radial-gradient(circle at 50% 40%,rgba(28,34,48,.55),rgba(8,10,16,.72));box-shadow:0 6px 16px rgba(0,0,0,.42),inset 0 1px 0 rgba(255,255,255,.14);filter:drop-shadow(0 2px 5px rgba(0,0,0,.4))}' +
      '#unityrace .ur-ctl .vmap{overflow:hidden!important;border-radius:50%!important;background:radial-gradient(circle at 50% 40%,rgba(28,34,48,.6),rgba(8,10,16,.78))!important}' +
      '#unityrace .ur-ctl .vmap canvas{width:100%;height:100%;display:block;border-radius:50%!important;background:transparent!important}' +
      '#unityrace .ur-ctl .dtime{position:absolute;right:12px;top:calc(196px + env(safe-area-inset-top,0px));font:900 15px/1.2 system-ui;color:#7dffb2;text-shadow:0 0 8px rgba(50,255,130,.85),0 1px 3px #000;opacity:0;transition:opacity .15s;white-space:nowrap}' +
      '#unityrace .ur-ctl .dtime.on{opacity:1}' +
      '#unityrace .ur-ctl .dtime.red{color:#ff8a8a;text-shadow:0 0 8px rgba(255,80,80,.85),0 1px 3px #000}' +
      '#unityrace .ur-ctl .dang{position:absolute;left:50%;bottom:calc(16px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);width:min(44vw,330px);z-index:43;pointer-events:none;text-align:center;font-family:system-ui;opacity:.5;transition:opacity .2s}' +
      '#unityrace .ur-ctl .dang.on{opacity:1}' +
      '#unityrace .ur-ctl .dang-track{position:relative;height:12px;border-radius:7px;background:linear-gradient(90deg,rgba(255,60,60,.3),rgba(255,210,120,.14) 30%,rgba(60,220,130,.2) 50%,rgba(255,210,120,.14) 70%,rgba(255,60,60,.3));border:1px solid rgba(255,255,255,.28);box-shadow:0 3px 12px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.15)}' +
      '#unityrace .ur-ctl .dang .z{position:absolute;top:0;height:100%;border-radius:5px}' +
      '#unityrace .ur-ctl .dang .z.gl{left:33.33%;width:12.22%;background:linear-gradient(180deg,#5cff9a,#1fbf62);box-shadow:0 0 8px rgba(60,255,140,.55)}' +
      '#unityrace .ur-ctl .dang .z.gr{left:54.44%;width:12.22%;background:linear-gradient(180deg,#5cff9a,#1fbf62);box-shadow:0 0 8px rgba(60,255,140,.55)}' +
      '#unityrace .ur-ctl .dang .z.rl{left:0;width:31.11%;background:linear-gradient(180deg,#ff6b5e,#c91f1f);box-shadow:0 0 8px rgba(255,70,60,.55)}' +
      '#unityrace .ur-ctl .dang .z.rr{left:68.89%;width:31.11%;background:linear-gradient(180deg,#ff6b5e,#c91f1f);box-shadow:0 0 8px rgba(255,70,60,.55)}' +
      '#unityrace .ur-ctl .dang .mk{position:absolute;top:-6px;left:50%;width:4px;height:24px;margin-left:-2px;border-radius:2px;background:#fff;box-shadow:0 0 8px #fff,0 0 14px rgba(255,255,255,.8);transition:left .07s linear,background .12s}' +
      '#unityrace .ur-ctl .dang.green .mk{background:#8dffb8;box-shadow:0 0 10px #3dff8a,0 0 18px rgba(60,255,140,.6)}' +
      '#unityrace .ur-ctl .dang.red .mk{background:#ff7a6e;box-shadow:0 0 12px #ff3b30,0 0 20px rgba(255,60,50,.7)}' +
      '#unityrace .ur-ctl .dang.pen .mk{background:#ffd27a;box-shadow:0 0 14px #ff5a3c,0 0 22px rgba(255,90,60,.8)}' +
      '#unityrace .ur-ctl .dang.red .dang-track{animation:dangPulse .42s infinite alternate}' +
      '@keyframes dangPulse{from{box-shadow:0 0 8px rgba(255,60,50,.45)}to{box-shadow:0 0 20px rgba(255,60,50,.95)}}' +
      '#unityrace .ur-ctl .dang-info{margin-top:4px;display:flex;justify-content:center;gap:8px;align-items:baseline;font:800 11px/1.2 system-ui;text-shadow:0 1px 3px #000}' +
      '#unityrace .ur-ctl .dang-info .ds{color:#cfe0ff;letter-spacing:.5px}' +
      '#unityrace .ur-ctl .dang.green .ds{color:#7dffb2}' +
      '#unityrace .ur-ctl .dang.red .ds{color:#ff8a8a}' +
      '#unityrace .ur-ctl .dang.pen .ds{color:#ffd27a}' +
      '#unityrace .ur-ctl .dang-info .dg{font:800 12px ui-monospace,Menlo,monospace;color:#fff}' +
      '#unityrace .ur-ctl .dang-info .dr{color:#ff9a90;font:800 11px ui-monospace,Menlo,monospace}' +
      '#unityrace .ur-ctl .dang-pen{position:absolute;left:50%;bottom:100%;transform:translateX(-50%);margin-bottom:6px;display:none;align-items:center;gap:6px;padding:3px 10px;border-radius:8px;background:rgba(40,6,6,.92);border:1px solid #ff5a4a;color:#ffd6d0;font:800 12px/1.2 system-ui;white-space:nowrap;box-shadow:0 0 16px rgba(255,60,40,.6)}' +
      '#unityrace .ur-ctl .dang.pen .dang-pen{display:flex}' +
      '#unityrace .ur-ctl .dang-pen i{position:absolute;left:0;bottom:0;height:2px;background:#ff5a4a;width:100%;border-radius:0 0 8px 8px}' +
      '#unityrace .ur-ctl .dang-pen span{font:800 11px ui-monospace,Menlo,monospace;color:#fff}' +
      '@media (max-height:430px){#unityrace .ur-ctl .dang{bottom:calc(8px + env(safe-area-inset-bottom,0px));width:min(40vw,250px)}}' +
      '#unityrace .ur-ctl .banner{position:absolute;left:50%;top:calc(126px + env(safe-area-inset-top,0px));transform:translateX(-50%);padding:4px 14px;border-radius:6px;background:rgba(6,10,18,.88);border:1px solid rgba(255,255,255,.18);font:800 13px/1.3 system-ui;color:#fff;white-space:nowrap;opacity:0;transition:opacity .15s;box-shadow:0 3px 10px rgba(0,0,0,.4)}' +
      '#unityrace .ur-ctl .banner.on{opacity:1}' +
      '#unityrace .ur-ctl .start{position:absolute;left:50%;bottom:calc(266px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);width:min(250px,66vw);padding:7px 11px 8px;border-radius:12px;background:rgba(6,10,20,.55);border:1px solid rgba(255,255,255,.18);backdrop-filter:blur(6px);opacity:0;transition:opacity .15s}' +
      '#unityrace .ur-ctl .start.on{opacity:1}' +
      '#unityrace .ur-ctl .start .bar{position:relative;height:12px;border-radius:7px;background:rgba(255,255,255,.14);overflow:hidden}' +
      '#unityrace .ur-ctl .start .zone{position:absolute;top:0;bottom:0;left:62%;width:24%;background:linear-gradient(180deg,#5dffa0,#1e9c5c);opacity:.9}' +
      '#unityrace .ur-ctl .start .fill{position:absolute;top:0;bottom:0;left:0;width:0;background:linear-gradient(90deg,rgba(255,255,255,.65),rgba(255,255,255,.95));border-right:2px solid #fff}' +
      '#unityrace .ur-ctl .start .txt{margin-top:5px;text-align:center;font:700 11px/1.3 system-ui;color:#e8f1ff;white-space:nowrap}' +
      '#unityrace .ur-ctl .start.good .txt{color:#7dffb2}' +
      '#unityrace .ur-ctl .start.hot .txt{color:#ff8a8a}' +
      // 左下：玻璃斜角雙方向鍵（參考圖3）
      '#unityrace .ur-ctl .lc{position:absolute;left:14px;bottom:calc(20px + env(safe-area-inset-bottom,0px));display:flex;gap:8px;align-items:flex-end}' +
      '#unityrace .ur-ctl .steer{position:relative;width:78px;height:90px;border-radius:20px;border:1.5px solid rgba(255,255,255,.55);background:linear-gradient(145deg,rgba(255,255,255,.36),rgba(255,255,255,.08) 46%,rgba(10,18,32,.6));backdrop-filter:blur(8px) saturate(1.2);-webkit-backdrop-filter:blur(8px) saturate(1.2);box-shadow:0 10px 26px rgba(0,0,0,.42),inset 0 1.5px 0 rgba(255,255,255,.65),inset 0 -3px 10px rgba(0,0,0,.28);overflow:hidden;transition:transform .07s,border-color .1s,box-shadow .1s}' +
      '#unityrace .ur-ctl .steer::before{content:"";position:absolute;inset:3px 4px 52% 4px;border-radius:16px;background:linear-gradient(180deg,rgba(255,255,255,.25),rgba(255,255,255,0));pointer-events:none}' +
      '#unityrace .ur-ctl .steer.l{clip-path:polygon(20% 0,100% 0,80% 100%,0 100%)}' +
      '#unityrace .ur-ctl .steer.r{clip-path:polygon(0 0,80% 0,100% 100%,20% 100%)}' +
      '#unityrace .ur-ctl .steer svg{width:60%;height:60%;position:relative;z-index:1}' +
      '#unityrace .ur-ctl .steer.on{transform:scale(.94);border-color:#9ff0ff;box-shadow:0 0 26px rgba(90,210,255,.7),inset 0 1.5px 0 rgba(255,255,255,.8),inset 0 -3px 10px rgba(0,80,140,.35)}' +
      // 右下：直立油門踏板＋煞車＋手煞車＋氮氣（參考圖3）
      '#unityrace .ur-ctl .rc{position:absolute;right:14px;bottom:calc(16px + env(safe-area-inset-bottom,0px));width:202px;height:264px}' +
      '#unityrace .ur-ctl .rc button{position:absolute;border:1.5px solid rgba(255,255,255,.5);background:linear-gradient(145deg,rgba(255,255,255,.34),rgba(255,255,255,.08) 46%,rgba(10,18,32,.6));backdrop-filter:blur(8px) saturate(1.2);-webkit-backdrop-filter:blur(8px) saturate(1.2);box-shadow:0 10px 26px rgba(0,0,0,.42),inset 0 1.5px 0 rgba(255,255,255,.65),inset 0 -3px 10px rgba(0,0,0,.28);overflow:hidden;transition:transform .07s,border-color .1s,background .1s,box-shadow .1s}' +
      '#unityrace .ur-ctl .rc button::before{content:"";position:absolute;inset:3px 4px 52% 4px;border-radius:14px;background:linear-gradient(180deg,rgba(255,255,255,.26),rgba(255,255,255,0));pointer-events:none}' +
      '#unityrace .ur-ctl .rc button svg{width:60%;height:60%;position:relative;z-index:1}' +
      '#unityrace .ur-ctl .rc button.on{transform:scale(.94);border-color:#fff;box-shadow:0 0 26px rgba(255,255,255,.45),inset 0 1.5px 0 rgba(255,255,255,.85)}' +
      '#unityrace .ur-ctl .gas{right:0;bottom:0;width:72px;height:150px;border-radius:24px!important;border-color:rgba(255,216,120,.75)!important;color:#ffe4a8}' +
      '#unityrace .ur-ctl .gas::after{content:"";position:absolute;inset:12px 10px 12px 10px;border-radius:14px;background:repeating-linear-gradient(180deg,rgba(255,255,255,.22) 0 2px,transparent 2px 13px);opacity:.45;pointer-events:none}' +
      '#unityrace .ur-ctl .gas svg{width:66%;height:66%}' +
      '#unityrace .ur-ctl .gas.on{border-color:#ffd27a!important;background:radial-gradient(120% 120% at 30% 18%,rgba(255,232,165,.7),rgba(120,66,10,.85) 70%)!important;box-shadow:0 0 32px rgba(255,190,80,.75),inset 0 1.5px 0 rgba(255,255,255,.7)!important}' +
      '#unityrace .ur-ctl .brk{right:80px;bottom:0;width:74px;height:82px;border-radius:18px!important;color:#ffb0b0;border-color:rgba(255,140,140,.55)!important}' +
      '#unityrace .ur-ctl .brk.on{border-color:#ff8888!important;background:radial-gradient(120% 120% at 30% 18%,rgba(255,160,160,.6),rgba(70,12,18,.8) 70%)!important;box-shadow:0 0 26px rgba(255,90,90,.7),inset 0 1.5px 0 rgba(255,255,255,.6)!important}' +
      '#unityrace .ur-ctl .drf{right:80px;bottom:90px;width:74px;height:82px;border-radius:18px!important;color:#ffe0a0;border-color:rgba(255,210,120,.55)!important}' +
      '#unityrace .ur-ctl .drf.t1{border-color:#5dff9e!important;color:#c8ffe0;box-shadow:0 0 28px rgba(80,255,150,.7),inset 0 1.5px 0 rgba(255,255,255,.6)!important}' +
      '#unityrace .ur-ctl .drf.t2{border-color:#ff5a5a!important;color:#ffc4c4;box-shadow:0 0 30px rgba(255,70,70,.8),inset 0 1.5px 0 rgba(255,255,255,.6)!important}' +
      '#unityrace .ur-ctl .ntr{right:0;bottom:158px;width:72px;height:72px;border-radius:18px!important;color:#a9d4ff;border-color:rgba(120,180,255,.6)!important}' +
      '#unityrace .ur-ctl .ntr.on{border-color:#8fc4ff!important;background:radial-gradient(120% 120% at 30% 18%,rgba(130,190,255,.6),rgba(10,22,54,.82) 70%)!important;box-shadow:0 0 28px rgba(90,160,255,.75),inset 0 1.5px 0 rgba(255,255,255,.6)!important}' +
      '#unityrace .ur-ctl .ntr.mini{border-color:#ffd27a!important;color:#ffe6b0;animation:urPulse .75s ease-in-out infinite}' +
      '@keyframes urPulse{0%,100%{box-shadow:0 0 16px rgba(255,200,90,.5),inset 0 1.5px 0 rgba(255,255,255,.6)}50%{box-shadow:0 0 34px rgba(255,205,95,1),inset 0 1.5px 0 rgba(255,255,255,.8)}}' +
      '#unityrace .ur-ctl .badge{position:absolute;right:-4px;top:-4px;min-width:24px;height:21px;padding:0 5px;border-radius:11px;background:#0c1424;border:1px solid rgba(255,255,255,.55);color:#ffe6b0;font:800 11px/19px system-ui;text-align:center;box-shadow:0 3px 8px rgba(0,0,0,.55);z-index:2}' +
      '@media(orientation:landscape){' +
      '#unityrace .ur-ctl .tc{top:calc(6px + env(safe-area-inset-top,0px))}' +
      '#unityrace .ur-ctl .dbar{top:calc(42px + env(safe-area-inset-top,0px));width:150px}' +
      '#unityrace .ur-ctl .tr{top:calc(6px + env(safe-area-inset-top,0px));right:100px}' +
      '#unityrace .ur-ctl .banner{top:calc(56px + env(safe-area-inset-top,0px))}' +
      '#unityrace .ur-ctl .dtime{top:calc(150px + env(safe-area-inset-top,0px))}' +
      '#unityrace .ur-ctl .vmap{top:calc(70px + env(safe-area-inset-top,0px));width:92px;height:92px}' +
      '#unityrace .ur-ctl .start{top:calc(84px + env(safe-area-inset-top,0px));bottom:auto}' +
      '#unityrace .ur-ctl .lc,#unityrace .ur-ctl .rc{transform:scale(1.03);transform-origin:bottom left}' +
      '#unityrace .ur-ctl .rc{transform-origin:bottom right}' +
      '}' +
      '#unityrace .ur-rot{display:none;position:absolute;inset:0;z-index:60;background:rgba(6,10,20,.92);color:#fff;flex-direction:column;align-items:center;justify-content:center;gap:12px;text-align:center;font:800 18px/1.4 system-ui}' +
      '#unityrace .ur-rot svg{width:64px;height:64px;animation:urRot 1.8s ease-in-out infinite}' +
      '@keyframes urRot{0%,100%{transform:rotate(0)}50%{transform:rotate(90deg)}}' +
      '@media(orientation:portrait) and (max-width:600px){#unityrace .ur-rot{display:flex}}' +
      '#unityrace .ur-result{display:none;position:absolute;inset:0;z-index:50;align-items:center;justify-content:center;background:rgba(6,10,20,.72);backdrop-filter:blur(6px);padding:16px}' +
      '#unityrace .ur-result.on{display:flex!important;align-items:center!important;justify-content:center!important}' +
      '#unityrace .ur-result .card{width:min(320px,86vw);height:auto!important;min-height:0!important;max-height:min(240px,calc(100% - 20px))!important;overflow:auto!important;align-self:center!important;box-sizing:border-box;padding:12px 16px;border-radius:16px;border:1px solid rgba(255,255,255,.28);background:linear-gradient(160deg,rgba(24,32,48,.92),rgba(8,12,22,.96));box-shadow:0 16px 40px rgba(0,0,0,.5);text-align:center;color:#fff}' +
      '#unityrace .ur-result h2{margin:0 0 8px;font:900 17px/1.3 system-ui;color:#ffd27a;letter-spacing:1px}' +
      '#unityrace .ur-result .row{display:flex;align-items:center;gap:8px;padding:4px 8px;border-radius:8px;font:700 13px/1.3 system-ui;margin-bottom:3px;background:rgba(255,255,255,.06);text-align:left}' +
      '#unityrace .ur-result .row.me{background:rgba(255,216,74,.28);border:1px solid rgba(255,216,74,.45)}' +
      '#unityrace .ur-result .row b{width:22px;color:#ffd27a}' +
      '#unityrace .ur-result .row span{position:static!important;display:inline-block!important}' +
      '#unityrace .ur-result .row .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}' +
      '#unityrace .ur-result .row .tm{font-family:ui-monospace,Menlo,monospace;opacity:.9;flex-shrink:0;white-space:nowrap}' +
      '#unityrace .ur-result .btns{display:flex;gap:10px;margin-top:10px}' +
      '#unityrace .ur-result button{flex:1;padding:8px 8px;border-radius:10px;border:1px solid rgba(255,255,255,.35);background:linear-gradient(180deg,rgba(255,216,74,.35),rgba(255,216,74,.12));color:#fff;font:800 14px system-ui;cursor:pointer;touch-action:manipulation}' +
      '#unityrace .ur-result button:active{transform:scale(.96)}' +

      '@media(max-width:430px){#unityrace .ur-ctl .city,#unityrace .ur-ctl .bd{display:none!important}#unityrace .ur-ctl .tc .c{min-width:26px;padding:3px 4px}#unityrace .ur-ctl .tc .c b{font-size:14px}#unityrace .ur-ctl .lapnow{font-size:20px}}';
    document.head.appendChild(st);
    var est = document.createElement('style');
    est.id = 'unityrace-edit-css';
    est.textContent =
      '#unityrace.ur-edit .tl,#unityrace.ur-edit .tc,#unityrace.ur-edit .tr,#unityrace.ur-edit .vmap,#unityrace.ur-edit .dbar,#unityrace.ur-edit .banner,#unityrace.ur-edit .dtime,#unityrace.ur-edit .start,#unityrace.ur-edit .dang{opacity:.22!important}' +
      '#unityrace.ur-custom .lc,#unityrace.ur-custom .rc,#unityrace.ur-edit .lc,#unityrace.ur-edit .rc{transform:none!important}' +
      '#unityrace.ur-edit{background:repeating-linear-gradient(0deg,rgba(255,255,255,.04) 0 1px,transparent 1px 28px),repeating-linear-gradient(90deg,rgba(255,255,255,.04) 0 1px,transparent 1px 28px),#0a1020}' +
      '#unityrace.ur-edit .ur-btn,#unityrace.ur-edit .ur-exit{outline:2px dashed rgba(255,210,122,.85)!important;outline-offset:2px;opacity:.92!important;cursor:move;touch-action:none!important;z-index:44}' +
      '#unityrace.ur-edit .ur-btn .ur-rsz,#unityrace.ur-edit .ur-exit .ur-rsz{display:block;position:absolute;right:0;bottom:0;width:24px;height:24px;border-radius:6px 0 12px 0;background:linear-gradient(135deg,#ffd27a,#e09010);box-shadow:0 0 10px rgba(255,200,90,.7);cursor:nwse-resize;z-index:6}' +
      '#unityrace.ur-edit .ur-exit{border-radius:14px!important;padding:0 12px!important;display:flex;align-items:center;justify-content:center}' +
      '#unityrace.ur-edit .ur-gear,#unityrace.ur-edit .ur-cam{display:none!important}' +
      '#unityrace .ur-gear{position:absolute;right:82px;top:calc(10px + env(safe-area-inset-top,0px));z-index:45;width:34px;height:34px;border-radius:50%;border:1px solid rgba(255,255,255,.35);background:rgba(10,14,24,.55);color:#ffd27a;font:800 16px/1 system-ui;cursor:pointer;touch-action:manipulation}' +
      '#unityrace .ur-cam{position:absolute;right:122px;top:calc(10px + env(safe-area-inset-top,0px));z-index:45;height:34px;padding:0 11px;border-radius:17px;border:1px solid rgba(255,255,255,.35);background:rgba(10,14,24,.55);color:#bfe9ff;font:800 12px/1 system-ui;cursor:pointer;touch-action:manipulation;white-space:nowrap}' +
      '#unityrace .ur-cam:active{transform:scale(.95)}' +
      '#unityrace .ur-editbar{position:absolute;left:50%;bottom:calc(10px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:60;display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:12px;border:1px solid rgba(255,210,122,.5);background:rgba(8,12,22,.92);color:#dbe6ff;font:700 11px/1.3 system-ui;white-space:nowrap;box-shadow:0 8px 24px rgba(0,0,0,.5)}' +
      '#unityrace .ur-editbar button{padding:6px 12px;border-radius:8px;border:1px solid rgba(255,210,122,.55);background:rgba(255,210,122,.18);color:#ffe6b0;font:800 11px system-ui;cursor:pointer;touch-action:manipulation}' +
      '#unityrace .ur-editbar button:active{transform:scale(.95)}';
    document.head.appendChild(est);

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
    var gear = document.createElement('button');
    gear.className = 'ur-gear'; gear.type = 'button'; gear.textContent = '⚙';
    gear.title = '自訂按鍵位置與大小'; gear.setAttribute('aria-label', '自訂按鍵');
    gear.onclick = function () { editControls(true); };
    var camBtn = document.createElement('button');
    camBtn.className = 'ur-cam'; camBtn.type = 'button';
    camBtn.textContent = '🎥 ' + (CAM_LABELS[gfxSettings.camera] || '追尾');
    camBtn.title = '切換視角（追尾／引擎蓋／駕駛艙，也可按 C 鍵）';
    camBtn.onclick = function () {
      var order = ['chase', 'hood', 'cockpit'];
      var idx = order.indexOf(gfxSettings.camera || 'chase');
      gfxSettings.camera = order[(idx + 1) % order.length];
      camBtn.textContent = '🎥 ' + (CAM_LABELS[gfxSettings.camera] || '追尾');
      pushSettings();
    };

    // 控制層（HTML/SVG 圖示按鈕 + 多指 Pointer Events）
    ctl = document.createElement('div');
    ctl.className = 'ur-ctl';
    ctl.innerHTML =
      '<div class="tl"><div class="r1"><b class="pct">0%</b><span class="tot">00:00.00 / 0:48.000</span></div><div class="lapnow">0.000</div><div class="name">靈寵大道</div><div class="city">宗鑫市 · 城市街道賽</div></div>' +
      '<div class="tc"><div class="c"><b class="tc-pct">0%</b><i>完成</i></div><div class="c hi"><b class="tc-gear">1</b><i>檔位</i></div><div class="c hi"><b class="tc-spd">0</b><i>千米/時</i></div><div class="c"><b>TCS</b><i>ABS</i></div><div class="c"><b class="tc-lap">1/3</b><i>圈數</i></div></div>' +
      '<div class="dbar"><i></i><span>OFF</span></div>' +
      '<div class="tr"><div class="rk"><i>名次</i><b class="rk-n">1</b><span class="rk-t">/4</span></div><div class="bd"></div></div>' +
      '<div class="vmap"><canvas width="208" height="208"></canvas></div>' +
      '<div class="dtime"></div>' +
      '<div class="banner"></div>' +
      '<div class="start"><div class="bar"><i class="zone"></i><b class="fill"></b></div><div class="txt">按住油門蓄力，綠區鬆開＝完美起步</div></div>' +
      '<div class="dang"><div class="dang-pen"><i></i><b>紅飄懲罰</b><span></span></div><div class="dang-track"><i class="z rl"></i><i class="z gl"></i><i class="z gr"></i><i class="z rr"></i><b class="mk"></b></div><div class="dang-info"><b class="ds">NORMAL</b><span class="dg">0°</span><span class="dr"></span></div></div>' +
      '<div class="lc">' +
      '<button type="button" class="ur-btn steer l" data-k="left" aria-label="左轉">' + ICON.left + '</button>' +
      '<button type="button" class="ur-btn steer r" data-k="right" aria-label="右轉">' + ICON.right + '</button>' +
      '</div>' +
      '<div class="rc">' +
      '<button type="button" class="ur-btn drf" data-k="drift" aria-label="手煞車／漂移">' + ICON.drift + '</button>' +
      '<button type="button" class="ur-btn ntr" data-k="nitro" aria-label="氮氣">' + ICON.nitro + '<i class="badge">×1</i></button>' +
      '<button type="button" class="ur-btn brk" data-k="brake" aria-label="煞車">' + ICON.brake + '</button>' +
      '<button type="button" class="ur-btn gas" data-k="gas" aria-label="油門">' + ICON.gas + '</button>' +
      '</div>';
    var btns = ctl.querySelectorAll('button[data-k]');
    for (var i = 0; i < btns.length; i++) bindBtn(btns[i], btns[i].getAttribute('data-k'));

    var rot = document.createElement('div');
    rot.className = 'ur-rot';
    rot.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="#ffd27a" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="2.5" width="14" height="19" rx="2.5"/><path d="M2 9a10 10 0 0 1 8-6.5M22 15a10 10 0 0 1-8 6.5"/><path d="M2 9h3.2M2 9V5.8M22 15h-3.2M22 15v3.2"/></svg><div>請將手機橫向旋轉<br><span style="font-size:13px;opacity:.75">賽車畫面已鎖定橫向全螢幕</span></div>';
    var result = document.createElement('div');
    result.className = 'ur-result';
    result.innerHTML = '<div class="card"><h2>比賽結果</h2><div class="rows"></div><div class="btns"><button type="button" class="ur-restart">重新開始</button><button type="button" class="ur-res-exit">退出賽車</button></div></div>';
    result.querySelector('.ur-restart').onclick = function () { restart(); };
    result.querySelector('.ur-res-exit').onclick = function () { exit(); };
    container.appendChild(canvas);
    container.appendChild(ctl);
    container.appendChild(rot);
    resultBox = result;
    container.appendChild(result);
    container.appendChild(ui);
    container.appendChild(btn);
    container.appendChild(gear);
    container.appendChild(camBtn);
    host.appendChild(container);
    return container;
  }

  // 每個按鈕獨立追蹤 pointerId：多指可同時按住不同按鈕（油門＋方向＋漂移…）
  function bindBtn(btn, k) {
    var pid = null;
    function down(e) {
      e.preventDefault();
      if (editing) return;
      if (pid !== null) return;
      pid = e.pointerId;
      try { btn.setPointerCapture(pid); } catch (_) { }
      keys[k] = true;
      btn.classList.add('on');
      tick(k);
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
    container = null; canvas = null; ui = null; ctl = null; resultBox = null;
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

  // ── 橫向全螢幕（使用者點「開賽」的手勢內呼叫）──
  function lockFullscreenLandscape() {
    try {
      var el = document.documentElement || document.body;
      var req = el.requestFullscreen || el.webkitRequestFullscreen || el.msRequestFullscreen;
      if (req && !document.fullscreenElement && !document.webkitFullscreenElement) {
        var p = req.call(el); if (p && p.catch) p.catch(function () { });
      }
      var lockOrientation = function () {
        try {
          var o = screen.orientation || screen.mozOrientation || screen.msOrientation;
          if (o && typeof o.lock === 'function') {
            var q = o.lock('landscape'); if (q && q.catch) q.catch(function () { });
          }
        } catch (e) { }
      };
      lockOrientation();
      setTimeout(lockOrientation, 250);
      setTimeout(lockOrientation, 800);
    } catch (e) { }
  }
  function unlockFullscreen() {
    try { var o = screen.orientation; if (o && typeof o.unlock === 'function') o.unlock(); } catch (e) { }
    try {
      var ex = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
      if (ex && (document.fullscreenElement || document.webkitFullscreenElement)) {
        var p = ex.call(document); if (p && p.catch) p.catch(function () { });
      }
    } catch (e) { }
  }
  window.addEventListener('resize', function () { if (container && !editing) applyLayout(); });
  document.addEventListener('fullscreenchange', function () {
    if (document.fullscreenElement && (state === 'loading' || state === 'countdown' || state === 'racing' || state === 'intro' || state === 'ready')) {
      try { var o = screen.orientation; if (o && o.lock) { var q = o.lock('landscape'); if (q && q.catch) q.catch(function () { }); } } catch (e) { }
    }
  });

  // ── 按鍵位置／大小自訂（拖曳移動、右下角縮放，依橫／直向分別存 localStorage）──
  var editing = false, editBar = null, dragState = null, exitOnClickBackup = null;
  function layoutKey() { return 'unityrace_layout_v1_' + (window.innerWidth >= window.innerHeight ? 'land' : 'port'); }
  function loadLayout() {
    try { return JSON.parse(localStorage.getItem(layoutKey()) || '{}') || {}; } catch (e) { return {}; }
  }
  function editables() {
    if (!container) return [];
    var list = Array.prototype.slice.call(container.querySelectorAll('.ur-btn[data-k]'));
    var ex = container.querySelector('.ur-exit');
    if (ex) { ex.setAttribute('data-k', 'exit'); list.push(ex); }
    return list;
  }
  function applyLayout() {
    if (!container) return;
    var lay = loadLayout(), W = container.clientWidth || window.innerWidth, H = container.clientHeight || window.innerHeight;
    container.classList.toggle('ur-custom', Object.keys(lay).length > 0);
    editables().forEach(function (b) {
      var r = lay[b.getAttribute('data-k')];
      if (!r) return;
      var w = Math.max(40, Math.min(W, +r.w || b.offsetWidth));
      var h = Math.max(40, Math.min(H, +r.h || b.offsetHeight));
      var x = Math.max(0, Math.min(W - w, +r.x || 0));
      var y = Math.max(0, Math.min(H - h, +r.y || 0));
      b.style.position = 'fixed'; b.style.left = x + 'px'; b.style.top = y + 'px';
      b.style.width = w + 'px'; b.style.height = h + 'px';
      b.style.margin = '0'; b.style.transform = 'none'; b.style.boxSizing = 'border-box';
    });
  }
  function saveLayout() {
    if (!container) return;
    var cr = container.getBoundingClientRect(), lay = {};
    editables().forEach(function (b) {
      var r = b.getBoundingClientRect();
      lay[b.getAttribute('data-k')] = { x: Math.round(r.left - cr.left), y: Math.round(r.top - cr.top), w: Math.round(r.width), h: Math.round(r.height) };
    });
    try { localStorage.setItem(layoutKey(), JSON.stringify(lay)); } catch (e) { }
  }
  function clearLayout() {
    try { localStorage.removeItem(layoutKey()); } catch (e) { }
    if (container) container.classList.remove('ur-custom');
    editables().forEach(function (b) {
      ['position', 'left', 'top', 'width', 'height', 'margin', 'transform', 'boxSizing'].forEach(function (p) { b.style[p] = ''; });
    });
  }
  function setEditHandle(b, show) {
    var h = b.querySelector('.ur-rsz');
    if (show && !h) { h = document.createElement('i'); h.className = 'ur-rsz'; b.appendChild(h); }
    if (!show && h) h.remove();
  }
  function onEditDown(e, b) {
    if (!editing) return;
    e.preventDefault(); e.stopPropagation();
    var cr = container.getBoundingClientRect(), r = b.getBoundingClientRect();
    var kind = e.target && e.target.classList && e.target.classList.contains('ur-rsz') ? 'resize' : 'move';
    dragState = {
      btn: b, kind: kind, pid: e.pointerId, sx: e.clientX, sy: e.clientY,
      x: r.left - cr.left, y: r.top - cr.top, w: r.width, h: r.height
    };
    try { b.setPointerCapture(e.pointerId); } catch (_) { }
  }
  function onEditMove(e) {
    if (!dragState || e.pointerId !== dragState.pid) return;
    e.preventDefault();
    var d = dragState, b = d.btn, W = container.clientWidth, H = container.clientHeight;
    var dx = e.clientX - d.sx, dy = e.clientY - d.sy;
    var x = d.x, y = d.y, w = d.w, h = d.h;
    if (d.kind === 'move') {
      x = Math.max(0, Math.min(W - w, d.x + dx));
      y = Math.max(0, Math.min(H - h, d.y + dy));
    } else {
      w = Math.max(44, Math.min(W - x, d.w + dx));
      h = Math.max(44, Math.min(H - y, d.h + dy));
    }
    b.style.position = 'fixed'; b.style.left = x + 'px'; b.style.top = y + 'px';
    b.style.width = w + 'px'; b.style.height = h + 'px'; b.style.margin = '0';
    b.style.transform = 'none'; b.style.boxSizing = 'border-box';
  }
  function onEditUp(e) {
    if (!dragState || (e && e.pointerId !== dragState.pid)) return;
    dragState = null; saveLayout();
  }
  function editControls(on) {
    if (on === false) {
      if (!editing) return;
      editing = false;
      if (container) {
        container.classList.remove('ur-edit');
        var ex2 = container.querySelector('.ur-exit');
        if (ex2 && exitOnClickBackup) { ex2.onclick = exitOnClickBackup; exitOnClickBackup = null; }
        if (ui) ui.classList.remove('hide');
        if (ctl) ctl.classList.remove('on');
        var rt = container.querySelector('.ur-rot'); if (rt) rt.style.display = '';
        editables().forEach(function (b) { setEditHandle(b, false); });
        if (editBar && editBar.parentNode) editBar.parentNode.removeChild(editBar);
        editBar = null;
        document.removeEventListener('pointermove', onEditMove);
        document.removeEventListener('pointerup', onEditUp);
      }
      saveLayout();
      if (!inst && !bootPromise) destroyContainer();
      return;
    }
    editing = true;
    ensureContainer();
    applyLayout();
    container.classList.add('ur-edit');
    var exBtn = container.querySelector('.ur-exit');
    if (exBtn && !exitOnClickBackup) { exitOnClickBackup = exBtn.onclick; exBtn.onclick = function () { }; }
    if (ui) ui.classList.add('hide');
    var rot = container.querySelector('.ur-rot'); if (rot) rot.style.display = 'none';
    setControlsVisible(true);
    editables().forEach(function (b) {
      setEditHandle(b, true);
      b.onpointerdown = function (e) { onEditDown(e, b); };
    });
    document.addEventListener('pointermove', onEditMove);
    document.addEventListener('pointerup', onEditUp);
    if (!editBar) {
      editBar = document.createElement('div');
      editBar.className = 'ur-editbar';
      editBar.innerHTML = '<span>拖曳按鈕移動 · 右下角金色塊縮放</span><div><button type="button" class="ur-ed-reset">恢復預設</button><button type="button" class="ur-ed-done">完成</button></div>';
      editBar.querySelector('.ur-ed-done').onclick = function () { editControls(false); };
      editBar.querySelector('.ur-ed-reset').onclick = function () { clearLayout(); applyLayout(); };
      container.appendChild(editBar);
    }
  }

  // ── JS → Unity ──
  function send(obj) {
    if (!inst) return false;
    try { inst.SendMessage('RaceRoot', 'OnJsMessage', JSON.stringify(obj)); return true; }
    catch (e) { if (window.console) console.warn('[UnityRace] send failed', e); return false; }
  }

  // ── Unity → JS ──
  function showResult(rows) {
    if (!resultBox) return;
    var box = resultBox.querySelector('.rows'); if (!box) return;
    var html = '';
    for (var i = 0; i < (rows || []).length; i++) {
      var r = rows[i];
      html += '<div class="row' + (i === 0 ? ' me' : '') + '"><b>' + (r.rank || (i + 1)) + '</b>' +
        '<span class="nm">' + String(r.name || '車手').replace(/</g, '&lt;') + '</span>' +
        '<span class="tm">' + (r.time || 0).toFixed(2) + ' 秒</span></div>';
    }
    box.innerHTML = html;
    resultBox.classList.add('on');
  }
  function hideResult() { if (resultBox) resultBox.classList.remove('on'); }

  function restart() {
    if (!inst || !lastStart) { exit(); return; }
    hideResult();
    clearKeys();
    state = 'intro';
    send(lastStart);
    if (lastTune) send(lastTune);
  }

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
        if (lastTune) send(lastTune);
        pushSettings();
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
        showResult(m.results || []);
        if (opts && typeof opts.onFinished === 'function') { try { opts.onFinished(m.results || []); } catch (e) { } }
        break;
      case 'ExitDone':
        cleanupAfterExit();
        break;
    }
  }

  // 用遙測資料更新 HTML 儀表（起步蓄力、綠飄／紅飄、小噴提示、氮氣數量）
  function trMath(a) {
    var d = Math.atan2(Math.sin(a), Math.cos(a));
    var bend = 96 - 14 * Math.cos(3 * d) - 5 * Math.cos(5 * d);
    var t = Math.max(0, Math.min(1, (.78 - Math.abs(d)) / .26));
    var s2 = t * t * (3 - 2 * t);
    return t > 0 ? bend + (86 / Math.cos(d) - bend) * s2 : bend;
  }

  const PADS_ANG = [.30,.62,1.05,1.5,1.95,2.4,2.85,3.3,3.75,4.2,4.65,5.1,5.5,5.9];
  let mmBaseCanvas = null, mmCfg = null;

  // 完整賽道圓形小地圖（移植舊版 mmBase/mmDraw：整圈白線、加速帶藍點、起終點黃線、玩家紅箭頭）
  function drawMinimap(angle, heading, lat) {
    if (!ctl) return;
    var cv = ctl.querySelector('.vmap canvas'); if (!cv) return;
    var ctx = cv.getContext('2d'), S = cv.width, M = 104;
    ctx.setTransform(S / M, 0, 0, S / M, 0, 0);
    if (!mmBaseCanvas) {
      mmBaseCanvas = document.createElement('canvas');
      mmBaseCanvas.width = mmBaseCanvas.height = S;
      var b = mmBaseCanvas.getContext('2d');
      b.setTransform(S / M, 0, 0, S / M, 0, 0);
      var pts = [], x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
      for (var i = 0; i <= 240; i++) {
        var a = i / 240 * Math.PI * 2, r = trMath(a);
        var px = Math.sin(a) * r, pz = Math.cos(a) * r;
        pts.push([px, pz]);
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (pz < z0) z0 = pz; if (pz > z1) z1 = pz;
      }
      var pad = 15, sc = Math.min((M - pad * 2) / (x1 - x0), (M - pad * 2) / (z1 - z0));
      var ox = (M - (x1 - x0) * sc) / 2 - x0 * sc, oz = (M - (z1 - z0) * sc) / 2 - z0 * sc;
      var P = function (px, pz) { return [ox + px * sc, oz + pz * sc]; };
      mmCfg = P;
      var path = function () { b.beginPath(); pts.forEach(function (p, k) { var q = P(p[0], p[1]); if (k) b.lineTo(q[0], q[1]); else b.moveTo(q[0], q[1]); }); b.closePath(); };
      b.lineJoin = 'round'; b.lineCap = 'round';
      path(); b.strokeStyle = 'rgba(0,0,0,.45)'; b.lineWidth = 11; b.stroke();
      path(); b.strokeStyle = 'rgba(255,255,255,.92)'; b.lineWidth = 6.5; b.stroke();
      path(); b.strokeStyle = 'rgba(40,44,54,.75)'; b.lineWidth = 1.1; b.setLineDash([3, 4]); b.stroke(); b.setLineDash([]);
      PADS_ANG.forEach(function (a) {
        var q = P(Math.sin(a) * trMath(a), Math.cos(a) * trMath(a));
        b.fillStyle = 'rgba(70,160,255,.95)'; b.beginPath(); b.arc(q[0], q[1], 1.9, 0, 7); b.fill();
      });
      var s0 = P(0, trMath(0));
      b.strokeStyle = '#ffd23f'; b.lineWidth = 2.6; b.beginPath(); b.moveTo(s0[0] - 7, s0[1]); b.lineTo(s0[0] + 7, s0[1]); b.stroke();
    }
    ctx.clearRect(0, 0, M, M);
    ctx.drawImage(mmBaseCanvas, 0, 0, M, M);
    var r = trMath(angle) + (lat || 0);
    var q = mmCfg(Math.sin(angle) * r, Math.cos(angle) * r);
    ctx.save(); ctx.translate(q[0], q[1]); ctx.rotate(Math.PI - (heading || 0));
    ctx.fillStyle = '#ff3b30'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(0, -6.2); ctx.lineTo(4.6, 4.8); ctx.lineTo(0, 2.4); ctx.lineTo(-4.6, 4.8); ctx.closePath();
    ctx.fill(); ctx.stroke(); ctx.restore();
  }

  function fmtTime(sec) {
    sec = Math.max(0, sec || 0);
    var m = Math.floor(sec / 60), s2 = sec - m * 60;
    return (m ? m + ':' : '00:') + (s2 < 10 ? '0' : '') + s2.toFixed(2);
  }

  function renderTelemetry() {
    if (!ctl) return;
    var t = telemetry || {};
    var q = function (sel) { return ctl.querySelector(sel); };
    var pct = Math.max(0, Math.min(100, Math.round((t.trackProgress || 0) * 100)));
    var gear = Math.max(1, Math.min(6, t.gear || 1));
    var speed = Math.round(t.speed || 0);
    var lap = Math.min(t.totalLaps || 3, t.lap || 1), totalLaps = t.totalLaps || 3;
    var set = function (sel, v) { var e = q(sel); if (e && e.textContent !== v) e.textContent = v; };
    set('.pct', pct + '%'); set('.tc-pct', pct + '%');
    set('.tot', fmtTime(t.totalTime || 0) + ' / 0:48.000');
    set('.lapnow', (t.lapTime || 0).toFixed(3));
    set('.tc-gear', String(gear)); set('.tc-spd', String(speed));
    set('.tc-lap', lap + '/' + totalLaps);
    set('.rk-n', String(t.rank || 1)); set('.rk-t', '/' + (t.carCount || 4));

    // 漂移角度條（綠飄／紅飄／紅飄懲罰）＋集氣條＋維持漂移秒數
    var dst = t.driftState || 0; // 0 NORMAL 1 GREEN 2 RED 3 PENALTY 4 RECOVERY
    var sa = Math.max(-90, Math.min(90, t.driftSigned || 0));
    var dang = q('.dang');
    if (dang) {
      var mk = dang.querySelector('.mk'); if (mk) mk.style.left = (50 + sa / 90 * 50).toFixed(1) + '%';
      dang.classList.toggle('on', dst !== 0 || Math.abs(sa) > 1.2);
      dang.classList.toggle('green', dst === 1);
      dang.classList.toggle('red', dst === 2);
      dang.classList.toggle('pen', dst === 3);
      var ds = dang.querySelector('.ds'), dg = dang.querySelector('.dg'), dr = dang.querySelector('.dr');
      if (ds) ds.textContent = dst === 1 ? '綠飄' : dst === 2 ? '紅飄' : dst === 3 ? '紅飄懲罰' : dst === 4 ? '恢復中' : 'NORMAL';
      if (dg) dg.textContent = Math.round(Math.abs(sa)) + '°';
      if (dr) dr.textContent = dst === 2 ? ('紅飄 ' + (t.redTime || 0).toFixed(2) + ' / 2.00s') : '';
      var pen = dang.querySelector('.dang-pen');
      if (pen) {
        var pi = pen.querySelector('i'), ps = pen.querySelector('span');
        var ptotal = t.penaltyTotal || 2, premain = t.penaltyRemain || 0;
        if (pi) pi.style.width = Math.max(0, Math.min(100, premain / ptotal * 100)) + '%';
        if (ps) ps.textContent = premain > 0 ? premain.toFixed(1) + 's' : '';
      }
    }
    var tier = dst === 1 ? 1 : (dst === 2 || dst === 3 ? 2 : (t.driftTier || 0));
    var dbar = q('.dbar');
    if (dbar) {
      dbar.classList.toggle('red', tier === 2);
      var df = dbar.querySelector('i'); if (df) df.style.width = Math.max(0, Math.min(100, t.gas || 0)) + '%';
      var dl = dbar.querySelector('span'); if (dl) dl.textContent = dst === 3 ? '懲罰' : (tier === 2 ? '紅飄' : (tier === 1 ? '綠飄' : 'OFF'));
    }
    var dtEl = q('.dtime');
    if (dtEl) {
      var dtOn = dst === 1 || dst === 2 || dst === 3;
      dtEl.classList.toggle('on', dtOn); dtEl.classList.toggle('red', dst === 2 || dst === 3);
      if (dst === 3) dtEl.textContent = '紅飄懲罰 ' + (t.penaltyRemain || 0).toFixed(1) + ' 秒';
      else if (dst === 2) dtEl.textContent = '紅飄 ' + (t.redTime || 0).toFixed(2) + ' / 2.00 秒';
      else if (dst === 1) dtEl.textContent = '維持漂移 ' + (t.driftHeld || 0).toFixed(2) + ' 秒';
      else dtEl.textContent = '';
    }
    var bn = q('.banner');
    if (bn) {
      var txt = t.banner || '';
      bn.classList.toggle('on', !!txt);
      if (txt) bn.textContent = txt;
    }

    // 名次差距榜
    var bd = q('.bd');
    if (bd && t.board) {
      var rows = String(t.board).split('|'), html = '';
      for (var i = 0; i < rows.length; i++) {
        var p = rows[i].split(':');
        html += '<div class="row' + (i === 0 ? ' me' : '') + '"><span class="n">' + (p[1] || '') + '</span><span class="g">' + (p[2] || '0') + 'm</span></div>';
      }
      if (bd.innerHTML !== html) bd.innerHTML = html;
    }

    // 氮氣／小噴角標與漂移鍵狀態
    var n2o = q('.ntr'), badge = n2o ? n2o.querySelector('.badge') : null;
    if (n2o && badge) {
      var hasMini = (t.mini || 0) > 0;
      n2o.classList.toggle('mini', hasMini);
      badge.textContent = hasMini ? '小噴' : '×' + Math.floor(t.nitro || 0);
    }
    var dr = q('.drf');
    if (dr) { dr.classList.toggle('t1', tier === 1); dr.classList.toggle('t2', tier === 2); }

    // 起步蓄力條
    var sg = q('.start');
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
    drawMinimap(t.angle || 0, t.heading || 0, t.lat || 0);
  }

  function cleanupAfterExit() {
    unlockFullscreen();
    hideResult();
    var cb = opts && opts.onExit;
    var had = !!(inst || container || state !== 'idle');
    var u = inst;
    var oldC = container;
    inst = null; bootPromise = null; ready = false; pendingStart = null; dataTotal = 0; telemetry = null;
    clearKeys();
    state = 'idle';
    container = null; canvas = null; ui = null; ctl = null; resultBox = null;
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
        container = null; canvas = null; ui = null; ctl = null; resultBox = null;
        clearKeys();
        hideResult();
        unlockFullscreen();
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

  // 車庫改裝即時同步至 Unity（烤漆＋六項性能）
  function applyCarTune(paint, stats) {
    lastTune = { type: 'CarTune', paint: paint || 'default', stats: stats || [50, 50, 50, 50, 50, 50] };
    return send(lastTune);
  }

  function start(list, fallback, options) {
    opts = options || {};
    if (opts.quality) gfxSettings.quality = opts.quality;
    if (opts.weather) gfxSettings.weather = opts.weather;
    if (opts.camera) gfxSettings.camera = opts.camera;
    if (opts.volume !== undefined) gfxSettings.volume = opts.volume;
    if (opts.shadows !== undefined) gfxSettings.shadows = opts.shadows;
    if (container) { var cb = container.querySelector('.ur-cam'); if (cb) cb.textContent = '🎥 ' + (CAM_LABELS[gfxSettings.camera] || '追尾'); }
    fallbackFn = fallback;
    var my = ++session;
    lastStart = {
      type: 'StartRace',
      config: {
        laps: 3, track: 'street',
        cars: (list || []).map(function (c) {
          return { id: String(c.id), name: c.n || '車手', pet: (c.p && c.p[0]) || 'fox', color: '', isBot: !!c.bot };
        })
      }
    };
    pendingStart = lastStart;
    clearKeys();
    hideResult();
    lockFullscreenLandscape();
    if (parked) {
      // 重新採用剛才取消、但 Unity 仍在載入中的容器（同一個 canvas，不重建實例）
      container = parked.container; canvas = parked.canvas; ui = parked.ui; ctl = parked.ctl;
      parked = null;
      container.id = 'unityrace'; container.style.display = '';
    } else {
      ensureContainer();
    }
    if (container) applyLayout();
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
    version: '1.2',
    start: start,
    exit: exit,
    restart: restart,
    enterGarageMode: function () { lockFullscreenLandscape(); },
    exitGarageMode: function () { unlockFullscreen(); },
    editControls: editControls,
    resetControls: function () { clearLayout(); applyLayout(); },
    send: send,
    selectCar: function (id) { return send({ type: 'SelectCar', id: id }); },
    applyCarTune: applyCarTune,
    selectTrack: function (track) { return send({ type: 'SelectTrack', track: track }); },
    updateSettings: function (settings) {
      if (settings) {
        if (settings.quality) gfxSettings.quality = settings.quality;
        if (settings.weather) gfxSettings.weather = settings.weather;
        if (settings.camera) gfxSettings.camera = settings.camera;
        if (settings.volume !== undefined) gfxSettings.volume = settings.volume;
        if (settings.shadows !== undefined) gfxSettings.shadows = settings.shadows;
        if (container) { var cb = container.querySelector('.ur-cam'); if (cb) cb.textContent = '🎥 ' + (CAM_LABELS[gfxSettings.camera] || '追尾'); }
      }
      return pushSettings();
    },
    getSettings: function () { return { quality: gfxSettings.quality, weather: gfxSettings.weather, camera: gfxSettings.camera, shadows: gfxSettings.shadows, volume: gfxSettings.volume }; },
    isLoaded: function () { return !!inst; },
    isReady: function () { return ready; },
    getState: function () { return state; },
    getTelemetry: function () { return telemetry; },
    _onUnityMessage: onUnityMessage,
    _config: CFG
  };
})();
