// JRead — 快速鍵說明（v3.1.0）
//
// Article Feed（reader.html）與 Article View（article.html）按 ?（Shift+/）跳出這一頁能用的快速鍵，
// 再按一次 ? 或 Esc、點外面關掉（Jimmy 2026-11-24「加入按 Shift+? 顯示快速鍵說明」）。
//
// 快速鍵清單只寫在這裡（SHORTCUTS），每項帶「什麼時候能用」的條件，只列這一頁、這個服務真的有的：
// Readwise 看不到 / 與 I（JReader 書庫工具）、封存區打開的文章不列 E、公開分享頁只列閱讀鍵。
// 按鍵本身由各模組處理（space-scroll / paged-mode / reader-highlights / position-memory / reader-info /
// reader-library / main.js），這裡只負責說明——之後加快速鍵記得來這裡登記一筆。
//
// 浮層用 shadow DOM 掛 <html> 直下（閱讀模式會把 body 底下非主文元素藏起來，同重點浮動鈕與文章資訊）。
// 顏色讀頁面目前的背景 / 文字色。
//
// v3.7.0：擴充在一般網站也有（Jimmy 2026-11-26「extension 加入 shift+/ 快速鍵提示，模仿 jreader 的行為」）——本檔同時是
// content script（manifest content_scripts，main.js 之前）。一般網站只在 JRead 閱讀模式開著時才接 ?（很多網站自己用 ? 開
// 快速鍵說明，閱讀模式外不搶）；列 page: 'site' 那幾筆，切換 / 送出 / 翻頁三個指令的按鍵顯示使用者實際的設定
//（customShortcuts 有自訂用自訂、沒有用 manifest 預設，shortcut-utils.js 單一資料源）。JRead 自己的閱讀頁照舊
//
// dual export：module.exports 給 jsdom spec、window.__JReadReaderShortcuts 給頁面。
(function (global) {
  'use strict';
  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const HOST_ID = '__jread-shortcuts-host';
  // jsdom spec（module 環境）用；頁面上走 global.__JReadReaderCache
  const RC_MOD = typeof module !== 'undefined' && module.exports && typeof require === 'function' ? require('./reader-cache.js') : null;

  // v3.16.0：label 用 getter，畫說明時才依介面語言取字（本檔也是 content script，載入當下語言可能還沒讀到）
  // page：'feed' | 'article'。when(ctx)：ctx＝{ page, library, highlights, archivable, readOnly, canExit }
  const SHORTCUTS = [
    { page: 'feed', keys: ['/'], get label() { return _t('搜尋文章'); }, when: (c) => c.library },
    { page: 'feed', keys: ['Esc'], get label() { return _t('離開搜尋結果、收起工具列'); }, when: (c) => c.library },
    { page: 'feed', keys: ['J', 'K', '↓', '↑'], get label() { return _t('下一篇、上一篇'); } },   // v3.26.1：上下鍵同 J / K
    { page: 'feed', keys: ['Enter'], get label() { return _t('打開選到的文章'); } },
    { page: 'feed', keys: ['A'], get label() { return _t('封存選到的文章'); } },
    { page: 'feed', keys: ['L'], get label() { return _t('加入 Later（Instapaper：加星）'); } },
    { page: 'feed', keys: ['V'], get label() { return _t('在新分頁開啟原始網址'); } },
    { page: 'feed', keys: ['D'], get label() { return _t('刪除選到的文章（移到垃圾桶，再按一次 D 確認）'); }, when: (c) => c.library },
    { page: 'feed', keys: ['X'], get label() { return _t('多選：勾選 / 取消選到的文章（Shift+點卡片也可以）'); }, when: (c) => c.library },
    { page: 'article', keys: ['Space'], get label() { return _t('往下一個畫面（翻頁模式：下一頁）'); } },
    { page: 'article', keys: ['Shift', 'Space'], get label() { return _t('往上一個畫面（翻頁模式：上一頁）'); } },
    { page: 'article', keys: ['←', '→'], get label() { return _t('翻頁模式：上一頁、下一頁'); } },
    { page: 'article', keys: ['Home', 'End'], get label() { return _t('翻頁模式：第一頁、最後一頁'); } },
    // v3.11.3：Article View 一律是預設鍵（不載 custom-shortcuts；網頁版 / App 由 main.js dispatchHostedCommand 接）
    { page: 'article', keys: (c) => [commandKey(Object.assign({}, c, { customShortcuts: null }), 'toggle-paged-mode')], get label() { return _t('切換翻頁模式'); } },
    // v3.11.3：搜尋內文（reader-find.js）。搜尋列裡 Enter 下一個、Shift+Enter 上一個、Esc 關閉
    { page: 'article', keys: ['F', '/'], get label() { return _t('搜尋內文（Enter 下一個、Shift+Enter 上一個）'); } },
    { page: 'article', keys: ['H'], get label() { return _t('把選取的文字畫成重點'); }, when: (c) => c.highlights && !c.readOnly },
    { page: 'article', keys: ['A'], get label() { return _t('封存這篇'); }, when: (c) => c.archivable && !c.readOnly },
    { page: 'article', keys: ['V'], get label() { return _t('在新分頁開啟原始網址'); } },
    { page: 'article', keys: ['I'], get label() { return _t('文章資訊（來源、標籤、資料夾）'); }, when: (c) => c.library && !c.readOnly },
    { page: 'article', keys: ['L'], get label() { return _t('編輯標籤'); }, when: (c) => c.library && !c.readOnly },
    { page: 'article', keys: ['D'], get label() { return _t('刪除這篇（移到垃圾桶，再按一次 D 確認）'); }, when: (c) => c.library && !c.readOnly },
    { page: 'article', keys: ['E'], get label() { return _t('編輯文章（修正翻譯等文字；Esc 取消、⌘S 儲存）'); }, when: (c) => c.library && !c.readOnly },
    { page: 'article', keys: ['Esc'], get label() { return _t('回到文章列表'); }, when: (c) => c.canExit },
    // v3.7.0 一般網站（擴充 content script，閱讀模式中）。keys 是函式＝依使用者設定算出（commandKey）
    { page: 'site', keys: (c) => [commandKey(c, 'toggle-reader-mode')], get label() { return _t('進入 / 退出閱讀模式'); } },
    { page: 'site', keys: (c) => [commandKey(c, 'send-to-readwise')], get label() { return _t('送到稍後閱讀服務'); } },
    { page: 'site', keys: (c) => [commandKey(c, 'toggle-paged-mode')], get label() { return _t('切換翻頁模式'); } },
    { page: 'site', keys: ['Space'], get label() { return _t('往下一個畫面（翻頁模式：下一頁）'); } },
    { page: 'site', keys: ['Shift', 'Space'], get label() { return _t('往上一個畫面（翻頁模式：上一頁）'); } },
    { page: 'site', keys: ['←', '→'], get label() { return _t('翻頁模式：上一頁、下一頁'); } },
    { page: 'site', keys: ['Home', 'End'], get label() { return _t('翻頁模式：第一頁、最後一頁'); } },
    { page: 'site', keys: ['Esc'], get label() { return _t('退出閱讀模式'); } },
    { page: null, keys: ['?'], get label() { return _t('顯示 / 關閉這份說明'); } }
  ];

  // v3.7.0：指令目前的按鍵（自訂優先，否則 manifest 預設；shortcut-utils.js 的 format / MANIFEST_DEFAULTS）
  function commandKey(ctx, command) {
    const SC = (ctx && ctx.shortcutUtils) || global.__JReadShortcuts;
    const custom = ctx && ctx.customShortcuts && ctx.customShortcuts[command];
    if (!SC || typeof SC.format !== 'function') return '';
    return SC.format(custom || (SC.MANIFEST_DEFAULTS && SC.MANIFEST_DEFAULTS[command])) || '';
  }
  function keysOf(item, ctx) {
    const k = typeof item.keys === 'function' ? item.keys(ctx) : item.keys;
    return (k || []).filter(Boolean);
  }

  function itemsFor(ctx) {
    const c = ctx || {};
    return SHORTCUTS.filter((s) => (s.page === null || s.page === c.page) && (typeof s.when !== 'function' || s.when(c))
      && keysOf(s, c).length > 0);
  }

  // ? 鍵：Shift+/ 在多數鍵盤是 '?'；有些配置 e.key 仍是 '/'，用 code 補判
  function isHelpKey(e) {
    if (!e || e.isComposing || e.keyCode === 229) return false;
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    return e.key === '?' || (e.shiftKey && e.code === 'Slash');
  }

  // 「焦點在可打字的元素裡」：單一資料源 NS.isTextInputTarget（看穿開放式 shadow root——文章資訊面板的
  // 輸入框在 shadow DOM 裡，e.target 只看得到 host；原本這裡另外看事件路徑的第一個元素）
  function isTypingTarget(t, win) {
    const N = (win && win.__JRead) || global.__JRead;
    return !!(N && typeof N.isTextInputTarget === 'function' && N.isTextInputTarget(t));
  }

  const CSS = `
    :host { all: initial; }
    .backdrop { position: fixed; inset: 0; z-index: 2147483640; background: rgba(0,0,0,.28);
      display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { box-sizing: border-box; width: min(440px, 100%); max-height: 80vh; overflow-y: auto;
      background: var(--bg); color: var(--fg); border-radius: 14px; padding: 18px 20px 14px;
      box-shadow: 0 12px 36px rgba(0,0,0,.24);
      font: 14px/1.5 system-ui, -apple-system, "PingFang TC", "Microsoft JhengHei", sans-serif; -webkit-font-smoothing: antialiased; }
    h2 { margin: 0 0 12px; font-size: 16px; font-weight: 700; }
    .row { display: flex; align-items: baseline; gap: 14px; padding: 7px 0; border-top: 1px solid var(--line); }
    .row:first-of-type { border-top: 0; }
    .keys { flex: 0 0 128px; display: flex; flex-wrap: wrap; gap: 4px; }
    kbd { display: inline-block; min-width: 22px; padding: 1px 7px; box-sizing: border-box; text-align: center;
      border: 1px solid var(--line); border-bottom-width: 2px; border-radius: 6px;
      font: 600 12px/18px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--fg); }
    .label { flex: 1 1 auto; }
    .foot { margin-top: 10px; font-size: 12px; color: var(--muted); }
  `;


  // opts：{ doc, win, getContext() → ctx }。回 { open, close, toggle, isOpen }
  function attach(opts) {
    const o = opts || {};
    const doc = o.doc;
    const win = o.win;
    if (!doc || !win || typeof o.getContext !== 'function') return null;
    let host = null;
    let shadow = null;
    let opened = false;

    function close() {
      if (!opened) return;
      opened = false;
      if (host) host.style.display = 'none';
    }
    function open() {
      const ctx = o.getContext() || {};
      if (!host || !host.isConnected) {
        host = doc.createElement('div');
        host.id = HOST_ID;
        host.style.cssText = 'all: initial; display: none;';
        shadow = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
        doc.documentElement.appendChild(host);
      }
      // 主題色正本 RC.pageThemeColors（文章資訊面板、確認框同一份；原本這裡自帶一份、少了 --link，
      // 2026-11-24 審核收斂）。reader-cache 在 article.html 比這支晚載入：用到時才讀
      const R = global.__JReadReaderCache || RC_MOD;
      const c = R && typeof R.pageThemeColors === 'function' ? R.pageThemeColors(win, doc)
        : (typeof o.colors === 'function' && o.colors())
        || { bg: '#ffffff', fg: '#1a1a1a', muted: 'rgba(26,26,26,0.62)', line: 'rgba(26,26,26,0.14)', link: '#1a73e8' };
      for (const k of ['bg', 'fg', 'muted', 'line', 'link']) host.style.setProperty('--' + k, c[k]);
      shadow.textContent = '';
      const style = doc.createElement('style');
      style.textContent = CSS;
      shadow.appendChild(style);
      const backdrop = doc.createElement('div');
      backdrop.className = 'backdrop';
      backdrop.addEventListener('pointerdown', (e) => {
        if (e.target !== backdrop) return;
        e.preventDefault();
        const DLG = global.__JReadReaderDialog; // 吞掉放手後補發的 click（review 2026-12-03 D-18）
        if (DLG && typeof DLG.swallowNextClick === 'function') DLG.swallowNextClick(doc);
        close();
      });
      const card = doc.createElement('div');
      card.className = 'card';
      card.setAttribute('role', 'dialog');
      card.setAttribute('aria-label', _t('快速鍵'));
      const h = doc.createElement('h2');
      h.textContent = _t('快速鍵');
      card.appendChild(h);
      for (const s of itemsFor(ctx)) {
        const row = doc.createElement('div');
        row.className = 'row';
        const keys = doc.createElement('span');
        keys.className = 'keys';
        for (const k of keysOf(s, ctx)) {
          const kbd = doc.createElement('kbd');
          kbd.textContent = k;
          keys.appendChild(kbd);
        }
        const label = doc.createElement('span');
        label.className = 'label';
        label.textContent = s.label;
        row.appendChild(keys);
        row.appendChild(label);
        card.appendChild(row);
      }
      const foot = doc.createElement('div');
      foot.className = 'foot';
      foot.textContent = _t('在輸入框裡打字時，這些按鍵不會觸發');
      card.appendChild(foot);
      backdrop.appendChild(card);
      shadow.appendChild(backdrop);
      host.style.display = 'block';
      opened = true;
    }
    function toggle() { if (opened) close(); else open(); }

    // window capture、載入時就註冊（比 Article View 的按鍵守門 main.js keyguard 早）
    win.addEventListener('keydown', (e) => {
      if (opened && e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation(); // Esc 只關說明，不要再退出閱讀模式 / 清空搜尋
        close();
        return;
      }
      if (!isHelpKey(e) || isTypingTarget(e.target, win)) return;
      // v3.7.0：一般網站只在閱讀模式開著時接（opts.enabled）；說明開著時照樣可以再按 ? 關掉
      if (!opened && typeof o.enabled === 'function' && !o.enabled()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      toggle();
    }, true);

    return { open, close, toggle, isOpen: () => opened };
  }

  // 頁面判定：Article View 有 #jr-status（模板內建），Feed 有 #jr-tabs
  function pageOf(doc) {
    if (doc.getElementById('jr-tabs')) return 'feed';
    if (doc.getElementById('jr-status') || doc.querySelector('[data-jread-reader-body]')) return 'article';
    return null;
  }

  // 頁面 bootstrap：讀設定判斷服務，條件在打開說明的當下才算（翻頁模式、文章是否已渲染等會變）
  // v3.7.0：一般網站（擴充 content script）。閱讀模式中才開；配色取閱讀卡片 / body 實際的底色與字色
  function initSite(doc) {
    const NS = global.__JRead;
    const browser = global.browser;
    if (!NS || NS.readerShortcuts) return;   // 重複注入保險
    let customShortcuts = {};
    const SC = global.__JReadShortcuts;
    const load = () => {
      try {
        Promise.resolve(browser.storage.sync.get({ customShortcuts: {} })).then((s) => {
          customShortcuts = SC && typeof SC.sanitizeTable === 'function' ? SC.sanitizeTable(s && s.customShortcuts) : ((s && s.customShortcuts) || {});
        }).catch(() => {});
      } catch (_) { /* */ }
    };
    load();
    try { browser.storage.onChanged.addListener((ch, area) => { if (area === 'sync' && ch.customShortcuts) load(); }); } catch (_) { /* */ }
    const opaque = (c) => c && c !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(c);
    NS.readerShortcuts = attach({
      doc, win: global,
      enabled: () => !!(NS.state && NS.state.active),
      getContext: () => ({ page: 'site', customShortcuts }),
      colors: () => {
        try {
          const card = (NS.state && NS.state.articleEl) || doc.body;
          let bg = global.getComputedStyle(card).backgroundColor;
          if (!opaque(bg)) bg = global.getComputedStyle(doc.body).backgroundColor;
          if (!opaque(bg)) bg = '#ffffff';
          const fg = global.getComputedStyle(card).color || '#1a1a1a';
          const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(fg);
          const rgb = m ? m[1] + ',' + m[2] + ',' + m[3] : '26,26,26';
          return { bg, fg, muted: 'rgba(' + rgb + ',0.62)', line: 'rgba(' + rgb + ',0.14)', link: '#1a73e8' };
        } catch (_) { return null; }
      }
    });
  }

  function init() {
    const doc = global.document;
    const PC = global.__JReadPopup;
    const RC = global.__JReadReaderCache;
    const browser = global.browser;
    if (!doc || !PC) return;
    // v3.7.0：不是 JRead 自己的閱讀頁（擴充 content script 在一般網站上）→ 一般網站模式
    // 判定同 floating-icon.js OWN_PAGE：沒有 background 的 host（App / 網頁版的頁面世界）整頁都是 JRead 的；擴充則要是
    // 擴充自己的 reader/ 頁面。不看 data-jread-page——網頁版上擴充的 content script（isolated world）也看得到那個標記，
    // 兩邊都接 ? 會一按就開了又關
    const NSG = global.__JRead;
    let ownPage = false;
    try {
      if (NSG && typeof NSG.isHostedRuntime === 'function' && NSG.isHostedRuntime()) ownPage = true;
      else if (global.__jreadHost || global.__jreadApp) ownPage = true;
      else {
        const base = browser && browser.runtime && browser.runtime.getURL ? browser.runtime.getURL('reader/') : '';
        ownPage = !!base && String(global.location.href).indexOf(base) === 0;
      }
    } catch (_) { ownPage = !!pageOf(doc); }
    if (!ownPage) { initSite(doc); return; }
    let service = 'readwise';
    try {
      Promise.resolve(browser.storage.sync.get(PC.serviceSettingsQuery({}))).then((s) => {
        const r = PC.resolveServiceCredentials(s || {});
        if (r && r.service) service = r.service;
      }).catch(() => {});
    } catch (_) { /* 讀不到就當 Readwise（只會少列 JReader 專屬鍵） */ }
    const host = global.__jreadHost;
    attach({
      doc, win: global,
      getContext: () => {
        const page = pageOf(doc);
        const readOnly = !!(host && host.readOnly);
        let tab = null;
        // v3.21.0：文章頁網址收短後 &tab= 不在網址上，讀 RC.articleTab（網址沒有就讀 history.state）
        try { tab = RC && typeof RC.articleTab === 'function' ? RC.articleTab(global) : new URLSearchParams(global.location.search).get('tab'); } catch (_) { tab = null; }
        const NS = global.__JRead;
        return {
          page,
          readOnly,
          library: typeof PC.supportsLibraryTools === 'function' && PC.supportsLibraryTools(service),
          highlights: typeof PC.supportsHighlights === 'function' && PC.supportsHighlights(service),
          archivable: !RC || typeof RC.isTabArchivable !== 'function' || RC.isTabArchivable(service, tab),
          canExit: !(NS && NS.state && NS.state.readerNoExit)
        };
      }
    });
  }

  const api = { attach, itemsFor, isHelpKey, pageOf, commandKey, keysOf, SHORTCUTS, HOST_ID };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderShortcuts = api;
    if (global.document) {
      if (global.document.readyState === 'loading') global.document.addEventListener('DOMContentLoaded', init);
      else init();
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
