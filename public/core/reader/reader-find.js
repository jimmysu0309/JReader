// JRead — Article View 搜尋內文（v3.11.3）
//
// Jimmy 2026-12-01「文章閱讀：請規劃搜尋內文功能」。裁定：
//   - 入口：右下角搜尋圓鈕（floating-icon.js find-fab，看到 NS.onReaderFind 才出現）、F 或 / 鍵（不接管 ⌘F）
//   - 搜尋列在畫面底部（從右下的圓鈕展開；手機大拇指按得到）：輸入框、「3 / 12」、上一個 / 下一個、關閉
//   - Enter 下一個、Shift+Enter 上一個、Esc 關閉；關閉後停在目前這個結果的位置（同瀏覽器的尋找）
//   - 三種環境都有：網頁版、iOS App、擴充自己的文章頁；公開分享頁也有。編輯文章時沒有
//
// 做法：
//   - 不動文章 DOM：結果用 CSS Custom Highlight API（CSS.highlights）標色，不插 <mark>——畫重點（reader-highlights
//     的 <mark>）、翻頁分頁、閱讀位置記憶都不受影響。不支援的瀏覽器（Safari < 17.2）退回把目前這個結果設成選取
//   - 比對：容器內的文字節點依文件順序串成一條字串，空白（含換行、nbsp）收成一個空格、不分大小寫；區塊元素之間
//     插分隔字元，跨段落不會接成一個詞。連結、粗體把一個詞切成好幾個文字節點也找得到。中文是子字串比對
//   - 看不到的文字（收合的摘要、display:none）不算結果
//   - 跳到結果：捲動模式捲到畫面中央（扣掉搜尋列）；翻頁模式跳到結果所在的那一頁（paged-mode pageOfRanges，
//     與退出錨點同一套量法）。翻頁模式螢幕鍵盤開著時，結果落在搜尋列或鍵盤後面（頁面捲不上來）→ 收鍵盤
//     （v3.11.5，Jimmy 2026-12-01 iPhone App 回報「下一個被搜尋列擋住」）
//   - iOS App：搜尋列開著期間請原生拿掉鍵盤上方的系統浮動列（↑↓✓），不然看起來像第二條搜尋列、鍵盤收起時還會
//     殘留蓋住搜尋列（v3.11.5）。開時拿掉、關時放回，不跟著聚焦 / 失焦切換（開著時文章頁沒有別的輸入框——編輯
//     文章會先關搜尋；鍵盤收起後再點搜尋框也不用等訊息來回）
//   - 文章內容變了（畫重點包 <mark>、圖片載入、重新排版）→ 下次比對 / 跳轉前重建索引
//   - 搜尋造成的跳轉不算閱讀進度（Jimmy 2026-12-01 裁定）：開 / 關時呼叫 position-memory holdForSearch——
//     進搜尋前的位置先存好、跳轉不寫本機記錄與外部進度；關閉後停在結果，使用者從那裡再翻頁 / 捲動才開始算
//
// 搜尋列掛 <html> 直下的 shadow DOM（同文章資訊面板：閱讀模式會藏 body 底下非主文的元素）。開著時 <html> 標
// data-jread-find-open：藏懸浮按鈕、翻頁頁碼與拖曳條（搜尋列佔了底部那條帶，計數就是位置）。
//
// dual export：module.exports 給 jsdom spec、window.__JReadReaderFind 給頁面。
(function (global) {
  'use strict';

  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const RC_MOD = typeof module !== 'undefined' && module.exports && typeof require === 'function' ? require('./reader-cache.js') : null;

  const HOST_ID = '__jread-find-host';
  const OPEN_ATTR = 'data-jread-find-open';
  const STYLE_ID = '__jread-find-style';
  const HL_ALL = 'jread-find';
  const HL_CUR = 'jread-find-current';
  const EDITING_ATTR = 'data-jread-editing';   // reader-edit.js 同名常數（編輯中不開搜尋）
  const MAX_MATCHES = 1000;
  const INPUT_DEBOUNCE_MS = 150;
  const KB_MIN_PX = 80;                         // = reader-library.js：visual viewport 矮這麼多才算螢幕鍵盤
  const BAR_H = 44;
  const BAR_MAX_W = 560;
  // 區塊元素：之間插分隔字元（BREAK），跨區塊的文字不會被當成連在一起
  const BLOCK_RE = /^(P|DIV|LI|UL|OL|DL|DT|DD|H[1-6]|BLOCKQUOTE|FIGURE|FIGCAPTION|PRE|TABLE|THEAD|TBODY|TFOOT|TR|TD|TH|CAPTION|SECTION|ARTICLE|ASIDE|HEADER|FOOTER|NAV|MAIN|DETAILS|SUMMARY|ADDRESS|HR|BR|HGROUP)$/;
  const SKIP_RE = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|MATH)$/;
  const BREAK = '\n';
  const WS_RE = /[\s 　]/;

  // 正規化一個字元：空白 → ' '、轉小寫（轉完長度變了的字元保持原樣，位置對照才不會錯）
  function normChar(ch) {
    if (WS_RE.test(ch)) return ' ';
    const lo = ch.toLowerCase();
    return lo.length === ch.length ? lo : ch;
  }
  // 查詢字串正規化：同一套規則、空白收成一個、去頭尾
  function normQuery(q) {
    let out = '';
    for (const ch of String(q == null ? '' : q)) {
      const c = normChar(ch);
      if (c === ' ' && (out === '' || out.endsWith(' '))) continue;
      out += c;
    }
    return out.replace(/ $/, '');
  }

  // 建索引：text＝正規化後的整條字串，map[i]＝{ node, offset }（第 i 個字元在哪個文字節點的哪個位置；分隔字元為 null）。
  // visible(el) 判斷元素看不看得到（jsdom spec 注入；頁面上看 getClientRects）
  function buildIndex(root, visible) {
    let text = '';
    const map = [];
    const isVisible = visible || defaultVisible;
    const visCache = new Map();
    const vis = (el) => {
      if (!el) return true;
      if (visCache.has(el)) return visCache.get(el);
      const v = isVisible(el);
      visCache.set(el, v);
      return v;
    };
    const pushBreak = () => {
      if (text && !text.endsWith(BREAK)) { text += BREAK; map.push(null); }
    };
    const walk = (n) => {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) {
          const v = c.nodeValue || '';
          if (!v || !vis(c.parentElement)) continue;
          for (let i = 0; i < v.length; i++) {
            const ch = normChar(v[i]);
            // 空白收成一個（分隔字元後面、字串開頭的空白也丟掉）
            if (ch === ' ' && (text === '' || text.endsWith(' ') || text.endsWith(BREAK))) continue;
            text += ch;
            map.push({ node: c, offset: i });
          }
        } else if (c.nodeType === 1) {
          const tag = (c.tagName || '').toUpperCase();
          if (SKIP_RE.test(tag)) continue;
          if (c.getAttribute && (c.hasAttribute('hidden') || c.getAttribute('aria-hidden') === 'true')) continue;
          const block = BLOCK_RE.test(tag);
          if (block) pushBreak();
          walk(c);
          if (block) pushBreak();
        }
      }
    };
    if (root) walk(root);
    return { text, map };
  }
  function defaultVisible(el) {
    try { return el.getClientRects().length > 0; } catch (_) { return true; }
  }

  // 找出所有結果：回 [{ start, end }]（index.text 的位置，end 不含）。不重疊、最多 MAX_MATCHES 個
  function findMatches(index, query) {
    const q = normQuery(query);
    const out = [];
    if (!q || !index || !index.text) return out;
    let from = 0;
    while (out.length < MAX_MATCHES) {
      const at = index.text.indexOf(q, from);
      if (at < 0) break;
      out.push({ start: at, end: at + q.length });
      from = at + q.length;
    }
    return out;
  }

  // 結果 → DOM Range（頭尾各自落在哪個文字節點）
  function rangeOf(doc, index, m) {
    const a = index.map[m.start];
    let b = null;
    for (let i = m.end - 1; i >= m.start && !b; i--) b = index.map[i];
    if (!a || !b) return null;
    const r = doc.createRange();
    try {
      r.setStart(a.node, a.offset);
      r.setEnd(b.node, b.offset + 1);
    } catch (_) { return null; }
    return r;
  }

  // 從哪一個結果開始：第一個落在「目前位置以後」的（同瀏覽器的尋找）。
  // pages：每個結果所在的頁（翻頁模式；捲動模式為 null），tops：每個結果相對視窗的 top（捲動模式）
  function pickStart(count, opts) {
    const o = opts || {};
    if (!count) return -1;
    if (Array.isArray(o.pages) && o.page != null) {
      const i = o.pages.findIndex((p) => p != null && p >= o.page);
      return i >= 0 ? i : 0;
    }
    if (Array.isArray(o.tops)) {
      const i = o.tops.findIndex((t) => t != null && t >= 0);
      return i >= 0 ? i : 0;
    }
    return 0;
  }

  // F 或 /：沒有修飾鍵、不在打字、不是組字中、不是長按
  function isFindKey(e, NS) {
    if (!e || e.type !== 'keydown' || e.repeat || e.isComposing || e.keyCode === 229) return false;
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    const slash = e.key === '/' && !e.shiftKey;
    const f = (e.key === 'f' || e.key === 'F') && !e.shiftKey;
    if (!slash && !f) return false;
    return !(NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target));
  }

  // 線條圖示（24 格，同懸浮按鈕的圖示語彙）。用 createElementNS 組、不走 innerHTML（Trusted Types 頁面會擋）
  const ICONS = {
    up: [['path', { d: 'M6 15l6-6 6 6' }]],
    down: [['path', { d: 'M6 9l6 6 6-6' }]],
    close: [['path', { d: 'M6 6l12 12M18 6L6 18' }]],
    search: [['circle', { cx: 10.5, cy: 10.5, r: 6.5 }], ['path', { d: 'M15.5 15.5L20 20' }]]
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function svg(doc, name) {
    const s = doc.createElementNS(SVG_NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of ICONS[name] || []) {
      const e = doc.createElementNS(SVG_NS, tag);
      for (const k of Object.keys(attrs)) e.setAttribute(k, String(attrs[k]));
      s.appendChild(e);
    }
    return s;
  }

  const CSS = `
    :host { all: initial; }
    .bar { position: fixed; z-index: 2147483620; box-sizing: border-box; height: ${BAR_H}px;
      display: flex; align-items: center; gap: 2px; padding: 0 4px 0 12px;
      background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: ${BAR_H / 2}px;
      box-shadow: 0 6px 24px rgba(0,0,0,.16);
      font: 15px/1.2 system-ui, -apple-system, "PingFang TC", "Microsoft JhengHei", sans-serif; -webkit-font-smoothing: antialiased; }
    .ico { flex: 0 0 auto; width: 17px; height: 17px; color: var(--muted); display: flex; }
    svg { width: 100%; height: 100%; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    /* iOS 聚焦字級小於 16px 的輸入框會放大整頁（同 reader.html 搜尋框） */
    input { flex: 1 1 auto; min-width: 0; height: 100%; border: 0; outline: 0; background: transparent; color: var(--fg);
      font-size: 16px; line-height: 1.2; font-family: inherit; padding: 0 6px; -webkit-appearance: none; appearance: none; }
    input::placeholder { color: var(--muted); }
    input::-webkit-search-cancel-button { display: none; }
    .count { flex: 0 0 auto; min-width: 44px; text-align: right; font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; padding-right: 4px; }
    .count.none { color: #d93025; }
    button { flex: 0 0 auto; width: 34px; height: 34px; border: 0; border-radius: 17px; padding: 8px; margin: 0;
      background: transparent; color: var(--fg); cursor: pointer; display: flex; align-items: center; justify-content: center;
      -webkit-tap-highlight-color: transparent; }
    button:hover, button:focus-visible { background: var(--line); outline: 0; }
    button:disabled { opacity: .35; cursor: default; background: transparent; }
  `;
  // 頁面層樣式：結果標色（::highlight 只能寫在文件樣式表）、搜尋列開著時藏懸浮按鈕與頁碼 / 拖曳條
  const PAGE_CSS =
    '::highlight(' + HL_ALL + ') { background-color: rgba(255, 196, 0, .38); }\n' +
    '::highlight(' + HL_CUR + ') { background-color: #ff9632; color: #000; }\n' +
    'html[' + OPEN_ATTR + '] #__jread-floating-host, html[' + OPEN_ATTR + '] #__jread-page-indicator,' +
    ' html[' + OPEN_ATTR + '] #__jread-scrub-track { display: none !important; }';

  // opts：{ doc, win, NS, container, RC?, edges?() → { side, bottom } }。回控制器；不能用回 null
  function attach(opts) {
    const o = opts || {};
    const { doc, win, NS, container } = o;
    if (!doc || !win || !container) return null;
    const RC = () => o.RC || global.__JReadReaderCache || RC_MOD;
    const HL = win.CSS && win.CSS.highlights && typeof win.Highlight === 'function' ? win.CSS.highlights : null;

    let opened = false;
    let hostEl = null;
    let bar = null;
    let input = null;
    let countEl = null;
    let prevBtn = null;
    let nextBtn = null;
    let index = null;
    let dirty = true;
    let matches = [];
    let ranges = [];
    let cur = -1;
    let query = '';
    let inputTimer = null;

    // 內容變了（畫重點、重新排版）→ 索引作廢
    try {
      new win.MutationObserver(() => { dirty = true; }).observe(container, { childList: true, subtree: true, characterData: true });
    } catch (_) { /* 非瀏覽器環境 */ }
    // 進編輯模式 → 收起搜尋
    try {
      new win.MutationObserver(() => {
        if (opened && doc.documentElement.hasAttribute(EDITING_ATTR)) close();
      }).observe(doc.documentElement, { attributes: true, attributeFilter: [EDITING_ATTR] });
    } catch (_) { /* */ }

    function ensurePageStyle() {
      if (doc.getElementById(STYLE_ID)) return;
      const s = doc.createElement('style');
      s.id = STYLE_ID;
      s.textContent = PAGE_CSS;
      (doc.head || doc.documentElement).appendChild(s);
    }

    function edges() {
      try { if (typeof o.edges === 'function') { const e = o.edges(); if (e) return e; } } catch (_) { /* */ }
      const F = NS && NS.floating;
      try { if (F && typeof F.articleFabEdges === 'function') return F.articleFabEdges(); } catch (_) { /* */ }
      return { side: 12, bottom: 12 };
    }
    const SAFE_BOTTOM_CSS = 'max(env(safe-area-inset-bottom, 0px), var(--__jread-app-safe-bottom, 0px))';
    let kbLift = 0;
    let kbOpen = false;   // 螢幕鍵盤開著（syncKeyboard 量）
    function place() {
      if (!bar) return;
      const ed = edges();
      const side = Math.max(4, Number(ed.side) || 12);
      bar.style.left = 'auto';
      bar.style.right = side + 'px';
      bar.style.width = 'min(' + BAR_MAX_W + 'px, calc(100vw - ' + (side * 2) + 'px))';
      // 鍵盤開著：貼在鍵盤正上方，不墊底部安全區域。iOS 自己把畫面往上推的時候（鍵盤收起後再點搜尋框）差值是 0，
      // 照沒鍵盤的位置放會多墊 Home 指示條那段（App 34pt），搜尋列和鍵盤之間空一截（同 reader-library v3.2.3）
      const kbUp = kbLift > 0 || kbOpen;
      bar.style.bottom = kbUp ? (kbLift + 8) + 'px' : 'calc(' + (Number(ed.bottom) || 0) + 'px + ' + SAFE_BOTTOM_CSS + ')';
    }
    function applyTheme() {
      if (!hostEl) return;
      let c = null;
      try { const R = RC(); c = R && typeof R.pageThemeColors === 'function' ? R.pageThemeColors(win, doc) : null; } catch (_) { c = null; }
      const v = c || { bg: '#ffffff', fg: '#1a1a1a', muted: 'rgba(26,26,26,.62)', line: 'rgba(26,26,26,.14)' };
      hostEl.style.setProperty('--bg', v.bg);
      hostEl.style.setProperty('--fg', v.fg);
      hostEl.style.setProperty('--muted', v.muted);
      hostEl.style.setProperty('--line', v.line);
    }

    function mkBtn(name, label, onClick) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = name;
      b.setAttribute('aria-label', label);
      b.title = label;
      b.appendChild(svg(doc, name));
      b.addEventListener('mousedown', (e) => e.preventDefault()); // 點按鈕不搶走輸入框焦點（鍵盤不收）
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(); });
      return b;
    }
    function ensureHost() {
      if (hostEl && hostEl.isConnected) return;
      hostEl = doc.createElement('div');
      hostEl.id = HOST_ID;
      hostEl.style.cssText = 'all: initial; display: none;';
      const shadow = hostEl.attachShadow ? hostEl.attachShadow({ mode: 'open' }) : hostEl;
      if (NS && typeof NS.injectShadowCss === 'function' && hostEl.attachShadow) NS.injectShadowCss(shadow, CSS);
      else { const st = doc.createElement('style'); st.textContent = CSS; shadow.appendChild(st); }
      bar = doc.createElement('div');
      bar.className = 'bar';
      bar.setAttribute('role', 'search');
      const ico = doc.createElement('span');
      ico.className = 'ico';
      ico.appendChild(svg(doc, 'search'));
      input = doc.createElement('input');
      input.type = 'search';
      input.placeholder = _t('搜尋內文');
      input.setAttribute('aria-label', _t('搜尋內文'));
      input.setAttribute('enterkeyhint', 'search');
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.addEventListener('input', () => {
        if (inputTimer) win.clearTimeout(inputTimer);
        inputTimer = win.setTimeout(() => { inputTimer = null; search(input.value); }, INPUT_DEBOUNCE_MS);
      });
      input.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          // 打完立刻按 Enter：還在等 debounce 的那次先做
          if (inputTimer) { win.clearTimeout(inputTimer); inputTimer = null; search(input.value); return; }
          if (normQuery(input.value) !== normQuery(query)) { search(input.value); return; }
          step(e.shiftKey ? -1 : 1);
        }
      });
      countEl = doc.createElement('span');
      countEl.className = 'count';
      countEl.setAttribute('aria-live', 'polite');
      prevBtn = mkBtn('up', _t('上一個（Shift+Enter）'), () => step(-1));
      nextBtn = mkBtn('down', _t('下一個（Enter）'), () => step(1));
      const closeBtn = mkBtn('close', _t('關閉（Esc）'), () => close());
      bar.append(ico, input, countEl, prevBtn, nextBtn, closeBtn);
      shadow.appendChild(bar);
      doc.documentElement.appendChild(hostEl);
    }

    // ---- 比對與標色 ----
    function ensureIndex() {
      if (!dirty && index) return;
      index = buildIndex(container, o.visible);
      dirty = false;
    }
    function clearMarks() {
      if (HL) { try { HL.delete(HL_ALL); HL.delete(HL_CUR); } catch (_) { /* */ } }
    }
    function paint() {
      clearMarks();
      if (!HL || !ranges.length) return;
      try {
        HL.set(HL_ALL, new win.Highlight(...ranges.filter(Boolean)));
        if (ranges[cur]) HL.set(HL_CUR, new win.Highlight(ranges[cur]));
      } catch (_) { /* */ }
    }
    function updateCount() {
      if (!countEl) return;
      const has = normQuery(query) !== '';
      countEl.textContent = !has ? '' : (matches.length ? (cur + 1) + ' / ' + matches.length + (matches.length >= MAX_MATCHES ? '+' : '') : '0');
      countEl.classList.toggle('none', has && !matches.length);
      if (prevBtn) prevBtn.disabled = matches.length < 2;
      if (nextBtn) nextBtn.disabled = matches.length < 2;
    }
    function pm() {
      const P = NS && NS.pagedMode;
      return P && typeof P.isInstalled === 'function' && P.isInstalled() ? P : null;
    }
    function search(q) {
      query = String(q == null ? '' : q);
      ensureIndex();
      matches = findMatches(index, query);
      ranges = matches.map((m) => rangeOf(doc, index, m));
      cur = -1;
      if (matches.length) {
        const P = pm();
        const pos = P && typeof P.getPosition === 'function' ? P.getPosition() : null;
        if (P && pos && typeof P.pageOfRanges === 'function') {
          cur = pickStart(matches.length, { pages: P.pageOfRanges(ranges), page: pos.idx });
        } else {
          const tops = ranges.map((r) => { try { const b = r && r.getBoundingClientRect(); return b ? b.top : null; } catch (_) { return null; } });
          cur = pickStart(matches.length, { tops });
        }
      }
      paint();
      updateCount();
      if (cur >= 0) reveal();
    }
    function step(d) {
      if (!matches.length) return;
      if (dirty) {   // 內容變了：同一個查詢重找，盡量留在同一個序號
        const keep = cur;
        ensureIndex();
        matches = findMatches(index, query);
        ranges = matches.map((m) => rangeOf(doc, index, m));
        cur = Math.min(Math.max(keep, 0), matches.length - 1);
        if (!matches.length) { cur = -1; paint(); updateCount(); return; }
      }
      cur = (cur + d + matches.length) % matches.length;
      paint();
      updateCount();
      reveal();
    }
    // 把目前這個結果帶進畫面
    function reveal() {
      const r = ranges[cur];
      if (!r) return;
      if (!HL) {   // 沒有 Highlight API：目前這個結果設成選取，至少看得到在哪
        try { const sel = win.getSelection(); sel.removeAllRanges(); sel.addRange(r.cloneRange()); } catch (_) { /* */ }
      }
      const P = pm();
      if (P && typeof P.pageOfRanges === 'function' && typeof P.goToPage === 'function') {
        const p = P.pageOfRanges([r])[0];
        const pos = typeof P.getPosition === 'function' ? P.getPosition() : null;
        if (p != null && (!pos || pos.idx !== p)) P.goToPage(p);
        // 螢幕鍵盤開著時，搜尋列墊在鍵盤上方、蓋在頁面中段，頁面又捲不上來：結果落在搜尋列或鍵盤後面（或被推出
        // 畫面上緣）就收鍵盤，搜尋列回到底部（頁碼那條帶）、整頁露出來。結果看得到就不動，繼續打字
        if (kbOpen && hiddenBehindBar(r)) { try { input.blur(); } catch (_) { /* */ } }
        return;
      }
      let b = null;
      try { b = r.getBoundingClientRect(); } catch (_) { b = null; }
      if (!b) return;
      const band = visibleBand();
      const top = band.top + 8;
      const bottom = band.bottom - 8;
      if (b.top >= top && b.bottom <= bottom) return;   // 已經在畫面裡，不動
      const target = (win.scrollY || 0) + b.top - top - Math.max(0, (bottom - top - b.height) / 2);
      try { win.scrollTo({ top: Math.max(0, target), behavior: 'auto' }); } catch (_) { win.scrollTo(0, Math.max(0, target)); }
    }

    // 看得到結果的那一段（與 getBoundingClientRect 同一套座標）：下緣＝搜尋列上緣；上緣在鍵盤開著時從搜尋列往上推
    // 一個可視高度（搜尋列貼在鍵盤正上方 8px）。不用 visualViewport.offsetTop：鍵盤收起後再點搜尋框，iOS 把畫面
    // 往上推、版面高度也縮掉，offsetTop 跟元素座標對不上（模擬器實測看得到的結果被判成在畫面上面）
    function visibleBand() {
      const vh = win.innerHeight || 0;
      if (!bar) return { top: 0, bottom: vh };
      const br = bar.getBoundingClientRect();
      const vv = win.visualViewport;
      const kbUp = kbLift > 0 || kbOpen;
      const top = kbUp && vv ? br.bottom + 8 - vv.height : 0;
      return { top, bottom: Math.min(vh || br.top, br.top) };
    }
    // 鍵盤開著時結果看不看得到：下緣碰到搜尋列（或更下面的鍵盤），或上緣被推出畫面
    function hiddenBehindBar(r) {
      if (!bar) return false;
      let b = null;
      try { b = r.getBoundingClientRect(); } catch (_) { b = null; }
      if (!b) return false;
      const band = visibleBand();
      return b.top < band.top + 4 || b.bottom > band.bottom - 4;
    }

    // iOS App：請原生拿掉 / 放回鍵盤上方的系統浮動列（jreader-app-shim hideInputAccessory）。其他環境沒有這支，不做事
    let accessoryHidden = false;
    function setAccessoryHidden(on) {
      const v = !!on;
      if (v === accessoryHidden) return;
      const app = win.__jreadApp;
      if (!app || typeof app.hideInputAccessory !== 'function') return;
      accessoryHidden = v;
      try { app.hideInputAccessory(v); } catch (_) { /* */ }
    }

    // 搜尋造成的跳轉不算閱讀進度（Jimmy 2026-12-01 選「跳轉不算進度」）：開時位置記憶先存好進搜尋前的位置、
    // 之後不寫；關時畫面停在結果，使用者從那裡再動才開始算（position-memory.js holdForSearch）
    function holdPosition(on) {
      const PMem = NS && NS.positionMemory;
      if (PMem && typeof PMem.holdForSearch === 'function') { try { PMem.holdForSearch(on); } catch (_) { /* */ } }
    }

    // ---- 開 / 關 ----
    function open() {
      if (doc.documentElement.hasAttribute(EDITING_ATTR)) return false;
      ensurePageStyle();
      ensureHost();
      applyTheme();
      place();
      hostEl.style.display = 'block';
      if (!opened) {
        opened = true;
        holdPosition(true);
        doc.documentElement.setAttribute(OPEN_ATTR, '');
        try { win.dispatchEvent(new win.CustomEvent('jread:find', { detail: { open: true } })); } catch (_) { /* */ }
        // 重新打開：上次的字還在就重新標色（內容可能變了）
        if (normQuery(input.value)) search(input.value);
      }
      setAccessoryHidden(true);   // 聚焦之前先送，浮動列才不會先冒出來再消失
      try { input.focus({ preventScroll: true }); input.select(); } catch (_) { /* */ }
      return true;
    }
    function close() {
      if (!opened) return;
      opened = false;
      if (inputTimer) { win.clearTimeout(inputTimer); inputTimer = null; }
      // 沒有 Highlight API 時目前結果是用選取標的：關閉時收掉，不留一段選取在文章上（review 2026-12-03 E-15）
      if (!HL && ranges.length) { try { win.getSelection().removeAllRanges(); } catch (_) { /* */ } }
      clearMarks();
      if (hostEl) hostEl.style.display = 'none';
      doc.documentElement.removeAttribute(OPEN_ATTR);
      holdPosition(false);
      kbLift = 0;
      kbOpen = false;
      try { if (doc.activeElement === hostEl && input) input.blur(); } catch (_) { /* */ }
      setAccessoryHidden(false);
      try { win.dispatchEvent(new win.CustomEvent('jread:find', { detail: { open: false } })); } catch (_) { /* */ }
    }
    function toggle() { if (opened) close(); else open(); }

    // ---- 按鍵：F / / 打開；Esc 收起（搜尋列開著時，不讓 Esc 退回清單）----
    // window capture、在進場（keyguard、main.js Esc 退出）之前註冊
    win.addEventListener('keydown', (e) => {
      if (opened && e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
        return;
      }
      if (!isFindKey(e, NS)) return;
      if (NS && NS.imageViewer && typeof NS.imageViewer.isOpen === 'function' && NS.imageViewer.isOpen()) return;
      if (!(NS && NS.state && NS.state.active)) return;
      if (doc.documentElement.hasAttribute(EDITING_ATTR)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      open();
    }, true);

    // ---- iOS 螢幕鍵盤（同 reader-library.js 的量法）：搜尋框聚焦時把搜尋列墊到鍵盤正上方 ----
    const vv = win.visualViewport;
    function inputFocused() {
      try { return !!hostEl && doc.activeElement === hostEl && hostEl.shadowRoot && hostEl.shadowRoot.activeElement === input; } catch (_) { return false; }
    }
    // 沒聚焦時的版面高度（判斷「鍵盤開著」的基準）。iOS App 鍵盤收起後再點搜尋框，WebView 會把版面高度
    // （innerHeight）也縮成鍵盤上方那段（模擬器實測 812 → 477，與 visualViewport 同高），只拿 innerHeight 比
    // 就判斷成沒鍵盤 → 搜尋列照沒鍵盤的位置多墊安全區域、和鍵盤之間空一截（v3.11.5）
    let baseH = win.innerHeight || 0;
    function syncKeyboard() {
      let lift = 0;
      let open = false;
      const focused = opened && inputFocused();
      if (!focused) baseH = win.innerHeight || baseH;
      if (focused && vv && !(vv.scale > 1.01)) {
        const ih = win.innerHeight || 0;
        open = Math.max(ih, baseH) - vv.height >= KB_MIN_PX;
        // 墊高不看門檻：接實體鍵盤（iPad 巧控鍵盤、模擬器）時 iOS 只留一條約 68px 的浮動列（↑↓✓），不到「螢幕鍵盤」
        // 門檻，但一樣蓋住底部的搜尋列（模擬器截圖實證）。只要搜尋框聚焦、底部有東西擋著就墊上去
        lift = Math.max(0, Math.round(ih - (vv.height + vv.offsetTop)));
      }
      if (lift !== kbLift || open !== kbOpen) { kbLift = lift; kbOpen = open; place(); }
    }
    // 鍵盤開著時滑動內文（翻頁、捲動）就收鍵盤（同 reader-library.js v3.2.4：iOS 26 鍵盤開著時捲動，底部 fixed 的
    // 列會被系統來回移動、網頁端追不上）。搜尋字與結果留著；在搜尋列裡滑不算
    doc.addEventListener('touchmove', (e) => {
      if (!kbOpen || !hostEl || e.target === hostEl) return;
      try { input.blur(); } catch (_) { /* */ }
    }, { passive: true, capture: true });
    if (vv && typeof vv.addEventListener === 'function') {
      vv.addEventListener('resize', syncKeyboard);
      vv.addEventListener('scroll', syncKeyboard);
    }
    win.addEventListener('focusin', syncKeyboard, true);
    win.addEventListener('focusout', () => win.setTimeout(syncKeyboard, 0), true);
    win.addEventListener('resize', () => { syncKeyboard(); if (opened) place(); });

    const api = { open, close, toggle, isOpen: () => opened, search, step, current: () => cur, count: () => matches.length,
      ranges: () => ranges.slice() };
    // 右下角搜尋圓鈕（floating-icon.js）看到這個掛鉤才出現；圓鈕平常被沉浸閱讀藏著，顯示時才對一次
    if (NS) NS.onReaderFind = toggle;
    return api;
  }

  const api = { attach, buildIndex, findMatches, rangeOf, normQuery, pickStart, isFindKey,
    HOST_ID, OPEN_ATTR, HL_ALL, HL_CUR, MAX_MATCHES, BREAK };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.__JReadReaderFind = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
