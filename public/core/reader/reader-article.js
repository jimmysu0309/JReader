// JRead — Reader article（v1.0.22）
//
// article.html?id=<docId>（擴充自有頁）：抓 Readwise 單篇文件（withHtmlContent=
// true），用 html_content 建合成 <article> 容器，呼叫 NS.enterFromContainer 套
// JRead 閱讀版型（重用真 styler / positionMemory，單一資料源）。退出（ESC /
// floating-icon 短按）經 NS.onReaderExit 導回 reader.html feed。
//
// 文章間切換一律整頁載入（feed 的卡片連結是 article.html?id=，退出回 reader.html）
// ——讓 positionMemory 的 spaRouteKey(location.href) 每篇一把乾淨 key。
//
// 純函式（sanitize / buildArticleContainer）dual export 供 jsdom spec 測；init()
// 只在擴充頁環境跑。
(function (global) {
  'use strict';

  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  // jsdom spec（module 環境）用；頁面上 reader-cache.js 比這支早載入、走 global.__JReadReaderCache
  const RC_MOD = typeof module !== 'undefined' && module.exports && typeof require === 'function' ? require('./reader-cache.js') : null;

  // 清理 html_content。v1.7.44（X1）：denylist 改 allowlist——article.html 是
  // 擴充頁（有 storage 憑證 + fetch 權限），MV3 預設 CSP 只是兜底層（Safari
  // 轉換 / 未來 CSP 調整都可能讓它裸奔），sanitizer 必須自足。舊 denylist 的
  // 已知缺口（v1.7.38 全面 review X1）：
  //   - `<form action="javascript:">` 沒擋（action 不在 URL 屬性清單）
  //   - SVG SMIL（<animate>）可事後把 href 改回 javascript:
  //   - 未知標籤 / 屬性全數放行，新攻擊面出現即漏
  // Allowlist 三層：
  //   1. 標籤：EXCISE（主動內容 / 表單 / svg / math——文章內容幾乎用不到，
  //      整棵移除；svg/math 同時是 mXSS 與 SMIL 載體）→ ALLOWED（語意內容
  //      標籤，保留）→ 其餘未知標籤 unwrap（拆殼保留子內容，custom element /
  //      舊式標籤不掉字）
  //   2. 屬性：只留內容語意屬性 + data-*（data-jread* 除外——不讓內容預埋
  //      jread 內部 marker 干擾 cleaner/styler）；on* 與其餘未知屬性一律剝除
  //   3. URL：href/src/srcset 去控制字元後含 javascript:/vbscript: 即移除屬性
  // id 保留（footnote 錨點跳轉需要）但 '__' 前綴移除（防與 jread 注入 UI 的
  // id 衝突 / DOM clobbering 指向內部節點）。
  const SANITIZE_EXCISE_TAGS = new Set([
    'script', 'style', 'iframe', 'link', 'meta', 'base', 'object', 'embed',
    'noscript', 'svg', 'math', 'form', 'input', 'button', 'select', 'textarea',
    'option', 'optgroup', 'template', 'slot', 'dialog', 'canvas', 'map', 'area',
    'frame', 'frameset', 'applet', 'portal'
  ]);
  const SANITIZE_ALLOWED_TAGS = new Set([
    'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote',
    'br', 'caption', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details',
    'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'i', 'img',
    'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'picture', 'pre',
    'q', 'rp', 'rt', 'ruby', 's', 'samp', 'section', 'small', 'source', 'span',
    'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th',
    'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr', 'audio', 'video', 'track'
  ]);
  const SANITIZE_ALLOWED_ATTRS = new Set([
    'href', 'src', 'srcset', 'sizes', 'alt', 'title', 'width', 'height',
    'loading', 'decoding', 'colspan', 'rowspan', 'span', 'datetime', 'lang',
    'dir', 'start', 'reversed', 'type', 'media', 'poster', 'controls',
    'preload', 'kind', 'srclang', 'label', 'cite', 'target', 'rel', 'class', 'id'
  ]);
  // 2026-10-07 review F-13：poster 也是 URL 載體（video 海報），一併過 URL 檢查
  const SANITIZE_URL_ATTRS = new Set(['href', 'src', 'srcset', 'poster']);
  // 控制字元 + 空白（"java\tscript:" 這類繞法要擋）；用 RegExp 建構避免字面
  // 值在編輯工具鏈被實體化成控制字元
  const SANITIZE_CTRL_RE = new RegExp('[\\u0000-\\u0020]', 'g');
  // F-13：資源載入屬性（src / srcset / poster）改 scheme **白名單**——只放行
  // https: / http: / data:image/ 與無 scheme 的相對路徑（相對路徑解析到擴充頁
  // origin、頂多 404）；黑名單只擋 javascript: / vbscript: 會怕新 scheme。href
  // 維持黑名單（mailto: / tel: 等合法連結 scheme 太多，列不完）。Readwise
  // html_content 與 Instapaper get_text 的圖片 URL 實務上都是絕對 URL
  //（save 端 `absolutizeResourceUrls` 已轉過），白名單對正常內容零影響。
  const SANITIZE_RESOURCE_ATTRS = new Set(['src', 'srcset', 'poster']);
  const SANITIZE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/;
  function resourceUrlAllowed(v) {
    const s = String(v || '').replace(SANITIZE_CTRL_RE, '').toLowerCase();
    if (!s) return true;
    if (!SANITIZE_SCHEME_RE.test(s)) return true;           // 相對 / 協定相對（//host）
    return s.startsWith('https:') || s.startsWith('http:') || s.startsWith('data:image/');
  }

  // 回傳承載已清理內容的 off-DOM 容器 div。buildArticleContainer 直接搬移其
  // 子節點——不走「serialize 成字串再二次 innerHTML parse」（兩次 parse 的
  // 語境差是 mXSS 的典型載體）。
  //
  // v2.4.11（2026-11-15 review D-01）：parse 一律在 inert 文件上做。原本在現行文件
  // 的 off-DOM div 上設 innerHTML——off-DOM 不等於 inert：<img> 照樣開始載入、on*
  // handler 照樣編譯，error / load 事件事後觸發。主迴圈對「留下來的元素」同步剝
  // 屬性所以安全，但 EXCISE 整棵移除的子樹（<form><img onerror>）因
  // `!tmp.contains(el)` 跳過、屬性原封不動，handler 仍會跑（Playwright WebKit /
  // Chromium probe 實證兩引擎都觸發）。擴充頁有 MV3 CSP 擋 inline handler，但
  // iOS App 以 jread-app:// 載同一頁時沒有預設 CSP。inert 文件（無 browsing
  // context）不載資源、不跑 script、不編譯 handler；清完的節點由呼叫端
  // appendChild 進現行文件時自動 adopt，此刻 on* 已全數剝除。
  function inertContainer(html, document) {
    const impl = document.implementation;
    const inert = (impl && typeof impl.createHTMLDocument === 'function')
      ? impl.createHTMLDocument('') : null;
    // 退化環境（無 createHTMLDocument）才退回現行文件——所有支援的瀏覽器與 jsdom 都有
    const tmp = (inert || document).createElement('div');
    tmp.innerHTML = String(html || '');
    return tmp;
  }
  function sanitizeDom(html, document) {
    return sanitizeInPlace(inertContainer(html, document));
  }
  // v3.10.0：原地清理（拆出來給 buildArticleContainer 的 keepSource：清理前先複製原稿、記下元素對應）
  function sanitizeInPlace(tmp) {
    for (const el of Array.from(tmp.querySelectorAll('*'))) {
      if (!tmp.contains(el)) continue; // 祖先已被整棵移除
      const tag = el.localName;
      if (SANITIZE_EXCISE_TAGS.has(tag)) { el.remove(); continue; }
      if (!SANITIZE_ALLOWED_TAGS.has(tag)) {
        // unwrap：保留子內容、拆掉元素本身（子節點在快照序列內、繼續被檢查）
        const parent = el.parentNode;
        if (parent) {
          while (el.firstChild) parent.insertBefore(el.firstChild, el);
          el.remove();
        }
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const isSafeData = name.startsWith('data-') && !name.startsWith('data-jread');
        if (!SANITIZE_ALLOWED_ATTRS.has(name) && !isSafeData) { el.removeAttribute(attr.name); continue; }
        if (name === 'id' && String(attr.value).startsWith('__')) { el.removeAttribute(attr.name); continue; }
        if (SANITIZE_URL_ATTRS.has(name)) {
          const v = String(attr.value || '').replace(SANITIZE_CTRL_RE, '').toLowerCase();
          if (v.indexOf('javascript:') !== -1 || v.indexOf('vbscript:') !== -1) { el.removeAttribute(attr.name); continue; }
          if (SANITIZE_RESOURCE_ATTRS.has(name)) {
            // srcset 逐個 candidate 檢查（"url 2x, url 800w"）
            const urls = name === 'srcset'
              ? String(attr.value || '').split(',').map(c => c.trim().split(/\s+/)[0])
              : [attr.value];
            if (!urls.every(resourceUrlAllowed)) el.removeAttribute(attr.name);
          }
        }
      }
    }
    return tmp;
  }

  // 字串版（dual export 供 spec 與外部呼叫端；內部組裝走 sanitizeDom 搬節點）
  function sanitizeHtml(html, document) {
    return sanitizeDom(html, document).innerHTML;
  }

  // v3.5.6：摘要折疊。屬性是唯一的選擇器（styler 不認得，靠 inline 樣式）
  const SUMMARY_ATTR = 'data-jread-reader-summary';
  const SUMMARY_OPEN_KEY = 'readerSummaryOpen';
  // 「摘要」字樣用到時才查（_t），介面語言在載入後才確定
  const SUMMARY_LABEL = () => _t('摘要');
  const normText = (t) => String(t || '').replace(/\s+/g, '').toLowerCase();
  // 要放的摘要文字；沒有、或跟標題 / 主文開頭重複就回 ''（純函式，spec 直接測）。
  // 重複＝摘要（去空白）前 60 字出現在主文開頭 600 字裡——Readwise 沒摘要時常拿第一段頂上
  function summaryForHeader(doc, bodyRoot) {
    const raw = doc && typeof doc.summary === 'string' ? doc.summary.trim() : '';
    if (!raw) return '';
    const sum = normText(raw);
    if (!sum) return '';
    if (doc.title && normText(doc.title) === sum) return '';
    const head = normText(bodyRoot && bodyRoot.textContent ? bodyRoot.textContent.slice(0, 1200) : '').slice(0, 600);
    if (head && head.indexOf(sum.slice(0, 60)) !== -1) return '';
    return raw;
  }
  // 摘要分段：換行切開、去掉空白段（純函式，spec 直接測）
  function summaryParagraphs(text) {
    return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }
  function setSummaryOpen(block, open) {
    if (!block) return;
    const toggle = block.firstChild;
    const body = block.lastChild;
    block.setAttribute(SUMMARY_ATTR, open ? 'open' : 'closed');
    if (toggle) {
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      const arrow = toggle.lastChild;
      if (arrow) arrow.style.transform = open ? 'rotate(90deg)' : 'none';
    }
    if (body) body.style.display = open ? 'block' : 'none';
  }
  // 結構：<div data-jread-reader-summary="open|closed"><div role=button>摘要 ›</div><div>摘要文字</div></div>。
  // 不用 <button>（文章頁不載 cleaner；限制來自 sanitizer 與 styler 對互動元素的處理）、不用 <details>（styler / 翻頁模組沒處理它的展開重排）。
  // 樣式全 inline：字級 0.85em、淡字色（currentColor 降透明度，四主題通用）
  function buildSummaryBlock(document, text, open) {
    const block = document.createElement('div');
    block.style.cssText = 'margin: 0.6em 0 1.2em; font-size: 0.85em; line-height: 1.6;';
    const toggle = document.createElement('div');
    toggle.setAttribute('role', 'button');
    toggle.setAttribute('tabindex', '0');
    toggle.setAttribute('data-jread-summary-toggle', '');
    // 「摘要」置中、比摘要內文再小一號（Jimmy 2026-11-26）。整行 block＋文字置中：翻頁模式會把卡片內的 inline 盒
    // 改寫成 display: block !important（Playwright 實測），用 block 排版兩種模式長得一樣
    toggle.style.cssText = 'display: block; text-align: center; font-size: 0.8em; cursor: pointer; opacity: 0.62; ' +
      'user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent;';
    toggle.appendChild(document.createTextNode(SUMMARY_LABEL()));
    const arrow = document.createElement('span');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '›';
    arrow.style.cssText = 'display: inline-block; margin-left: 0.3em; transition: transform 0.15s; font-size: 1.15em; line-height: 1;';
    toggle.appendChild(arrow);
    const body = document.createElement('div');
    body.setAttribute('data-jread-summary-text', '');
    // 不用左線＋縮排：styler 進場會把 div 的 padding 改寫成 0 !important、左線也被蓋掉（Playwright 實測），
    // 靠淡色＋小字（外層 0.85em）跟內文區隔
    body.style.cssText = 'margin-top: 0.3em; opacity: 0.75;';
    // 每段開頭一個項目符號（Jimmy 2026-11-28「摘要開頭請加入項目符號」，多段選每段各一個）：換行分段、
    // 每段一個 <li>，清單的 outside 標記讓換行的字對齊在點的後面
    const ul = document.createElement('ul');
    ul.style.cssText = 'margin: 0; padding-left: 1.2em; list-style: disc outside;';
    for (const para of summaryParagraphs(text)) {
      const li = document.createElement('li');
      // v3.8.7：字級、行高跟著外層（0.85em）。styler 的內文字級規則（BODY_TEXT_SEL）命中所有 li、
      // 寫的是使用者字級 !important，外層的 0.85em 傳不下來——v3.7.14 改成清單後摘要變得跟內文一樣大
      //（Jimmy 2026-11-30）。inline !important 蓋得過樣式表 !important；這是自己建的元素，不走登記簿
      li.style.cssText = 'margin: 0.15em 0; font-size: inherit !important; line-height: inherit !important;';
      li.textContent = para;
      ul.appendChild(li);
    }
    body.appendChild(ul);
    block.appendChild(toggle);
    block.appendChild(body);
    setSummaryOpen(block, open);
    return block;
  }
  // 點「摘要」切換、寫回 storage.sync（所有文章共用一個狀態，Jimmy 2026-11-26 選共用），翻頁模式重新分頁。
  // 讀設定是非同步的：建容器時先收合，讀到「展開」再打開（進場排版前就完成，翻頁模組另外 refresh 一次保險）。
  // 點擊 preventDefault＋stopPropagation：沉浸閱讀（reader-immersive）與畫重點的 click 都不吃這一下
  function attachSummaryToggle(container, ctx, deps) {
    const d = deps || {};
    const block = container && container.querySelector ? container.querySelector('[' + SUMMARY_ATTR + ']') : null;
    if (!block) return null;
    const toggle = block.firstChild;
    const storage = d.storage || (global.browser && global.browser.storage && global.browser.storage.sync);
    const NS = ctx && ctx.NS;
    const relayout = () => {
      const pm = NS && NS.pagedMode;
      try { if (pm && typeof pm.isInstalled === 'function' && pm.isInstalled() && typeof pm.refresh === 'function') pm.refresh(); } catch (_) { /* */ }
    };
    const isOpen = () => block.getAttribute(SUMMARY_ATTR) === 'open';
    let touched = false;
    const flip = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      touched = true;
      const next = !isOpen();
      setSummaryOpen(block, next);
      relayout();
      try { if (storage && typeof storage.set === 'function') Promise.resolve(storage.set({ [SUMMARY_OPEN_KEY]: next })).catch(() => {}); } catch (_) { /* */ }
    };
    toggle.addEventListener('click', flip);
    toggle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') flip(e);
    });
    const ready = (storage && typeof storage.get === 'function')
      ? Promise.resolve(storage.get({ [SUMMARY_OPEN_KEY]: false })).catch(() => ({})).then((s) => {
        if (touched) return;
        const want = !!(s && s[SUMMARY_OPEN_KEY]);
        if (want !== isOpen()) { setSummaryOpen(block, want); relayout(); }
      })
      : Promise.resolve();
    return { block, flip, ready };
  }

  // v3.15.0：文章末尾「封存這篇」（Jimmy 2026-12-02「文章末尾加入 archive 按鈕」，選「置中外框鈕」）。
  // 主文 body 之外（不進重點定位與閱讀位置的文字索引）；按了走 E 鍵同一支 trigger（attachArchiveEnd）。
  // 結構同摘要折疊：不用 <button>（理由同上）、樣式全 inline。分隔線與按鈕用 <span>＋display: block：
  // styler 的「清水平內距」（div / p / section… 的左右 margin、padding 寫成 0 !important）不掃 span，div 的話
  // margin: auto 置中與按鈕左右內距都會被清掉（Chromium probe 實測按鈕貼左、字貼框）。翻頁模式會把 inline 盒
  // 改成 block，直接用 block＋fit-content 置中，兩種模式長得一樣。顏色用 currentColor（四主題通用）
  const ARCHIVE_END_ATTR = 'data-jread-reader-archive';
  const ARCHIVE_END_LABEL = () => _t('封存這篇');
  function buildArchiveEnd(document) {
    const wrap = document.createElement('div');
    wrap.setAttribute(ARCHIVE_END_ATTR, '');
    wrap.style.cssText = 'display: block !important; margin: 2.4em 0 1.2em !important; padding: 0 !important; text-align: center;';
    const rule = document.createElement('span');
    rule.setAttribute('aria-hidden', 'true');
    rule.style.cssText = 'display: block !important; width: 4em !important; height: 0 !important; margin: 0 auto 1.6em !important; ' +
      'padding: 0 !important; border: 0 !important; border-top: 1px solid currentColor !important; opacity: 0.25;';
    const btn = document.createElement('span');
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('data-jread-archive-btn', '');
    btn.style.cssText = 'display: block !important; width: fit-content !important; margin: 0 auto !important; ' +
      'padding: 0.45em 1.4em !important; border: 1px solid currentColor !important; border-radius: 999px !important; ' +
      'font-size: 0.85em !important; line-height: 1.4 !important; cursor: pointer; opacity: 0.72; ' +
      'user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent;';
    btn.textContent = ARCHIVE_END_LABEL();
    wrap.appendChild(rule);
    wrap.appendChild(btn);
    return wrap;
  }
  // 什麼時候放：跟 A 鍵封存能不能用同一組條件（非公開分享頁、服務有封存 API、這篇不在封存區、來源分頁可封存）
  function archiveEndAllowed(docData, ctx, RCx) {
    if (!ctx || ctx.readOnly || !docData || docData.id == null || docData.id === '') return false;
    const PC = ctx.PC;
    if (!PC || typeof PC.archiveDocument !== 'function') return false;
    if (docData.location === 'archive') return false;
    const RC = RCx || global.__JReadReaderCache;
    if (RC && typeof RC.isTabArchivable === 'function' && !RC.isTabArchivable(ctx.service, ctx.tab)) return false;
    return true;
  }
  // 點擊與 Enter / 空白鍵 → archive.trigger()。preventDefault＋stopPropagation：沉浸閱讀與畫重點的 click 都不吃這一下
  function attachArchiveEnd(container, archive) {
    const btn = container && container.querySelector ? container.querySelector('[data-jread-archive-btn]') : null;
    if (!btn) return null;
    if (!archive || typeof archive.trigger !== 'function') {
      const wrap = btn.closest('[' + ARCHIVE_END_ATTR + ']');
      if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
      return null;
    }
    const fire = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      archive.trigger();
    };
    btn.addEventListener('click', fire);
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') fire(e);
    });
    return { btn, fire };
  }

  // v3.15.0：內文的相對網址以原文網址（doc.source_url）補成絕對網址（Jimmy 2026-12-02 回報 autocar.co.uk 那篇
  // 「連結都被代換為 read.jread.app，導致無法打開」）。存進來的 html_content 有根相對連結（`/car-review/…`），
  // 文章頁在擴充頁 / read.jread.app 底下，瀏覽器照目前網址解析就指到 JReader 自己。存入端（擴充送出的
  // absolutizeResourceUrls 只轉媒體、不轉 <a>；JReader 伺服器抓文）都可能留下相對網址，修在顯示端一次涵蓋
  // 所有來源與已存的文章。只補 http(s) 原文網址；`#錨點` 是文內跳轉、不動；已是絕對網址（含 mailto: / data:）的
  // new URL 回原值不變。srcset 以「逗號＋空白」拆候選（URL 裡的逗號通常沒有空白）。原稿（編輯模式存回用的
  // keepSource 複本）不動，存回去的還是原本的字
  function resolveRelativeUrls(root, base) {
    if (!root || !root.querySelectorAll || !/^https?:\/\//i.test(String(base || ''))) return 0;
    let n = 0;
    const abs = (raw) => {
      const v = String(raw || '').trim();
      if (!v || v.charAt(0) === '#') return null;
      try {
        const out = new URL(v, base).href;
        return out === v ? null : out;
      } catch (_) { return null; }
    };
    const fix = (el, attr) => {
      if (!el.hasAttribute(attr)) return;
      const out = abs(el.getAttribute(attr));
      if (out) { el.setAttribute(attr, out); n++; }
    };
    root.querySelectorAll('a[href], area[href]').forEach((a) => fix(a, 'href'));
    root.querySelectorAll('img, source, video, audio, track, iframe').forEach((el) => {
      fix(el, 'src'); fix(el, 'poster');
      if (el.hasAttribute('srcset')) {
        const parts = String(el.getAttribute('srcset')).split(/,\s+/).map((c) => {
          const m = /^(\S+)(\s+.*)?$/.exec(c.trim());
          if (!m) return c;
          const out = abs(m[1]);
          return out ? out + (m[2] || '') : c.trim();
        });
        const next = parts.join(', ');
        if (next !== el.getAttribute('srcset')) { el.setAttribute('srcset', next); n++; }
      }
    });
    return n;
  }

  // v3.10.0：buildArticleContainer(keepSource) 留下的原稿（{ root, map }），以合成 <article> 為 key
  const ARTICLE_SOURCES = new WeakMap();
  function articleSource(article) { return (article && ARTICLE_SOURCES.get(article)) || null; }

  // 用 Reader API 的 doc 物件建合成 <article>：標題 h1 + byline（作者 · 來源 ·
  // 日期）+ 主文 body。container 結構刻意簡單（styler 對它套 typography）。
  // opts.detectLanguage(text) → BCP-47 字串或 ''（init 傳 popup-core
  // detectHanLanguage；jsdom spec 可注入替身）。
  function buildArticleContainer(doc, document, opts) {
    const o = opts || {};
    const article = document.createElement('article');
    article.setAttribute('data-jread-reader-doc', (doc && doc.id) || '1');
    // 2026-10-07 review F-9：合成容器帶文章語言，不要繼承 article.html 的
    // `lang="zh-Hant"`——瀏覽器依 lang 選字型與漢字變體（日文「直」「骨」會以中文
    // 字形渲染）、英文文章也被當 CJK 處理。Readwise list API 回應沒有 language
    // 欄位（2026-10-07 實查 keys），先看 doc.language（有就用，相容未來 / 其他
    // 服務），沒有就用 detectLanguage 判漢字比例；判不出來設空字串 lang=""
    //（HTML 規範：空值 = 語言未知，覆蓋繼承、交給 UA 預設），總之不是 zh-Hant。
    // v2.4.11（review D-01）：語言判定改吃「清理後」的內容——原本另外把未清理的
    // html_content 再 parse 一次進現行文件的 off-DOM div，只讀 textContent、之後
    // 不處理，裡面的 <img onerror> 原封留著等事件。清理提前到這裡、下方主文直接
    // 沿用同一份（順便省一次 parse）。
    // v3.10.0（編輯文章，reader-edit.js）：opts.keepSource 時清理前先複製一份原稿，記下「清理後留下的元素（＝
    // 等一下畫在頁面上的元素）→ 原稿裡的同一個元素」。存回時改的是原稿，不是被 cleaner / styler 動過的畫面
    let cleaned;
    if (o.keepSource) {
      const raw = inertContainer(doc && doc.html_content, document);
      const src = raw.cloneNode(true);
      const a = raw.querySelectorAll('*');
      const b = src.querySelectorAll('*');
      const map = new WeakMap();
      for (let i = 0; i < a.length; i++) map.set(a[i], b[i]);
      cleaned = sanitizeInPlace(raw);
      ARTICLE_SOURCES.set(article, { root: src, map });
    } else {
      cleaned = sanitizeDom(doc && doc.html_content, document);
    }
    resolveRelativeUrls(cleaned, doc && doc.source_url);
    let lang = (doc && typeof doc.language === 'string') ? doc.language.trim() : '';
    if (!lang && typeof o.detectLanguage === 'function') {
      try {
        lang = o.detectLanguage(((doc && doc.title) || '') + ' ' + (cleaned.textContent || '')) || '';
      } catch (_) { lang = ''; }
    }
    article.setAttribute('lang', lang);

    if (doc && doc.title) {
      const h1 = document.createElement('h1');
      h1.textContent = doc.title;
      article.appendChild(h1);
    }

    const bylineParts = [];
    if (doc && doc.author) bylineParts.push(String(doc.author));
    if (doc && doc.site_name) bylineParts.push(String(doc.site_name));
    if (doc && doc.published_date) {
      const d = formatDate(doc.published_date);
      if (d) bylineParts.push(d);
    }
    if (bylineParts.length) {
      const byline = document.createElement('p');
      byline.setAttribute('data-jread-reader-byline', '1');
      byline.textContent = bylineParts.join('　·　');
      article.appendChild(byline);
    }

    // v3.5.6：標題下的摘要折疊（Jimmy 2026-11-26「大標題的下方加入一個折疊提示，展開時能顯示摘要，記憶折疊或
    // 展開的狀態」）。放在作者列下方、主文 body 之外（不進重點定位與閱讀位置的文字索引）。跟主文開頭重複的
    // 摘要（服務端自動截第一段）不放，免得同一段字出現兩次。展開狀態由 attachSummaryToggle 讀設定套上
    const summaryText = summaryForHeader(doc, cleaned);
    if (summaryText) article.appendChild(buildSummaryBlock(document, summaryText, !!o.summaryOpen));

    // v3.1.0：公開分享頁（opts.sourceLink）放「原文：<網站>」（JReader SPEC §8；v3.5.1 改「本文收錄自：」，
    // Jimmy 2026-11-26）。放在主文區外，
    // 不影響重點定位與閱讀位置；只接受 http(s)。v3.4.7 從文末搬到作者列下方、主文之前（Jimmy
    // 2026-11-25「別人一打開就要看到這是從哪裡收錄來的，可以點擊開啟原始網頁」）
    if (o.sourceLink && doc && /^https?:\/\//i.test(String(doc.source_url || ''))) {
      const p = document.createElement('p');
      p.setAttribute('data-jread-reader-source', '1');
      p.appendChild(document.createTextNode(_t('本文收錄自：')));
      const a = document.createElement('a');
      a.href = String(doc.source_url);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      let label = String(doc.source_url);
      try { const host = new URL(label).hostname.replace(/^www\./, ''); label = doc.site_name ? _t('{site}（{host}）', { site: String(doc.site_name), host }) : host; } catch (_) { /* 用網址 */ }
      a.textContent = label;
      p.appendChild(a);
      article.appendChild(p);
    }
    const body = document.createElement('div');
    body.setAttribute('data-jread-reader-body', '1');
    // v1.7.44（X1）：直接搬移 sanitizeDom 清理後的節點，不再 serialize 成字串
    // 二次 innerHTML parse（mXSS 載體，見 sanitizeDom 註解）
    while (cleaned.firstChild) body.appendChild(cleaned.firstChild);
    // v1.0.25：所有圖片明確 eager（退掉任何懶載傾向）——配合 preloadImages 解翻頁
    // 模式 WebKit 對遠處欄位圖片延遲載入的問題。
    const imgs = body.querySelectorAll('img');
    for (let i = 0; i < imgs.length; i++) {
      imgs[i].setAttribute('loading', 'eager');
      imgs[i].setAttribute('decoding', 'async');
    }
    playDecorativeClips(body);
    article.appendChild(body);
    if (o.archiveEnd) article.appendChild(buildArchiveEnd(document));
    return article;
  }

  // v3.4.8：沒有 controls 的 <video>＝原網站當動態圖用的短片（例：New Yorker 標題下的動態插畫），原站靠
  // 自己的程式靜音循環播放；存進服務後只剩一個不會播、沒有播放鈕、也沒有封面圖的 <video>。iOS 不畫任何
  // 一格 → 主圖位置一片空白（Jimmy 2026-11-25 iPhone 回報分享頁主圖出不來）。照原站的意思：靜音、循環、
  // 頁內播放、自動播放（iOS 只允許靜音的自動播放，muted 屬性與 property 都要設）。有 controls 的一般影片不動。
  // 回處理的支數
  function playDecorativeClips(root) {
    if (!root || !root.querySelectorAll) return 0;
    let n = 0;
    for (const v of Array.from(root.querySelectorAll('video'))) {
      if (v.hasAttribute('controls')) continue;
      v.setAttribute('muted', '');
      v.setAttribute('loop', '');
      v.setAttribute('playsinline', '');
      v.setAttribute('autoplay', '');
      if (!v.hasAttribute('preload')) v.setAttribute('preload', 'auto');
      try { v.muted = true; } catch (_) { /* jsdom */ }
      n++;
    }
    return n;
  }

  // v1.0.25：主動預載文章內所有圖片 URL。off-DOM 的 Image 物件不在 render tree、
  // 不受多欄翻頁版面的「離視窗很遠 → 延遲載入」WebKit 最佳化影響，會立即抓取；
  // 抓進 HTTP 快取後，翻頁到後面欄位時 in-DOM 的 <img> 即時從快取命中顯示。
  // 修法根因：Chromium 翻頁模式 10/10 圖正常，iOS WebKit 對遠欄圖延遲載入（probe
  // 當時的 probe 實證 Chromium 不重現；腳本已於 v3.28.9 刪除），故 WebKit 軌專屬問題。
  // v3.4.7：App 離線預載存下的內文圖（reader-offline.js）換成本機 blob 網址。對照 key 由
  // RC.pickImageUrl 決定（與預載同一套）；換了的圖拿掉 srcset / sizes、同一個 <picture> 的 <source>
  // 也拿掉，瀏覽器才不會再去抓遠端。回換掉的張數
  function applyCachedImages(container, images, deps) {
    const d = deps || {};
    const R = d.RC || global.__JReadReaderCache || RC_MOD;
    const U = d.URL || global.URL;
    if (!container || !images || !images.size || !R || typeof R.pickImageUrl !== 'function' || !U || typeof U.createObjectURL !== 'function') return 0;
    let n = 0;
    for (const img of Array.from(container.querySelectorAll('img'))) {
      const blob = images.get(R.pickImageUrl(img));
      if (!blob) continue;
      let url;
      try { url = U.createObjectURL(blob); } catch (_) { continue; }
      img.setAttribute('src', url);
      img.removeAttribute('srcset');
      img.removeAttribute('sizes');
      const pic = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
      if (pic) for (const src of Array.from(pic.querySelectorAll('source'))) src.remove();
      n++;
    }
    return n;
  }

  // v3.4.8：載入失敗的圖重新載一次（Jimmy 2026-11-25「離線沒抓到的圖，再上線也不會顯示」）。
  // 瀏覽器對載入失敗的 <img> 不會自己重試：離線開的文章，回到有網路時那些圖一直是破的。
  // 只重試「已經載完、但沒有尺寸」的 http(s) 圖（本機 blob 圖與還在載的不動）。回重試張數
  function retryBrokenImages(container) {
    if (!container || !container.querySelectorAll) return 0;
    let n = 0;
    for (const img of Array.from(container.querySelectorAll('img'))) {
      const src = img.getAttribute('src') || '';
      if (!/^https?:\/\//i.test(src) || !img.complete || img.naturalWidth > 0) continue;
      img.removeAttribute('src');
      img.setAttribute('src', src);
      n++;
    }
    return n;
  }
  // 網路恢復（online）、回到前景（App 從背景回來 / 切回分頁）時重試
  function attachImageRetry(container, win, doc) {
    if (!win || !doc || typeof win.addEventListener !== 'function') return;
    const retry = () => { if (win.navigator && win.navigator.onLine === false) return; retryBrokenImages(container); };
    win.addEventListener('online', retry);
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'visible') retry(); });
  }

  function preloadImages(container, ImageCtor) {
    if (!container || !ImageCtor || !container.querySelectorAll) return 0;
    let n = 0;
    const imgs = container.querySelectorAll('img');
    for (let i = 0; i < imgs.length; i++) {
      const u = imgs[i].getAttribute('src');
      if (u) { try { const p = new ImageCtor(); p.src = u; n++; } catch (_) {} }
    }
    return n;
  }

  // published_date 可能是 ISO 字串或 epoch 秒/毫秒。轉成 YYYY-MM-DD；失敗回空字串。
  // 日期格式化的正本是 reader-cache RC.formatDay（清單卡片、文章資訊面板、這裡共用）。原本這裡自己一份、
  // 少了「純數字字串＝epoch」那支，"1700000000" 得空字串（2026-11-24 審核：三份已 drift）。保留匯出名稱
  function formatDate(raw) {
    const R = global.__JReadReaderCache || RC_MOD;
    return R && typeof R.formatDay === 'function' ? R.formatDay(raw) : '';
  }

  // v1.5.3：移除文章頁左上角返回箭頭鈕——與「點 JRead 工具列圖示 → 退出閱讀模式」
  // 功能重複（兩者都走 NS.onReaderExit 導回 feed）。退出 hook（NS.onReaderExit）
  // 保留、由 JRead 圖示選單 / ESC / floating-icon 觸發；騰出的左上角區域讓給文章
  //（reader 文章頁卡片上緣留白同步收斂，見 styler READER_HOST_TOP_GUTTER）。
  //
  // v3.4.4 加回的左上角「← 列表」鈕（滑鼠一動浮現、停 2 秒淡出）v3.5.2 搬到 floating-icon.js 的 back-fab：
  // 改成跟齒輪同一組圓鈕樣式、跟齒輪一起被沉浸閱讀藏 / 顯示（Jimmy 2026-11-26）。出現條件不變（有滑鼠、
  // 有出口），點了一樣走 NS.onReaderExit

  // v2.1.0：Readwise reading_progress（0–1）→ positionMemory 的 fallback entry
  //（只有 ratio，applyEntry 走比例對映：捲動按 scrollHeight、翻頁按總頁數）。
  // v2.1.0–v2.4.14 是單向（Readwise → JReader，當時 API 不收進度寫入）；v2.5.0 起
  // 雙向，寫回見 attachProgressSync。
  // 讀完（>= DONE_RATIO）不跳——重開讀完的文章落在文末沒有用。
  // 開頭（<= MIN_RATIO）v3.17.0 起回「從頭開始」的 entry（ratio 0），v3.16 以前回 null（不跳）：
  // 「設為未讀」把外部進度寫成 0，這台的本機記錄卻還停在之前讀到的地方——回 null 的話
  // pickRestoreEntry 只剩本機可選，設為未讀後重開仍跳回舊位置。回 ratio 0 的 entry 交給
  // pickRestoreEntry 判斷（外部比本機記錄的 rw 新才採用）；本機沒記錄時它不套（見 position-memory）。
  // 實務上外部進度只有「從沒讀過」與「設為未讀」會 <= MIN_RATIO：位置記憶在開頭不記、也不寫回
  // v2.5.0：updatedAt＝這個進度值所屬 doc 的 updated_at（ms）。位置記憶拿它分辨
  // 「別處更新過」與「這台自己剛寫出去、快取還沒跟上的舊值」（pickRestoreEntry）
  const PROGRESS_MIN_RATIO = 0.02;   // = positionMemory MIN_RATIO
  const PROGRESS_DONE_RATIO = 0.98;  // = reader-cache READ_DONE_RATIO（spec 校對）
  function progressFallbackEntry(progress, updatedAt) {
    const r = Number(progress);
    if (progress == null || typeof progress === 'boolean' || !Number.isFinite(r)) return null;
    if (r >= PROGRESS_DONE_RATIO) return null;
    const entry = { mode: 'ratio', ratio: r <= PROGRESS_MIN_RATIO ? 0 : r };
    const at = typeof updatedAt === 'number' ? updatedAt : Date.parse(updatedAt || '');
    if (Number.isFinite(at)) entry.updatedAt = at;
    return entry;
  }

  // 文章快取命中時用哪個進度：feed 快取（每次開 feed 都背景更新）比文章快取
  //（存進去那一刻的值）新，有就用 feed 的
  // v3.5.6：v3.5.6 以前存的文章快取沒有 summary（快取只存作者列欄位）→ 從清單快取的同一篇補上，
  // 標題下的摘要折疊才不會因為「這篇開過」就消失。不改原物件
  // v3.15.0：資料夾（location）也從清單快取補——文章快取（SLIM_FIELDS）不存這欄，快取命中時判不出「已在封存區」，
  // 從 Progress 打開封存過的文章，文末「封存這篇」與 E 鍵都會再送一次封存
  function withFeedSummary(cachedDoc, feedDoc) {
    if (!cachedDoc || !feedDoc) return cachedDoc;
    const patch = {};
    if (!cachedDoc.summary && feedDoc.summary) patch.summary = feedDoc.summary;
    if (cachedDoc.location == null && feedDoc.location) patch.location = feedDoc.location;
    // v3.27.0：標籤以清單快取為準（每次開清單都更新；文章快取是存進去那一刻的，舊版存的沒有這欄）
    if (Array.isArray(feedDoc.tags)) patch.tags = feedDoc.tags;
    return Object.keys(patch).length ? Object.assign({}, cachedDoc, patch) : cachedDoc;
  }

  function pickProgress(cachedDoc, feedDoc) {
    const src = pickProgressDoc(cachedDoc, feedDoc);
    return src ? src.reading_progress : undefined;
  }
  // v2.5.0：進度值取自哪一份 doc（連同它的 updated_at 一起用，兩者不可各取一份）
  function pickProgressDoc(cachedDoc, feedDoc) {
    if (feedDoc && feedDoc.reading_progress != null) return feedDoc;
    return cachedDoc || null;
  }

  // v2.5.0（Jimmy 2026-11-15）：把閱讀位置寫回 Readwise，讓另一台裝置的 JReader（與
  // Readwise 官方 App）接著讀。回傳給 positionMemory.beginSession 的 onPosition 回呼：
  // 位置記憶每次寫本機記錄前呼叫 ({ ratio, final })，回 true＝這個位置已送出。
  //   - 往回重讀也寫（Jimmy 裁定：各裝置跟著最後一次閱讀的位置走）
  //   - final（退出 / 背景化的 flush）：與上次送出的差 ≥ FINAL_MIN_DELTA 就送
  //   - 閱讀中：至少隔 PROGRESS_SYNC_INTERVAL_MS、且差 ≥ READING_MIN_DELTA 才送
  //     （Readwise update 有限流，連續翻頁不必每頁一個請求）
  //   - 不等回應：送出即算（位置記憶端樂觀記錄，失敗的後果見 pickRestoreEntry）
  // 只有 Readwise（PC.supportsProgressWrite）；PDF Readwise 尚未支援。
  // 送出時另把「這台寫出的時刻」記進 RC 的時刻表（storage.local，同步發 set）：
  // 寫進度會讓 Readwise 的 updated_at 前進，文章快取靠它分辨「自己寫的」與「內容
  // 真的更新了」（RC.isStale）。
  // deps 供 spec 注入：now / RC / storage。回 null＝這篇不同步。
  // v3.17.0（Jimmy 2026-12-02，比照 Readwise Reader）：deps.readState（createReadState）＝這篇讀完了沒——
  //   - 還沒讀完、位置到 PROGRESS_DONE_RATIO：立刻送 1（不等間隔），標成讀完
  //   - 讀完之後：不再送（往回翻找東西不把進度倒回；頂端進度條保持滿格、用一個點標目前位置）
  //   - 文章資訊面板「設為未讀 / 設為已閱讀」改了讀完狀態（帶 sent）：「上次送出的值」跟著換，記一筆自己寫的時刻
  //     設為未讀後照一般規則從目前位置重新記進度；按下時人在文末的話，等位置離開文末才恢復（E-02）
  //   原本的「往回重讀也寫」（v2.5.0 裁定）只剩沒讀完的文章適用
  const PROGRESS_SYNC_INTERVAL_MS = 30000;
  const PROGRESS_READING_MIN_DELTA = 0.01;
  const PROGRESS_FINAL_MIN_DELTA = 0.003;
  function attachProgressSync(docData, ctx, deps) {
    const { PC, service, creds } = ctx || {};
    const id = docData && docData.id != null ? String(docData.id) : '';
    if (!PC || typeof PC.updateReadingProgress !== 'function' || !id) return null;
    if (typeof PC.supportsProgressWrite !== 'function' || !PC.supportsProgressWrite(service)) return null;
    if (docData.category === 'pdf') return null;
    const now = (deps && deps.now) || Date.now;
    const RC = (deps && deps.RC) || global.__JReadReaderCache;
    const storage = (deps && deps.storage) || (global.browser && global.browser.storage && global.browser.storage.local);
    let ownWrites = (ctx && ctx.ownWrites) || {};
    const noteOwnWrite = (t) => {
      if (!RC || typeof RC.planOwnWrite !== 'function' || !storage || typeof storage.set !== 'function') return;
      ownWrites = RC.planOwnWrite(ownWrites, id, t);
      try { Promise.resolve(storage.set({ [RC.OWN_WRITE_KEY]: ownWrites })).catch(() => {}); } catch (_) { /* context 失效 */ }
    };
    // v3.20.0：送出的進度同時寫進清單快取（RC.patchFeedDoc）——清單卡片畫閱讀進度，回清單先畫的是快取那份
    const noteFeedProgress = (v) => {
      if (!RC || typeof RC.patchFeedDoc !== 'function' || typeof RC.accountKey !== 'function' || !storage) return;
      try { Promise.resolve(RC.patchFeedDoc(storage, RC.accountKey(service, creds), id, { reading_progress: v })).catch(() => {}); } catch (_) { /* context 失效 */ }
    };
    const initial = Number(docData.reading_progress);
    let lastSent = Number.isFinite(initial) ? initial : NaN;
    let lastSentAt = 0;
    const readState = deps && deps.readState;
    // review 2026-12-03 E-02：在文末按「設為未讀」後，畫面還停在 PROGRESS_DONE_RATIO 以上——
    // 位置離開文末之前不自動標讀完、也不送（否則下一次寫回，含退出時那次，立刻又送 1 變回已讀）
    let unreadHold = false;
    if (readState && typeof readState.subscribe === 'function') {
      readState.subscribe((done, info) => {
        unreadHold = !done;
        if (!info || !Number.isFinite(info.sent)) return;
        lastSent = info.sent;
        lastSentAt = now();
        noteOwnWrite(lastSentAt);
        noteFeedProgress(info.sent);
      });
    }
    return function onPosition(pos) {
      const ratio = pos ? Number(pos.ratio) : NaN;
      if (!Number.isFinite(ratio)) return false;
      if (readState && readState.isDone()) return false; // 讀完後不倒回
      // v3.27.0：畫重點暫時改用捲動版面期間不寫（捲動位置跟頁碼的比例算法不同，短文會被當成讀到文末）
      const st = ctx && ctx.NS && ctx.NS.state;
      if (st && st.highlightScroll) return false;
      const r = Math.max(0, Math.min(1, ratio));
      const t = now();
      if (unreadHold) {
        if (r >= PROGRESS_DONE_RATIO) return false;
        unreadHold = false;
      }
      if (readState && r >= PROGRESS_DONE_RATIO) {
        const known = lastSent;
        lastSent = 1;
        lastSentAt = t;
        noteOwnWrite(t);
        noteFeedProgress(1);
        readState.set(true);
        try {
          Promise.resolve(PC.updateReadingProgress({ service, creds, id, progress: 1, auto: true, known })).catch(() => {});
        } catch (_) { return false; }
        return true;
      }
      const delta = Number.isFinite(lastSent) ? Math.abs(r - lastSent) : Infinity;
      if (pos.final) {
        if (delta < PROGRESS_FINAL_MIN_DELTA) return false;
      } else if (delta < PROGRESS_READING_MIN_DELTA || t - lastSentAt < PROGRESS_SYNC_INTERVAL_MS) {
        return false;
      }
      const known = lastSent;
      lastSent = r;
      lastSentAt = t;
      noteOwnWrite(t);
      noteFeedProgress(r);
      try {
        // auto / known：離線佇列（reader-outbox.js）補送時用來判斷別台有沒有讀過，有就不蓋
        Promise.resolve(PC.updateReadingProgress({ service, creds, id, progress: r, auto: true, known })).catch(() => {});
      } catch (_) { return false; }
      return true;
    };
  }

  // v3.26.3：已讀完的文章進場從頭開始——回給位置記憶的 startAtTop（{ rw, rwAt? }＝這次看到的外部進度），
  // 沒讀完 / 沒有讀完狀態回 null
  function readStartAtTop(readState, progress, progressAt) {
    if (!readState || !readState.isDone()) return null;
    const rw = Number(progress);
    if (!Number.isFinite(rw)) return null;
    const at = typeof progressAt === 'number' ? progressAt : Date.parse(progressAt || '');
    return Number.isFinite(at) ? { rw, rwAt: at } : { rw };
  }

  // v3.17.0：這篇讀完了沒（Article View 一個 session 一份）。initial＝進場時採用的外部進度。
  //   isDone()、set(done, info)（info.sent＝這次已經送出去的進度值，給 attachProgressSync 對齊「上次送出」）、
  //   subscribe(fn(done, info))
  // 顯示端（頂端進度條的點、翻頁頁碼「已讀完」）讀 NS.state.readDone，由 bindReadStateDisplay 接上
  function createReadState(initial) {
    let done = Number.isFinite(Number(initial)) && initial != null && typeof initial !== 'boolean'
      && Number(initial) >= PROGRESS_DONE_RATIO;
    const subs = [];
    return {
      isDone: () => done,
      set(v, info) {
        const next = !!v;
        if (next === done) return;
        done = next;
        subs.slice().forEach((fn) => { try { fn(done, info || null); } catch (_) { /* 單一訂閱者壞掉不影響其他 */ } });
      },
      subscribe(fn) { if (typeof fn === 'function') subs.push(fn); }
    };
  }
  // 讀完狀態 → NS.state.readDone，請 styler（頂端進度條）與 paged-mode（頁碼）重畫
  function bindReadStateDisplay(readState, NS) {
    if (!readState || !NS || !NS.state) return;
    const paint = () => {
      NS.state.readDone = readState.isDone();
      try { if (NS.styler && typeof NS.styler.refreshProgress === 'function') NS.styler.refreshProgress(); } catch (_) { /* 顯示失敗不影響閱讀 */ }
      try { if (NS.pagedMode && typeof NS.pagedMode.refreshIndicator === 'function') NS.pagedMode.refreshIndicator(); } catch (_) { /* 同上 */ }
    };
    paint();
    readState.subscribe(paint);
  }

  // v2.2.10：回 feed 的網址。tab = 進文章前所在的分頁（feed 卡片帶入的 &tab=），
  // 沒有就回 reader.html（第一個分頁）。reader-feed pickInitialTab 讀同一個 ?tab=
  function feedUrl(tab) {
    return tab ? 'reader.html?tab=' + encodeURIComponent(tab) : 'reader.html';
  }

  const api = { articleSource, sanitizeInPlace, SANITIZE_EXCISE_TAGS, attachEdit, markOpened, refetchArticle, attachProgressSync, createReadState, readStartAtTop, bindReadStateDisplay, PROGRESS_DONE_RATIO, pickProgressDoc, feedUrl, sanitizeHtml, sanitizeDom, buildArticleContainer, formatDate, preloadImages, parseMeta, renderArticle, showEnterFailed, loadFromCache, progressFallbackEntry, pickProgress, attachArchiveKey, archiveKeyShape, buildArchiveEnd, archiveEndAllowed, resolveRelativeUrls, attachArchiveEnd, ARCHIVE_END_ATTR, attachSourceKey, isSourceKey, summaryForHeader, summaryParagraphs, buildSummaryBlock, attachSummaryToggle, applySummary, metaOnlySummary, SUMMARY_OPEN_KEY, withFeedSummary, openTextshot, textshotByline, readerFontInfo, attachTitleCopy, titleElOf, createTextshotStore, openSavedTextshots, savedTextshotsApi, cleanTextshots };

  // ---- 頁面 bootstrap ----
  // v2.5.1（2026-11-15 review D-07）：article.html 補載 lib/logger.js 後，除錯記錄的
  // context 名稱設成 article。main.js 載入時會設成 'content'（它在一般網頁是 content
  // script）；不改回來的話 Article View 的記錄會寫進一般分頁共用的那把 key、偏好設定頁
  // 也分不出來源。App 內建 JReader（jread-app://）自動偵測也會落到 'content'，一併涵蓋。
  // 開關（settings.debugLog）的初始同步與 onChanged 即時同步由 main.js 既有路徑負責
  const LOGGER_CONTEXT = 'article';
  function configureLogger(g) {
    const L = g && g.__JReadLogger;
    if (!L || typeof L.configure !== 'function') return false;
    L.configure({ context: LOGGER_CONTEXT });
    return true;
  }
  api.configureLogger = configureLogger;
  api.LOGGER_CONTEXT = LOGGER_CONTEXT;

  // v2.5.4：Article View 自己的記錄點。v2.5.1 補載 logger 後一筆都沒有——既有記錄點
  // 全是「送到儲存服務」流程（main.js logSave / popup-core jlog / SW，save 分類），
  // Article View 不走那條路。這裡補的是生命週期事件：進場 → 快取 / 取得內容 →
  // 套版 → 位置還原（position-memory.js）→ 重點同步 → 模式切換 → 封存 → 退出。
  //   - 分類用既有的 system（低頻、一律落盤——事後回查不必先開開關；偏好設定頁以
  //     ctx＝article 分辨來源）。每開一篇約 6–8 筆，不記逐頁翻頁這類高頻事件
  //   - 不記憑證、不記內文與標題；文章以文件 id 識別
  //   - 這條驗 X、不驗 Y：記錄是事後回查的線索。退出 / 封存後立刻整頁導航，最後一筆
  //     靠 flushLog 立即送出寫入、不等 300ms debounce，但寫入是非同步的，導航搶先
  //     時仍可能掉（best-effort，不為了記錄延後導航）
  const LOG_CATEGORY = 'system';
  function rlog(message, data, level) {
    const L = global.__JReadLogger;
    if (!L || typeof L.log !== 'function') return;
    try { L.log(level || 'info', LOG_CATEGORY, 'Article View：' + message, data); } catch (_) { /* 記錄不可影響主流程 */ }
  }
  function flushLog() {
    const L = global.__JReadLogger;
    if (!L || typeof L.flush !== 'function') return;
    try { L.flush(); } catch (_) { /* 同上 */ }
  }
  // 翻頁 / 捲動模式目前狀態（讀 paged-mode 既有狀態，不另存一份）
  function layoutMode(NS) {
    const PM = NS && NS.pagedMode;
    if (!PM || typeof PM.isInstalled !== 'function' || !PM.isInstalled()) return { mode: 'scroll' };
    const pos = typeof PM.getPosition === 'function' ? PM.getPosition() : null;
    return pos ? { mode: 'paged', page: pos.idx + 1, pages: pos.total } : { mode: 'paged' };
  }
  // 模式切換：設定變更（任何 storage 變動）後等重套跑完，模式與上次記的不同才記一筆。
  // 不綁設定欄位名——版面欄位有 sync flat 與每台裝置的設定檔兩個來源，這裡只看結果。
  // deps 供 spec 注入：setTimeout。回傳 { check }（立即比對一次）便於測試
  const MODE_CHECK_DELAY_MS = 800;
  function watchLayoutMode(NS, browser, deps) {
    const timer = (deps && deps.setTimeout) || global.setTimeout;
    let last = layoutMode(NS).mode;
    let pending = false;
    const check = () => {
      pending = false;
      const cur = layoutMode(NS);
      if (cur.mode === last) return false;
      rlog('模式切換', Object.assign({ from: last }, cur));
      last = cur.mode;
      return true;
    };
    try {
      const ev = browser && browser.storage && browser.storage.onChanged;
      if (ev && typeof ev.addListener === 'function') {
        ev.addListener(() => {
          if (pending) return;
          pending = true;
          timer(check, MODE_CHECK_DELAY_MS);
        });
      }
    } catch (_) { /* context 失效：不記模式切換，不影響閱讀 */ }
    return { check };
  }
  // v2.5.5：「排版套用完成」那筆的頁數要等版面落定才讀。enterFromContainer 一 resolve
  // 就讀的話，圖片還沒載完、翻頁模式的貼合（縮圖）與重新分頁也還沒跑——v2.5.4 實測
  //（Chromium、5 種視窗 × 15 種內容 × 快取命中與否 150 次）：純文字 0 次不符；有圖的
  // 文章幾乎每次都與落定後不同，預留尺寸的直式圖多 1–3 頁（之後被縮進頁內）、沒預留
  // 尺寸的圖少 1–4 頁。同一批量測「模式切換」「退出回清單」兩筆 150 / 150 相符（它們
  // 讀的是當下已落定的值），所以只動這一筆的讀值時機：
  //   - 捲動模式沒有頁數 → 照舊立刻記
  //   - 翻頁模式：兩個條件都成立才讀——(1) 主文內的圖全部載完（load / error）後再靜置
  //     LAYOUT_SETTLE_QUIET_MS（paged-mode 的媒體載入重測 debounce 是 180ms）；
  //     (2) 距開始等待已滿 LAYOUT_SETTLE_MIN_MS：paged-mode 進場後 1 秒 / 3 秒各有一次
  //     無條件重測（remeasureTimers），預留尺寸的圖載入不觸發媒體重測、要到那兩次才
  //     重新貼合（實測：1440×900 橫式預留尺寸圖，圖 50ms 內載完，頁數到 1 秒那次才從
  //     6 變 9）。最多等 LAYOUT_SETTLE_CAP_MS
  //   - 還沒落定就退出 / 封存 / 關分頁 → 當場補記（flushPendingLayoutLog），不掉這一筆
  //   - 記錄多一欄 settled：false＝等不到落定（逾時或提前離開），頁數僅供參考
  // ms（套版耗時）仍是 enterFromContainer resolve 當下的值，不含等待。
  // 這條驗 X、不驗 Y：只看 <img> 的載入；3 秒後才由 web font 換字造成的重新分頁、
  // video / iframe 晚載入不在判定內（頁數仍可能與之後不同）。
  // deps 供 spec 注入：setTimeout / clearTimeout / now。回傳 { flush }（提前結束，settled=false）
  const LAYOUT_SETTLE_QUIET_MS = 400;
  const LAYOUT_SETTLE_MIN_MS = 3400;  // > paged-mode 最後一次固定重測（3000ms，forcing spec 比對）
  const LAYOUT_SETTLE_CAP_MS = 8000;
  function whenLayoutSettled(container, cb, deps) {
    const setT = (deps && deps.setTimeout) || global.setTimeout;
    const clearT = (deps && deps.clearTimeout) || global.clearTimeout;
    const now = (deps && deps.now) || Date.now;
    const t0 = now();
    const pending = new Set();
    try {
      const imgs = container.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) if (!imgs[i].complete) pending.add(imgs[i]);
    } catch (_) { /* 量不到就當沒有待載入的圖 */ }
    let done = false;
    let quiet = null;
    let cap = null;
    const finish = (settled) => {
      if (done) return;
      done = true;
      if (quiet) clearT(quiet);
      if (cap) clearT(cap);
      try {
        container.removeEventListener('load', onMedia, true);
        container.removeEventListener('error', onMedia, true);
      } catch (_) { /* */ }
      cb(settled);
    };
    const arm = () => {
      if (quiet) { clearT(quiet); quiet = null; }
      if (pending.size === 0) {
        const wait = Math.max(LAYOUT_SETTLE_QUIET_MS, LAYOUT_SETTLE_MIN_MS - (now() - t0));
        quiet = setT(() => { quiet = null; finish(true); }, wait);
      }
    };
    // load / error 不 bubble，capture 階段在祖先仍收得到（同 paged-mode onDescendantLoad）
    function onMedia(e) {
      const t = e && e.target;
      if (!t || t.tagName !== 'IMG') return;
      pending.delete(t);
      arm(); // 已經在靜置中又有圖載入（晚插入的圖）→ 重新計時
    }
    try {
      container.addEventListener('load', onMedia, true);
      container.addEventListener('error', onMedia, true);
    } catch (_) { /* */ }
    cap = setT(() => { cap = null; finish(false); }, LAYOUT_SETTLE_CAP_MS);
    arm();
    return { flush: () => finish(false) };
  }
  // 還在等落定的那一筆（同一頁只會有一篇文章）
  let pendingLayoutLog = null;
  function flushPendingLayoutLog() {
    const p = pendingLayoutLog;
    pendingLayoutLog = null;
    if (p) { try { p.flush(); } catch (_) { /* 記錄不可影響主流程 */ } }
  }
  api.rlog = rlog;
  api.layoutMode = layoutMode;
  api.watchLayoutMode = watchLayoutMode;
  api.whenLayoutSettled = whenLayoutSettled;
  api.LAYOUT_SETTLE_QUIET_MS = LAYOUT_SETTLE_QUIET_MS;
  api.LAYOUT_SETTLE_MIN_MS = LAYOUT_SETTLE_MIN_MS;
  api.LAYOUT_SETTLE_CAP_MS = LAYOUT_SETTLE_CAP_MS;

  function init() {
    configureLogger(global);
    const browser = global.browser;
    const NS = global.__JRead;
    const PC = global.__JReadPopup;
    const doc = global.document;
    // 缺關鍵相依時 surface 出來、不靜默卡在「載入中…」（iOS 模組載入問題診斷用）
    if (!browser || !browser.storage || !PC || !NS || !doc) {
      const m = doc && doc.getElementById('jr-status');
      if (m) m.textContent = _t('初始化失敗（缺少：{parts}）', {
        parts: [!browser && 'browser', !PC && 'popup-core', !NS && 'namespace'].filter(Boolean).join(' / ')
      });
      rlog('初始化失敗', { missing: [!browser && 'browser', !PC && 'popup-core', !NS && 'namespace', !doc && 'document'].filter(Boolean) }, 'error');
      return;
    }

    // v2.5.4：被第三方頁面用 iframe 嵌入時不載入（判定住 reader-cache.js）
    const RCG = global.__JReadReaderCache;
    if (RCG && RCG.isEmbeddedFrame(global)) {
      const m = doc.getElementById('jr-status');
      if (m) m.textContent = RCG.EMBEDDED_TEXT;
      rlog('被嵌入框架、不載入', {}, 'warn');
      return;
    }

    // v2.6.0：網頁版公開分享頁（host 宣告唯讀）——文章與重點由 host 直接提供，不讀憑證、
    // 不打任何 API，走同一個 renderArticle（buildArticleContainer ＋ NS.enterFromContainer）
    const HOST = global.__jreadHost;
    if (HOST && HOST.kind === 'web' && HOST.readOnly) { initPublic(HOST, { browser, NS, PC, doc }); return; }

    const statusEl = doc.getElementById('jr-status');
    // 2026-10-07 review F-10：錯誤文字用 --text（加重），與 reader-feed `.jr-error`
    // 一致——錯誤是要使用者讀的訊息，不該比「載入中…」更淡；muted 在深色底只有
    // 約 3.6:1
    const setStatus = (text, isError) => {
      if (!statusEl) return;
      statusEl.textContent = text || '';
      if (isError) statusEl.style.color = 'var(--text)';
    };

    const params = new URLSearchParams(global.location.search);
    const id = params.get('id');
    if (!id) { rlog('缺少文章 ID', {}, 'warn'); setStatus(_t('缺少文章 ID')); return; }
    const meta = parseMeta(params.get('meta'));
    // v2.2.10：feed 卡片帶入的來源分頁，退出 / 封存後導回同一分頁
    // v3.21.0：網頁版把網址收短成 article.html?id=<id>（meta、tab 讀完就不留在網址列；來源分頁記在 history.state）。
    // 要在進閱讀模式之前換——閱讀位置的 key 取自當時的網址
    const RC0 = global.__JReadReaderCache;
    const fromTab = RC0 && typeof RC0.articleTab === 'function' ? RC0.articleTab(global) : params.get('tab');
    if (RC0 && typeof RC0.shortenArticleUrl === 'function' && RC0.shortenArticleUrl(global)) {
      // 自己換的網址不是換頁：對齊 main.js 的路由偵測，免得被當成 SPA 導航退出閱讀模式
      const NS0 = global.__JRead;
      try { if (NS0 && typeof NS0.syncSpaRouteKey === 'function') NS0.syncSpaRouteKey(); } catch (_) { /* */ }
    }
    const backHref = feedUrl(fromTab);

    // v1.6.0：讀設定（含儲存服務二擇一 + 兩服務憑證），走 PC.getArticle dispatcher。
    const DEF = global.__JReadSettingsDefaults || {};
    // v1.9.14：theme 讀有效值（這台裝置套用中的設定檔會蓋過 sync flat）
    const PROFILES = global.__JReadProfiles;
    const readSettings = (d) => (PROFILES ? PROFILES.readEffective(d) : browser.storage.sync.get(d));
    readSettings(PC.serviceSettingsQuery({
      theme: DEF.theme || 'gray' // review D-05：預設主題讀單一資料源（原寫死 'light'，與 DEFAULTS 的 gray 不一致）
    })).then((s) => {
      if (s && s.theme) doc.documentElement.setAttribute('data-theme', s.theme);
      const { service, creds, ok } = PC.resolveServiceCredentials(s);
      rlog('進場', { id, tab: fromTab || '', service, hasMeta: !!meta, linked: !!ok });
      if (!ok) {
        setStatus(service === 'instapaper'
          ? _t('尚未連結 Instapaper 帳號，請到擴充功能的進階設定連結')
          : service === 'jreader'
            ? _t('尚未設定 JReader 網址與 token，請到擴充功能的進階設定填入')
            : _t('尚未設定 Readwise token，請到擴充功能的進階設定填入'), true);
        return;
      }
      // review D-06：tab＝來源分頁 id，A 鍵封存用它查這個分頁可不可封存
      // v3.12.0：hl＝文章重點頁點進來的那條重點 id（進場後跳過去，jumpToHighlight）
      const ctx = { NS, doc, PC, service, creds, backHref, tab: fromTab, jumpHl: params.get('hl') || '' };
      // v3.27.0：離線佇列。要在讀文章之前啟動——包住 PC 的讀寫函式，並補送上次離線時留下的動作
      const OB = global.__JReadReaderOutbox;
      ctx.outbox = OB && RC0 ? OB.start({
        service, creds, storage: browser.storage.local, PC, RC: RC0,
        toast: (msg, kind) => { if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(msg, { kind: kind || 'info', id: 'jr-outbox' }); }
      }) : null;
      const fetchT0 = Date.now();
      // v3.4.7：這篇存在本機的圖（App 離線預載；沒有就空 Map），永不 reject
      const cachedImages = (c) => (c && c.store && typeof c.store.getImages === 'function'
        ? Promise.resolve(c.store.getImages(c.account, id)).catch(() => new Map())
        : Promise.resolve(new Map()));
      let staleImages = new Map();
      let staleFeedDoc = null;
      // v3.4.5：抓不到時用過期的快取頂上（離線閱讀）。回 true＝已用快取畫出
      const renderStale = (stale) => {
        if (!stale) return false;
        rlog('改用過期快取', { id });
        try {
          renderArticle(withFeedSummary(stale.doc, staleFeedDoc), ctx, { progress: stale.doc.reading_progress, progressAt: stale.doc.updated_at, images: staleImages });
        } catch (err) {
          rlog('快取文章組裝拋出例外', { id, reason: String(err && err.message || err).slice(0, 120) }, 'error');
          return false;
        }
        return true;
      };
      const fetchAndRender = (store, account, stale) => PC.getArticle({ service, creds, id, meta }).then((r) => {
        rlog('內容取得', {
          id, ok: !!(r && r.ok), error: r && r.error, status: r && r.status, ms: Date.now() - fetchT0,
          chars: (r && r.doc && typeof r.doc.html_content === 'string') ? r.doc.html_content.length : 0
        }, (r && r.ok) ? 'info' : 'error');
        if (!r || !r.ok) {
          if (r && r.error === 'EMPTY') { setStatus(_t('找不到這篇文章的內容'), true); return; }
          if (renderStale(stale)) return;
          setStatus(PC.serviceErrorMessage(r, { action: _t('載入'), service }), true);
          return;
        }
        renderArticle(r.doc, ctx, { progress: r.doc.reading_progress, progressAt: r.doc.updated_at });
        if (store) store.put(account, r.doc);
      }).catch((err) => {
        // v1.7.41（R1）：getArticle reject（iOS 偶發）或組裝（renderArticle）拋例外都要 surface，不要永遠卡
        // 「載入中」或留一張空白頁。review 2026-12-03 E-09：原本寫成 .then(onOk, onErr)，onErr 接不到 onOk
        // 自己丟的例外——renderArticle 第一步就拿掉狀態列，組裝中途拋例外＝空白頁、沒訊息也沒記錄。
        // 改成 .catch 才兩種都接得到（本 Promise 沒 return 進外層 chain，外層 .catch 只接 storage 讀取那段）。
        rlog('內容取得或組裝拋出例外', { id, reason: String(err && err.message || err).slice(0, 120), ms: Date.now() - fetchT0 }, 'error');
        // 狀態列還在＝還沒開始組裝（getArticle 本身失敗）才換快取；組裝到一半的例外不再畫第二份
        if (doc.getElementById('jr-status') && renderStale(stale)) return;
        setStatus(_t('載入失敗：{reason}', { reason: String(err && err.message || err) }), true);
      });
      loadFromCache(id, service, creds).then((c) => {
        ctx.ownWrites = c.ownWrites || {};
        staleFeedDoc = c.feedDoc || null;
        // progressFrom＝進度值取自哪一份（feed 快取較新就用它，見 pickProgressDoc）
        rlog('文章快取', {
          id, hit: !!c.entry, store: !!c.store, inFeedCache: !!c.feedDoc,
          progressFrom: c.entry ? ((c.feedDoc && c.feedDoc.reading_progress != null) ? 'feed' : 'article') : 'api'
        });
        if (c.entry) {
          return cachedImages(c).then((images) => {
            try {
              const pd = pickProgressDoc(c.entry.doc, c.feedDoc);
              renderArticle(withFeedSummary(c.entry.doc, c.feedDoc), ctx, { progress: pd ? pd.reading_progress : undefined, progressAt: pd ? pd.updated_at : undefined, images });
            } catch (err) {
              rlog('快取文章組裝拋出例外', { id, reason: String(err && err.message || err).slice(0, 120) }, 'error');
              setStatus(_t('載入失敗：{reason}', { reason: String(err && err.message || err) }), true);
              return;
            }
            c.store.touch(c.account, id);
          });
        }
        // 有過期快取：先把它的圖讀好（幾毫秒）再抓——離線時 fetch 當場失敗，頂上時圖要已經在手上
        if (c.staleEntry) return cachedImages(c).then((m) => { staleImages = m; fetchAndRender(c.store, c.account, c.staleEntry); });
        fetchAndRender(c.store, c.account, c.staleEntry);
      });
    }).catch((err) => {
      rlog('讀取設定失敗', { reason: String(err && err.message || err).slice(0, 120) }, 'error');
      setStatus(_t('讀取設定失敗，請重新整理'), true);
    });
  }

  // v2.6.0：公開唯讀模式的 bootstrap。host.article＝文章（與 getArticle 回的 doc 同形：
  // id / title / author / site_name / published_date / source_url / image_url /
  // html_content），host.highlights＝唯讀重點清單（{ id, text, offset }），host.exitUrl＝
  // 選用的「離開」網址。版面設定（主題、字級…）照常讀 storage——web shim 存在訪客自己的
  // 瀏覽器。不呼叫 PC 的任何 API 函式、不碰文章快取與重點快取
  function initPublic(host, env) {
    const { browser, NS, PC, doc } = env;
    const statusEl = doc.getElementById('jr-status');
    const setStatus = (text) => {
      if (!statusEl) return;
      statusEl.textContent = text || '';
      statusEl.style.color = 'var(--text)';
    };
    const article = host.article;
    if (!article || typeof article.html_content !== 'string' || !article.html_content.trim()) {
      rlog('公開模式缺少文章資料', {}, 'warn');
      setStatus(_t('找不到這篇文章的內容'));
      return;
    }
    const DEF = global.__JReadSettingsDefaults || {};
    const PROFILES = global.__JReadProfiles;
    const readSettings = (d) => (PROFILES ? PROFILES.readEffective(d) : browser.storage.sync.get(d));
    Promise.resolve(readSettings({ theme: DEF.theme || 'gray' })).catch(() => ({})).then((s) => {
      if (s && s.theme) doc.documentElement.setAttribute('data-theme', s.theme);
      const docData = Object.assign({}, article, { id: article.id != null ? String(article.id) : 'public' });
      rlog('進場（公開唯讀）', { id: docData.id, highlights: Array.isArray(host.highlights) ? host.highlights.length : 0 });
      const ctx = {
        NS, doc, PC, readOnly: true,
        highlights: host.highlights,
        exitUrl: typeof host.exitUrl === 'string' && host.exitUrl ? host.exitUrl : ''
      };
      try {
        renderArticle(docData, ctx, {});
      } catch (err) {
        rlog('公開模式組裝拋出例外', { reason: String(err && err.message || err).slice(0, 120) }, 'error');
        setStatus(_t('載入失敗：{reason}', { reason: String(err && err.message || err) }));
      }
    });
  }
  api.initPublic = initPublic;
  api.applyCachedImages = applyCachedImages;
  api.retryBrokenImages = retryBrokenImages;
  api.playDecorativeClips = playDecorativeClips;
  api.attachImageRetry = attachImageRetry;

  // v1.10.1：查本機文章快取（reader-cache.js）。永不 reject，回
  // { store, account, entry }——store 為 null（IndexedDB 不可用 / 模組缺席）或
  // entry 為 null（沒存過 / 換了帳號 / feed 端 updated_at 較新＝過期）都走 API。
  // deps 供 spec 注入（RC / storage）。
  function loadFromCache(id, service, creds, deps) {
    const d = deps || {};
    const RC = d.RC || global.__JReadReaderCache;
    const storage = d.storage || (global.browser && global.browser.storage && global.browser.storage.local);
    const none = { store: null, account: '', entry: null, ownWrites: {} };
    if (!RC) return Promise.resolve(none);
    const account = RC.accountKey(service, creds);
    return Promise.resolve(RC.openArticleStore(d.storeOpts)).then((store) => {
      if (!store) return none;
      // v2.5.0：ownWrites＝這台寫回進度的時刻表——自己那次寫入讓 updated_at 前進不算過期
      const ownP = typeof RC.readOwnWrites === 'function' ? RC.readOwnWrites(storage) : Promise.resolve({});
      return Promise.all([store.get(account, id), RC.findFeedDoc(storage, account, id), ownP]).then(([entry, feedDoc, ownWrites]) => {
        const has = !!(entry && entry.doc && entry.doc.html_content);
        // R9-06：上一次重新抓取刪不掉這篇的快取 → 這次當成過期（走網路；抓不到時仍可拿它頂上）
        const skip = takeSkipCache(id, d.session);
        const usable = has && !skip && !RC.isStale(entry, feedDoc, ownWrites && ownWrites[id]);
        // v3.4.5：過期的快取另外帶回（staleEntry）——網路抓不到時（離線）拿它頂上，總比錯誤訊息好
        return { store, account, entry: usable ? entry : null, staleEntry: has && !usable ? entry : null, feedDoc: feedDoc || null, ownWrites: ownWrites || {} };
      });
    }).catch(() => none);
  }

  // v1.6.0：解析 feed 卡片帶入的 meta query param（encodeURIComponent(JSON)）。
  // Instapaper 文章頁靠它補 byline（get_text 無 metadata）；Readwise 忽略。壞值回 null。
  function parseMeta(raw) {
    if (!raw) return null;
    try { return JSON.parse(decodeURIComponent(raw)); } catch (_) { return null; }
  }

  function renderArticle(docData, ctx, opts) {
    const { NS, doc, PC } = ctx;
    const backHref = ctx.backHref || feedUrl();
    const fallbackPosition = progressFallbackEntry(opts && opts.progress, opts && opts.progressAt);
    if (docData.title) doc.title = docData.title;
    const statusEl = doc.getElementById('jr-status');
    if (statusEl) statusEl.remove();

    // v3.10.0：JReader（能改文章）才留原稿給編輯模式
    const editable = !ctx.readOnly && !!(PC && typeof PC.supportsLibraryTools === 'function' && PC.supportsLibraryTools(ctx.service));
    const container = buildArticleContainer(docData, doc, {
      detectLanguage: PC && PC.detectHanLanguage,
      sourceLink: !!ctx.readOnly, // 公開分享頁在作者列下方放原文連結（v3.4.7 起，原本在文末）
      keepSource: editable,
      archiveEnd: archiveEndAllowed(docData, ctx) // v3.15.0 文章末尾「封存這篇」
    });
    // v3.4.7：本機存的圖（App 離線預載）先換上，再掛進頁面、預載
    if (opts && opts.images) applyCachedImages(container, opts.images);
    doc.body.appendChild(container);

    // 主動預載全部圖片（翻頁模式 WebKit 遠欄圖延遲載入修法，見 preloadImages 註解）
    preloadImages(container, global.Image);
    attachImageRetry(container, global, doc);

    // reader 頁退出語意：回 feed（不剝版型）。必須在 enterFromContainer 之前設好，
    // 之後 JRead 圖示「退出閱讀模式」/ ESC / floating-icon 短按都會走到 main.js
    // exitReaderMode 的這個 hook 導回 feed（v1.5.3 移除返回箭頭後，這是唯一退出入口）。
    // v1.10.0：JReader 畫重點（只做 Readwise）。必須在 enterFromContainer 之前
    // attach——它的 H 鍵 listener 要比 main.js keyguard 早註冊（兩者都是 window
    // capture，keyguard 會 stopImmediatePropagation），見 reader-highlights.js
    // v2.6.0：公開唯讀模式（ctx.readOnly）只標 host 給的重點（定位＋標記層）；不掛 E 鍵
    // 封存、不寫回閱讀進度——這兩支與畫重點都會打 API
    // v3.1.0：文章資訊面板最先掛——它的 window capture 按鍵接手（面板內的輸入框：筆記、標籤）必須比
    // H 鍵畫重點、A 鍵封存早註冊。面板在 shadow DOM，那兩支看到的 target 是 host 不是輸入框，晚掛的話
    // 在筆記裡打 e 會被當成封存鍵吃掉、還真的去封存（Jimmy 2026-11-24 實測打字後跳回清單）
    // v3.10.0：編輯文章（E 鍵；同樣要比 keyguard 早註冊——編輯中的 Esc / ⌘S 要先收到）。文章資訊面板的
    // 「編輯文章」「重新抓取文章」按鈕接這裡
    // v3.28.3（review 2026-12-26 R9-01）：會重新整理頁面的路都經過這裡，編輯文章中一律不重新整理（還沒儲存的
    // 修改會直接不見，iOS 沒有 beforeunload 對話框兜底）。各按鈕自己也擋（reader-info blockedByEditing），
    // 這裡是最後一道：新加的入口忘了擋也不會掉資料。編輯存檔成功那條路先 stop() 才呼叫，不受影響
    const refetch = () => {
      const ED = global.__JReadReaderEdit;
      const attr = (ED && ED.EDITING_ATTR) || 'data-jread-editing';
      if (doc && doc.documentElement && doc.documentElement.hasAttribute(attr)) {
        if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(_t('請先儲存或取消編輯'), { kind: 'info', id: 'jr-edit-block' });
        return Promise.resolve(false);
      }
      return refetchArticle(docData, ctx);
    };
    const editCtl = editable ? attachEdit(docData, container, ctx, refetch) : null;
    // v2.5.0：閱讀位置寫回 Readwise。「上次送出的值」以這次實際採用的進度為起點
    //（快取命中時 docData 是文章快取、進度可能取自較新的 feed 快取）
    // v3.17.0：讀完狀態（readState）——寫回、頂端進度條的點、翻頁頁碼「已讀完」、文章資訊面板的
    // 設為已閱讀 / 設為未讀共用。不寫回進度的（公開分享頁、Instapaper、PDF）沒有讀完狀態
    const startProgress = opts && opts.progress != null ? opts.progress : docData.reading_progress;
    let readState = ctx.readOnly ? null : createReadState(startProgress);
    const onPosition = ctx.readOnly ? null : attachProgressSync(
      Object.assign({}, docData, { reading_progress: startProgress }), ctx, { readState });
    if (!onPosition) readState = null;
    // v3.26.3（Jimmy 2026-12-08「已讀完的文章再度開啟時，一律從第一頁開啟」）：進場時已讀完＝從頭開始，不跳到這台
    // 上次停的位置（讀完的文章外部進度本來就不跳，見 progressFallbackEntry；剩本機記錄會跳回文末或往回翻找的地方）。
    // 跟讀完狀態同一個判斷（readState），沒有讀完狀態的（公開分享頁、Instapaper、PDF）照舊
    const startAtTop = readStartAtTop(readState, startProgress, opts && opts.progressAt);
    // v3.21.0：這篇存下來的圖卡（圖卡頁「儲存圖卡」、文章資訊「圖卡」共用這一份）。只有 JReader 有
    ctx.cards = createTextshotStore(docData, ctx);
    const info = ctx.readOnly ? null : attachInfoPanel(docData, container, ctx, {
      readState,
      onEdit: editCtl ? () => editCtl.start() : null,
      onRefetch: refetch,
      // v3.13.1：面板「產生摘要」成功 → 標題下的摘要區與文章快取跟著換
      onSummary: (text) => applySummary(docData, container, ctx, text),
      // v3.14.0：面板「編輯文章資訊」成功 → 只改了摘要（而且還有字）就地換；改到標題、作者、日期、網站、封面這些
      // 畫在標題區的，走「重新抓取文章」同一條路重新整理（文章快取拿掉、重新畫）
      onMeta: (fields, d) => (metaOnlySummary(fields, d) ? applySummary(docData, container, ctx, d.summary) : refetch())
    });
    const hl = attachHighlights(docData, container, ctx);
    logHighlightSync(hl, docData, container);
    // v3.11.3：搜尋內文（F 或 / 鍵、右下角圓鈕）。公開分享頁也有。Esc 收搜尋列要比 main.js 的 Esc 退出早註冊
    attachFind(container, ctx);
    // v2.1.0：A 鍵封存（v3.10.0 前是 E）（同樣要比 keyguard 早註冊）
    // v3.15.0：文章末尾「封存這篇」接同一支 trigger（拿不到就把按鈕拿掉）
    attachArchiveEnd(container, ctx.readOnly ? null : attachArchiveKey(docData, ctx));
    // v3.1.0：V 鍵開啟原始網址（公開分享頁也有：只是開連結）
    attachSourceKey(docData, ctx);
    // v3.5.6：摘要折疊的點擊與記憶（公開分享頁也有：狀態存訪客自己的瀏覽器）
    attachSummaryToggle(container, ctx);
    // v3.21.0：長按標題複製標題（公開分享頁也有）
    attachTitleCopy(container, ctx);
    // v3.1.0：告訴 JReader「剛打開這篇」（Progress 分頁排序）
    if (!ctx.readOnly) markOpened(docData, ctx);
    bindReadStateDisplay(readState, NS);

    // 公開唯讀模式：有 host 給的 exitUrl 就導過去，沒有就沒有出口（ESC / 短按不剝版型、
    // 懸浮按鈕選單不列「回到文章列表」，見 NS.state.readerNoExit）
    const exitHref = ctx.readOnly ? (ctx.exitUrl || '') : backHref;
    const backToFeed = function () {
      if (!exitHref) return;
      flushPendingLayoutLog(); // 還在等版面落定就退出：先補記「排版套用完成」
      rlog('退出回清單', Object.assign({ id: String(docData.id || ''), to: exitHref }, layoutMode(NS)));
      flushLog();
      global.location.href = exitHref;
    };
    NS.state.readerHostPage = true;
    NS.state.readerNoExit = !exitHref;
    NS.onReaderExit = backToFeed;
    // v3.4.0：懸浮按鈕選單「重新抓取文章」（floating-icon 看到這個 hook 才列）。公開分享頁沒有
    // 服務可重抓，不掛
    // v3.10.0：有文章資訊面板（JReader）時「重新抓取文章」搬進面板、選單不再列（Jimmy 2026-12-01）；Readwise /
    // Instapaper 沒有面板，照舊在選單
    NS.onReaderRefetch = (ctx.readOnly || info) ? null : refetch;

    // 2026-10-07 review C-22 / F-3：進場失敗（回 false 或 reject）要有出口——
    // 狀態列已拆、容器已掛，若靜默失敗使用者只看到裸文章、ESC 也退不回（main.js
    // 的 exitReaderMode 以 active 為 guard）。把狀態列放回去顯示失敗文案 + 回
    // feed 連結，不依賴 active flag。
    if (typeof NS.enterFromContainer === 'function') {
      const enterT0 = Date.now();
      const onEnterFailed = (err) => {
        rlog('套用閱讀版型失敗', { id: String(docData.id || ''), reason: err ? String(err.message || err).slice(0, 120) : 'enterFromContainer 回 false', ms: Date.now() - enterT0 }, 'error');
        showEnterFailed(doc, statusEl, container, err, backHref);
      };
      Promise.resolve()
        .then(() => NS.enterFromContainer(container, (fallbackPosition || onPosition || startAtTop) ? { fallbackPosition, onPosition, startAtTop } : undefined))
        .then((ok) => {
          if (ok === false) { onEnterFailed(null); return; }
          const applied = {
            id: String(docData.id || ''), ms: Date.now() - enterT0,
            lang: container.getAttribute('lang') || '', category: docData.category || '',
            imgs: container.querySelectorAll('img').length,
            remoteProgress: fallbackPosition ? fallbackPosition.ratio : null,
            fromTop: !!startAtTop,
            progressWrite: !!onPosition
          };
          // v2.5.5：翻頁模式的頁數等版面落定才讀（見 whenLayoutSettled）
          const logApplied = (settled) => rlog('排版套用完成', Object.assign(applied, layoutMode(NS), { settled }));
          if (layoutMode(NS).mode === 'paged') {
            flushPendingLayoutLog();
            const w = whenLayoutSettled(container, (settled) => {
              if (pendingLayoutLog === w) pendingLayoutLog = null;
              logApplied(settled);
            }, opts && opts.deps);
            pendingLayoutLog = w;
            try { global.addEventListener('pagehide', () => { if (pendingLayoutLog) { flushPendingLayoutLog(); flushLog(); } }, { once: true }); } catch (_) { /* 非瀏覽器環境 */ }
          } else {
            logApplied(true);
          }
          watchLayoutMode(NS, global.browser);
          if (ctx.jumpHl) jumpToHighlight(container, ctx.jumpHl, hl, { NS, doc, win: global });
        }, onEnterFailed);
    }
  }

  // v3.12.0：文章重點頁點某條重點進來（article.html?hl=<重點 id>）——版型套好、重點標上之後跳到那條重點，
  // 閃一下讓眼睛找得到。重點還沒標上（第一次開、快取沒有）就等這篇的重點同步完再找；找不到不動、跳 toast。
  // 搬位置交給 position-memory jumpTo：取消進場還原（不被拉回上次讀到的地方）、跳轉不算閱讀進度（比照搜尋）。
  // 翻頁模式跳到重點開頭所在的那一頁（paged-mode pageOfRanges，搜尋內文同一支）；捲動模式捲到畫面上方 30% 處。
  // 同一頁只跳一次（快取版與新資料各畫一次時不重跳）。回 Promise<boolean>＝有沒有跳到。deps 供 spec 注入
  const HL_FLASH_ATTR = 'data-jread-hl-flash';
  const HL_FLASH_MS = 2200;
  let hlJumpDone = false;
  function revealElement(el, NS, win) {
    const P = NS && NS.pagedMode;
    if (P && typeof P.isInstalled === 'function' && P.isInstalled() && typeof P.pageOfRanges === 'function' && typeof P.goToPage === 'function') {
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      const page = P.pageOfRanges([range])[0];
      const pos = typeof P.getPosition === 'function' ? P.getPosition() : null;
      if (page != null && (!pos || pos.idx !== page)) P.goToPage(page);
      return;
    }
    const r = el.getBoundingClientRect();
    const top = Math.max(0, (win.scrollY || 0) + r.top - (win.innerHeight || 0) * 0.3);
    try { win.scrollTo({ top, behavior: 'auto' }); } catch (_) { win.scrollTo(0, top); }
  }
  function jumpToHighlight(container, hlId, hl, deps) {
    const d = deps || {};
    const NS = d.NS || global.__JRead;
    const doc = d.doc || global.document;
    const win = d.win || global;
    const HLM = d.HL || global.__JReadReaderHighlights;
    const ctxOutbox = global.__JReadReaderOutbox && global.__JReadReaderOutbox.current(); // 離線畫的重點補送後 id 會換
    if (!hlId || hlJumpDone || !container || !HLM || !HLM.HL_ATTR) return Promise.resolve(false);
    const marks = () => Array.from(container.querySelectorAll('[' + HLM.HL_ATTR + ']')).filter((m) => { const v = m.getAttribute(HLM.HL_ATTR); return v === hlId || (ctxOutbox && v === ctxOutbox.realId(hlId)); });
    const go = () => {
      const all = marks();
      if (!all.length || hlJumpDone) return false;
      hlJumpDone = true;
      const PMem = NS && NS.positionMemory;
      const apply = () => revealElement(all[0], NS, win);
      if (PMem && typeof PMem.jumpTo === 'function') PMem.jumpTo(apply); else apply();
      for (const m of all) m.setAttribute(HL_FLASH_ATTR, '');
      win.setTimeout(() => { for (const m of all) m.removeAttribute(HL_FLASH_ATTR); }, HL_FLASH_MS);
      rlog('跳到重點', { hl: hlId, marks: all.length });
      return true;
    };
    if (go()) return Promise.resolve(true);
    const ready = hl && hl.ready && typeof hl.ready.then === 'function' ? hl.ready : Promise.resolve(null);
    return ready.then(() => {
      if (go()) return true;
      if (!hlJumpDone && NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(_t('在文章裡找不到這條重點'), { kind: 'info' });
      rlog('跳到重點：找不到', { hl: hlId }, 'warn');
      return false;
    }, () => false);
  }
  api.jumpToHighlight = jumpToHighlight;
  api.resetHighlightJumpForTest = () => { hlJumpDone = false; };

  // v3.4.0：重新抓取這篇（Jimmy 2026-11-25「單篇文章加入從稍後閱讀重抓」）。文章頁先讀本機
  // 文章快取，服務端內容更新過（重新解析、修過內文）但 updated_at 沒變時快取一直沿用舊版。
  // 做法：刪掉這篇的快取再重新整理——載入流程（init → loadFromCache miss → fetchAndRender）
  // 就會從服務重抓並寫回快取，不另寫一條抓取＋重繪的路。IndexedDB 不可用時本來就每次走
  // API，直接重新整理。永不 reject，回是否真的刪到快取。deps 供 spec 注入（RC / location）
  function refetchArticle(docData, ctx, deps) {
    const d = deps || {};
    const RC = d.RC || global.__JReadReaderCache;
    const loc = d.location || global.location;
    const id = docData && docData.id != null ? String(docData.id) : '';
    rlog('重新抓取文章', { id });
    flushLog();
    const reload = () => { try { loc.reload(); } catch (_) { /* 非瀏覽器環境 */ } };
    if (!RC || !id || typeof RC.accountKey !== 'function') { reload(); return Promise.resolve(false); }
    const account = RC.accountKey(ctx && ctx.service, ctx && ctx.creds);
    return Promise.resolve()
      .then(() => RC.openArticleStore(d.storeOpts))
      .then((store) => {
        if (!store || typeof store.remove !== 'function') return false;
        return store.remove(account, id).then((ok) => { store.close(); return ok; });
      })
      .catch(() => false)
      .then((ok) => {
        // v3.28.3（review 2026-12-26 R9-06）：快取刪不掉（IndexedDB 暫時不可用）時留一個「這篇下次載入略過
        // 快取」的記號，不然重新整理後快取命中、畫出來的是舊稿——剛存的修改看起來像沒存到
        if (!ok) markSkipCache(id, d.session);
        reload();
        return !!ok;
      });
  }
  const SKIP_CACHE_KEY = 'jread-skip-article-cache';
  function sessionStore(given) {
    if (given) return given;
    try { return global.sessionStorage || null; } catch (_) { return null; }
  }
  function markSkipCache(id, given) {
    const ss = sessionStore(given);
    if (!ss || !id) return;
    try { ss.setItem(SKIP_CACHE_KEY, String(id)); } catch (_) { /* 私密瀏覽等寫不進去：退回原本行為 */ }
  }
  // 讀一次就清掉；回這篇這次載入要不要略過快取
  function takeSkipCache(id, given) {
    const ss = sessionStore(given);
    if (!ss || id == null) return false;
    try {
      const v = ss.getItem(SKIP_CACHE_KEY);
      if (v == null) return false;
      ss.removeItem(SKIP_CACHE_KEY);
      return v === String(id);
    } catch (_) { return false; }
  }

  // v3.14.0：編輯文章資訊只改了摘要、而且改完還有字＝標題下的摘要區就地換就好（清掉摘要要拿掉整個區塊，走重新整理）
  function metaOnlySummary(fields, d) {
    return Array.isArray(fields) && fields.length === 1 && fields[0] === 'summary' && !!(d && String(d.summary || '').trim());
  }

  // v3.13.1：文章資訊「產生摘要／重新產生摘要」成功後（reader-info.js 呼叫）：
  // - 標題下已有摘要區：就地換掉清單項目（只換 li，不重建整個區塊——閱讀模式中新插入的互動元素會被 cleaner 的
  //   動態雜訊判定掃到）。原本沒有摘要區（沒摘要、或摘要跟主文開頭重複被略過）就不插，下次打開這篇才出現
  // - 文章快取裡那篇的 summary 一起換（伺服器不動 updated_at，快取判不出過期）
  // 回 true＝畫面上的摘要區有換
  function applySummary(docData, container, ctx, text, deps) {
    const d = deps || {};
    const RC = d.RC || global.__JReadReaderCache;
    const summary = String(text || '');
    if (docData) docData.summary = summary;
    const id = docData && docData.id != null ? String(docData.id) : '';
    if (RC && id && typeof RC.accountKey === 'function' && typeof RC.openArticleStore === 'function') {
      const account = RC.accountKey(ctx && ctx.service, ctx && ctx.creds);
      Promise.resolve().then(() => RC.openArticleStore(d.storeOpts)).then((store) => {
        if (!store || typeof store.setSummary !== 'function') return;
        return store.setSummary(account, id, summary).then(() => store.close());
      }).catch(() => {});
    }
    const block = container && container.querySelector ? container.querySelector('[' + SUMMARY_ATTR + ']') : null;
    const ul = block && block.querySelector('ul');
    if (!ul) return false;
    const document = ul.ownerDocument;
    const paras = summaryParagraphs(summary);
    const lis = Array.from(ul.children);
    paras.forEach((para, i) => {
      let li = lis[i];
      if (!li) {
        li = document.createElement('li');
        li.style.cssText = lis[0] ? lis[0].style.cssText : 'margin: 0.15em 0; font-size: inherit !important; line-height: inherit !important;';
        ul.appendChild(li);
      }
      li.textContent = para;
    });
    for (let i = paras.length; i < lis.length; i++) lis[i].remove();
    const pm = ctx && ctx.NS && ctx.NS.pagedMode;
    try { if (pm && typeof pm.isInstalled === 'function' && pm.isInstalled() && typeof pm.refresh === 'function') pm.refresh(); } catch (_) { /* */ }
    return true;
  }

  // v3.1.0：打開文章時告訴 JReader（PC.markJReaderOpened）。只開沒捲動時閱讀進度不會寫回，Progress
  // 分頁就不會把它排到最前（Jimmy 2026-11-24「在 progress 讀第二篇，退出後應該變第一篇」）。
  // 只對 JReader（Readwise 有呼叫次數限制、也沒有這個欄位）；同一頁快取版與新資料各畫一次，只送一次
  const openedSent = new Set();
  function markOpened(docData, ctx) {
    const { PC, service, creds } = ctx || {};
    const id = docData && docData.id != null ? String(docData.id) : '';
    if (!id || openedSent.has(id)) return false;
    if (!PC || typeof PC.markJReaderOpened !== 'function' || typeof PC.supportsLibraryTools !== 'function') return false;
    if (!PC.supportsLibraryTools(service) || !creds || !creds.token) return false;
    openedSent.add(id);
    try { Promise.resolve(PC.markJReaderOpened({ token: creds.token, base: creds.base, id })).catch(() => {}); } catch (_) { return false; }
    return true;
  }

  // v3.1.0：文章資訊面板（reader-info.js）。掛不上不影響閱讀
  function attachInfoPanel(docData, container, ctx, actions) {
    const INFO = global.__JReadReaderInfo;
    if (!INFO || typeof INFO.attach !== 'function') return null;
    const { NS, doc, PC, service, creds } = ctx;
    const a = actions || {};
    try {
      return INFO.attach({ doc, win: global, NS, PC, service, creds, docData, container, tab: ctx.tab, readState: a.readState || null, onEdit: a.onEdit, onRefetch: a.onRefetch, textshots: savedTextshotsApi(docData, ctx), onSummary: a.onSummary, onMeta: a.onMeta });
    } catch (_) { return null; }
  }

  // v3.11.3：搜尋內文（reader-find.js）。掛不上不影響閱讀
  function attachFind(container, ctx) {
    const RF = global.__JReadReaderFind;
    if (!RF || typeof RF.attach !== 'function') return null;
    try { return RF.attach({ doc: ctx.doc, win: global, NS: ctx.NS, container }); } catch (_) { return null; }
  }

  // v3.10.0：編輯文章（reader-edit.js）。掛不上不影響閱讀
  function attachEdit(docData, container, ctx, refetch) {
    const ED = global.__JReadReaderEdit;
    const source = articleSource(container);
    if (!ED || typeof ED.attach !== 'function' || !source) return null;
    const { NS, doc, PC, creds } = ctx;
    try {
      return ED.attach({
        doc, win: global, NS, PC, creds, docData, container, source,
        excise: SANITIZE_EXCISE_TAGS,
        isPaged: () => layoutMode(NS).mode === 'paged',
        // v3.10.1：翻頁模式下編輯＝暫時切捲動（main.js NS.setPagedSuspended，不改設定）
        suspendPaged: typeof NS.setPagedSuspended === 'function' ? (on) => NS.setPagedSuspended(on) : null,
        refetch
      });
    } catch (_) { return null; }
  }

  // 重點同步結果摘要（attach 回傳的 ready 是既有 promise；只讀結果，不碰同步流程）
  function logHighlightSync(hl, docData, container) {
    if (!hl || !hl.ready || typeof hl.ready.then !== 'function') return;
    const t0 = Date.now();
    hl.ready.then((r) => {
      const HL = global.__JReadReaderHighlights;
      let marks = 0;
      try { marks = HL && HL.HL_ATTR ? container.querySelectorAll('[' + HL.HL_ATTR + ']').length : 0; } catch (_) { marks = 0; }
      rlog('重點同步', { id: String((docData && docData.id) || ''), ok: !!(r && r.ok), full: !!(r && r.full), marks, ms: Date.now() - t0 },
        (r && r.ok) ? 'info' : 'warn');
    }, () => {});
  }

  function highlightMeta(d) {
    const m = {};
    for (const k of ['title', 'author', 'site_name', 'source_url', 'image_url', 'summary', 'saved_at']) if (d && d[k]) m[k] = d[k];
    return m;
  }
  function attachHighlights(docData, container, ctx) {
    const HL = global.__JReadReaderHighlights;
    const { NS, doc, PC, service, creds } = ctx;
    // v2.6.0：公開唯讀模式只走「定位＋標記」層（host 給的重點清單），不同步、不編輯
    if (ctx.readOnly) {
      if (!HL || typeof HL.attachReadOnly !== 'function') return null;
      const bodyEl = container.querySelector('[data-jread-reader-body]');
      try { return HL.attachReadOnly({ doc, bodyEl, highlights: ctx.highlights }); } catch (_) { return null; }
    }
    // v2.6.0：能力判斷讀 PC.supportsHighlights（readwise / jreader）
    const supported = PC && typeof PC.supportsHighlights === 'function'
      ? PC.supportsHighlights(service) : service === 'readwise';
    // v2.4.11（review D-04）：換成非 Readwise 服務後，重點快取不會再被覆寫——留著
    // 只是佔 storage.local 配額（與閱讀位置共用）。順手移除；換回 Readwise 時重抓一次
    if (service && !supported) {
      try {
        const st = global.browser && global.browser.storage && global.browser.storage.local;
        const key = HL && HL.CACHE_KEY;
        if (st && key) Promise.resolve(st.remove(key)).catch(() => {});
      } catch (_) { /* 清不掉不影響閱讀 */ }
      return null;
    }
    if (!HL || !supported || !creds || !creds.token) return null;
    const bodyEl = container.querySelector('[data-jread-reader-body]');
    const storage = global.browser && global.browser.storage && global.browser.storage.local;
    try {
      return HL.attach({
        doc, win: global, bodyEl, docId: String(docData.id || ''), token: creds.token, base: creds.base,
        PC, NS, storage,
        // v3.27.0：離線畫的重點還沒送出，標記時要一起疊上去；meta＝離線時文章重點頁列得出標題
        outbox: ctx.outbox || null,
        docMeta: highlightMeta(docData),
        // v3.6.0：點既有重點 →「圖卡」
        onTextshot: (id, items) => openTextshot(docData, items, id, { doc, NS, cards: ctx.cards })
      });
    } catch (_) { return null; }  // 畫重點掛不上不影響閱讀
  }

  // v3.6.0：Textshot（reader-textshot.js 檔頭有架構說明）。全螢幕 iframe 掛 <html> 直下（id 以 __jread- 開頭＝
  // JRead 注入的 UI，cleaner / 編輯模式不動它），src 用 runtime.getURL 組——網頁版文章頁網址跟 core 靜態檔不同路徑，
  // 相對路徑會 404。iframe 載好後同源直接呼叫裡面的 mount。App：儲存 / 分享走原生（__jreadApp.shareImage）
  const TEXTSHOT_FRAME_ID = '__jread-textshot-frame';
  function textshotByline(docData) {
    const parts = [];
    if (docData && docData.author) parts.push(String(docData.author));
    if (docData && docData.site_name && String(docData.site_name) !== String(docData.author || '')) parts.push(String(docData.site_name));
    return parts.join(' · ');
  }
  // v3.6.1：圖卡沿用 JRead 目前的顯示字型（Jimmy 2026-11-26「不需要選擇字型」）。字型名取主文段落的 computed
  // font-family；字型實體是 styler 注入的 @font-face（網址已是絕對的），整條規則抄給 iframe。只掃最外層規則
  //（@font-face 不會包在 @media 裡，也避開逐層遞迴 cssRules 的成本）
  function readerFontInfo(doc) {
    const out = { fontStack: '', fontFaceCss: '' };
    try {
      const view = doc.defaultView;
      const p = doc.querySelector('[data-jread-reader-body] p') || doc.querySelector('[data-jread-reader-body]') || doc.body;
      if (p && view) out.fontStack = view.getComputedStyle(p).fontFamily || '';
    } catch (_) { /* */ }
    const faces = [];
    for (const sheet of Array.from(doc.styleSheets || [])) {
      let rules = null;
      try { rules = sheet.cssRules; } catch (_) { continue; }   // 跨來源樣式表讀不到
      for (const r of Array.from(rules || [])) {
        if (r && r.type === 5 && r.cssText) faces.push(r.cssText);   // CSSRule.FONT_FACE_RULE
      }
    }
    out.fontFaceCss = faces.join('\n');
    return out;
  }
  function readSafeBottom(doc) {
    try {
      const v = doc.defaultView.getComputedStyle(doc.documentElement).getPropertyValue('--__jread-app-safe-bottom');
      return Math.max(0, parseFloat(v) || 0);
    } catch (_) { return 0; }
  }
  // v3.21.0：儲存圖卡（Jimmy 2026-12-06「儲存當篇文章製作好的圖卡，以後從文章資訊就能看到儲存的圖卡」）。
  // 存的是「怎麼畫」（文字、標題、作者列、樣式、比例），不是圖檔——打開時照這份重畫；存在 JReader 這篇文章上
  //（PUT /api/v1/documents/<id>/textshots 整組蓋過去），所以換裝置也看得到。Readwise / Instapaper 沒有地方存，不提供。
  // 每次寫入前先向伺服器要最新的一份再改（文章快取不一定有這欄、別台裝置可能剛存過；整組蓋過去不能拿舊的蓋）；
  // 要不到（離線）就不寫。docData.textshots 是畫面讀的那一份，改了通知 onChange（文章資訊面板重畫）
  const TEXTSHOTS_MAX = 50;
  function cleanTextshots(v) {
    return Array.isArray(v) ? v.filter((c) => c && typeof c.id === 'string' && c.id && typeof c.text === 'string' && c.text.trim()) : [];
  }
  function createTextshotStore(docData, ctx, deps) {
    const d = deps || {};
    const PC = ctx && ctx.PC;
    const creds = ctx && ctx.creds;
    if (!ctx || ctx.readOnly || ctx.service !== 'jreader' || !docData || !docData.id || !creds || !creds.token) return null;
    if (!PC || typeof PC.setJReaderTextshots !== 'function' || typeof PC.getJReaderDocument !== 'function') return null;
    const rw = { token: creds.token, base: creds.base };
    const id = String(docData.id);
    const now = d.now || (() => new Date());
    const newId = d.newId || (() => 'ts' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
    const listeners = [];
    let rev = 0;
    const list = () => cleanTextshots(docData.textshots);
    const set = (v) => {
      docData.textshots = cleanTextshots(v);
      rev++;
      for (const fn of listeners) { try { fn(); } catch (_) { /* */ } }
    };
    const fail = (r, action) => ({
      ok: false,
      message: r && PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action, service: 'jreader' }) : _t('{action}失敗，稍後再試', { action })
    });
    async function write(action, mutate) {
      let got;
      try { got = await PC.getJReaderDocument(Object.assign({ id }, rw)); } catch (_) { got = null; }
      if (!got || !got.ok || !got.doc) return fail(got, action);
      const next = mutate(cleanTextshots(got.doc.textshots));
      // v3.25.1：id＝這個動作對到的那張（剛存的，或「已經存過」的那張），圖卡頁拿它把按鈕換成刪除圖卡
      if (next.message) return next.id ? { ok: false, message: next.message, id: next.id } : { ok: false, message: next.message };
      let r;
      try { r = await PC.setJReaderTextshots(Object.assign({ id, textshots: next.list }, rw)); } catch (_) { r = null; }
      if (!r || !r.ok) return fail(r, action);
      set(r.textshots);
      return next.id ? { ok: true, id: next.id } : { ok: true };
    }
    const str = (v) => (v == null ? '' : String(v));
    return {
      list,
      get rev() { return rev; },
      onChange: (fn) => { if (typeof fn === 'function') listeners.push(fn); },
      // 文章資訊面板重抓文件後帶回伺服器的那份；重抓期間這裡寫過（rev 變了）就不拿舊快照蓋回
      sync: (v, atRev) => { if (atRev === rev && Array.isArray(v)) set(v); },
      save: (card) => write(_t('儲存'), (base) => {
        if (base.length >= TEXTSHOTS_MAX) return { message: _t('最多存 {n} 張圖卡，請先刪掉幾張', { n: TEXTSHOTS_MAX }) };
        const c = card || {};
        // 一模一樣的已經存過（連按兩次、或同一張再存一次）：不重複存
        const same = (x) => ['text', 'title', 'byline', 'style', 'ratio'].every((k) => str(x[k]) === str(c[k]));
        const dup = base.find(same);
        if (dup) return { message: _t('這張圖卡已經存過了'), id: dup.id };
        const cid = newId();
        return { id: cid, list: base.concat([{
          id: cid, text: str(c.text), title: str(c.title), byline: str(c.byline), style: str(c.style), ratio: str(c.ratio),
          created_at: now().toISOString()
        }]) };
      }),
      remove: (cardId) => write(_t('刪除'), (base) => ({ list: base.filter((c) => c.id !== cardId) }))
    };
  }
  // 打開已存的圖卡（文章資訊面板「圖卡」一列點進來）：每張照存的樣子畫，可以再存成圖片、分享或刪除
  function openSavedTextshots(docData, cards, startId, deps) {
    if (!cards) return null;
    const items = cards.list().map((c) => ({ id: c.id, savedId: c.id, text: c.text, title: c.title || '', byline: c.byline || '', style: c.style, ratio: c.ratio }));
    return openTextshot(docData, items, startId, Object.assign({}, deps, { cards }));
  }
  // 給文章資訊面板的那一面：清單、打開、重抓後同步、變動通知
  function savedTextshotsApi(docData, ctx) {
    const cards = ctx && ctx.cards;
    if (!cards) return null;
    return {
      list: cards.list,
      get rev() { return cards.rev; },
      sync: cards.sync,
      onChange: cards.onChange,
      open: (cardId) => openSavedTextshots(docData, cards, cardId, { doc: ctx.doc, NS: ctx.NS })
    };
  }
  function openTextshot(docData, items, startId, deps) {
    const d = deps || {};
    const doc = d.doc || global.document;
    const list = Array.isArray(items) ? items : [];
    if (!list.length || doc.getElementById(TEXTSHOT_FRAME_ID)) return null;
    const runtime = d.runtime || (global.browser && global.browser.runtime);
    let src = 'textshot.html';
    try { if (runtime && typeof runtime.getURL === 'function') src = runtime.getURL('reader/textshot.html'); } catch (_) { /* */ }
    const frame = doc.createElement('iframe');
    frame.id = TEXTSHOT_FRAME_ID;
    frame.src = src;
    frame.setAttribute('title', _t('圖卡'));
    frame.style.cssText = 'all: initial; position: fixed; left: 0; top: 0; width: 100vw; height: 100vh; height: 100dvh; border: 0; ' +
      'z-index: 2147483647; display: block; background: rgba(0, 0, 0, 0.94); color-scheme: dark;';
    const prevFocus = doc.activeElement;
    const close = () => {
      frame.remove();
      try { if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus(); } catch (_) { /* */ }
    };
    const app = d.app !== undefined ? d.app : global.__jreadApp;
    const nativeShare = app && typeof app.shareImage === 'function'
      ? (mode) => (blob, name) => app.shareImage(blob, name, mode) : null;
    const index = Math.max(0, list.findIndex((x) => x.id === startId));
    const fontInfo = readerFontInfo(doc);
    const data = {
      items: list, index, title: (docData && docData.title) || '', byline: textshotByline(docData), onClose: close,
      fontStack: fontInfo.fontStack, fontFaceCss: fontInfo.fontFaceCss, safeBottom: readSafeBottom(doc),
      saveImage: nativeShare ? nativeShare('save') : undefined,
      shareImage: nativeShare ? nativeShare('share') : undefined,
      // v3.21.0：儲存圖卡／刪除圖卡（有這篇的圖卡存放處才給，圖卡頁依此決定出不出按鈕）
      saveCard: d.cards ? (card) => d.cards.save(card) : undefined,
      removeCard: d.cards ? (savedId) => d.cards.remove(savedId) : undefined
    };
    // v3.6.4：載不起來（網頁版伺服器沒回圖卡頁＝JReader 2026-11-26 修前的 404）要說出來，不能只閃一下就關
    const fail = () => {
      close();
      const NS = d.NS || global.__JRead;
      try { if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(_t('圖卡開不起來，請重新整理後再試'), { kind: 'error', id: 'jr-textshot', duration: 3500 }); } catch (_) { /* */ }
    };
    frame.addEventListener('load', () => {
      try {
        const w = frame.contentWindow;
        if (w && w.__JReadTextshot && typeof w.__JReadTextshot.mount === 'function') w.__JReadTextshot.mount(data);
        else fail();
      } catch (_) { fail(); }
    });
    doc.documentElement.appendChild(frame);
    return { frame, data, close };
  }

  // v2.1.0：A 鍵封存這篇（Readwise / Instapaper 都走 PC.archiveDocument）。成功
  // → 從 feed 快取移除（否則回 feed 會先閃出已封存的卡片）+ 回 feed；失敗 →
  // toast、留在本頁。window capture、須在 enterFromContainer 之前註冊（main.js
  // keyguard 同階段 stopImmediatePropagation，同 reader-highlights H 鍵）。
  // deps 供 spec 注入：win / RC / storage / navigate。回傳 { trigger } 便於測試。
  const ARCHIVE_TOAST_ID = 'jr-archive';
  // 封存鍵形狀判定的單一來源在 position-memory.js（article.html 先載入、掛在
  // NS.positionMemory）。ctx.NS 是 spec 注入的替身時退回頁面上的 __JRead；Node 環境
  //（jsdom spec 直接 require 本檔）退回 require 同一個檔——都是同一個函式本體
  function archiveKeyShape(NS) {
    const pm = (NS && NS.positionMemory) || (global.__JRead && global.__JRead.positionMemory);
    if (pm && typeof pm.isArchiveKeyShape === 'function') return pm.isArchiveKeyShape;
    if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
      try { return require('../content/position-memory.js').isArchiveKeyShape || null; } catch (_) { return null; }
    }
    return null;
  }
  function attachArchiveKey(docData, ctx, deps) {
    const d = deps || {};
    const { NS, PC, service, creds } = ctx || {};
    const win = d.win || global;
    const id = docData && docData.id != null ? String(docData.id) : '';
    if (!win || !PC || typeof PC.archiveDocument !== 'function' || !id) return null;
    const RC = d.RC || global.__JReadReaderCache;
    const storage = d.storage || (global.browser && global.browser.storage && global.browser.storage.local);
    const backHref = (ctx && ctx.backHref) || feedUrl();
    const navigate = d.navigate || (() => { global.location.href = backHref; });
    const toast = (msg, kind, duration) => {
      if (NS && NS.toast && typeof NS.toast.show === 'function') {
        NS.toast.show(msg, { kind: kind || 'error', id: ARCHIVE_TOAST_ID, duration: duration || 3500 });
      }
    };
    let inFlight = false;
    let done = false;

    async function trigger() {
      if (inFlight || done) return null;
      // review 2026-12-03 E-04：編輯文章中不封存（封存成功會導回清單，還沒儲存的修改直接不見）。
      // 與 reader-info blockedByEditing 同一個訊號（<html data-jread-editing>）、同一句提示
      const de = win.document && win.document.documentElement;
      if (de && de.hasAttribute('data-jread-editing')) { toast(_t('請先儲存或取消編輯'), 'info'); return null; }
      // 已在封存區就不再送（成功 = 什麼都沒變，使用者會以為按了沒反應或被導回 feed
      // 找不到文章）。兩層：
      //   1. 2026-11-15 review D-06：來源分頁（網址 &tab=，feed 卡片帶入）在 FEED_TABS
      //      標為不可封存（RC.isTabArchivable）——與 feed 卡片同一份判定。Instapaper 的 doc 沒有
      //      location，從「封存」分頁打開只能靠這層；原本照送，成功後這篇被從所有分頁
      //      快取移除、導回封存分頁時卡片消失（F-11 描述的「以為被刪」）
      //   2. Readwise doc 帶 location（文章快取命中時 slimDoc 不留這欄，只有直接打
      //      API 那次有值）
      if (RC && typeof RC.isTabArchivable === 'function' && !RC.isTabArchivable(service, ctx && ctx.tab)) {
        rlog('封存略過（來源分頁不可封存）', { id, tab: (ctx && ctx.tab) || '' });
        toast(_t('這篇已在封存區'), 'info'); return null;
      }
      if (docData.location === 'archive') { rlog('封存略過（文件已在封存區）', { id }); toast(_t('這篇已在封存區'), 'info'); return null; }
      inFlight = true;
      toast(_t('封存中…'), 'info', 10000);
      const archiveT0 = Date.now();
      let r;
      try {
        r = await PC.archiveDocument({ service, creds, id });
      } catch (_) {
        r = null; // serviceErrorMessage 對 null 回通用「封存失敗」
      }
      inFlight = false;
      flushPendingLayoutLog(); // 封存成功會直接導回清單，同 backToFeed
      rlog('封存', { id, service, ok: !!(r && r.ok), queued: !!(r && r.queued) || undefined, error: r && r.error, status: r && r.status, ms: Date.now() - archiveT0 },
        (r && r.ok) ? 'info' : 'error');
      flushLog(); // 成功後馬上導回清單，不等 debounce
      if (!r || !r.ok) {
        toast(typeof PC.serviceErrorMessage === 'function'
          ? PC.serviceErrorMessage(r, { action: _t('封存'), service })
          : _t('封存失敗'));
        return r;
      }
      done = true;
      // v3.27.0：離線排隊的（r.queued）清單快取已由 reader-outbox 移到封存那份，不能整篇拿掉
      if (!r.queued && RC && typeof RC.removeFromFeed === 'function' && typeof RC.accountKey === 'function') {
        try { await RC.removeFromFeed(storage, RC.accountKey(service, creds), id); } catch (_) {}
      }
      // v3.4.10：文章快取記成封存（淘汰時先刪）。封存後馬上導回清單，等不到合併計時器——直接寫一次
      if (RC && typeof RC.noteLocations === 'function' && typeof RC.flushLocations === 'function' && typeof RC.accountKey === 'function') {
        RC.noteLocations(RC.accountKey(service, creds), [{ id, location: 'archive' }]);
        try { await RC.flushLocations(d.storeOpts); } catch (_) {}
      }
      // v3.1.0：成功就跳回清單，這頁的 toast 看不到——記一筆給清單頁顯示
      if (RC && typeof RC.setFeedNotice === 'function') {
        let session = d.session;
        if (session === undefined) { try { session = global.sessionStorage; } catch (_) { session = null; } }
        const title = docData && docData.title ? String(docData.title) : '';
        const text = title ? _t('已封存：{title}', { title: title.length > 40 ? title.slice(0, 40) + '…' : title }) : _t('已封存');
        const OB = global.__JReadReaderOutbox;
        RC.setFeedNotice(session, r.queued && OB ? OB.queuedText(text) : text, 'success');
      }
      navigate();
      return r;
    }

    win.addEventListener('keydown', (e) => {
      // v2.5.9：按鍵形狀判定與位置記憶「E 不算閱讀互動」共用同一個函式
      //（position-memory.js isArchiveKeyShape）。拿不到就不觸發（不另留一份判定）
      const isShape = archiveKeyShape(NS);
      if (!isShape || !isShape(e, NS)) return;
      // 長按 repeat 不重複觸發——刻意只擋在這邊（位置記憶那邊 repeat 照樣不算互動）
      if (e.repeat) return;
      e.preventDefault();
      e.stopPropagation();
      trigger();
    }, true);

    return { trigger };
  }

  // v3.1.0：V 鍵開啟原始網址（新分頁）。window capture、比 keyguard 早註冊；輸入框（含 shadow DOM 裡的，
  // NS.isTextInputTarget 看穿開放式 shadow root）、組字中、帶修飾鍵（⌘V 貼上）、長按 repeat 都不觸發。沒有原始網址就提示
  function isSourceKey(e, NS) {
    if (!e || e.type !== 'keydown') return false;
    if (e.key !== 'v' && e.key !== 'V') return false;
    if (e.isComposing || e.keyCode === 229 || e.repeat) return false;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
    // 「在輸入」單一資料源 NS.isTextInputTarget（看穿開放式 shadow root，文章資訊面板的輸入框也算）
    return !(NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target));
  }
  function attachSourceKey(docData, ctx, deps) {
    const d = deps || {};
    const NS = ctx && ctx.NS;
    const win = d.win || global;
    const RC = d.RC || global.__JReadReaderCache;
    if (!win || !RC || typeof RC.openSourceUrl !== 'function') return null;
    function trigger() {
      if (RC.openSourceUrl(win, docData)) return true;
      if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(_t('這篇沒有原始網址'), { kind: 'info', id: 'jr-source' });
      return false;
    }
    win.addEventListener('keydown', (e) => {
      if (!isSourceKey(e, NS)) return;
      e.preventDefault();
      e.stopPropagation();
      trigger();
    }, true);
    return { trigger };
  }

  // v3.21.0：長按文章標題＝複製標題到剪貼簿（Jimmy 2026-12-06「文章頁長按文章標題，複製標題到剪貼簿」）。
  // 觸控、滑鼠都算：按住 TITLE_COPY_MS、位移不超過 TITLE_COPY_SLOP_PX（超過＝捲動或拖曳選字，不算）。
  // 標題＝容器裡主文（[data-jread-reader-body]）以外的 <h1>；編輯文章中（contenteditable）不觸發。
  // 複製時機（v3.21.1 改；iOS 26 模擬器實測）：iOS 的剪貼簿只在「合成的 mouseup / click」裡才算使用者手勢，
  // 計時器、pointerup、touchend 都會被拒（NotAllowedError）。所以時間到試一次（桌面這次就成功）、放手再試一次、
  // 放手後補發的 click 再試一次；任何一次成功就報「已複製標題」。放手後等 TITLE_COPY_VERDICT_MS、
  // 所有嘗試都落空（iOS 按超過約 1.2 秒才放手，系統連 click 都不補發，實測沒有任何事件算手勢）→ 不報失敗，
  // 改提示「再點一下標題就會複製」，TITLE_COPY_TAP_MS 內點標題那一下的 click 來寫；這一下也失敗才報「複製失敗」
  // （v3.21.0 在 pointerup 就下結論，iOS 上一律報失敗）。
  // 視覺提示（v3.21.1）：按滿時間標題變淡（data-jread-title-copy="armed"，樣式在 article.html），放手恢復。
  // 長按後放手補發的 click 吞掉（不然會切換沉浸閱讀）；Android 長按另送的 contextmenu 也吞掉。
  // 觸控裝置上標題關掉文字選取與系統長按選單（article.html 的 CSS 讀 data-jread-title-copy），長按才不會變成選字
  const TITLE_COPY_MS = 500;
  const TITLE_COPY_SLOP_PX = 10;
  const TITLE_COPY_CLICK_GUARD_MS = 800;
  const TITLE_COPY_VERDICT_MS = 700;
  const TITLE_COPY_TAP_MS = 6000;
  const TITLE_COPY_ATTR = 'data-jread-title-copy';
  Object.assign(api, { TITLE_COPY_MS, TITLE_COPY_SLOP_PX, TITLE_COPY_ATTR, TITLE_COPY_VERDICT_MS, TITLE_COPY_TAP_MS });   // const 在 api 物件之後才宣告，這裡補上
  function titleElOf(container, target) {
    const h = target && target.closest ? target.closest('h1') : null;
    if (!h || !container || !container.contains(h)) return null;
    const body = container.querySelector('[data-jread-reader-body]');
    if (body && body.contains(h)) return null;
    if (h.isContentEditable || h.closest('[contenteditable="true"], [contenteditable="plaintext-only"]')) return null;
    return h;
  }
  function attachTitleCopy(container, ctx, deps) {
    const d = deps || {};
    const NS = ctx && ctx.NS;
    const win = d.win || global;
    if (!container || !win) return null;
    const toast = (msg, kind, duration) => {
      const o = { kind, id: 'jr-title-copy' };
      if (duration) o.duration = duration;
      try { if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(msg, o); } catch (_) { /* */ }
    };
    const write = async (text) => {
      try { await win.navigator.clipboard.writeText(text); return true; } catch (_) { return false; }
    };
    for (const h of Array.from(container.querySelectorAll('h1'))) {
      if (titleElOf(container, h)) h.setAttribute(TITLE_COPY_ATTR, '');
    }
    let lp = null;        // 按著的這一次：{ x, y, timer, text, h, fired, ok, failed, pending, wantVerdict, verdictTimer }
    let armed = null;     // 最近一次按滿時間的那一次（放手後補發的 click 還要用它再試一次）
    let firedAt = 0;
    const disarm = (state) => { try { if (state && state.h) state.h.setAttribute(TITLE_COPY_ATTR, ''); } catch (_) { /* */ } };
    const clear = () => { if (lp && lp.timer) win.clearTimeout(lp.timer); disarm(lp); lp = null; };
    const verdict = (state) => {
      if (state.ok || state.failed) return;
      if (state.pending) { state.wantVerdict = true; return; }
      if (!state.retried) {
        // 沒有任何一次寫得進去（iOS 按太久，系統不補發 click）→ 改成「再點一下標題」：點按的 click 一定算手勢
        state.wantVerdict = false;
        state.tapUntil = Date.now() + TITLE_COPY_TAP_MS;
        try { state.h.setAttribute(TITLE_COPY_ATTR, 'armed'); } catch (_) { /* */ }
        state.tapTimer = win.setTimeout(() => { state.tapTimer = 0; state.tapUntil = 0; disarm(state); }, TITLE_COPY_TAP_MS);
        toast(_t('再點一下標題就會複製'), 'info', TITLE_COPY_TAP_MS);
        return;
      }
      state.failed = true;
      toast(_t('複製失敗'), 'error');
    };
    const endTap = (state) => {
      state.tapUntil = 0;
      if (state.tapTimer) { win.clearTimeout(state.tapTimer); state.tapTimer = 0; }
      disarm(state);
    };
    const attempt = (state) => {
      if (state.ok || state.failed) return;
      state.pending++;
      write(state.text).then((ok) => {
        state.pending--;
        if (ok) {
          if (state.ok) return;
          state.ok = true;
          endTap(state);
          if (state.verdictTimer) win.clearTimeout(state.verdictTimer);
          toast(_t('已複製標題'), 'success');
        } else if (state.wantVerdict) verdict(state);
      });
    };
    const release = (state, tryNow) => {
      if (!state || !state.fired) return;
      firedAt = Date.now();
      if (tryNow) attempt(state);
      if (!state.ok && !state.verdictTimer) state.verdictTimer = win.setTimeout(() => verdict(state), TITLE_COPY_VERDICT_MS);
    };
    container.addEventListener('pointerdown', (e) => {
      clear();
      if (e.button != null && e.button !== 0) return;
      const h = titleElOf(container, e.target);
      // 只收半形空白與換行；標題裡的全形空白照留
      const text = h ? String(h.textContent || '').replace(/[ \t\r\n]+/g, ' ').trim() : '';
      if (!text) return;
      const state = { x: e.clientX, y: e.clientY, text, h, fired: false, ok: false, failed: false, pending: 0, wantVerdict: false, verdictTimer: 0, timer: 0 };
      state.timer = win.setTimeout(() => {
        state.timer = 0;
        state.fired = true;
        firedAt = Date.now();
        if (armed && armed !== state) endTap(armed);
        armed = state;
        try { h.setAttribute(TITLE_COPY_ATTR, 'armed'); } catch (_) { /* */ }
        attempt(state);
      }, TITLE_COPY_MS);
      lp = state;
    });
    container.addEventListener('pointermove', (e) => {
      if (!lp || lp.fired) return;
      if (Math.abs(e.clientX - lp.x) > TITLE_COPY_SLOP_PX || Math.abs(e.clientY - lp.y) > TITLE_COPY_SLOP_PX) clear();
    });
    container.addEventListener('pointerup', () => { const state = lp; clear(); release(state, true); });
    container.addEventListener('pointercancel', () => { const state = lp; clear(); release(state, false); });
    const guard = (e) => {
      if (!titleElOf(container, e.target)) return;
      if (armed && armed.tapUntil && Date.now() < armed.tapUntil && e.type === 'click') {
        // 「再點一下標題」的那一下
        e.preventDefault();
        e.stopPropagation();
        const state = armed;
        endTap(state);
        state.retried = true;
        state.wantVerdict = true;
        attempt(state);
        return;
      }
      if (Date.now() - firedAt >= TITLE_COPY_CLICK_GUARD_MS) return;
      e.preventDefault();
      e.stopPropagation();
      // iOS：只有這裡（合成的 click）算使用者手勢
      if (armed && e.type === 'click') attempt(armed);
    };
    container.addEventListener('click', guard, true);
    container.addEventListener('contextmenu', guard, true);
    return { get pending() { return !!lp; } };
  }

  // 進場失敗出口：移除半套容器、把狀態列放回 body 開頭，顯示文案 + 回 feed 連結
  function showEnterFailed(doc, statusEl, container, err, backHref) {
    try { if (container && container.parentNode) container.parentNode.removeChild(container); } catch (_) {}
    const el = statusEl || doc.createElement('div');
    el.id = 'jr-status';
    el.textContent = '';
    const msg = doc.createElement('span');
    msg.textContent = err && err.message ? _t('套用閱讀版型失敗：{reason}，', { reason: String(err.message).slice(0, 80) }) : _t('套用閱讀版型失敗，');
    const back = doc.createElement('a');
    back.href = backHref || feedUrl();
    back.textContent = _t('回文章清單');
    el.appendChild(msg);
    el.appendChild(back);
    if (!el.parentNode) doc.body.insertBefore(el, doc.body.firstChild);
  }

  // 2026-10-07 review F-10：錯誤碼 → 文案的表住 popup-core `serviceErrorMessage`
  //（reader-feed 封存 / 本頁載入共用，帶 action 參數）；本檔不再自帶一份。

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderArticle = api;
    if (global.document) {
      if (global.document.readyState === 'loading') {
        global.document.addEventListener('DOMContentLoaded', init);
      } else {
        init();
      }
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
