// JRead — 資料夾狀態浮層（v3.19.0，Jimmy 2026-12-05「點目前的資料夾名稱，顯示資料夾狀態」）
//
// 清單頁點「目前所在」的資料夾分頁鈕（Inbox / Later / Archive），在鈕下方開一個小浮層：
//   總篇數／未讀・讀到一半・已讀完／近 N 天進來・離開／最舊的一篇存了多久／已下載（只在 App）
// 只有儲存服務是 JReader 時才有（數字來自 JReader `GET /api/v1/folder-stats`，Readwise / Instapaper
// 沒有便宜的算法）。浮層純顯示、不可點（Jimmy 裁定）；點外面 / Esc / 捲動 / 視窗縮放或失焦 / 再點一次分頁鈕即關。
//
// 分工：本檔只管「把統計畫出來」。什麼時候開（哪個分頁、是不是目前分頁、搜尋中不開）由 reader-feed.js 判斷；
// 數字怎麼算在 JReader 伺服器；「已下載」篇數由呼叫端從文章快取（reader-cache countInLocation）拿。
// 樣式在 reader.html（.jr-folderstat*），跟 .jr-menu 同一組主題變數。
//
// dual export：module.exports 給 jsdom spec、window.__JReadReaderFolderStats 給頁面。
(function (global) {
  'use strict';
  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const DAY_MS = 86400000;
  const STAT_LOCATIONS = ['new', 'later', 'archive'];

  // 這個分頁有沒有資料夾狀態：query 只有 location、而且是三個真的資料夾之一（Progress、垃圾桶、同作者子清單都不是）
  function locationOfTab(tab) {
    const loc = tab && tab.query && tab.query.location;
    return STAT_LOCATIONS.indexOf(loc) >= 0 ? loc : null;
  }

  const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
  const articles = (n) => _t('{n} 篇', { n });

  // 統計 → 要畫的列（純函式，spec 直接驗）。回 [[{ label, value }…]…]：外層是組，組與組之間畫分隔線。
  // opts.now：現在的毫秒時間；opts.offlineCount：已下載篇數（null / undefined＝不顯示這一列）
  function rowsOf(stats, opts) {
    const s = stats || {};
    const o = opts || {};
    const groups = [];
    groups.push([{ label: _t('總共'), value: articles(num(s.count)) }]);
    groups.push([
      { label: _t('未讀'), value: articles(num(s.unread)) },
      { label: _t('讀到一半'), value: articles(num(s.reading)) },
      { label: _t('已讀完'), value: articles(num(s.done)) }
    ]);
    const days = num(s.days) || 7;
    groups.push([
      { label: _t('近 {days} 天進來', { days }), value: articles(num(s.added)) },
      { label: _t('近 {days} 天離開', { days }), value: articles(num(s.left)) }
    ]);
    const tail = [];
    const oldestAt = s.oldest_saved_at ? Date.parse(String(s.oldest_saved_at)) : NaN;
    if (Number.isFinite(oldestAt)) {
      const now = Number.isFinite(o.now) ? o.now : Date.now();
      const d = Math.max(0, Math.floor((now - oldestAt) / DAY_MS));
      // 一年以上用年（無條件捨去）：匯入的舊文章動輒三千多天，天數看不出多久
      const value = d >= 365 ? _t('{n} 年前存入', { n: Math.floor(d / 365) }) : d > 0 ? _t('{n} 天前存入', { n: d }) : _t('今天存入');
      tail.push({ label: _t('最舊的一篇'), value });
    }
    if (o.offlineCount != null && Number.isFinite(Number(o.offlineCount))) {
      tail.push({ label: _t('已下載'), value: articles(num(o.offlineCount)) });
    }
    if (tail.length) groups.push(tail);
    return groups;
  }

  let current = null; // { el, anchor, cleanup }

  function close() {
    if (!current) return;
    const c = current;
    current = null;
    c.cleanup();
    if (c.el.parentNode) c.el.parentNode.removeChild(c.el);
    if (c.anchor && c.anchor.removeAttribute) c.anchor.removeAttribute('aria-expanded');
  }
  function isOpen(anchor) { return !!current && (!anchor || current.anchor === anchor); }

  function setMessage(el, text) {
    const body = el.querySelector('.jr-folderstat-body');
    body.textContent = '';
    const m = el.ownerDocument.createElement('div');
    m.className = 'jr-folderstat-msg';
    m.textContent = text;
    body.appendChild(m);
  }
  function setRows(el, groups) {
    const document = el.ownerDocument;
    const body = el.querySelector('.jr-folderstat-body');
    body.textContent = '';
    groups.forEach((rows, gi) => {
      if (gi > 0) {
        const sep = document.createElement('div');
        sep.className = 'jr-folderstat-sep';
        body.appendChild(sep);
      }
      for (const r of rows) {
        const row = document.createElement('div');
        row.className = 'jr-folderstat-row';
        const k = document.createElement('span');
        k.className = 'jr-folderstat-k';
        k.textContent = r.label;
        const v = document.createElement('span');
        v.className = 'jr-folderstat-v';
        v.textContent = r.value;
        row.appendChild(k);
        row.appendChild(v);
        body.appendChild(row);
      }
    });
  }

  // 放在分頁鈕正下方、左緣對齊；右邊放不下就往左收，最少離視窗邊 8px
  function place(el, anchor, win) {
    const r = anchor.getBoundingClientRect();
    const vw = win ? win.innerWidth : 0;
    const w = el.offsetWidth;
    let left = r.left;
    if (vw && w && left + w > vw - 8) left = vw - 8 - w;
    el.style.left = Math.max(8, left) + 'px';
    el.style.top = (r.bottom + 6) + 'px';
  }

  // opts：{ doc, win, anchor（分頁鈕）, title（資料夾名稱）, load() → Promise<{ ok, stats }>,
  //         offlineCount?() → Promise<number|null>（只有 App 給）, isOffline?() → boolean, now?() }
  // 回傳浮層元素（測試用）；同一顆鈕已經開著就關掉、回 null
  function open(opts) {
    const o = opts || {};
    const anchor = o.anchor;
    const document = o.doc || (anchor && anchor.ownerDocument);
    if (!anchor || !document) return null;
    if (isOpen(anchor)) { close(); return null; }
    close();
    const win = o.win || document.defaultView;
    const el = document.createElement('div');
    el.className = 'jr-folderstat';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', _t('{folder} 資料夾狀態', { folder: o.title || '' }));
    const body = document.createElement('div');
    body.className = 'jr-folderstat-body';
    el.appendChild(body);
    setMessage(el, _t('載入中…'));
    document.body.appendChild(el);
    place(el, anchor, win);
    anchor.setAttribute('aria-expanded', 'true');

    // 點分頁鈕本身不在這裡關：交給呼叫端的 click（再點一次＝open() 看到已開就關），不然會關了又開
    const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) close(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); close(); } };
    const onClose = () => close();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    if (win) {
      win.addEventListener('scroll', onClose, true);
      win.addEventListener('resize', onClose);
      win.addEventListener('blur', onClose);
    }
    const mine = current = {
      el, anchor,
      cleanup() {
        document.removeEventListener('pointerdown', onDown, true);
        document.removeEventListener('keydown', onKey, true);
        if (win) {
          win.removeEventListener('scroll', onClose, true);
          win.removeEventListener('resize', onClose);
          win.removeEventListener('blur', onClose);
        }
      }
    };

    const failText = () => (typeof o.isOffline === 'function' && o.isOffline()
      ? _t('沒有網路連線，資料夾狀態載入失敗') : _t('資料夾狀態載入失敗'));
    const offlineP = typeof o.offlineCount === 'function'
      ? Promise.resolve().then(() => o.offlineCount()).catch(() => null) : Promise.resolve(null);
    Promise.all([Promise.resolve().then(() => o.load()), offlineP]).then(([r, offlineCount]) => {
      if (current !== mine) return; // 已經關掉或換了一個
      if (!r || !r.ok || !r.stats) { setMessage(el, failText()); return; }
      setRows(el, rowsOf(r.stats, { now: typeof o.now === 'function' ? o.now() : Date.now(), offlineCount }));
      place(el, anchor, win);
    }, () => {
      if (current === mine) setMessage(el, failText());
    });
    return el;
  }

  const api = { STAT_LOCATIONS, locationOfTab, rowsOf, open, close, isOpen };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderFolderStats = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
