// JRead — 網頁版 host 的擴充 API 替身（v2.6.0）
//
// 第三個 host：一般 https 網頁（JReader 網頁版的 Article Feed / Article View、公開分享頁
// /s/<slug>）。頁面載入的是擴充同一份 reader / content / popup 模組，擴充 API 由本檔替身：
// 形狀與 storage 語意來自 jread/lib/host-shim-core.js（與 iOS App 共用），本檔只提供網頁
// 版的 backend——
//   - storage.sync / storage.local → localStorage（key 前綴 <storagePrefix>sync: /
//     <storagePrefix>local:，值 JSON）。同源的其他分頁改了會收到 storage 事件、發 onChanged
//   - runtime.getURL(path) → host 宣告的 coreBase ＋ path
//   - runtime.getManifest() → { version: <core 版本> }（打包時寫入，見 CORE_VERSION）
//   - 憑證由 host 提供：storageService / jreaderUrl / jreaderToken 被釘住（get 讀到、set 不寫），
//     auth: 'session' 時 token 是 popup-core 的 HOST_SESSION_TOKEN——請求不帶 Authorization、
//     改 credentials: 'include'，cookie 由瀏覽器帶，token 不進 localStorage
//   - runtimeKind：宣告 globalThis.__jreadHost = { kind: 'web', … }（settings-defaults.js
//     runtimeKindOf 讀它；不看 UA）
//
// Host 設定（完整合約見 SPEC.md「Host 合約」）：本檔之前放一個
//   <script type="application/json" id="jread-host-config">{ … }</script>
// （或在 window.__JREAD_HOST_CONFIG 放同一個物件）。沒有設定＝本檔什麼都不做。
// 同源 iframe（設定浮層 popup.html）沒有自己的設定時沿用父頁的。
//
// 這條驗 X、不驗 Y：test/regression/web-host-conformance.spec.js 用 jsdom 載入 core-manifest
// 列出的 article 清單驗進場 / styler / 公開模式零 fetch；web-host-shim.spec.js 驗 storage /
// 設定解析 / 釘住欄位。真瀏覽器 https 頁、跨來源字型、真 cookie session 都不在範圍內。
(function (root, CORE) {
  'use strict';

  if (!CORE || typeof CORE.create !== 'function') return;
  const w = root;
  if (w.__jreadWeb) return;

  // 打包時由 tools/build-web-core.js 換成實際版本（repo 內的原檔保留 dev 標記）
  const CORE_VERSION = '3.28.11';
  // 公開分享頁的 session sentinel——必須與 popup-core.js HOST_SESSION_TOKEN 逐字相同
  //（forcing：web-host-shim.spec.js）。本檔在 popup-core 之前載入，不能讀它
  const HOST_SESSION_TOKEN = '__jread_host_session__';
  const HOST_CONTRACT = 1;

  // ---- 設定 ----------------------------------------------------------------
  function readConfig() {
    if (w.__JREAD_HOST_CONFIG && typeof w.__JREAD_HOST_CONFIG === 'object') return w.__JREAD_HOST_CONFIG;
    try {
      const el = w.document && w.document.getElementById('jread-host-config');
      if (el && el.textContent && el.textContent.trim()) return JSON.parse(el.textContent);
    } catch (e) {
      try { console.error('[JRead web] host 設定 JSON 解析失敗', e); } catch (_) { /* */ }
      return null;
    }
    // 同源 iframe（設定浮層）沿用父頁已解析的設定（不含文章資料）
    try {
      if (w.parent && w.parent !== w && w.parent.__jreadHost && w.parent.__jreadHost.kind === 'web') {
        return w.parent.__jreadHost.frameConfig;
      }
    } catch (_) { /* 跨源 */ }
    return null;
  }
  const cfg = readConfig();
  if (!cfg) return;
  if (cfg.contract != null && Number(cfg.contract) !== HOST_CONTRACT) {
    try { console.error('[JRead web] host 合約版本不符：host 宣告 ' + cfg.contract + '，本 core 為 ' + HOST_CONTRACT); } catch (_) { /* */ }
  }

  const abs = (u) => { try { return new URL(String(u), w.location.href).href; } catch (_) { return ''; } };
  let coreBase = abs(cfg.coreBase || '');
  if (!coreBase) { try { console.error('[JRead web] host 設定缺 coreBase'); } catch (_) { /* */ } return; }
  if (!/\/$/.test(coreBase)) coreBase += '/';
  const readOnly = cfg.mode === 'public';
  const apiBase = typeof cfg.apiBase === 'string' && cfg.apiBase ? abs(cfg.apiBase).replace(/\/+$/, '') : w.location.origin;
  const prefix = typeof cfg.storagePrefix === 'string' && cfg.storagePrefix ? cfg.storagePrefix : 'jread:';

  // ---- 釘住的設定（憑證由 host 提供）-------------------------------------------
  // 公開模式不讀任何憑證（Article View 不打 API）；私人模式一律走 JReader
  const pinnedSync = {};
  if (!readOnly) {
    let token = '';
    if (cfg.auth === 'session') token = HOST_SESSION_TOKEN;
    else if (cfg.auth && typeof cfg.auth.token === 'string') token = cfg.auth.token;
    pinnedSync.storageService = 'jreader';
    pinnedSync.jreaderUrl = apiBase;
    pinnedSync.jreaderToken = token;
  }

  // ---- localStorage backend --------------------------------------------------
  let ls = null;
  try { ls = w.localStorage; ls.getItem('__jread_probe__'); } catch (_) { ls = null; }
  const memory = { sync: {}, local: {} };   // localStorage 不能用（隱私模式 / 被封鎖）時退回記憶體
  const keyOf = (area, k) => prefix + area + ':' + k;
  function readArea(area) {
    if (!ls) return Object.assign({}, memory[area]);
    const out = {};
    const head = prefix + area + ':';
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (!k || k.indexOf(head) !== 0) continue;
      try { out[k.slice(head.length)] = JSON.parse(ls.getItem(k)); } catch (_) { /* 壞值略過 */ }
    }
    return out;
  }
  // v3.5.1：公開分享頁在手機上的預設字級 19（Jimmy 2026-11-26「預設字級在 iPhone 字太小，請調整為
  // JRead 的 19」；擴充預設 17 是桌面尺度）。只當預設：訪客自己在功能選單調過（localStorage 有值）就用
  // 訪客的，這個值也不寫進 localStorage。手機＝iPhone / iPod / Android 手機（UA 帶 Mobile），iPad 與電腦不變
  const PUBLIC_PHONE_FONT_SIZE = 19;
  function isPhoneUA(ua) {
    return /iPhone|iPod/.test(ua) || (/Android/.test(ua) && /Mobile/.test(ua));
  }
  function publicDefaults() {
    let ua = '';
    try { ua = String((w.navigator && w.navigator.userAgent) || ''); } catch (_) { /* */ }
    if (!readOnly) return {};
    // v3.6.5：公開分享頁預設「滑鼠移動浮現按鈕」（Jimmy 2026-11-26）——訪客不知道要點一下畫面才有齒輪。
    // 一樣只當預設、訪客改過用訪客的；觸控裝置本來就不吃這個設定（floating-icon mouseRevealPref 看 FINE_POINTER）
    const d = { mouseRevealButtons: true };
    if (isPhoneUA(ua)) d.fontSize = PUBLIC_PHONE_FONT_SIZE;
    return d;
  }
  function load() {
    return Promise.resolve({ sync: Object.assign(publicDefaults(), readArea('sync')), local: readArea('local') });
  }
  // ---- 擴充設定橋（v3.1.0，擴充端在 content/host-bridge.js）----------------------
  // 裝了 JRead 擴充時網頁版直接用擴充的設定、改了也寫回擴充（Jimmy 2026-11-24：「全部都用
  // extension 的」）。localStorage 仍是本機副本：頁面一開就用上次的設定，不用等擴充；擴充連上
  // 後以擴充為準覆蓋。沒裝擴充＝照舊只用 localStorage。白名單與網址把關都在擴充端
  const BRIDGE = 'jread-bridge';
  const bridgeFlagKey = prefix + 'bridge';
  let applyingBridge = false;
  const bridgeTarget = (() => { try { return w.top || w; } catch (_) { return w; } })();
  function toExt(type, payload) {
    if (readOnly) return; // 公開分享頁不碰訪客的擴充設定
    try { bridgeTarget.postMessage(Object.assign({ [BRIDGE]: 1, from: 'page', type }, payload), w.location.origin); } catch (_) { /* */ }
  }
  // isBridged：「這台瀏覽器的擴充有接上」。旗標存 localStorage 讓設定浮層（iframe）一開就知道；
  // 但原本只寫不清，移除擴充後「進階設定」永遠顯示、點了沒反應；首訪時 snapshot 比浮層晚到又被藏
  //（2026-11-24 審核 C-5）。現在：最上層 frame 每次載入發 hello，BRIDGE_PROBE_MS 內沒等到 snapshot
  // 就清掉旗標；旗標變化（不論哪個 frame 寫的）通知 onBridgedChange 的訂閱者
  const BRIDGE_PROBE_MS = 3000;
  const bridgedListeners = [];
  function isBridged() {
    try { return !!(ls && ls.getItem(bridgeFlagKey)); } catch (_) { return false; }
  }
  function notifyBridged() {
    const v = isBridged();
    for (const fn of bridgedListeners.slice()) { try { fn(v); } catch (_) { /* */ } }
  }
  function setBridgedFlag(on) {
    const before = isBridged();
    try {
      if (!ls) return;
      if (on) ls.setItem(bridgeFlagKey, String(Date.now())); else ls.removeItem(bridgeFlagKey);
    } catch (_) { return; }
    if (before !== isBridged()) notifyBridged(); // 同一個 frame 收不到自己的 storage 事件
  }
  function onBridgedChange(fn) {
    if (typeof fn === 'function') bridgedListeners.push(fn);
  }
  try {
    w.addEventListener('storage', (e) => { if (e && e.key === bridgeFlagKey) notifyBridged(); });
  } catch (_) { /* 非瀏覽器環境 */ }

  function persist(area, setItems, removeKeys) {
    // 網頁版改的設定（不含套用擴充送來的值）同步寫回擴充。iframe（設定浮層）也直接送到最上層
    // v3.28.4（R10-03）：本機存成功才送擴充——原本先送，localStorage 配額滿時擴充那邊已經是新值、這一頁卻還原
    const mirror = () => {
      if (area === 'sync' && !applyingBridge) {
        if (Object.keys(setItems).length) toExt('set', { items: setItems });
        if (removeKeys.length) toExt('remove', { keys: removeKeys });
      }
    };
    if (!ls) {
      Object.assign(memory[area], setItems);
      for (const k of removeKeys) delete memory[area][k];
      mirror();
      return Promise.resolve();
    }
    // v3.28.4（review 2026-12-26 R10-03）：一次寫多項、寫到一半配額滿時，把已經寫進去的還原成原值——
    // chrome.storage 的 set 是整批成功或整批失敗，這裡比照；核心（host-shim-core）收到 reject 會還原記憶體副本
    const written = [];
    try {
      for (const k of Object.keys(setItems)) {
        const key = keyOf(area, k);
        const prev = ls.getItem(key);
        ls.setItem(key, JSON.stringify(setItems[k]));
        written.push([key, prev]);
      }
      for (const k of removeKeys) ls.removeItem(keyOf(area, k));
      mirror();
      return Promise.resolve();
    } catch (e) {
      // 配額滿（QuotaExceededError）：與 chrome.storage 超量同樣 reject，呼叫端本來就要容忍
      for (const [key, prev] of written.reverse()) {
        try { if (prev === null) ls.removeItem(key); else ls.setItem(key, prev); } catch (_) { /* 還原也寫不進去：留著，下次載入以儲存為準 */ }
      }
      return Promise.reject(e);
    }
  }

  const host = CORE.create({
    baseUrl: coreBase,
    runtimeId: 'jread-web',
    manifest: { version: CORE_VERSION, name: 'JRead', manifest_version: 3 },
    load,
    persist,
    pinned: { sync: pinnedSync },
    frameKey: '__jreadWeb',
    openOptionsPage: () => toExt('openOptions', {})
  }, w);
  host.install();

  // 擴充送來的設定（只有最上層 frame 收；iframe 靠 localStorage 的 storage 事件跟上）
  let isTop = true;
  try { isTop = w.top === w; } catch (_) { isTop = false; }
  let gotSnapshot = false;
  // v3.11.3：擴充轉來的快速鍵指令（裝了擴充的瀏覽器，⌥P 被瀏覽器層吃掉、頁面收不到 keydown；host-bridge.js 轉來）。
  // 只有指令名、不帶資料，公開分享頁也收；能不能做由 main.js dispatchHostedCommand 判斷
  if (isTop) {
    w.addEventListener('message', (e) => {
      if (e.source !== w || e.origin !== w.location.origin) return;
      const d = e.data;
      if (!d || d[BRIDGE] !== 1 || d.from !== 'ext' || d.type !== 'command' || typeof d.command !== 'string') return;
      const NS = w.__JRead;
      if (NS && typeof NS.dispatchHostedCommand === 'function') NS.dispatchHostedCommand(d.command);
    });
  }
  if (isTop && !readOnly) {
    w.addEventListener('message', (e) => {
      if (e.source !== w || e.origin !== w.location.origin) return;
      const d = e.data;
      if (!d || d[BRIDGE] !== 1 || d.from !== 'ext') return;
      if (d.type !== 'snapshot' && d.type !== 'changed') return;
      const items = d.items && typeof d.items === 'object' ? d.items : {};
      host.ready.then(() => {
        const map = host.cache.sync;
        const changes = {};
        const setItems = {};
        const removeKeys = [];
        for (const k of Object.keys(items)) {
          if (pinnedSync[k] !== undefined) continue;
          if (map.has(k) && CORE.same(map.get(k), items[k])) continue;
          changes[k] = map.has(k) ? { oldValue: CORE.clone(map.get(k)), newValue: CORE.clone(items[k]) } : { newValue: CORE.clone(items[k]) };
          setItems[k] = items[k];
        }
        // snapshot：白名單裡擴充沒設過的＝用預設值，網頁版自己存的拿掉；changed：擴充刪掉的
        const gone = d.type === 'snapshot'
          ? (Array.isArray(d.keys) ? d.keys : []).filter((k) => !(k in items))
          : (Array.isArray(d.removed) ? d.removed : []);
        for (const k of gone) {
          if (pinnedSync[k] !== undefined || !map.has(k)) continue;
          changes[k] = { oldValue: CORE.clone(map.get(k)) };
          removeKeys.push(k);
        }
        if (d.type === 'snapshot') { gotSnapshot = true; setBridgedFlag(true); }
        if (!Object.keys(changes).length) return;
        applyingBridge = true;
        try { persist('sync', setItems, removeKeys).catch(() => {}); } finally { applyingBridge = false; }
        host.applyRemote(changes, 'sync');
      });
    });
    toExt('hello', {});
    // 擴充沒回 snapshot（移除了、停用了、不是使用者自己的 JReader 網址）→ 清掉上次留下的旗標
    w.setTimeout(() => { if (!gotSnapshot) setBridgedFlag(false); }, BRIDGE_PROBE_MS);
  }

  // 同源的其他 Document 改了 localStorage → 更新本頁 cache、發 onChanged。storage 事件發給共用同一個
  // localStorage 的所有其他 Document——別的分頁，以及同分頁的同源 iframe／父頁；同頁 frame 之間另有核心的
  // 廣播，兩條路會各到一次，由 applyRemote 比對 cache 去重（review 2026-12-03 F-02）
  try {
    w.addEventListener('storage', (e) => {
      if (!e || !e.key || e.key.indexOf(prefix) !== 0) return;
      const rest = e.key.slice(prefix.length);
      const m = /^(sync|local):(.*)$/.exec(rest);
      if (!m) return;
      const area = m[1];
      const k = m[2];
      const change = {};
      try { if (e.oldValue != null) change.oldValue = JSON.parse(e.oldValue); } catch (_) { /* */ }
      try { if (e.newValue != null) change.newValue = JSON.parse(e.newValue); } catch (_) { return; }
      host.applyRemote({ [k]: change }, area);
    });
  } catch (_) { /* 非瀏覽器環境 */ }

  // 給子 frame 沿用的設定（不含文章與重點：浮層用不到，也不必多複製一份文章）
  const frameConfig = Object.freeze({
    contract: HOST_CONTRACT, coreBase, apiBase, mode: cfg.mode, auth: cfg.auth, storagePrefix: prefix
  });
  const article = readOnly && cfg.article && typeof cfg.article === 'object' ? cfg.article : null;
  const highlights = readOnly && Array.isArray(cfg.highlights) ? cfg.highlights : [];
  w.__jreadHost = Object.freeze({
    kind: 'web',
    contract: HOST_CONTRACT,
    version: CORE_VERSION,
    readOnly,
    coreBase,
    apiBase,
    article,
    highlights,
    exitUrl: typeof cfg.exitUrl === 'string' ? cfg.exitUrl : '',
    frameConfig
  });
  w.__jreadWeb = { ready: host.ready, _remoteChange: host.applyRemote, isWeb: true, isBridged, onBridgedChange };
})(typeof globalThis !== 'undefined' ? globalThis : window,
   (typeof globalThis !== 'undefined' ? globalThis : window).__JReadHostShimCore);
