// JRead — Article View 文章資訊面板（v3.1.0）
//
// 按 I（或懸浮按鈕選單「文章資訊」）從右側滑出的抽屜；窄螢幕（< 720px）改成從底部
// 升起的面板。平常不佔版面——Readwise Reader 的常駐右側欄會擠壓 JRead 的閱讀寬度與
// 翻頁排版，所以改成按需打開、蓋在內容上、不重排內文。
//
// 只有儲存服務是 JReader 時掛上（PC.supportsLibraryTools 單一判準）：標籤編輯走
// JReader 的 PUT /api/v1/documents/<id>/tags，Readwise 沒有對應端點。
//
// 顏色跟著目前的 JRead 主題：打開時讀閱讀卡（styler 套好的容器）的實際背景 / 文字 /
// 連結色，面板放在 shadow DOM 裡，頁面與 styler 的樣式都碰不到它。
//
// dual export：module.exports 給 jsdom spec、window.__JReadReaderInfo 給頁面。
(function (global) {
  'use strict';

  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }
  const uiLocale = () => (globalThis.__JReadI18n ? globalThis.__JReadI18n.getLocale() : 'zh-TW');

  // jsdom spec（module 環境）用；頁面上走 global.__JReadReaderCache
  const RC_MOD = typeof module !== 'undefined' && module.exports && typeof require === 'function' ? require('./reader-cache.js') : null;

  const WIDE_MIN_PX = 720;
  const HOST_ID = '__jread-info-host';
  // v3.5.3：面板開著時藏翻頁的頁碼與拖曳進度條（Jimmy 2026-11-26 iPhone 截圖：底部面板開著，頁碼仍浮在面板上、
  // 還能拖）。兩者是 styler 的 z-index 最大值、掛在 body 外，面板蓋不住；用 <html> 屬性＋文件層樣式藏掉
  const OPEN_ATTR = 'data-jread-info-open';
  const OPEN_STYLE_ID = '__jread-info-open-style';
  const OPEN_CSS = 'html[' + OPEN_ATTR + '] #__jread-page-indicator, html[' + OPEN_ATTR + '] #__jread-scrub-track' +
    ' { display: none !important; }';
  const CLOSE_ANIM_MS = 200;  // 收起動畫長度，跟 CSS .panel 的 transition 200ms 一致
  const DRAG_CLOSE_PX = 80;
  const DRAG_SLOP_PX = 6;      // 手指移動多少才判定是拖面板還是捲內容
  const DRAG_FLICK_PX = 24;    // 快速往下甩：至少拉這麼多
  const DRAG_FLICK_V = 0.5;    // 快速往下甩：放手前速度（px/ms）
  const NOTES_SAVE_MS = 800; // 筆記停頓多久自動存
  // 閱讀速度（成人默讀一般文章）：
  // - 英文 238 詞／分：Brysbaert 2019 統合分析（190 篇研究、1.9 萬人）非小說的平均值
  //   （Journal of Memory and Language 109, 104047）
  // - 中日文 380 字／分：中文沒有同等規模的統合研究，各研究在 250–500 字之間。取最貼近
  //   「默讀一般文章」的心理學報 2020（52(8) 933–945）句子默讀作業快、慢讀者（458 / 299）的平均
  const CJK_CHARS_PER_MIN = 380;
  const LATIN_WORDS_PER_MIN = 238;

  // v3.14.0 文章資訊可編輯的欄位（順序＝表單順序；正本 PC.JREADER_META_FIELDS，這裡不依賴 popup-core 載入順序）
  const META_KEYS = ['title', 'author', 'published_date', 'site_name', 'image_url', 'summary'];

  const LOCATIONS = [
    { id: 'new', label: 'Inbox' },
    { id: 'later', label: 'Later' },
    { id: 'archive', label: 'Archive' }
  ];
  // reader-cache 在 article.html 比這支晚載入：用到時才讀（jsdom spec 走 RC_MOD）
  const rcNow = () => global.__JReadReaderCache || RC_MOD;
  // 完成提示（正本 reader-cache ACTION_DONE）；資料夾 id → 動作：new＝移回 Inbox
  const doneText = (k) => { const R = rcNow(); return (R && R.ACTION_DONE && R.ACTION_DONE[k]) || ''; };
  const LOCATION_ACTION = { new: 'inbox', later: 'later', archive: 'archive' };

  // 日期 YYYY-MM-DD：正本 reader-cache RC.formatDay（原本這裡逐字相同的一份，2026-11-24 審核收斂）
  function ymd(raw) {
    const R = rcNow();
    return R && typeof R.formatDay === 'function' ? R.formatDay(raw) : '';
  }

  // 估計閱讀時間（分鐘，至少 1；沒有字數回 null）。
  // JReader 回中日韓字數（cjk_char_count）與其他語言詞數（latin_word_count）時兩者各用各的
  // 速度再相加——中英混雜的文章才準。沒有這兩欄（舊版伺服器）退回 word_count 整篇套一種速度，
  // cjkFallback＝這篇以中日文為主
  function readingMinutes(doc, cjkFallback) {
    const d = doc || {};
    const cjk = Number(d.cjk_char_count);
    const latin = Number(d.latin_word_count);
    let min;
    if (Number.isFinite(cjk) && Number.isFinite(latin) && d.cjk_char_count != null && d.latin_word_count != null) {
      min = cjk / CJK_CHARS_PER_MIN + latin / LATIN_WORDS_PER_MIN;
    } else {
      const n = Number(d.word_count);
      if (!Number.isFinite(n)) return null;
      min = n / (cjkFallback ? CJK_CHARS_PER_MIN : LATIN_WORDS_PER_MIN);
    }
    if (!(min > 0)) return null;
    return Math.max(1, Math.round(min));
  }

  // Readwise 形狀的 tags（{ key: { name } }）或字串陣列 → 名稱陣列
  function tagNames(tags) {
    if (Array.isArray(tags)) return tags.map(String).filter(Boolean);
    if (tags && typeof tags === 'object') {
      return Object.keys(tags).map((k) => (tags[k] && tags[k].name) || k).filter(Boolean);
    }
    return [];
  }

  // 新增標籤：去頭尾空白、空的不加、大小寫不同視為同一個（與 JReader 伺服器一致）
  function addTag(list, raw) {
    const name = String(raw || '').trim();
    if (!name) return list;
    if (list.some((t) => t.toLowerCase() === name.toLowerCase())) return list;
    return list.concat(name);
  }

  // 標籤選單的候選：排除已加上的與保留名稱，依最近使用時間新到舊排（伺服器 GET /api/v1/tags 的
  // last_used_at＝最近一次被加到某篇文章的時間；Jimmy 2026-12-07「以使用過的時間排序」）。
  // 沒打字＝全部列出（v3.23.0：點輸入框就跳出選單）；有打字＝前綴比對、不分大小寫。最多 SUGGEST_MAX 個，清單自己捲
  // 伺服器沒給 last_used_at（舊版）時維持伺服器原本的順序（篇數多到少）
  const SUGGEST_MAX = 50;
  // 摘要分段：換行分段、去頭尾空白、空段不算。跟 reader-article.js 的 summaryParagraphs 是同一份規則的雙實作
  //（清單頁不載 reader-article.js、公開分享頁不載本檔，所以各放一份）；兩邊結果一致由
  // jreader-v3240-copy-title.spec.js 守門，改一邊要改另一邊
  function summaryParagraphs(text) {
    return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  }

  function suggestTags(all, typed, current) {
    const q = String(typed || '').trim().toLowerCase();
    const have = new Set((current || []).map((t) => t.toLowerCase()));
    // v3.5.2：保留名稱（jshared＝分享中，由伺服器管）不列入候選——使用者不能自己加
    const R = rcNow();
    const reserved = (n) => !!(R && typeof R.isReservedTagName === 'function' && R.isReservedTagName(n));
    const rows = (all || []).map((t, i) => ({ name: String((t && t.name) || t), at: String((t && t.last_used_at) || ''), i }))
      .filter((r) => r.name && (!q || r.name.toLowerCase().startsWith(q)) && !have.has(r.name.toLowerCase()) && !reserved(r.name));
    rows.sort((a, b) => (a.at === b.at ? a.i - b.i : a.at < b.at ? 1 : -1)); // ISO 時間字串可直接比；沒有時間的排最後
    const hits = rows.map((r) => r.name);
    // v3.4.4：完全相同的排第一——清單預設選第一個、Enter 直接加（Jimmy 2026-11-25），
    // 打完整名稱時 Enter 加的就是它本身，不會變成名稱更長的另一個標籤
    const exact = q ? hits.findIndex((n) => n.toLowerCase() === q) : -1;
    if (exact > 0) hits.unshift(hits.splice(exact, 1)[0]);
    return hits.slice(0, SUGGEST_MAX);
  }

  // 目前閱讀進度（0–1）：翻頁模式讀頁碼，捲動模式讀捲動位置
  // v3.17.0：讀完了沒（門檻正本 reader-cache READ_DONE_RATIO）
  function isReadDone(v) {
    const R = rcNow();
    if (R && typeof R.isReadDone === 'function') return R.isReadDone(v);
    const n = Number(v);
    return v != null && typeof v !== 'boolean' && Number.isFinite(n) && n >= 0.98;
  }
  function docProgress(d) {
    const v = Number(d && d.reading_progress);
    return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
  }
  function currentProgress(win, NS) {
    const pm = NS && NS.pagedMode;
    const pos = pm && typeof pm.getPosition === 'function' ? pm.getPosition() : null;
    if (pos && pos.total > 0) return pos.total <= 1 ? 1 : pos.idx / (pos.total - 1);
    const de = win.document.documentElement;
    const max = Math.max(0, (de.scrollHeight || 0) - (win.innerHeight || 0));
    if (!max) return 0;
    return Math.min(1, Math.max(0, (win.scrollY || 0) / max));
  }

  const CSS = `
    :host { all: initial; }
    .backdrop { position: fixed; inset: 0; z-index: 2147483600; background: transparent; }
    .panel {
      position: fixed; z-index: 2147483601; box-sizing: border-box; overflow-y: auto; overflow-x: hidden;
      background: var(--bg); color: var(--fg);
      font: 14px/1.55 system-ui, -apple-system, "PingFang TC", "Microsoft JhengHei", sans-serif;
      -webkit-font-smoothing: antialiased; overscroll-behavior: contain;
    }
    .panel.wide {
      top: 0; right: 0; bottom: 0; width: 320px; padding: 20px 20px 28px;
      box-shadow: -8px 0 24px rgba(0,0,0,.14); border-left: 1px solid var(--line);
      transform: translateX(100%); transition: transform 200ms ease-out;
    }
    .panel.sheet {
      left: 0; right: 0; bottom: 0; max-height: 70vh;
      /* 底部安全距離：iOS App 由 --__jread-app-safe-bottom 帶進來（env() 在 App 恆 0），兩者取大者（v3.1.1） */
      padding: 8px 20px calc(28px + max(env(safe-area-inset-bottom, 0px), var(--__jread-app-safe-bottom, 0px)));
      border-radius: 14px 14px 0 0; box-shadow: 0 -8px 24px rgba(0,0,0,.16);
      transform: translateY(100%); transition: transform 200ms ease-out;
    }
    .panel.open { transform: none; }
    @media (prefers-reduced-motion: reduce) { .panel { transition: none; } }
    .grab { display: block; width: 40px; height: 5px; margin: 0 auto 12px; border-radius: 3px; background: var(--line); touch-action: none; }
    .panel.wide .grab { display: none; }
    .head { display: flex; align-items: flex-start; gap: 8px; margin: 0 0 14px; }
    .title {
      flex: 1 1 auto; margin: 0; font-size: 17px; font-weight: 700; line-height: 1.4;
      display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
    }
    .close {
      flex: 0 0 auto; width: 28px; height: 28px; margin: -2px -6px 0 0; border: 0; border-radius: 14px;
      background: transparent; color: var(--muted); font-size: 18px; cursor: pointer;
    }
    .close:hover { background: var(--line); }
    .row { margin: 0 0 12px; }
    .label { display: block; font-size: 12px; color: var(--muted); margin: 0 0 4px; }
    .muted { color: var(--muted); }
    .nowrap { white-space: nowrap; }
    a { color: var(--link); text-decoration: underline; text-underline-offset: 2px; }
    /* 點了看同作者 / 同網域的文章（留在 JReader）：虛線底線；開原文（離開）是實線＋↗ */
    .pivot { padding: 0; border: 0; background: none; font: inherit; color: var(--link); cursor: pointer;
      text-decoration: underline dashed; text-underline-offset: 3px; text-align: left; }
    .pivot:hover { text-decoration-style: solid; }
    .sep { color: var(--muted); }
    .prog-line { display: flex; align-items: baseline; gap: 12px; }
    .mark-read { font-size: 13px; }
    .mark-read:disabled { opacity: .5; cursor: default; }
    .bar { height: 4px; border-radius: 2px; background: var(--line); overflow: hidden; margin: 6px 0 0; }
    .bar > i { display: block; height: 100%; background: var(--link); }
    .seg { display: flex; gap: 4px; padding: 3px; border-radius: 10px; background: var(--line); }
    .seg button {
      flex: 1; height: 30px; border: 0; border-radius: 7px; background: transparent;
      color: var(--muted); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer;
    }
    .seg button.on { background: var(--bg); color: var(--fg); box-shadow: 0 1px 3px rgba(0,0,0,.14); }
    .seg button:disabled { cursor: default; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip {
      display: inline-flex; align-items: center; gap: 2px; height: 26px; padding: 0 2px 0 10px;
      border: 1px solid var(--line); border-radius: 13px; font-size: 13px;
    }
    .chip button {
      width: 20px; height: 20px; border: 0; border-radius: 10px; background: transparent;
      color: var(--muted); font-size: 14px; line-height: 1; cursor: pointer;
    }
    .chip button:hover { background: var(--line); }
    .chip.special { padding: 0 10px; color: var(--muted); }   /* v3.5.2 已分享文章：沒有移除鈕 */
    .tag-input-wrap { position: relative; margin-top: 8px; }
    .tag-input {
      box-sizing: border-box; width: 100%; height: 32px; padding: 0 10px;
      border: 1px solid var(--line); border-radius: 8px; background: transparent;
      color: var(--fg); font: inherit; font-size: 13px; outline: none;
    }
    .tag-input:focus { border-color: var(--link); }
    .tag-input::placeholder { color: var(--muted); }
    .suggest {
      position: absolute; left: 0; right: 0; top: 34px; z-index: 1; padding: 4px;
      background: var(--bg); border: 1px solid var(--line); border-radius: 8px;
      box-shadow: 0 6px 18px rgba(0,0,0,.16);
      max-height: 204px; overflow-y: auto; overscroll-behavior: contain; /* v3.23.0：約 6 列半，露出半列提示還能捲 */
    }
    .suggest[hidden] { display: none; }
    .suggest button {
      display: block; width: 100%; text-align: left; padding: 6px 8px; border: 0; border-radius: 6px;
      background: transparent; color: var(--fg); font: inherit; font-size: 13px; cursor: pointer;
    }
    .suggest button:hover, .suggest button.active { background: var(--line); }
    .linkbtn {
      padding: 0; border: 0; background: none; color: var(--link); font: inherit; cursor: pointer;
      text-decoration: underline; text-underline-offset: 2px;
    }
    /* v3.24.0：每段一個項目符號（同文章頁標題下的摘要）；outside 標記讓換行的字對齊在點的後面 */
    .summary { margin: 0; padding: 0 0 0 1.2em; list-style: disc outside; }
    .summary li { margin: 0 0 2px; }
    .summary-actions { margin-top: 8px; }
    .act:disabled { opacity: 0.55; cursor: default; }
    .notes {
      box-sizing: border-box; width: 100%; min-height: 64px; padding: 8px 10px; resize: none; overflow: hidden;
      border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--fg);
      font: inherit; font-size: 14px; line-height: 1.55; outline: none;
    }
    .notes:focus { border-color: var(--link); }
    .notes::placeholder { color: var(--muted); }
    .note-status { display: block; min-height: 16px; margin-top: 2px; font-size: 12px; color: var(--muted); }
    .hl-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
    .hl-item {
      display: block; width: 100%; text-align: left; padding: 6px 8px 6px 10px; border: 0; border-left: 3px solid var(--link);
      border-radius: 0 6px 6px 0; background: transparent; color: var(--fg); font: inherit; font-size: 13px; line-height: 1.5;
      cursor: pointer;
    }
    .hl-item:hover, .hl-item:focus-visible { background: var(--line); outline: none; }
    .hl-text { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .danger-row { margin-top: 20px; padding-top: 14px; border-top: 1px solid var(--line); display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .act { height: 32px; padding: 0 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent;
      color: var(--fg); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
    .act.danger { color: #c62828; }
    .trash-note { flex: 1 0 100%; font-size: 12px; color: var(--muted); }
    .share-url { display: block; margin: 0 0 8px; font-size: 13px; word-break: break-all; }
    .share-row { display: flex; gap: 8px; flex-wrap: wrap; }
    /* v3.14.0 編輯文章資訊：標題旁「編輯」、表單每欄一個 label＋輸入框，寬度一律撐滿（同標籤輸入框） */
    .file-name { word-break: break-all; }
    .file-error { margin-top: 4px; font-size: 13px; }
    .edit-meta, .copy-title { flex: 0 0 auto; margin-top: 2px; font-size: 13px; }
    .meta-form { margin: 0 0 16px; }
    .meta-field { display: block; margin: 0 0 10px; }
    .meta-input {
      box-sizing: border-box; display: block; width: 100%; height: 32px; padding: 0 10px;
      border: 1px solid var(--line); border-radius: 8px; background: transparent;
      color: var(--fg); font: inherit; font-size: 13px; outline: none;
    }
    textarea.meta-input { height: auto; min-height: 96px; padding: 8px 10px; line-height: 1.55; resize: vertical; }
    /* iOS 原生日期欄有自己的最小寬度、不吃 width: 100%（實測比其他欄寬 22px），撐出面板就能左右滑（v3.14.1）。
       去掉原生外觀＋min-width: 0 才會跟其他欄同寬；日期字預設置中，改靠左跟其他欄一致。點下去照樣跳日期選擇器 */
    input[type="date"].meta-input { -webkit-appearance: none; appearance: none; min-width: 0; text-align: left; line-height: 30px; }
    input[type="date"].meta-input::-webkit-date-and-time-value { text-align: left; margin: 0; }
    .meta-input:focus { border-color: var(--link); }
    .meta-input.invalid { border-color: #c62828; }
    .meta-input::placeholder { color: var(--muted); }
    .meta-error { display: block; min-height: 0; margin-top: 2px; font-size: 12px; color: #c62828; }
    .meta-actions { display: flex; justify-content: flex-end; gap: 8px; }
    .act.primary { background: var(--link); border-color: var(--link); color: var(--bg); }
    /* v3.22.0 分享給帳號：對象按鈕（單選，選中的＝連結色外框＋字色）、附言輸入框撐滿、底下「連同我的重點」與送出鈕分靠兩邊 */
    .send-target.on { border-color: var(--link); color: var(--link); box-shadow: inset 0 0 0 1px var(--link); }
    .send-note { margin: 8px 0; }
    .send-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .send-opt { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; }
    .send-opt input { margin: 0; }
    .send-sent { margin-top: 8px; font-size: 12px; color: var(--muted); }
    .send-sent:empty { display: none; }
    .shared-note { margin-top: 2px; font-size: 13px; color: var(--muted); white-space: pre-wrap; word-break: break-word; }
    /* iOS 聚焦小於 16px 的輸入框會自動放大整頁（v3.1.1）：觸控裝置一律 16px。放在最後，權重相同時才蓋得過上面的字級 */
    @media (pointer: coarse) { .tag-input, .notes, .meta-input { font-size: 16px; } }
  `;

  function el(document, tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // opts：{ doc, win, NS, PC, service, creds, docData, container, RC?, storage?, toast?, feed?, onChanged?, onEdit?, onRefetch?, onSummary? }
  // onSummary(text)（v3.13.1）：「產生摘要」成功後通知文章頁（標題下的摘要區與文章快取跟著換）
  // onMeta(fields, doc)（v3.14.0）：「編輯文章資訊」儲存成功後通知文章頁（fields＝這次改了哪些欄位）
  // onEdit / onRefetch（v3.10.0）：面板的「編輯文章」「重新抓取文章」按鈕（文章頁傳；沒傳就不列）
  // feed：清單頁開的（v3.7.14）——不掛快速鍵、進度讀文件、刪除後留在清單；onChanged({ kind, location?, doc })：
  // 搬資料夾 / 刪除 / 還原 / 永久刪除成功後通知（清單更新卡片）
  // 回 { open, close, toggle, isOpen, render }（spec 用）；不支援的服務回 null
  function attach(opts) {
    const o = opts || {};
    const { doc, win, NS, PC, service, creds, container } = o;
    if (!doc || !win || !PC || typeof PC.supportsLibraryTools !== 'function' || !PC.supportsLibraryTools(service)) return null;
    if (!creds || !creds.token || !o.docData || o.docData.id == null) return null;
    const id = String(o.docData.id);
    const rw = { token: creds.token, base: creds.base };
    const RC = o.RC || global.__JReadReaderCache;
    // 連結 href 的協定把關（單一資料源 RC.sourceUrlOf；RC 不在時保守地不給連結）
    const safeHttpUrl = (raw) => {
      const R = [RC, global.__JReadReaderCache, RC_MOD].find((x) => x && typeof x.sourceUrlOf === 'function');
      return R ? R.sourceUrlOf({ source_url: raw }) : '';
    };
    const storage = o.storage || (global.browser && global.browser.storage && global.browser.storage.local);
    let data = Object.assign({}, o.docData);
    let tags = tagNames(data.tags);
    let allTags = null;
    let opened = false;
    let hostEl = null;
    let shadow = null;
    let panel = null;
    let backdrop = null;
    let tagKeyHandler = null; // 目前畫面上那個標籤輸入框的按鍵處理（render 會重建輸入框）
    // 文章筆記：notesDraft＝輸入框目前的內容（render 重建輸入框時沿用，打到一半不會被洗掉）、
    // notesSaved＝伺服器上的值；停頓 NOTES_SAVE_MS 自動存、失焦 / 關面板立刻存
    let notesSaved = typeof o.docData.notes === 'string' ? o.docData.notes : '';
    let notesDraft = notesSaved;
    let notesTimer = null;
    let notesStatus = '';
    let summaryBusy = false; // v3.13.1：「產生摘要」送出中（按鈕變「產生中…」、不能連按）
    let versions = null;   // v3.11.0：{ original, previous }（loadVersions）；null＝不知道 / 舊版 JReader
    // 伺服器上確認過的標籤 / 資料夾（tags、data.location 是畫面上的「想要的值」，可能還在送）
    let tagsServer = tags;
    let locServer = data.location;
    // 本機編輯計數：打開面板的重抓期間有編輯過，就不採用伺服器回來的標籤 / 資料夾 / 筆記（2026-11-24 審核 B-2）
    let editGen = 0;
    let ownerLink = null; // { key: share_url, p: Promise }（E-08）
    // v3.22.0 分享給帳號：sendInfo＝{ targets, sent }（loadSend；null＝不知道 / 舊版 JReader / 沒有可分享的對象）。
    // sendRow 跨 render 保留（裡面有附言輸入框，重建會打斷輸入），sendUi＝裡面要更新的節點
    let sendInfo = null;
    let sendRow = null;
    let sendUi = null;
    let sendTo = '';
    let sendBusy = false;
    // 跨 render 保留的節點：標籤輸入框與筆記輸入框不能被 render 重建——重建會打斷注音選字、
    // 而重建到補回焦點之間焦點落在 body，這時打的字母會被當成快速鍵（當時 E 是封存）（2026-11-24 審核 B-4）
    let tagsRow = null;
    let tagChips = null;
    let notesRow = null;
    let notesTA = null;
    // v3.14.0 編輯文章資訊：metaForm＝表單節點（編輯中跨 render 保留，同標籤列——重建會打斷選字、洗掉打到一半的字）；
    // metaBase＝開始編輯時各欄的值（只送有改的欄位）
    let metaForm = null;
    let metaBase = null;
    let metaSaving = false;

    const toast = o.toast || ((msg, kind) => {
      if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(msg, { kind: kind || 'info', id: 'jr-info' });
    });

    // v3.27.0：離線時做的動作（reader-outbox.js）完成文字後面註明連線後才同步
    const doneMsg = (r, text) => (r && r.queued && global.__JReadReaderOutbox ? global.__JReadReaderOutbox.queuedText(text) : text);

    function isCjkDoc() {
      if (/^(zh|ja)/i.test(String(data.language || ''))) return true;
      const text = container ? String(container.textContent || '').slice(0, 2000) : '';
      const han = (text.match(/[㐀-鿿぀-ヿ]/g) || []).length;
      return han > text.replace(/\s/g, '').length * 0.3;
    }

    // 每個重點的完整文字（同一個重點可能跨好幾個 <mark>），照文章裡的順序
    function highlightTexts() {
      const HL = global.__JReadReaderHighlights;
      const attr = (HL && HL.HL_ATTR) || 'data-jread-hl';
      const out = [];
      const byId = new Map();
      if (!container) return out;
      for (const m of container.querySelectorAll('[' + attr + ']')) {
        const k = m.getAttribute(attr);
        if (!byId.has(k)) { byId.set(k, out.length); out.push(''); }
        out[byId.get(k)] += m.textContent;
      }
      return out.map((t) => t.replace(/\s+/g, ' ').trim());
    }

    // 同一個欄位的儲存排成一條：前一筆送完才送下一筆，每次送「當下最新」的值；
    // run(stale) 的 stale() 回 true＝這筆送出後使用者又改了（結果不要蓋回畫面）
    function latestOnly(run) {
      let busy = false;
      let dirty = false;
      let chain = Promise.resolve();
      return function kick() {
        dirty = true;
        if (busy) return chain;
        busy = true;
        chain = (async () => {
          try {
            while (dirty) {
              dirty = false;
              await run(() => dirty);
            }
          } finally { busy = false; }
        })();
        return chain;
      };
    }

    // review 2026-12-03 E-06：筆記存檔比照標籤與資料夾排成一條（latestOnly）。原本停頓自動存、失焦、
    // 關面板各自送，前一筆還沒回來時兩筆同時在途，在伺服器端亂序落地就留下舊內容而畫面顯示「已儲存」
    const pushNotes = latestOnly(async () => {
      const value = notesDraft;
      if (value === notesSaved) return;
      setNotesStatus(_t('儲存中…'));
      let r;
      try { r = await PC.setJReaderNotes(Object.assign({ id, notes: value }, rw)); } catch (_) { r = null; }
      if (!r || !r.ok) { setNotesStatus(_t('儲存失敗，稍後再試')); return; }
      notesSaved = value;
      if (o.docData) o.docData.notes = value;
      setNotesStatus(notesDraft === value ? _t('已儲存') : '');
    });
    function saveNotes() {
      if (notesTimer) { win.clearTimeout(notesTimer); notesTimer = null; }
      if (notesDraft === notesSaved) return Promise.resolve();
      return pushNotes();
    }
    // 重抓期間本機改過的欄位（E-07）：touched 記下「第幾次本機修改動了哪一欄」，refresh 回來時
    // 這段期間動過的欄位留本機的值
    let touchSeq = 0;
    const touchedAt = {};
    function touched(keys) { touchSeq++; for (const k of keys) touchedAt[k] = touchSeq; }
    // v3.13.1：「產生摘要／重新產生摘要」（Jimmy 2026-12-01）。JReader 伺服器產生並存進文件（POST /api/v1/documents/<id>/summary，
    // 網頁版沒有本機 key 也能用）；設定頁選的 AI 有 key 就經 header 帶上（同 AI 搜尋）。成功：面板換新摘要、文章頁的
    // 標題下摘要與快取跟著換（o.onSummary）、清單更新卡片（onChanged kind 'summary'）
    function readAiConfig() {
      const sync = global.browser && global.browser.storage && global.browser.storage.sync;
      if (!sync || typeof PC.resolveAiConfig !== 'function' || !PC.AI_SETTINGS_DEFAULTS) return Promise.resolve(null);
      return Promise.resolve(sync.get(PC.AI_SETTINGS_DEFAULTS)).then((v) => PC.resolveAiConfig(v || {}), () => null);
    }
    const AI_ERRORS = ['AUTH', 'QUOTA', 'RATE_LIMIT', 'MODEL', 'EMPTY', 'REFUSED', 'NO_KEY', 'CONFIG', 'TIMEOUT'];
    function summaryErrorText(r) {
      const e = r && r.error;
      if (e === 'NO_TEXT') return _t('產生摘要失敗：這篇沒有內文');
      if (e === 'NO_KEY') return _t('產生摘要失敗：還沒有 AI API key，到 JReader 總覽頁或 JRead 設定頁設定');
      if (AI_ERRORS.indexOf(e) !== -1 && typeof PC.aiErrorBrief === 'function') {
        const label = r.provider && typeof PC.aiLabel === 'function' ? PC.aiLabel(r.provider) : 'AI';
        return _t('產生摘要失敗：{reason}', { reason: PC.aiErrorBrief(e, label) });
      }
      return PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action: _t('產生摘要'), service: 'jreader' }) : _t('產生摘要失敗');
    }
    async function generateSummary() {
      if (summaryBusy) return;
      summaryBusy = true;
      render();
      let r;
      try {
        const ai = await readAiConfig();
        r = await PC.summarizeJReaderDocument(Object.assign({ id, ai }, rw));
      } catch (_) { r = null; }
      summaryBusy = false;
      if (r && r.ok) {
        data.summary = r.summary;
        touched(['summary']);
        if (o.docData) o.docData.summary = r.summary;
        if (typeof o.onSummary === 'function') { try { o.onSummary(r.summary); } catch (_) { /* 頁面沒換到不影響面板 */ } }
        if (typeof o.onChanged === 'function') o.onChanged({ kind: 'summary', doc: Object.assign({}, data) });
        toast(_t('已產生摘要'), 'success');
      } else {
        toast(summaryErrorText(r || { error: 'NETWORK' }), 'error');
      }
      render();
    }

    // v3.14.0：編輯文章資訊（Jimmy 2026-12-02「加入編輯文章資訊的功能」；裁定：標題、作者、發布日期、網站名稱、摘要、
    // 封面圖網址全開放，入口在面板標題旁「編輯」）。JReader PATCH /api/v1/documents/<id>/meta，只送有改的欄位。
    // 成功：面板換新值、清單更新卡片（onChanged kind 'meta'）、文章頁跟著換（o.onMeta：只改摘要就地換、其他重新整理）
    const canEditMeta = () => typeof PC.updateJReaderMeta === 'function' && !data.deleted_at;
    // 表單各欄的初始值：發布日期只取年月日（伺服器可能存帶時間的）、封面是預設縮圖＝沒有封面
    function metaValues(d) {
      const t = (v) => (v == null ? '' : String(v));
      const img = t(d.image_url).trim();
      return {
        title: t(d.title).trim(), author: t(d.author).trim(), site_name: t(d.site_name).trim(),
        published_date: /^\d{4}-\d{2}-\d{2}/.test(t(d.published_date)) ? t(d.published_date).slice(0, 10) : '',
        image_url: img && img !== t(d.default_image_url).trim() ? img : '',
        summary: t(d.summary).trim()
      };
    }
    // 送出前檢查（伺服器也驗；這裡先擋，錯誤訊息標在那一欄）
    const META_ERRORS = {
      title: _t('標題不能空白，最多 1000 字'), author: _t('最多 500 字'), site_name: _t('最多 500 字'),
      published_date: _t('日期格式是 YYYY-MM-DD'), image_url: _t('要是 http:// 或 https:// 開頭的網址'), summary: _t('最多 20000 字')
    };
    function metaInvalid(k, v) {
      if (k === 'title') return !v || v.length > 1000;
      if (k === 'author' || k === 'site_name') return v.length > 500;
      if (k === 'published_date') return !!v && !/^\d{4}-\d{2}-\d{2}$/.test(v);
      if (k === 'image_url') return !!v && !/^https?:\/\/\S+$/i.test(v);
      return v.length > 20000;
    }
    function metaInputs() {
      const out = {};
      if (!metaForm) return out;
      for (const k of META_KEYS) out[k] = metaForm.querySelector('[data-meta="' + k + '"]');
      return out;
    }
    function setMetaError(k, msg) {
      const inputs = metaInputs();
      for (const key of META_KEYS) {
        const inp = inputs[key];
        if (!inp) continue;
        const bad = key === k;
        inp.classList.toggle('invalid', bad);
        inp.setAttribute('aria-invalid', bad ? 'true' : 'false');
        const err = inp.parentNode && inp.parentNode.querySelector('.meta-error');
        if (err) err.textContent = bad ? msg : '';
      }
      if (k && inputs[k]) { try { inputs[k].focus(); } catch (_) { /* */ } }
    }
    function startMetaEdit() {
      if (!canEditMeta() || metaForm) return false;
      // R9-01：改完文章資訊儲存會重新整理頁面，編輯文章中先擋（還沒儲存的內文修改會不見）
      if (blockedByEditing()) return false;
      if (!opened) open();
      metaBase = metaValues(data);
      metaForm = buildMetaForm(metaBase);
      render();
      const first = metaInputs().title;
      if (first) { try { first.focus(); } catch (_) { /* */ } }
      return true;
    }
    function cancelMetaEdit() {
      if (!metaForm || metaSaving) return;
      metaForm = null;
      metaBase = null;
      render();
    }
    async function saveMeta() {
      if (!metaForm || metaSaving) return null;
      const inputs = metaInputs();
      const fields = {};
      for (const k of META_KEYS) {
        const v = inputs[k] ? String(inputs[k].value || '').trim() : metaBase[k];
        if (metaInvalid(k, v)) { setMetaError(k, META_ERRORS[k]); return null; }
        if (v !== metaBase[k]) fields[k] = v;
      }
      setMetaError(null, '');
      if (!Object.keys(fields).length) { cancelMetaEdit(); return { ok: true, unchanged: true }; }
      metaSaving = true;
      renderMetaBusy();
      let r;
      try { r = await PC.updateJReaderMeta(Object.assign({ id, fields }, rw)); } catch (_) { r = null; }
      metaSaving = false;
      renderMetaBusy();
      if (!r || !r.ok) {
        if (r && r.error === 'INVALID_PAYLOAD' && r.field && META_ERRORS[r.field]) setMetaError(r.field, META_ERRORS[r.field]);
        else if (r && r.error === 'NOT_FOUND') toast(_t('儲存失敗：找不到這篇，或 JReader 伺服器還沒更新'), 'error');
        else toast(PC.serviceErrorMessage ? PC.serviceErrorMessage(r || { error: 'NETWORK' }, { action: _t('儲存文章資訊'), service: 'jreader' }) : _t('儲存文章資訊失敗'), 'error');
        return r;
      }
      // 伺服器回整篇（v3 list 同形）：六個欄位與 updated_at 換新；標籤、資料夾、筆記這些面板自己管的不拿回應蓋
      const nd = r.data && typeof r.data === 'object' ? r.data : {};
      const patch = {};
      for (const k of META_KEYS) patch[k] = Object.prototype.hasOwnProperty.call(nd, k) ? nd[k] : (fields[k] !== undefined ? fields[k] : data[k]);
      if (nd.updated_at) patch.updated_at = nd.updated_at;
      if (nd.default_image_url) patch.default_image_url = nd.default_image_url;
      data = Object.assign({}, data, patch);
      touched(Object.keys(patch));
      if (o.docData) Object.assign(o.docData, patch);
      metaForm = null;
      metaBase = null;
      render();
      toast(_t('已更新文章資訊'), 'success');
      if (typeof o.onChanged === 'function') o.onChanged({ kind: 'meta', fields: Object.keys(fields), doc: Object.assign({}, data) });
      if (typeof o.onMeta === 'function') { try { o.onMeta(Object.keys(fields), Object.assign({}, data)); } catch (_) { /* 頁面沒換到不影響面板 */ } }
      return r;
    }
    function renderMetaBusy() {
      if (!metaForm) return;
      for (const b of metaForm.querySelectorAll('button')) b.disabled = metaSaving;
      const save = metaForm.querySelector('[data-meta-act="save"]');
      if (save) save.textContent = metaSaving ? _t('儲存中…') : _t('儲存');
    }
    function buildMetaForm(v) {
      const form = el(doc, 'div', 'meta-form');
      const field = (k, label, kind, placeholder) => {
        const lab = el(doc, 'label', 'meta-field');
        lab.appendChild(el(doc, 'span', 'label', label));
        const inp = el(doc, kind === 'textarea' ? 'textarea' : 'input', 'meta-input');
        if (kind !== 'textarea') inp.type = kind || 'text';
        inp.setAttribute('data-meta', k);
        inp.autocomplete = 'off';
        if (placeholder) inp.placeholder = placeholder;
        inp.value = v[k];
        lab.appendChild(inp);
        lab.appendChild(el(doc, 'span', 'meta-error'));
        form.appendChild(lab);
      };
      field('title', _t('標題'), 'text');
      field('author', _t('作者'), 'text', _t('沒有作者就留空'));
      field('published_date', _t('發布日期'), 'date');
      field('site_name', _t('網站名稱'), 'text', _t('沒有就顯示網域'));
      field('image_url', _t('封面圖網址'), 'url', 'https://');
      field('summary', _t('摘要'), 'textarea', _t('沒有摘要就留空'));
      const acts = el(doc, 'div', 'meta-actions');
      const btn = (label, kind, cls, fn) => {
        const b = el(doc, 'button', cls, label);
        b.type = 'button';
        b.setAttribute('data-meta-act', kind);
        b.addEventListener('click', fn);
        acts.appendChild(b);
      };
      btn(_t('取消'), 'cancel', 'act', cancelMetaEdit);
      btn(_t('儲存'), 'save', 'act primary', () => { saveMeta(); });
      form.appendChild(acts);
      return form;
    }

    function setNotesStatus(text) {
      notesStatus = text;
      const s = shadow && shadow.querySelector && shadow.querySelector('.note-status');
      if (s) s.textContent = text;
    }

    function marks() {
      const HL = global.__JReadReaderHighlights;
      const attr = (HL && HL.HL_ATTR) || 'data-jread-hl';
      if (!container) return [];
      const seen = new Set();
      const firsts = [];
      for (const m of container.querySelectorAll('[' + attr + ']')) {
        const k = m.getAttribute(attr);
        if (seen.has(k)) continue;
        seen.add(k);
        firsts.push(m);
      }
      return firsts;
    }

    // 跳到第 i 個重點。寬畫面（右側抽屜）不關面板，方便沿著清單一個個看；窄畫面（底部面板蓋住文章）關掉
    function gotoHighlight(i) {
      const list = marks();
      if (!list[i]) return;
      const m = list[i];
      const pm = NS && NS.pagedMode;
      const pos = pm && typeof pm.getPosition === 'function' ? pm.getPosition() : null;
      if (!panel || !panel.classList.contains('wide')) close();
      if (pos && pos.total > 1 && typeof pm.goToPage === 'function') {
        // review 2026-12-03 E-05：頁碼問 paged-mode pageOfRanges（搜尋內文、?hl= 跳轉同一支）。
        // 原本自己用 clientWidth 當頁距算——實際頁距是內容寬＋column-gap，長文會累積誤差
        // 落到前後一頁。pageOfRanges 沒有（舊版 host）或量不到時才退回原本的估算
        let page = null;
        if (typeof pm.pageOfRanges === 'function') {
          try {
            const range = m.ownerDocument.createRange();
            range.selectNodeContents(m);
            page = pm.pageOfRanges([range])[0];
          } catch (_) { page = null; }
        }
        if (page == null) {
          const stride = (container && container.clientWidth) || win.innerWidth || 1;
          const r = m.getBoundingClientRect();
          const cr = container ? container.getBoundingClientRect() : { left: 0 };
          page = pos.idx + Math.floor((r.left - cr.left) / stride);
        }
        pm.goToPage(Math.max(0, Math.min(pos.total - 1, page)));
      } else if (typeof m.scrollIntoView === 'function') {
        m.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }

    // 搬資料夾與標籤都是「畫面先變、再送」，連點時排成一條（latestOnly），失敗退回伺服器確認過的值。
    // 原本每次點擊各送各的、失敗還原到點擊當下的快照：慢網路連點時後送的被先送的蓋掉，
    // 或第一筆失敗把第二筆的變更也從畫面拿掉（2026-11-24 審核 B-1）
    const pushLocation = latestOnly(async (stale) => {
      const loc = data.location;
      if (loc === locServer) return;
      let r;
      try { r = await PC.moveReaderDocument(Object.assign({ id, location: loc }, rw)); } catch (_) { r = null; }
      if (!r || !r.ok) {
        if (!stale()) { data.location = locServer; render(); }
        toast(PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action: _t('移動') }) : _t('移動失敗'), 'error');
        return;
      }
      locServer = loc;
      // 原本那份清單快取不再正確（文章換了資料夾），整篇從 feed 快取拿掉，回清單時重抓。
      // v3.27.0：離線排隊的（r.queued）快取已由 reader-outbox 改好，不能拿掉——離線沒得重抓
      if (!r.queued && RC && typeof RC.removeFromFeed === 'function' && typeof RC.accountKey === 'function' && storage) {
        try { await RC.removeFromFeed(storage, RC.accountKey(service, creds), id); } catch (_) {}
      }
      // v3.4.10：文章快取記新位置（淘汰時封存的先刪）
      if (RC && typeof RC.noteLocations === 'function' && typeof RC.accountKey === 'function') {
        RC.noteLocations(RC.accountKey(service, creds), [{ id, location: loc }]);
      }
      if (o.docData) o.docData.location = loc;
      if (!stale()) toast(doneMsg(r, doneText(LOCATION_ACTION[loc]) || _t('已移動')), 'success');
      if (typeof o.onChanged === 'function') o.onChanged({ kind: 'move', location: loc, doc: Object.assign({}, data) });
    });
    // v3.8.3：設為已閱讀＝閱讀進度寫成 1（Readwise 相容 PATCH /api/v3/update，與位置記憶寫回同一支 PC.updateReadingProgress）
    // v3.17.0：設為未讀＝寫成 0（Jimmy 2026-12-02，比照 Readwise Reader）。文章頁開的面板（o.readState）另把讀完狀態
    // 交給 reader-article：頂端進度條 / 頁碼跟著換，位置記憶寫回從這個值接著算
    let markingRead = false;
    // 讀到文末（位置記憶寫回標成讀完）時面板正開著：進度列跟著換
    if (o.readState && typeof o.readState.subscribe === 'function') o.readState.subscribe(() => { if (opened && !markingRead) render(); });
    async function setReadProgress(target) {
      if (markingRead) return;
      const unread = target < 1;
      const action = unread ? _t('設為未讀') : _t('設為已閱讀');
      markingRead = true;
      render();
      let r;
      try { r = await PC.updateReadingProgress({ service, creds, id, progress: target }); } catch (_) { r = null; }
      markingRead = false;
      if (!r || !r.ok) {
        if (opened) render();
        toast(PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action }) : (unread ? _t('設為未讀失敗') : _t('設為已閱讀失敗')), 'error');
        return;
      }
      data.reading_progress = target;
      touched(['reading_progress']);
      if (o.docData) o.docData.reading_progress = target;
      if (o.readState && typeof o.readState.set === 'function') o.readState.set(!unread, { sent: target });
      // 清單快取裡這篇的進度已過時：拿掉，回清單時重抓（同搬資料夾；離線排隊的不拿掉）
      if (!r.queued && RC && typeof RC.removeFromFeed === 'function' && typeof RC.accountKey === 'function' && storage) {
        try { await RC.removeFromFeed(storage, RC.accountKey(service, creds), id); } catch (_) {}
      }
      if (opened) render();
      toast(doneMsg(r, doneText(unread ? 'unread' : 'read')), 'success');
      if (typeof o.onChanged === 'function') o.onChanged({ kind: 'progress', doc: Object.assign({}, data) });
    }

    function move(loc) {
      if (loc === data.location) return Promise.resolve();
      editGen++;
      data.location = loc;
      render();
      return pushLocation();
    }

    const pushTags = latestOnly(async (stale) => {
      const sending = tags;
      let r;
      try { r = await PC.setJReaderTags(Object.assign({ id, tags: sending, prev: tagsServer }, rw)); } catch (_) { r = null; }
      if (!r || !r.ok) {
        if (!stale()) { tags = tagsServer; render(); }
        toast(PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action: _t('更新標籤') }) : _t('更新標籤失敗'), 'error');
        return;
      }
      tagsServer = Array.isArray(r.tags) ? r.tags.map(String) : sending;
      if (!stale()) tags = tagsServer;
      if (o.docData) o.docData.tags = tagsServer;
      allTags = null; // 下次自動完成重抓（篇數變了、可能多了新標籤）
      render();
      if (r.queued && !stale()) toast(doneMsg(r, _t('已更新標籤')), 'success');
    });
    function saveTags(next) {
      editGen++;
      tags = next;
      render();
      return pushTags();
    }

    // v3.25.0 開啟上傳的原始檔。三條路：
    //   - 網頁版（同源登入）：直接開 /api/v1/documents/<id>/file（瀏覽器內建的 PDF 檢視器）
    //   - iOS App：抓回位元組交給原生分享面板（WKWebView 開不了 blob）
    //   - 擴充（帶 token）：抓回來做成 blob 網址開新分頁；被擋就改成下載
    let fileBusy = false;
    function bytesToB64(bytes) {
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return win.btoa(s);
    }
    async function openOriginalFile() {
      const f = data.file;
      if (!f || fileBusy) return;
      if (creds.token === PC.HOST_SESSION_TOKEN && typeof PC.jreaderFileUrl === 'function') {
        const u = PC.jreaderFileUrl({ base: creds.base, id });
        if (u) { win.open(u, '_blank', 'noopener'); return; }
      }
      fileBusy = true;
      render();
      let r;
      try { r = await PC.fetchJReaderFile(Object.assign({ id }, rw)); } catch (_) { r = null; }
      fileBusy = false;
      render();
      if (!r || !r.ok) {
        toast(r && r.error === 'NOT_FOUND' ? _t('找不到原始檔') : PC.serviceErrorMessage(r || { error: 'NETWORK' }, { action: _t('開啟原始檔') }), 'error');
        return;
      }
      const app = win.__jreadApp;
      if (app && typeof app.shareFileBytes === 'function') {
        try { await app.shareFileBytes(bytesToB64(r.bytes), String(f.name)); } catch (_) { toast(_t('開啟原始檔失敗'), 'error'); }
        return;
      }
      const type = f.type === 'pdf' ? 'application/pdf' : 'text/plain;charset=utf-8';
      const url = win.URL.createObjectURL(new win.Blob([r.bytes], { type }));
      // v3.28.7（R9-08）：原本叫 opened，遮蔽了外層的面板開關狀態（同名）
      let fileWin = null;
      try { fileWin = win.open(url, '_blank'); } catch (_) { fileWin = null; }
      if (!fileWin) {
        const a = doc.createElement('a');
        a.href = url;
        a.download = String(f.name);
        a.style.display = 'none';
        doc.body.appendChild(a);
        a.click();
        doc.body.removeChild(a);
      }
      win.setTimeout(() => { try { win.URL.revokeObjectURL(url); } catch (_) { /* 已釋放 */ } }, 60000);
    }

    // 分享：create 產生（成功自動複製）、copy 複製、stop 停止（先確認）
    async function copyText(text) {
      try {
        await win.navigator.clipboard.writeText(text);
        return true;
      } catch (_) { return false; }
    }
    async function shareAction(kind) {
      if (kind === 'copy') {
        // v3.28.8（review 2026-12-26 R9-05）：文字與樣式都看複製結果（原本樣式看「有沒有網址」，
        // 複製失敗時是綠色成功樣式配「複製失敗」）
        const copied = await copyText(String(data.share_url || ''));
        toast(copied ? _t('已複製分享連結') : _t('複製失敗，請直接選取網址'), copied ? 'success' : 'error');
        return null;
      }
      if (kind === 'stop') {
        const D = o.dialog || global.__JReadReaderDialog;
        const ok = D && typeof D.confirm === 'function' && await D.confirm({
          title: _t('停止分享？'), message: _t('已經傳出去的連結會失效。之後再分享會是新的網址'), confirmLabel: _t('停止分享'), danger: true
        });
        if (!ok) return null;
      }
      let r;
      try {
        r = kind === 'create'
          ? await PC.shareJReaderDocument(Object.assign({ id }, rw))
          : await PC.unshareJReaderDocument(Object.assign({ id }, rw));
      } catch (_) { r = null; }
      if (!r || !r.ok) {
        toast(PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action: kind === 'create' ? _t('分享') : _t('停止分享') }) : _t('失敗'), 'error');
        return r;
      }
      data.share_url = kind === 'create' ? (r.data && r.data.url) || null : null;
      touched(['share_url']);
      if (o.docData) o.docData.share_url = data.share_url;
      render();
      if (kind === 'create' && data.share_url) {
        toast((await copyText(data.share_url)) ? _t('已產生並複製分享連結') : _t('已產生分享連結'), 'success');
      } else if (kind === 'stop') {
        toast(_t('已停止分享'), 'success');
      }
      return r;
    }

    // 刪除 / 還原 / 永久刪除。刪除與永久刪除先確認（reader-dialog.js），成功後：刪掉的回清單並留提示
    //（RC.setFeedNotice），還原的留在這頁、面板更新
    const TRASH_FN = { trash: 'trashJReaderDocument', restore: 'restoreJReaderDocument', purge: 'purgeJReaderDocument' };
    // review 2026-12-03 E-04：編輯文章中（<html data-jread-editing>，reader-edit.js）會離開或重新整理頁面的動作
    // 一律先擋——還沒儲存的修改會直接不見，iOS 又沒有 beforeunload 對話框兜底。復原版本、刪除、重新抓取共用
    function blockedByEditing() {
      if (!doc.documentElement.hasAttribute('data-jread-editing')) return false;
      toast(_t('請先儲存或取消編輯'), 'info');
      return true;
    }
    async function trashAction(kind) {
      if (blockedByEditing()) return null;
      const D = o.dialog || global.__JReadReaderDialog;
      const text = D && typeof D.trashConfirmText === 'function' ? D.trashConfirmText(kind, data) : null;
      if (text && !(D && typeof D.confirm === 'function' && await D.confirm(text))) return null;
      let r;
      try { r = await PC[TRASH_FN[kind]](Object.assign({ id }, rw)); } catch (_) { r = null; }
      if (!r || !r.ok) {
        toast(PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action: kind === 'restore' ? _t('還原') : _t('刪除') }) : _t('失敗'), 'error');
        return r;
      }
      if (kind === 'restore') {
        data.deleted_at = null;
        touched(['deleted_at', 'purge_at']);
        if (o.docData) o.docData.deleted_at = null;
        render();
        toast(doneText('restore'), 'success');
        if (typeof o.onChanged === 'function') o.onChanged({ kind: 'restore', doc: Object.assign({}, data) });
        return r;
      }
      if (RC && typeof RC.removeFromFeed === 'function' && typeof RC.accountKey === 'function' && storage) {
        try { await RC.removeFromFeed(storage, RC.accountKey(service, creds), id); } catch (_) {}
      }
      // 清單頁開的面板（feed 模式）：留在清單、提示一下，清單自己拿掉卡片；不寫「回清單時的提示」、不退出
      if (o.feed) {
        close();
        toast(doneText(kind), 'success');
        if (typeof o.onChanged === 'function') o.onChanged({ kind, doc: Object.assign({}, data) });
        return r;
      }
      if (RC && typeof RC.setFeedNotice === 'function') {
        let session = o.session;
        if (session === undefined) { try { session = win.sessionStorage; } catch (_) { session = null; } }
        const raw = data.title ? String(data.title) : '';
        RC.setFeedNotice(session, raw ? _t('{done}：{title}', { done: doneText(kind), title: raw.length > 40 ? raw.slice(0, 40) + '…' : raw }) : doneText(kind), 'success');
      }
      close();
      const exit = o.exit || (NS && NS.onReaderExit);
      if (typeof exit === 'function') exit();
      return r;
    }

    function ensureHost() {
      if (hostEl && hostEl.isConnected) return;
      hostEl = doc.createElement('div');
      hostEl.id = HOST_ID;
      // 掛 <html> 直下、不進 body（同重點浮動鈕與 toast）：閱讀模式會把 body 底下非主文的
      // 元素全部 display:none（styler 的 ancestor 隱藏規則）
      hostEl.style.cssText = 'all: initial; display: none;';
      shadow = hostEl.attachShadow ? hostEl.attachShadow({ mode: 'open' }) : hostEl;
      const style = doc.createElement('style');
      style.textContent = CSS;
      shadow.appendChild(style);
      backdrop = el(doc, 'div', 'backdrop');
      backdrop.addEventListener('pointerdown', (e) => { e.preventDefault(); close(); });
      panel = el(doc, 'aside', 'panel');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', _t('文章資訊'));
      attachSheetTouchDrag(panel);
      shadow.appendChild(backdrop);
      shadow.appendChild(panel);
      doc.documentElement.appendChild(hostEl);
      if (!doc.getElementById(OPEN_STYLE_ID)) {
        const os = doc.createElement('style');
        os.id = OPEN_STYLE_ID;
        os.textContent = OPEN_CSS;
        doc.documentElement.appendChild(os);
      }
    }

    // 點了回清單看「同作者 / 同網域」（reader-feed 的子清單，?tab=author:… / site:…；back＝文章原本的分頁）
    function pivot(text, kind, value, title) {
      const b = el(doc, 'button', 'pivot', text);
      b.type = 'button';
      b.setAttribute('data-pivot', kind);
      b.title = title;
      b.addEventListener('click', () => {
        if (blockedByEditing()) return; // v3.28.3（review 2026-12-26 R9-01）：編輯中點作者 / 網域會直接換頁
        const RCM = RC || global.__JReadReaderCache;
        const url = RCM && typeof RCM.subviewUrl === 'function' ? RCM.subviewUrl(kind, value, o.tab) : null;
        if (!url) return;
        const nav = o.navigate || ((u) => { win.location.href = u; });
        // 先等筆記存完再換頁：原本 close() 不等、立刻換頁，存檔請求被中斷（2026-11-24 審核 B-3）
        Promise.resolve(close()).then(() => nav(url), () => nav(url));
      });
      return b;
    }

    function row(label, content) {
      const r = el(doc, 'div', 'row');
      if (label) r.appendChild(el(doc, 'span', 'label', label));
      if (typeof content === 'string') r.appendChild(doc.createTextNode(content));
      else if (content) r.appendChild(content);
      return r;
    }

    function render() {
      if (!panel) return;
      // 這一輪要放進面板的節點依序收進 out；標籤列、筆記列是跨 render 保留的同一個節點（見 placeRows）
      const out = [];
      const put = (n) => { out.push(n); return n; };
      if (!tagsRow) {
        const tagBox = el(doc, 'div');
        tagChips = el(doc, 'div', 'chips');
        tagBox.appendChild(tagChips);
        tagBox.appendChild(tagInput());
        tagsRow = row(_t('標籤'), tagBox);
      }
      if (!notesRow) notesRow = row(_t('筆記'), notesBox());
      const grab = el(doc, 'span', 'grab');
      grab.setAttribute('aria-hidden', 'true');
      attachDrag(grab);
      put(grab);

      const head = el(doc, 'div', 'head');
      head.appendChild(el(doc, 'h2', 'title', metaForm ? _t('編輯文章資訊') : (data.title || _t('（無標題）'))));
      // v3.24.0：標題旁「複製」＝複製文章標題（Jimmy 2026-12-07）。垃圾桶裡的也能複製；沒有標題、編輯中不列。
      // 複製的是畫面上這個標題（存檔後 data 已更新），在 click 裡直接寫剪貼簿（iOS 只認手勢當下）
      if (!metaForm && data.title) {
        const cb = el(doc, 'button', 'linkbtn copy-title', _t('複製'));
        cb.type = 'button';
        cb.setAttribute('aria-label', _t('複製文章標題'));
        cb.addEventListener('click', async () => {
          const ok = await copyText(String(data.title));
          toast(ok ? _t('已複製標題') : _t('複製失敗'), ok ? 'success' : 'error');
        });
        head.appendChild(cb);
      }
      // v3.14.0：標題旁「編輯」（垃圾桶裡的不給改；編輯中不列）
      if (!metaForm && canEditMeta()) {
        const eb = el(doc, 'button', 'linkbtn edit-meta', _t('編輯'));
        eb.type = 'button';
        eb.setAttribute('aria-label', _t('編輯文章資訊'));
        eb.addEventListener('click', startMetaEdit);
        head.appendChild(eb);
      }
      const x = el(doc, 'button', 'close', '×');
      x.type = 'button';
      x.setAttribute('aria-label', _t('關閉文章資訊'));
      x.addEventListener('click', close);
      head.appendChild(x);
      put(head);
      if (metaForm) put(metaForm);

      // v3.22.0：別的帳號分享來的（JReader shared_from { name, note, at }）：誰、什麼時候、附了什麼話
      const from = sharedFromOf(data);
      if (from && !metaForm) {
        const box = doc.createDocumentFragment();
        const when = versionTime(from.at);
        box.appendChild(doc.createTextNode(from.name + (when ? '　·　' + when : '')));
        if (from.note) box.appendChild(el(doc, 'div', 'shared-note', from.note));
        const r = row(_t('分享自'), box);
        r.setAttribute('data-shared-from', '');
        put(r);
      }

      // v3.1.0（Jimmy 2026-11-24「側欄點作者，顯示同一個作者的文章，點網域顯示同個網域的文章」）：
      // 網域、作者是按鈕，點了回清單看同網域 / 同作者的文章；開原文另外一個連結
      const host = data.source_url ? hostOf(data.source_url) : '';
      // v3.25.0：上傳的檔案（JReader `file`：{ name, type, size, error }）沒有原文網址——來源列顯示檔名與「開啟原始檔」；
      // 轉成文章失敗（掃描檔、有密碼）時多一行原因，原檔照樣開得了
      if (data.file && data.file.name) {
        const wrap = doc.createDocumentFragment();
        wrap.appendChild(el(doc, 'span', 'file-name', String(data.file.name)));
        if (typeof PC.fetchJReaderFile === 'function') {
          wrap.appendChild(el(doc, 'span', 'sep', '　·　'));
          const ob = el(doc, 'button', 'linkbtn open-file', fileBusy ? _t('載入中…') : _t('開啟原始檔'));
          ob.type = 'button';
          ob.disabled = fileBusy;
          ob.addEventListener('click', openOriginalFile);
          wrap.appendChild(ob);
        }
        if (data.file.error && typeof PC.uploadFailureText === 'function') {
          wrap.appendChild(el(doc, 'div', 'muted file-error', PC.uploadFailureText(data.file.error)));
        }
        put(row(_t('來源'), wrap));
      } else if (data.source_url) {
        const wrap = doc.createDocumentFragment();
        if (host) {
          wrap.appendChild(pivot(host, 'site', host, _t('看這個網站的其他文章')));
          wrap.appendChild(el(doc, 'span', 'sep', '　·　'));
        }
        // href 一律經 RC.sourceUrlOf 只收 http(s)（與 V 鍵同一道關；網頁版的 CSP 不保證擋 javascript:，
        // 2026-11-24 審核 B-6）。協定不對就不給連結，網域按鈕照留
        const href = safeHttpUrl(data.source_url);
        if (href) {
          const a = el(doc, 'a', null, _t('開啟原文 ↗'));
          a.href = href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          wrap.appendChild(a);
        } else if (wrap.lastChild) {
          wrap.removeChild(wrap.lastChild); // 沒有連結就不留網域後面的分隔點
        }
        if (wrap.childNodes.length) put(row(_t('來源'), wrap));
      }
      const author = data.author ? String(data.author).trim() : '';
      const date = ymd(data.published_date);
      if ((author || date) && !metaForm) {
        const by = doc.createDocumentFragment();
        if (author) by.appendChild(pivot(author, 'author', author, _t('看這位作者的其他文章')));
        if (author && date) by.appendChild(el(doc, 'span', 'sep', '　·　'));
        if (date) by.appendChild(doc.createTextNode(date));
        put(row(_t('作者與發布日期'), by));
      }

      const minutes = readingMinutes(data, isCjkDoc());
      const facts = [
        ymd(data.saved_at || data.created_at) && _t('存入 {date}', { date: ymd(data.saved_at || data.created_at) }),
        data.word_count ? _t('{n} 字', { n: Number(data.word_count).toLocaleString(uiLocale()), count: Number(data.word_count) }) : '',
        minutes ? _t('約 {n} 分鐘', { n: minutes }) : ''
      ].filter(Boolean);
      if (facts.length) {
        // 每段各自不斷行（「約 4 分鐘」不會被拆成兩行），段與段之間才換行
        const line = el(doc, 'div', 'facts');
        facts.forEach((f, i) => {
          if (i) line.appendChild(doc.createTextNode('　·　'));
          line.appendChild(el(doc, 'span', 'nowrap', f));
        });
        put(row('', line)).classList.add('muted');
      }

      // 清單頁開的面板：頁面捲動跟這篇無關，進度用文件記的值
      // v3.17.0：讀完（清單頁看文件記的值、文章頁看 reader-article 的讀完狀態）顯示 100%，沒讀完無條件捨去
      //（0.975 不顯示成 98% 以上的「看起來讀完」）
      const rs = o.readState && typeof o.readState.isDone === 'function' ? o.readState : null;
      const done = o.feed ? isReadDone(data.reading_progress) : !!(rs && rs.isDone());
      const p = done ? 100 : Math.min(99, Math.floor((o.feed ? docProgress(data) : currentProgress(win, NS)) * 100));
      const prog = el(doc, 'div');
      const progLine = el(doc, 'div', 'prog-line');
      progLine.appendChild(doc.createTextNode(p + '%'));
      // v3.8.3（Jimmy 2026-11-29「文章列表右鍵選單的文章資訊的閱讀進度加入設為已閱讀功能」）：清單頁開的面板才有——
      // 當時文章頁的進度跟著捲動位置走，設成 100% 下一次捲動就被位置記憶寫回去。
      // v3.17.0：讀完後不再倒回，文章頁開的面板（有讀完狀態才有）也放；讀完的換成「設為未讀」
      if ((o.feed || rs) && typeof PC.updateReadingProgress === 'function') {
        const mr = el(doc, 'button', 'linkbtn mark-read', done ? _t('設為未讀') : _t('設為已閱讀'));
        mr.type = 'button';
        mr.disabled = markingRead;
        mr.addEventListener('click', () => setReadProgress(done ? 0 : 1));
        progLine.appendChild(mr);
      }
      prog.appendChild(progLine);
      const bar = el(doc, 'div', 'bar');
      const fill = el(doc, 'i');
      fill.style.width = p + '%';
      bar.appendChild(fill);
      prog.appendChild(bar);
      put(row(_t('閱讀進度'), prog));

      const seg = el(doc, 'div', 'seg');
      seg.setAttribute('role', 'radiogroup');
      seg.setAttribute('aria-label', _t('資料夾'));
      const curLoc = data.location === 'shortlist' ? 'later' : data.location;
      for (const L of LOCATIONS) {
        const b = el(doc, 'button', L.id === curLoc ? 'on' : '', L.label);
        b.type = 'button';
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', L.id === curLoc ? 'true' : 'false');
        b.addEventListener('click', () => move(L.id));
        seg.appendChild(b);
      }
      put(row(_t('資料夾'), seg));

      const chips = tagChips;
      chips.textContent = '';
      const RCx = rcNow();
      for (const t of tags) {
        const c = el(doc, 'span', 'chip');
        // v3.5.2：jshared 顯示「已分享文章」、不給移除鈕（標籤跟著分享狀態走，停止分享用下面的「停止分享」）
        if (RCx && typeof RCx.isSharedTag === 'function' && RCx.isSharedTag(t)) {
          c.classList.add('special');
          c.title = _t('分享中的文章由系統自動加上；停止分享後會拿掉');
          c.appendChild(doc.createTextNode(RCx.tagLabel(t)));
          chips.appendChild(c);
          continue;
        }
        c.appendChild(doc.createTextNode(t));
        const rm = el(doc, 'button', null, '×');
        rm.type = 'button';
        rm.setAttribute('aria-label', _t('移除標籤 {tag}', { tag: t }));
        rm.addEventListener('click', () => saveTags(tags.filter((x2) => x2 !== t)));
        c.appendChild(rm);
        chips.appendChild(c);
      }
      chips.style.display = tags.length ? '' : 'none'; // .chips 是 flex，hidden 屬性蓋不過
      put(tagsRow);
      // v3.1.0：Raindrop 同步失敗的小提示（JReader SPEC §9：重試用完才會是 failed；再改一次標籤會重送）
      if (data.raindrop_state === 'failed') {
        put(el(doc, 'div', 'trash-note raindrop-note', _t('Raindrop 同步失敗：這篇或它的標籤沒有送到 Raindrop，再改一次標籤會重試')));
      }

      // 伺服器重抓換了筆記（只在沒動過時才換，見 refresh）：輸入框沒在用才同步
      if (notesTA && notesTA.value !== notesDraft && shadow.activeElement !== notesTA) notesTA.value = notesDraft;
      put(notesRow);

      // 重點清單（Jimmy 2026-11-24：比照 Readwise Reader 側欄）：照文章順序、點了跳過去
      const texts = highlightTexts();
      if (texts.length) {
        const ul = el(doc, 'ul', 'hl-list');
        texts.forEach((t, i) => {
          const li = el(doc, 'li');
          const b = el(doc, 'button', 'hl-item');
          b.type = 'button';
          b.title = _t('跳到這個重點');
          b.appendChild(el(doc, 'span', 'hl-text', t));
          b.addEventListener('click', () => gotoHighlight(i));
          li.appendChild(b);
          ul.appendChild(li);
        });
        put(row(_t('重點（{n}）', { n: texts.length }), ul));
      }

      // v3.21.0：這篇存下來的圖卡（圖卡頁「儲存圖卡」；Jimmy 2026-12-06）。點了打開那張（可再存圖、分享、刪除）。
      // 文章頁開的面板才有（o.textshots 由 reader-article.js 給；清單頁沒有圖卡頁可開）
      const cards = o.textshots && typeof o.textshots.list === 'function' ? o.textshots.list() : [];
      if (cards.length) {
        const ul = el(doc, 'ul', 'hl-list');
        cards.forEach((c) => {
          const li = el(doc, 'li');
          const b = el(doc, 'button', 'hl-item');
          b.type = 'button';
          b.title = _t('打開這張圖卡');
          b.setAttribute('data-textshot', String(c.id));
          b.appendChild(el(doc, 'span', 'hl-text', String(c.text)));
          b.addEventListener('click', () => o.textshots.open(c.id));
          li.appendChild(b);
          ul.appendChild(li);
        });
        put(row(_t('圖卡（{n}）', { n: cards.length }), ul));
      }

      // 摘要全文顯示、不折疊（Jimmy 2026-11-24）：平均約 120 字，折疊又沒有展開提示，等於把第三段藏掉；
      // 少數很長的（最長約 2K 字）面板本身可以捲
      // v3.13.1：JReader 可以產生 / 重新產生摘要（垃圾桶裡的不行）；沒摘要也列這一行放按鈕
      const canSummarize = !data.deleted_at && typeof PC.summarizeJReaderDocument === 'function';
      if ((data.summary || canSummarize) && !metaForm) {
        const box = doc.createDocumentFragment();
        // v3.24.0：摘要每段開頭一個項目符號（Jimmy 2026-12-07「文章資訊的摘要也加入項目符號」），同文章頁標題下的摘要
        const paras = summaryParagraphs(data.summary);
        if (paras.length) {
          const ul = el(doc, 'ul', 'summary');
          for (const para of paras) ul.appendChild(el(doc, 'li', '', para));
          box.appendChild(ul);
        }
        if (canSummarize) {
          const wrap = el(doc, 'div', data.summary ? 'summary-actions' : '');
          const b = el(doc, 'button', 'act', summaryBusy ? _t('產生中…') : (data.summary ? _t('重新產生摘要') : _t('產生摘要')));
          b.type = 'button';
          b.setAttribute('data-summary-gen', '');
          b.disabled = summaryBusy;
          b.addEventListener('click', () => { generateSummary(); });
          wrap.appendChild(b);
          box.appendChild(wrap);
        }
        put(row(_t('摘要'), box));
      }

      // v3.1.0：公開分享連結（JReader，SPEC §8）。沒分享：「產生分享連結」（產生後自動複製）；
      // 已分享：顯示網址＋「複製」「停止分享」（要確認：傳出去的連結會失效）。垃圾桶裡的不能分享
      if (!data.deleted_at && typeof PC.shareJReaderDocument === 'function') {
        const box = doc.createDocumentFragment();
        const btns = el(doc, 'div', 'share-row');
        const btn = (label, kind, danger) => {
          const b = el(doc, 'button', 'act' + (danger ? ' danger' : ''), label);
          b.type = 'button';
          b.setAttribute('data-share', kind);
          b.addEventListener('click', () => shareAction(kind));
          btns.appendChild(b);
        };
        if (data.share_url) {
          const a = el(doc, 'a', 'share-url', String(data.share_url));
          const href = safeHttpUrl(data.share_url); // 同上（B-6）：不是 http(s) 就只顯示文字
          if (href) {
            a.href = href;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            // v3.6.6：點連結改開「主人網址」（帶短效記號）——分享頁在那個瀏覽器記住是你，之後自己打開不記統計。
            // 面板顯示時先拿好（點擊當下才拿的話，非同步之後的 window.open 會被 Safari 擋）；拿不到就維持一般網址。
            // 顯示的文字照舊是一般網址（「複製連結」也是一般網址，給別人的不帶記號）
            // review 2026-12-03 E-08：同一條分享連結只取一次。render 的觸發點很多（重抓回來、版本清單回來、
            // 每次改標籤…），原本每 render 一次就 POST 一次、各產生一個短效記號
            if (typeof PC.jreaderShareOwnerLink === 'function') {
              if (!ownerLink || ownerLink.key !== data.share_url) {
                ownerLink = { key: data.share_url, p: Promise.resolve().then(() => PC.jreaderShareOwnerLink(Object.assign({ id }, rw))) };
                const mine = ownerLink;
                mine.p.then((r) => { if (!(r && r.ok) && ownerLink === mine) ownerLink = null; }, () => { if (ownerLink === mine) ownerLink = null; });
              }
              ownerLink.p.then((r) => {
                const u = r && r.ok && r.data && safeHttpUrl(r.data.url);
                if (u && a.isConnected !== false) a.href = u;
              }, () => {});
            }
          }
          box.appendChild(a);
          btn(_t('複製連結'), 'copy', false);
          btn(_t('停止分享'), 'stop', true);
        } else {
          btn(_t('產生分享連結'), 'create', false);
        }
        box.appendChild(btns);
        put(row(_t('公開分享'), box));
      }

      // v3.22.0：分享給帳號（JReader 帳號之間送一份副本；對象由管理員指定，沒有對象就不列這一行）
      if (!data.deleted_at && sendInfo && sendInfo.targets.length) {
        if (!sendRow) sendRow = row(_t('分享給帳號'), sendBox());
        fillSend();
        put(sendRow);
      }

      // v3.10.0：「編輯文章」（修正翻譯等文字，reader-edit.js）與「重新抓取文章」（原本在懸浮按鈕的功能選單，Jimmy
      // 2026-12-01 搬來這裡）。文章頁開的面板才有（清單頁沒有「這一篇」的畫面可以改）；垃圾桶裡的不給編輯
      const canEdit = typeof o.onEdit === 'function' && !data.deleted_at;
      const canRefetch = typeof o.onRefetch === 'function';
      if (!o.feed && (canEdit || canRefetch)) {
        const tools = el(doc, 'div', 'share-row');
        const tool = (label, kind, fn) => {
          const b = el(doc, 'button', 'act', label);
          b.type = 'button';
          b.setAttribute('data-tool', kind);
          // 先關面板（打到一半的筆記立刻存、存完才重新整理）
          b.addEventListener('click', () => { Promise.resolve(close()).catch(() => {}).then(() => fn()); });
          tools.appendChild(b);
        };
        if (canEdit) tool(_t('編輯文章'), 'edit', o.onEdit);
        if (canRefetch) tool(_t('重新抓取文章'), 'refetch', () => { if (!blockedByEditing()) o.onRefetch(); });
        // v3.11.0：編輯過的文章可以復原（JReader 舊版本，Jimmy 2026-12-01 選「上一版和原文都留」）。剛改第一次時原文＝
        // 上一版（同一份），只列「復原上一版」
        if (canRefetch && !data.deleted_at && versions) {
          const prev = versions.previous;
          const orig = versions.original;
          if (prev) tool(_t('復原上一版'), 'restore-previous', () => restoreVersion('previous'));
          if (orig && !(prev && prev.saved_at === orig.saved_at)) tool(_t('回到原文'), 'restore-original', () => restoreVersion('original'));
        }
        put(row(_t('文章內容'), tools));
      }

      // v3.1.0：刪除（移到垃圾桶）；在垃圾桶裡的改成「還原 / 永久刪除」。手機沒有右鍵，這裡是主要入口
      const actions = el(doc, 'div', 'danger-row');
      const act = (label, kind, danger) => {
        const b = el(doc, 'button', 'act' + (danger ? ' danger' : ''), label);
        b.type = 'button';
        b.setAttribute('data-act', kind);
        b.addEventListener('click', () => trashAction(kind));
        actions.appendChild(b);
      };
      if (data.deleted_at) {
        actions.appendChild(el(doc, 'span', 'trash-note', trashNote(data.purge_at, Date.now())));
        act(_t('還原'), 'restore', false);
        act(_t('永久刪除'), 'purge', true);
      } else {
        act(_t('刪除這篇'), 'trash', true);
      }
      put(actions);
      placeRows(out);
    }

    // 把 out 依序放進面板：保留節點（標籤列、筆記列）不拔出來（拔出 DOM 會失焦、中斷選字），
    // 其餘舊節點拿掉、新節點插在保留節點的前後
    function placeRows(out) {
      const keep = new Set([tagsRow, notesRow, metaForm, sendRow].filter(Boolean));
      for (const n of Array.from(panel.childNodes)) if (!keep.has(n)) panel.removeChild(n);
      for (const n of [tagsRow, notesRow, metaForm, sendRow]) if (n && !out.includes(n) && n.parentNode === panel) panel.removeChild(n);
      let ref = panel.firstChild;
      for (const n of out) {
        if (keep.has(n) && n.parentNode === panel) { ref = n.nextSibling; continue; }
        panel.insertBefore(n, ref);
      }
    }

    function notesBox() {
      const wrap = el(doc, 'div');
      const ta = el(doc, 'textarea', 'notes');
      notesTA = ta;
      ta.placeholder = _t('寫點筆記');
      ta.setAttribute('aria-label', _t('文章筆記'));
      ta.value = notesDraft;
      const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.max(64, ta.scrollHeight + 2) + 'px'; };
      ta.addEventListener('input', () => {
        editGen++;
        notesDraft = ta.value;
        setNotesStatus('');
        fit();
        if (notesTimer) win.clearTimeout(notesTimer);
        notesTimer = win.setTimeout(() => { notesTimer = null; saveNotes(); }, NOTES_SAVE_MS);
      });
      ta.addEventListener('blur', () => { saveNotes(); });
      wrap.appendChild(ta);
      wrap.appendChild(el(doc, 'span', 'note-status', notesStatus));
      (win.requestAnimationFrame || ((cb) => win.setTimeout(cb, 0)))(fit);
      return wrap;
    }

    function tagInput() {
      const wrap = el(doc, 'div', 'tag-input-wrap');
      const input = el(doc, 'input', 'tag-input');
      input.type = 'text';
      input.placeholder = _t('＋ 新增標籤');
      input.setAttribute('aria-label', _t('新增標籤'));
      input.autocomplete = 'off';
      const sug = el(doc, 'div', 'suggest');
      sug.hidden = true;
      let active = -1;
      const drawSuggest = () => {
        const items = suggestTags(allTags || [], input.value, tags);
        sug.textContent = '';
        // v3.4.4：有打字且命中就預設選第一個，Enter 直接加上它（Jimmy 2026-11-25「預設 highlight 在搜尋命中的
        // tag，按 enter 即可輸入」）。要加一個清單裡沒有的新標籤：Esc 先收起清單，再按 Enter。
        // v3.23.0：沒打字時（點輸入框跳出的整份選單）不預選——空的輸入框按 Enter 不該加上任何標籤，用方向鍵或點選
        active = items.length && input.value.trim() ? 0 : -1;
        sug.hidden = !items.length;
        sug.scrollTop = 0;
        items.forEach((name, i) => {
          const b = el(doc, 'button', i === active ? 'active' : null, name);
          b.type = 'button';
          // v3.23.0：選單可捲（觸控要能滑），所以改在 click 才加；原本 pointerdown 就加，手指一碰就選到
          b.addEventListener('click', () => commit(name));
          sug.appendChild(b);
        });
      };
      // 按在選單上不搶走輸入框的焦點（焦點離開會收起選單、click 就落空）；捲軸照常能拖
      sug.addEventListener('mousedown', (e) => e.preventDefault());
      const commit = (name) => {
        // v3.5.2：保留名稱不能自己建（輸入框留著字，讓使用者改）
        const R = rcNow();
        if (R && typeof R.isReservedTagName === 'function' && R.isReservedTagName(name)) {
          sug.hidden = true;
          toast(R.RESERVED_TAG_TEXT, 'error');
          return;
        }
        const next = addTag(tags, name);
        input.value = '';
        sug.hidden = true;
        if (next !== tags) saveTags(next);
      };
      // 標籤總表：聚焦時抓；加完標籤後 pushTags 會清掉（篇數變了），焦點還在輸入框裡接著打第二個時
      // 由 input 重抓（v3.4.4：原本只在 focus 抓，連續加第二個標籤時沒有候選、也就沒有預設選項）
      let loading = null;
      const loadTags = () => {
        if (allTags || loading) return loading;
        loading = (async () => {
          let r = null;
          try { r = await PC.listJReaderTags(rw); } catch (_) { r = null; } // 2026-11-24 審核 B-7
          allTags = r && r.ok && Array.isArray(r.tags) ? r.tags : [];
          loading = null;
          drawSuggest();
        })();
        return loading;
      };
      // v3.23.0：點輸入框（或 L 鍵把游標放進來）就跳出選單，不必先打字（Jimmy 2026-12-07）。
      // 總表已經在手上就直接畫；還沒有就等 loadTags 抓完自己畫。選完收起後再點一下輸入框重新打開
      const openSuggest = () => { if (allTags) drawSuggest(); loadTags(); };
      input.addEventListener('focus', openSuggest);
      input.addEventListener('click', () => { if (sug.hidden) openSuggest(); });
      input.addEventListener('input', () => { drawSuggest(); loadTags(); });
      // 按鍵不掛在 input 上：閱讀模式的按鍵守門（main.js keyguard，window capture）看到的
      // target 是 shadow host、不是輸入框，會整個攔掉。改由 attach 時先註冊的 window
      // capture listener 轉進來處理（見下方 onPanelKey）
      tagKeyHandler = (e) => {
        if (e.isComposing || e.keyCode === 229) return; // 注音 / 拼音選字中的 Enter 不算送出
        const btns = Array.from(sug.querySelectorAll('button'));
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          if (!btns.length) return;
          e.preventDefault();
          if (sug.hidden) { sug.hidden = false; return; } // 收起來了：方向鍵先把選單叫回來
          active = e.key === 'ArrowDown' ? (active + 1) % btns.length : (active < 0 ? btns.length - 1 : (active - 1 + btns.length) % btns.length);
          btns.forEach((b, i) => b.classList.toggle('active', i === active));
          try { btns[active].scrollIntoView({ block: 'nearest' }); } catch (_) { /* jsdom */ }
        } else if (e.key === 'Enter') {
          e.preventDefault();
          // 清單收起（Esc）時 Enter＝照打的字新增
          commit(!sug.hidden && active >= 0 && btns[active] ? btns[active].textContent : input.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          if (!sug.hidden) sug.hidden = true; else close();
        }
      };
      input.addEventListener('blur', () => { sug.hidden = true; });
      wrap.appendChild(input);
      wrap.appendChild(sug);
      return wrap;
    }

    // 底部面板拖曳收起。
    // 滑鼠：只有把手能拖（pointer 事件）。
    // 觸控（v3.7.17，Jimmy 2026-11-29「下拉要隱藏，目前只有點卡片以外的地方才隱藏」）：整個面板都能往下拉——
    // 原本只有 40×5px 的把手接拖曳，手指幾乎按不到。面板內容捲在最上面（scrollTop ≤ 0）時往下拉＝拖面板，
    // 其餘照常捲內容；同一筆手勢先往上捲回頂端再繼續往下拉，也會接成拖面板（iOS 原生 sheet 的手感）。
    // 從把手起手一律拖面板；從輸入框 / 筆記起手不接（留給選字、捲 textarea）。
    // 拉超過 DRAG_CLOSE_PX，或快速往下甩（≥ DRAG_FLICK_PX 且速度 ≥ DRAG_FLICK_V）就收起
    function attachDrag(grab) {
      let start = null;
      grab.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch') return; // 觸控走面板層的 touch 事件
        if (!panel.classList.contains('sheet')) return;
        start = e.clientY;
        try { grab.setPointerCapture(e.pointerId); } catch (_) {}
        panel.style.transition = 'none';
      });
      grab.addEventListener('pointermove', (e) => {
        if (start == null) return;
        panel.style.transform = 'translateY(' + Math.max(0, e.clientY - start) + 'px)';
      });
      const end = (e) => {
        if (start == null) return;
        const dy = e.clientY - start;
        start = null;
        panel.style.transition = '';
        panel.style.transform = '';
        if (dy > DRAG_CLOSE_PX) close();
      };
      grab.addEventListener('pointerup', end);
      grab.addEventListener('pointercancel', end);
    }

    function attachSheetTouchDrag(p) {
      let t = null; // { x, y, lastY, lastT, v, mode: null|'drag'|'scroll'|'pass', originY, onGrab }
      // 可打字元素判定：單一資料源 NS.isTextInputTarget（監聽掛在 shadow 裡，e.target 就是實際元素）
      const startsInEditable = (e) => !!(NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target));
      const reset = () => { p.style.transition = ''; p.style.transform = ''; };
      p.addEventListener('touchstart', (e) => {
        t = null;
        if (!p.classList.contains('sheet') || !e.touches || e.touches.length !== 1) return;
        if (startsInEditable(e)) return;
        const tp = e.touches[0];
        const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
        const onGrab = path.some((n) => n && n.classList && n.classList.contains('grab'));
        t = { x: tp.clientX, y: tp.clientY, lastY: tp.clientY, lastT: Date.now(), v: 0, mode: null, originY: tp.clientY, onGrab };
      }, { passive: true });
      p.addEventListener('touchmove', (e) => {
        if (!t || !e.touches || e.touches.length !== 1) return;
        const tp = e.touches[0];
        const now = Date.now();
        const goingDown = tp.clientY > t.lastY;
        if (!t.mode) {
          const dx = tp.clientX - t.x;
          const dy = tp.clientY - t.y;
          if (Math.abs(dx) < DRAG_SLOP_PX && Math.abs(dy) < DRAG_SLOP_PX) return;
          // 橫向起手＝'pass'（整筆手勢都不接）；縱向起手才可能是拖面板或捲內容
          if (!t.onGrab && Math.abs(dx) > Math.abs(dy)) { t.mode = 'pass'; return; }
          t.mode = (t.onGrab || (p.scrollTop <= 0 && dy > 0)) ? 'drag' : 'scroll';
          if (t.mode === 'drag') { t.originY = t.y; p.style.transition = 'none'; }
        } else if (t.mode === 'scroll' && p.scrollTop <= 0 && goingDown) {
          // 先往上捲回頂端、同一筆手勢繼續往下拉：從這裡起算拖曳
          t.mode = 'drag';
          t.originY = t.lastY;
          p.style.transition = 'none';
        }
        if (t.mode === 'drag') {
          if (e.cancelable) e.preventDefault(); // 拖面板時不讓內容一起捲 / 回彈
          p.style.transform = 'translateY(' + Math.max(0, tp.clientY - t.originY) + 'px)';
        }
        const dt = Math.max(1, now - t.lastT);
        t.v = (tp.clientY - t.lastY) / dt;
        t.lastY = tp.clientY;
        t.lastT = now;
      }, { passive: false });
      const end = () => {
        if (!t) return;
        const st = t;
        t = null;
        if (st.mode !== 'drag') return;
        const dy = st.lastY - st.originY;
        reset();
        if (dy > DRAG_CLOSE_PX || (dy >= DRAG_FLICK_PX && st.v >= DRAG_FLICK_V)) close();
      };
      p.addEventListener('touchend', end);
      p.addEventListener('touchcancel', () => { if (t && t.mode === 'drag') reset(); t = null; });
    }

    function applyTheme() {
      // 主題色正本 RC.themeColorsOf（這裡原本自帶一份 fallback，2026-11-24 審核刪除）
      const R = (RC && typeof RC.themeColorsOf === 'function') ? RC : rcNow();
      const c = R && typeof R.themeColorsOf === 'function' ? R.themeColorsOf(win, container || doc.body)
        : { bg: '#ffffff', fg: '#1a1a1a', muted: 'rgba(26,26,26,0.62)', line: 'rgba(26,26,26,0.14)', link: '#1a73e8' };
      hostEl.style.setProperty('--bg', c.bg);
      hostEl.style.setProperty('--fg', c.fg);
      hostEl.style.setProperty('--muted', c.muted);
      hostEl.style.setProperty('--link', c.link);
      hostEl.style.setProperty('--line', c.line);
    }

    // 面板開著時的按鍵：attach 時就註冊（window capture），比閱讀模式的 ESC 退出與按鍵守門
    // 早——不然 Esc 會先被拿去退出閱讀模式回清單、輸入框的 Enter 會被守門攔掉。
    // 面板內的按鍵全部自己處理並停止傳遞，不讓頁面快速鍵（H / E / 翻頁）吃到打字
    function onPanelKey(e) {
      if (!opened) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      const real = path[0] || e.target;
      const inPanel = !!hostEl && (e.target === hostEl || hostEl.contains(e.target));
      if (inPanel) {
        if (real && real.classList && real.classList.contains('tag-input')) {
          if (tagKeyHandler) tagKeyHandler(e);
        } else if (real && real.classList && real.classList.contains('send-note')) {
          // v3.22.0 分享給帳號的附言：Enter＝分享、Esc＝關面板。選字中的不算
          if (!(e.isComposing || e.keyCode === 229)) {
            if (e.key === 'Enter') { e.preventDefault(); doSend(); } else if (e.key === 'Escape') { e.preventDefault(); close(); }
          }
        } else if (metaForm && real && real.classList && real.classList.contains('meta-input')) {
          // v3.14.0 編輯文章資訊：Esc＝取消編輯（不關面板）；單行欄位 Enter、摘要 ⌘ / Ctrl＋Enter＝儲存。選字中的不算
          if (!(e.isComposing || e.keyCode === 229)) {
            const multi = real.getAttribute('data-meta') === 'summary'; // 摘要是多行欄位
            if (e.key === 'Escape') { e.preventDefault(); cancelMetaEdit(); } else if (e.key === 'Enter' && (!multi || e.metaKey || e.ctrlKey)) { e.preventDefault(); saveMeta(); }
          }
        } else if (e.key === 'Escape' && !(e.isComposing || e.keyCode === 229)) {
          e.preventDefault();
          close();
        }
        e.stopImmediatePropagation();
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); close(); }
    }
    win.addEventListener('keydown', onPanelKey, true);

    // v3.22.0 分享給帳號（Jimmy 2026-12-07「請規劃 JReader 內部分享文章的功能，例如分享我存在 JReader 的文章給 Amber」，
    // 裁定：送副本、可連同重點、不做通知、對象由管理員指定）。面板打開時問伺服器可以分享給誰、這篇分享過給誰
    function loadSend() {
      if (typeof PC.getJReaderSendInfo !== 'function') return Promise.resolve(null);
      return Promise.resolve().then(() => PC.getJReaderSendInfo(Object.assign({ id }, rw))).then((r) => {
        const d = r && r.ok && r.data;
        sendInfo = d && Array.isArray(d.targets) ? { targets: d.targets.filter((x) => x && x.id && x.name), sent: Array.isArray(d.sent) ? d.sent : [] } : null;
        if (opened) render();
        return sendInfo;
      }, () => null);
    }
    function sendBox() {
      const wrap = el(doc, 'div', 'send-box');
      const who = el(doc, 'div', 'share-row send-who');
      const note = el(doc, 'input', 'meta-input send-note');
      note.type = 'text';
      note.maxLength = SEND_NOTE_MAX;
      note.placeholder = _t('附一句話（可不填）');
      note.setAttribute('aria-label', _t('附言'));
      const foot = el(doc, 'div', 'send-foot');
      const opt = el(doc, 'label', 'send-opt');
      const cb = el(doc, 'input');
      cb.type = 'checkbox';
      cb.setAttribute('data-send-highlights', '');
      opt.appendChild(cb);
      opt.appendChild(doc.createTextNode(_t('連同我的重點')));
      const go = el(doc, 'button', 'act primary', _t('分享'));
      go.type = 'button';
      go.setAttribute('data-send', '');
      go.addEventListener('click', () => { doSend(); });
      foot.appendChild(opt);
      foot.appendChild(go);
      const sent = el(doc, 'div', 'send-sent');
      wrap.appendChild(who);
      wrap.appendChild(note);
      wrap.appendChild(foot);
      wrap.appendChild(sent);
      sendUi = { who, note, cb, go, sent };
      return wrap;
    }
    // 對象按鈕（單選，預設第一個）、送出鈕狀態、分享紀錄：每次 render 更新；附言輸入框與勾選不動
    function fillSend() {
      if (!sendUi || !sendInfo) return;
      const targets = sendInfo.targets;
      if (!targets.some((x) => x.id === sendTo)) sendTo = targets[0] ? targets[0].id : '';
      sendUi.who.textContent = '';
      targets.forEach((u) => {
        const b = el(doc, 'button', 'act send-target' + (u.id === sendTo ? ' on' : ''), String(u.name));
        b.type = 'button';
        b.setAttribute('data-send-to', String(u.id));
        b.setAttribute('aria-pressed', u.id === sendTo ? 'true' : 'false');
        b.addEventListener('click', () => { sendTo = u.id; fillSend(); });
        sendUi.who.appendChild(b);
      });
      sendUi.go.disabled = sendBusy || !sendTo;
      sendUi.go.textContent = sendBusy ? _t('分享中…') : _t('分享');
      sendUi.sent.textContent = '';
      sendInfo.sent.slice(0, SEND_SENT_SHOWN).forEach((s) => {
        const when = versionTime(s && s.at);
        sendUi.sent.appendChild(el(doc, 'div', 'send-sent-item', _t('已分享給 {name}', { name: String((s && s.name) || '') }) + (when ? '　·　' + when : '')));
      });
    }
    async function doSend() {
      if (sendBusy || !sendInfo || !sendUi) return null;
      const target = sendInfo.targets.find((x) => x.id === sendTo);
      if (!target) return null;
      sendBusy = true;
      fillSend();
      let r;
      try { r = await PC.sendJReaderDocument(Object.assign({ id, to: target.id, note: sendUi.note.value, highlights: !!sendUi.cb.checked }, rw)); } catch (_) { r = null; }
      sendBusy = false;
      if (!r || !r.ok) {
        toast(PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action: _t('分享'), service: 'jreader' }) : _t('失敗'), 'error');
        fillSend();
        return r;
      }
      const d = r.data || {};
      if (sendInfo) sendInfo.sent = Array.isArray(d.sent) ? d.sent : [{ to: target.id, name: target.name, at: d.at || new Date().toISOString() }].concat(sendInfo.sent);
      sendUi.note.value = '';
      fillSend();
      toast(d.created === false ? _t('{name} 已經有這篇，已標上是你分享的', { name: String(target.name) }) : _t('已分享給 {name}', { name: String(target.name) }), 'success');
      return r;
    }

    // v3.11.0：這篇有沒有舊版本（文章頁開面板時問伺服器；舊版 JReader 沒有這支＝不列復原鈕）
    function loadVersions() {
      if (o.feed || typeof o.onRefetch !== 'function' || typeof PC.listJReaderVersions !== 'function') return Promise.resolve(null);
      return Promise.resolve(PC.listJReaderVersions(Object.assign({ id }, rw))).then((r) => {
        versions = r && r.ok && r.data ? r.data : null;
        if (opened) render();
        return versions;
      }, () => null);
    }
    // 復原：先確認（說清楚會換回哪一版、目前的內容會變成上一版），成功後走「重新抓取文章」同一條路重新整理
    async function restoreVersion(kind) {
      if (blockedByEditing()) return null;
      const D = o.dialog || global.__JReadReaderDialog;
      const v = versions && versions[kind];
      const when = v && v.saved_at ? versionTime(v.saved_at) : '';
      const text = kind === 'previous'
        ? { title: _t('復原上一版？'), message: when ? _t('換回 {when} 存檔前的內容。目前的內容會變成上一版，可以再復原回來', { when }) : _t('換回存檔前的內容。目前的內容會變成上一版，可以再復原回來'), confirmLabel: _t('復原', { _ctx: 'revert' }) }
        : { title: _t('回到原文？'), message: _t('換回第一次修改前的內容。目前的內容會變成上一版，可以再復原回來'), confirmLabel: _t('回到原文') };
      if (D && typeof D.confirm === 'function' && !(await D.confirm(text))) return null;
      let r;
      try { r = await PC.restoreJReaderVersion(Object.assign({ id, version: kind }, rw)); } catch (_) { r = null; }
      if (!r || !r.ok) {
        toast(r && r.error === 'NO_VERSION' ? _t('找不到這一版，請重新整理後再試')
          : (PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action: _t('復原', { _ctx: 'revert' }), service: 'jreader' }) : _t('復原失敗')), 'error');
        return r;
      }
      toast(kind === 'previous' ? _t('已復原上一版') : _t('已回到原文'), 'success');
      o.onRefetch();
      return r;
    }

    function open() {
      if (opened) return;
      ensureHost();
      applyTheme();
      panel.classList.toggle('wide', (win.innerWidth || 0) >= WIDE_MIN_PX);
      panel.classList.toggle('sheet', (win.innerWidth || 0) < WIDE_MIN_PX);
      cancelHide(); // 收起動畫還沒跑完又打開：取消待會的 display:none
      if (backdrop) backdrop.style.display = '';
      panel.classList.remove('open');
      hostEl.style.display = 'block';
      doc.documentElement.setAttribute(OPEN_ATTR, '');
      opened = true;
      render();
      // 下一個 frame 再加 open，讓 transform 動畫跑得出來
      (win.requestAnimationFrame || ((cb) => win.setTimeout(cb, 16)))(() => { if (opened) panel.classList.add('open'); });
      refresh();
      loadVersions();
      loadSend();
    }

    function close() {
      if (!opened) return Promise.resolve();
      opened = false;
      if (metaForm && !metaSaving) { metaForm = null; metaBase = null; } // 編輯到一半關面板＝取消（沒按儲存不送）
      const saving = saveNotes(); // 打到一半就關面板：立刻存
      doc.documentElement.removeAttribute(OPEN_ATTR);
      // v3.8.3（Jimmy 2026-11-29「iOS 文章資訊卡片下拉隱藏的動作沒有動畫，相當不自然」）：原本當下 display:none，
      // 面板瞬間消失。改成先拿掉 .open 讓 transform 滑出（底部面板往下、抽屜往右；下拉放手時從手指的位置接著往下滑），
      // 動畫跑完才藏 host。背景遮罩當下就拿掉，滑出途中點得到後面的內容
      if (backdrop) backdrop.style.display = 'none';
      if (panel) panel.classList.remove('open');
      scheduleHide();
      return saving;
    }

    let hideTimer = null;
    let hideOnEnd = null;
    function cancelHide() {
      if (hideTimer) { win.clearTimeout(hideTimer); hideTimer = null; }
      if (hideOnEnd && panel) { panel.removeEventListener('transitionend', hideOnEnd); hideOnEnd = null; }
    }
    function scheduleHide() {
      cancelHide();
      if (!hostEl) return;
      const done = () => {
        cancelHide();
        if (!opened && hostEl) hostEl.style.display = 'none';
      };
      hideOnEnd = (e) => { if (e.target === panel && e.propertyName === 'transform') done(); };
      if (panel) panel.addEventListener('transitionend', hideOnEnd);
      // 沒有動畫（prefers-reduced-motion、面板沒在畫面上）就不會有 transitionend：時間到一律收
      hideTimer = win.setTimeout(done, CLOSE_ANIM_MS + 80);
    }

    function toggle() { if (opened) close(); else open(); }

    // 打開時重抓一次：文章快取裡的 doc 是精簡版（沒有標籤、字數、存入時間）
    async function refresh() {
      const gen = editGen;
      const seqAtStart = touchSeq;
      const cardsRev = o.textshots ? o.textshots.rev : 0;
      let r;
      try { r = await PC.getJReaderDocument(Object.assign({ id }, rw)); } catch (_) { r = null; }
      if (!r || !r.ok || !r.doc) return;
      // v3.21.0：已存的圖卡換成伺服器這份（文章快取不一定有這欄；重抓期間本機存過 / 刪過就不蓋）
      if (o.textshots && typeof o.textshots.sync === 'function') o.textshots.sync(r.doc.textshots, cardsRev);
      // 重抓期間有編輯過（打筆記、改標籤、搬資料夾）：這三個欄位留本機的，其他欄位照樣更新。
      // 原本只在回來那刻比 notesDraft === notesSaved——期間已存檔的話兩者相等，舊值照樣蓋回（審核 B-2）
      const edited = gen !== editGen;
      const keepLoc = data.location;
      const local = data;
      data = Object.assign({}, data, r.doc);
      // review 2026-12-03 E-07：重抓期間做的其他操作（產生／停止分享、產生摘要、改文章資訊、還原、設為已讀）
      // 不被這份較早發出的快照蓋回——原本只保護筆記／標籤／資料夾
      for (const k of Object.keys(touchedAt)) if (touchedAt[k] > seqAtStart) data[k] = local[k];
      if (edited) {
        data.location = keepLoc;
      } else {
        locServer = data.location;
        tags = tagNames(r.doc.tags);
        tagsServer = tags;
        if (typeof r.doc.notes === 'string' && notesDraft === notesSaved) { notesSaved = r.doc.notes; notesDraft = r.doc.notes; }
      }
      if (opened) render();
    }

    // 離開頁面（關分頁、從懸浮選單回清單、重新整理）時還沒存的筆記：同步送出
    //（setJReaderNotes 帶 keepalive，頁面卸載後請求照樣送完；2026-11-24 審核 B-3）
    // E-06：這一筆不排隊、直接送——排在在途那筆後面的話，頁面卸載時在途的被中止、排隊的永遠不會送
    const onPageHide = () => {
      if (notesTimer) { win.clearTimeout(notesTimer); notesTimer = null; }
      if (notesDraft === notesSaved) return;
      const value = notesDraft;
      try {
        Promise.resolve(PC.setJReaderNotes(Object.assign({ id, notes: value, keepalive: true }, rw)))
          .then((r) => { if (r && r.ok) notesSaved = value; }).catch(() => {});
      } catch (_) {}
    };
    win.addEventListener('pagehide', onPageHide);
    // v3.21.0：圖卡存了 / 刪了 → 面板開著就重畫「圖卡」一列
    if (o.textshots && typeof o.textshots.onChange === 'function') o.textshots.onChange(() => { if (opened) render(); });

    // 拆掉這個面板（清單頁換一篇開時用）：存筆記、拿掉監聽與節點
    function destroy() {
      const saving = close();
      win.removeEventListener('keydown', onPanelKey, true);
      win.removeEventListener('pagehide', onPageHide);
      cancelHide();
      if (hostEl && hostEl.parentNode) hostEl.parentNode.removeChild(hostEl);
      hostEl = null;
      return saving;
    }

    // v3.7.14：清單頁右鍵「文章資訊」開的面板（feed 模式）不掛 I / L / D 快速鍵——清單頁沒有「這一篇」
    if (o.feed) return { open, close, toggle, destroy, editMeta: startMetaEdit, saveMeta, cancelMetaEdit, isOpen: () => opened, render, refresh, panel: () => panel };

    // 快速鍵 I：window capture、須在 main.js keyguard 之前註冊（同 H / E 鍵）
    win.addEventListener('keydown', (e) => {
      if (e.key !== 'i' && e.key !== 'I') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      // 面板內的輸入框在 shadow DOM 裡、事件 target 是 host：NS.isTextInputTarget 會看穿開放式 shadow root
      //（原本另外比 e.target === hostEl，連面板裡的按鈕有焦點時 I 也不收）
      if (NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      toggle();
    }, true);

    // 快速鍵 L：編輯標籤（Jimmy 2026-11-24）——打開面板（已開就不動）、游標放進「新增標籤」輸入框。
    // 跟 I 同一套條件：輸入框裡（含面板 shadow DOM 裡的）、選字中、帶修飾鍵都不收
    function editTags() {
      open();
      const input = shadow && shadow.querySelector('.tag-input');
      if (!input) return false;
      input.focus();
      try { input.scrollIntoView({ block: 'nearest' }); } catch (_) { /* jsdom */ }
      return true;
    }
    win.addEventListener('keydown', (e) => {
      if (e.key !== 'l' && e.key !== 'L') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat || e.isComposing || e.keyCode === 229) return;
      if (NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      editTags();
    }, true);

    // 快速鍵 D：刪除這篇（移到垃圾桶；Jimmy 2026-11-25）。跟面板的「刪除這篇」同一條路（trashAction：
    // 確認框、再按 D 確認、成功回清單並留提示）。條件同 L；已在垃圾桶裡的只提示、不動作
    function trashByKey() {
      if (data.deleted_at) { toast(_t('這篇已經在垃圾桶裡'), 'info'); return null; }
      return trashAction('trash');
    }
    win.addEventListener('keydown', (e) => {
      if (e.key !== 'd' && e.key !== 'D') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat || e.isComposing || e.keyCode === 229) return;
      if (NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      trashByKey();
    }, true);

    // 懸浮按鈕選單的「文章資訊」（floating-icon.js 看到這個掛鉤才列出）
    if (NS) NS.onReaderInfo = toggle;

    return { open, close, toggle, destroy, editTags, trashByKey, editMeta: startMetaEdit, saveMeta, cancelMetaEdit, isOpen: () => opened, render, refresh, panel: () => panel };
  }

  // v3.11.0：舊版本的存檔時間 → 「12/1 09:05」（本機時區）；壞值回空字串
  // v3.22.0：這篇是誰分享來的（JReader 文件的 shared_from；清單卡片與文章資訊面板共用）。沒有名字＝不是分享來的
  const SEND_NOTE_MAX = 500;
  const SEND_SENT_SHOWN = 5;
  function sharedFromOf(d) {
    const f = d && d.shared_from;
    if (!f || typeof f !== 'object' || typeof f.name !== 'string' || !f.name.trim()) return null;
    return { name: f.name.trim(), note: typeof f.note === 'string' ? f.note.trim() : '', at: typeof f.at === 'string' ? f.at : '' };
  }

  function versionTime(iso) {
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return '';
    const d = new Date(t);
    const pad = (n) => String(n).padStart(2, '0');
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  // 垃圾桶裡的文章：剩幾天自動永久刪除（purge_at 由 JReader 伺服器給，天數規則只在伺服器）
  function trashNote(purgeAt, now) {
    const t = Date.parse(purgeAt || '');
    if (!Number.isFinite(t)) return _t('這篇在垃圾桶裡');
    const days = Math.ceil((t - now) / 86400000);
    return days >= 1 ? _t('這篇在垃圾桶裡，{n} 天後自動永久刪除', { n: days }) : _t('這篇在垃圾桶裡，即將自動永久刪除');
  }

  function hostOf(url) {
    const R = rcNow();
    return R && typeof R.hostOf === 'function' ? R.hostOf(url) : '';
  }

  const api = { attach, versionTime, sharedFromOf, SEND_NOTE_MAX, docProgress, OPEN_ATTR, OPEN_CSS, trashNote, ymd, readingMinutes, CJK_CHARS_PER_MIN, LATIN_WORDS_PER_MIN, tagNames, addTag, suggestTags, SUGGEST_MAX, summaryParagraphs, currentProgress, WIDE_MIN_PX, HOST_ID };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderInfo = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
