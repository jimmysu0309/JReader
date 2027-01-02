// JRead — Reader feed（v1.0.22）
//
// reader.html（擴充自有頁）的 feed 模式：依儲存服務（JReader／Readwise／Instapaper）列各分頁的文章，
// 第一屏 MAX_ITEMS 篇、可「載入更多」。v2.4.0 起卡片不再有「封存」鈕（Jimmy 2026-11-07）：觸控左滑＝封存、右滑＝
// 加入 Later（Instapaper 為加星）；滑鼠右鍵開同樣兩項的選單。點卡片導到
// article.html?id=<docId> 用 JRead 版型閱讀。
//
// 純渲染 / 封存邏輯抽成可測函式（dual export：module.exports 給 jsdom spec、
// window.__JReadReaderFeed 給頁面）。init() 只在擴充頁環境（有 browser.storage）
// 跑——jsdom require 時不誤觸副作用。
(function (global) {
  'use strict';
  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const MAX_ITEMS = 10;
  // v3.4.8：App 離線預載存下的清單卡片縮圖（Map 文章 id → { url, blob }，reader-cache getThumbs）。
  // 只在 App 讀（init 的 loadLocalThumbs）；其餘環境一直是空的。createCard 看到同網址的就用本機那份
  let localThumbs = new Map();
  const thumbObjectUrls = new Map(); // 文章 id → { src: 縮圖原網址, url: blob 網址 }（同一張縮圖只建一次）
  function revokeThumbUrl(u) { try { if (u && u.url) global.URL.revokeObjectURL(u.url); } catch (_) {} }
  // 換一批本機縮圖：縮圖網址沒變的沿用已建的 blob 網址，其餘收掉
  function setLocalThumbs(m) {
    localThumbs = m || new Map();
    for (const [id, u] of Array.from(thumbObjectUrls)) {
      const t = localThumbs.get(id);
      if (!t || t.url !== u.src) { revokeThumbUrl(u); thumbObjectUrls.delete(id); }
    }
  }
  function localThumbSrc(doc) {
    const t = doc && localThumbs.get(String(doc.id));
    if (!t || t.url !== doc.image_url || !t.blob) return '';
    let u = thumbObjectUrls.get(String(doc.id));
    // review 2026-12-03 D-07：重用判斷比縮圖網址，不比 Blob 物件——每次從 IndexedDB 讀回來都是新的 Blob，
    // 比物件身分的話每輪離線預載後每張卡片都重建一個 blob 網址、舊的又沒收
    if (u && u.src === t.url) return u.url;
    try {
      if (u) revokeThumbUrl(u);
      u = { src: t.url, url: global.URL.createObjectURL(t.blob) };
      thumbObjectUrls.set(String(doc.id), u);
      return u.url;
    } catch (_) { return ''; }
  }
  // v3.4.5：清單快取每分頁存 20 篇（原本跟第一屏同為 10）。App 離線閱讀預載 Inbox / Later 前 20 篇
  //（reader-offline.js），沒網路時清單也要列得出這 20 篇，「載入更多」在快取範圍內本機展開
  const FEED_CACHE_ITEMS = 20;

  // 2026-11-15 review D-06：分頁表正本搬到 reader-cache.js（reader.html 與
  // article.html 都載）——文章頁的 A 鍵封存要查來源分頁可不可封存，不能各寫一份。
  // 本檔只引用；jsdom spec 以 require 載入時沒有頁面全域，改 require 同一份。
  const RC_MOD = global.__JReadReaderCache ||
    (typeof module !== 'undefined' && module.exports && typeof require === 'function'
      ? require('./reader-cache.js') : null);
  const FEED_TABS = (RC_MOD && RC_MOD.FEED_TABS) || { readwise: [], instapaper: [] };
  const formatDay = (RC_MOD && RC_MOD.formatDay) || (() => '');
  const friendlyDay = (RC_MOD && RC_MOD.friendlyDay) || formatDay;
  const locationLabel = (RC_MOD && RC_MOD.locationLabel) || (() => '');

  // v3.1.0：「載入更多」每次多顯示幾篇（第一屏仍是 MAX_ITEMS；快取存 FEED_CACHE_ITEMS 篇）
  const MORE_STEP = 20;

  // v3.1.0：垃圾桶動作（右鍵選單 kind → popup-core 函式 / 錯誤文案的動詞 / 成功提示）
  // 完成提示文字的正本在 reader-cache ACTION_DONE（清單、搜尋結果、多選、文章資訊面板共用）
  const DONE = (RC_MOD && RC_MOD.ACTION_DONE) || {};
  const TRASH_ACTIONS = {
    trash: { fn: 'trashJReaderDocument', get action() { return _t('刪除'); }, get done() { return DONE.trash; } },
    restore: { fn: 'restoreJReaderDocument', get action() { return _t('還原'); }, get done() { return DONE.restore; } },
    purge: { fn: 'purgeJReaderDocument', get action() { return _t('永久刪除'); }, get done() { return DONE.purge; } }
  };
  // 確認文案的正本在 reader-dialog.js（文章資訊面板也用）
  const DIALOG_MOD = global.__JReadReaderDialog ||
    (typeof module !== 'undefined' && module.exports && typeof require === 'function' ? require('./reader-dialog.js') : null);
  function trashConfirmText(kind, doc, count, days) {
    return DIALOG_MOD && typeof DIALOG_MOD.trashConfirmText === 'function' ? DIALOG_MOD.trashConfirmText(kind, doc, count, days) : null;
  }

  // v3.1.0：Later / 封存區的「移回 Inbox」（FEED_TABS 的 inbox 欄位）
  const INBOX_TEXT = { swipe: 'Inbox', get menu() { return _t('移回 Inbox'); }, get done() { return DONE.inbox; } };

  // v2.4.0：「稍後讀」動作的文字，per-service。Instapaper 沒有 Later，右滑改加星
  //（Jimmy 2026-11-07 裁定）。swipe＝滑動時底下露出的標籤、menu＝右鍵選單項、done＝
  // 'keep' 分頁成功後的 toast
  const LATER_TEXT = {
    readwise:   { swipe: 'Later', get menu() { return _t('加入 Later'); }, get done() { return DONE.later; } },
    jreader:    { swipe: 'Later', get menu() { return _t('加入 Later'); }, get done() { return DONE.later; } },
    instapaper: { get swipe() { return _t('加星'); }, get menu() { return _t('加星'); }, get done() { return _t('已加星'); } }
  };

  // 卡片副標：作者 · 來源（空欄略過，無前後贅分隔）。v1.0.24 起不顯示字數
  //（Jimmy 2026-06-27：word_count 中英文語意不一、雜訊）。
  // v3.1.0：沒有網站名稱時用原文網址的網域（Readwise 匯入的文章約兩成沒有 site_name，
  // 卡片只剩作者、看不出是哪個網站）；作者與網站相同（大小寫不計）只列一次
  const hostOf = (RC_MOD && RC_MOD.hostOf) || (() => '');
  function formatMeta(doc) {
    const parts = [];
    const author = doc.author ? String(doc.author) : '';
    const site = doc.site_name ? String(doc.site_name) : hostOf(doc.source_url);
    if (author) parts.push(author);
    if (site && site.toLowerCase() !== author.toLowerCase()) parts.push(site);
    return parts.join('　·　');
  }
  // v3.31.0：卡片副標拆成「作者」「網站」兩段（Jimmy 2027-01-02 裁定）。位置不夠時先縮作者，
  // 網站名與日期留著（原本兩段併成一串文字、從尾端截，iPhone 上網站名變成「…」）
  function metaParts(doc) {
    const author = doc.author ? String(doc.author) : '';
    const site = doc.site_name ? String(doc.site_name) : hostOf(doc.source_url);
    return { author, site: site && site.toLowerCase() !== author.toLowerCase() ? site : '' };
  }
  function cardSep(document) {
    const s = document.createElement('span');
    s.className = 'jr-card-sep';
    s.textContent = '·';
    s.setAttribute('aria-hidden', 'true');
    return s;
  }

  // v3.1.0：卡片日期。有發布日期就用；沒有改用存入日期並標明「存入」（不把存入日期當成發布日期）
  // mode 'saved'：一律顯示存入日期（搜尋依「最新 / 最舊」排序時，排序依據是存入日期，卡片要對得上）
  function formatCardDate(doc, mode) {
    const saved = friendlyDay(doc && (doc.saved_at || doc.created_at));
    if (mode === 'saved' && saved) return _t('存入 {date}', { date: saved });
    const pub = friendlyDay(doc && doc.published_date);
    if (pub) return pub;
    return saved ? _t('存入 {date}', { date: saved }) : '';
  }

  // v1.6.0：把卡片的最小 metadata（title/author/site_name/published_date/source_url）
  // 編碼成 article.html 的 meta query param。Instapaper get_text 只回文章 HTML、無
  // metadata，靠此把 feed 已知的 metadata 帶進文章頁補 byline；Readwise 文章頁忽略
  // meta（憑 id 一次拿齊）。兩服務統一帶（路徑單一）。全空（只有 id）不帶、保持 URL
  // 精簡。用 encodeURIComponent(JSON) 而非 base64——對中文標題安全（btoa 只吃 Latin1）。
  function encodeMeta(doc) {
    const m = {};
    if (doc.title) m.title = String(doc.title);
    if (doc.author) m.author = String(doc.author);
    if (doc.site_name) m.site_name = String(doc.site_name);
    if (doc.published_date) m.published_date = String(doc.published_date);
    if (doc.source_url) m.source_url = String(doc.source_url);
    if (!Object.keys(m).length) return '';
    try { return encodeURIComponent(JSON.stringify(m)); } catch (_) { return ''; }
  }

  // 卡片可用動作。opts.archivable === false → 不可封存（F-11）；opts.later 為
  // 'remove' | 'keep' 才可稍後讀（FEED_TABS 的 later 欄位）
  // v3.1.0：inbox＝可移回 Inbox（FEED_TABS 的 inbox 欄位）。右滑的動作：有稍後讀就是稍後讀，
  // 沒有才是移回 Inbox（Later / 封存區）
  function cardCaps(opts) {
    const o = opts || {};
    const later = o.later === 'remove' || o.later === 'keep';
    const inbox = o.inbox === 'remove' || o.inbox === 'keep';
    return {
      archive: o.archivable !== false,
      later,
      inbox,
      right: later ? 'later' : (inbox ? 'inbox' : null),
      // v3.1.0：垃圾桶。一般分頁右鍵有「刪除」（移到垃圾桶）；垃圾桶裡是「還原 / 永久刪除」。都不掛滑動
      trash: !!o.deletable && !o.trash,
      restore: !!o.trash,
      purge: !!o.trash
    };
  }

  // v3.20.0（Jimmy 2026-12-06「在卡片加入閱讀進度顯示」）：卡片要畫的閱讀進度。
  //   none＝不畫（沒有值、0、不是數字；Instapaper 沒有這個欄位）
  //   partial＝底緣細線，長度＝進度（ratio 0–1；pct 給說明文字用，至少 1）
  //   done＝讀完（門檻正本 reader-cache READ_DONE_RATIO）：不畫線，副標最後面一個 ✓
  // 設定 feedShowProgress 關掉時元素照建、由 <html> 的 class 藏（applyFeedText），切換不必重畫清單
  function cardProgress(doc) {
    const raw = doc ? doc.reading_progress : null;
    if (raw == null || typeof raw === 'boolean' || raw === '') return { state: 'none' };
    const v = Number(raw);
    if (!Number.isFinite(v) || v <= 0) return { state: 'none' };
    const RC = global.__JReadReaderCache;
    const done = RC && typeof RC.isReadDone === 'function' ? RC.isReadDone(v) : v >= 0.98;
    if (done) return { state: 'done' };
    return { state: 'partial', ratio: v, pct: Math.max(1, Math.round(v * 100)) };
  }

  // 建一張 feed 卡片：連結（縮圖 + 標題 + meta，導到 article.html?id=&meta=）疊在
  // 滑動底層（.jr-swipe-bg，左右兩側動作標籤）上方。doc 需含 id；缺 id 的不建
  //（回 null）。v2.2.10：opts.tabId 帶進 &tab=，文章頁退出時導回同一分頁
  //（之前一律回 reader.html = 第一個分頁，Later / JRead 讀完會被丟回 Inbox）。
  // v2.4.0：不再建「封存」鈕；可用動作寫在 data-actions（"archive later" 子集）
  function createCard(doc, document, opts) {
    if (!doc || !doc.id) return null;
    const caps = cardCaps(opts);
    const text = (opts && opts.laterText) || LATER_TEXT.readwise;
    const card = document.createElement('article');
    card.className = 'jr-card';
    card.setAttribute('data-doc-id', doc.id);
    card.setAttribute('data-actions', [caps.archive && 'archive', caps.later && 'later', caps.inbox && 'inbox'].filter(Boolean).join(' '));

    if (caps.archive || caps.right) {
      const bg = document.createElement('div');
      bg.className = 'jr-swipe-bg';
      bg.setAttribute('aria-hidden', 'true');
      const left = document.createElement('span');
      left.className = 'jr-swipe-label jr-swipe-later';
      left.textContent = caps.right === 'later' ? text.swipe : (caps.right === 'inbox' ? INBOX_TEXT.swipe : '');
      const right = document.createElement('span');
      right.className = 'jr-swipe-label jr-swipe-archive';
      right.textContent = caps.archive ? _t('封存') : '';
      bg.appendChild(left);
      bg.appendChild(right);
      card.appendChild(bg);
    }

    const link = document.createElement('a');
    link.className = 'jr-card-link';
    const metaEnc = encodeMeta(doc);
    const tabId = opts && opts.tabId;
    link.href = 'article.html?id=' + encodeURIComponent(doc.id) + (metaEnc ? '&meta=' + metaEnc : '')
      + (tabId ? '&tab=' + encodeURIComponent(tabId) : '');

    if (doc.image_url && /^https?:\/\//i.test(doc.image_url)) {
      const img = document.createElement('img');
      img.className = 'jr-thumb';
      img.src = localThumbSrc(doc) || doc.image_url;
      img.alt = '';
      img.loading = 'lazy';
      img.draggable = false;
      // v3.4.1：縮圖網址有值但圖已失效（網域不在、404、http 圖被擋）→ 換成伺服器給的預設縮圖
      // （JReader 每篇帶 default_image_url，網址單一來源在伺服器）；沒有預設圖（Readwise）
      // 或預設圖也載不到就拿掉，卡片跟沒縮圖一樣，不留破圖
      const fallback = doc.default_image_url && /^https?:\/\//i.test(doc.default_image_url)
        && doc.default_image_url !== doc.image_url ? doc.default_image_url : '';
      img.addEventListener('error', function onThumbError() {
        if (fallback && img.getAttribute('src') !== fallback) {
          img.src = fallback;
          return;
        }
        img.removeEventListener('error', onThumbError);
        img.remove();
      });
      link.appendChild(img);
    }

    const body = document.createElement('div');
    body.className = 'jr-card-body';
    const h2 = document.createElement('h2');
    h2.className = 'jr-card-title';
    h2.textContent = doc.title || _t('（無標題）');
    // v3.1.0：副標＝作者 · 網站 · 日期。日期另放一個不截斷的 span，作者網站太長時截的是前段
    const meta = document.createElement('div');
    meta.className = 'jr-card-meta';
    // v3.1.0：清單混了不同資料夾時（搜尋結果、Progress 分頁）副標最前面標出資料夾
    const loc = opts && opts.showLocation ? locationLabel(doc.location) : '';
    if (loc) {
      const badge = document.createElement('span');
      badge.className = 'jr-loc-badge';
      badge.setAttribute('data-loc', doc.location === 'shortlist' ? 'later' : String(doc.location));
      badge.textContent = loc;
      meta.appendChild(badge);
    }
    // v3.22.0：別的帳號分享來的（JReader shared_from）→ 副標最前面標「<名字> 分享」，附言放 title
    const from = doc.shared_from && typeof doc.shared_from === 'object' && typeof doc.shared_from.name === 'string' ? doc.shared_from : null;
    if (from && from.name.trim()) {
      const sb = document.createElement('span');
      sb.className = 'jr-loc-badge jr-shared-badge';
      sb.textContent = _t('{name} 分享', { name: from.name.trim() });
      if (typeof from.note === 'string' && from.note.trim()) sb.title = from.note.trim();
      meta.appendChild(sb);
    }
    const src = document.createElement('span');
    src.className = 'jr-card-src';
    const mp = metaParts(doc);
    if (mp.author) {
      const a = document.createElement('span');
      a.className = 'jr-card-author';
      a.textContent = mp.author;
      src.appendChild(a);
    }
    if (mp.author && mp.site) src.appendChild(cardSep(document));
    if (mp.site) {
      const st = document.createElement('span');
      st.className = 'jr-card-site';
      st.textContent = mp.site;
      src.appendChild(st);
    }
    meta.appendChild(src);
    const day = formatCardDate(doc, opts && opts.dateMode);
    if (day) {
      if (mp.author || mp.site) meta.appendChild(cardSep(document));
      const dt = document.createElement('span');
      dt.className = 'jr-card-date';
      dt.textContent = day;
      meta.appendChild(dt);
    }
    // v3.20.0：閱讀進度。讀完＝✓。v3.20.1（Jimmy 2026-12-06「勾勾要在卡片固定的位置」）：有縮圖時疊在縮圖
    // 右下角（小圓標），沒縮圖（或縮圖載入失敗被拿掉）時靠副標列最右邊——位置全由 CSS 決定
    //（reader.html `.jr-card-link:has(> .jr-thumb) .jr-card-done`），元素一律建在副標列最後
    const prog = cardProgress(doc);
    if (prog.state === 'done') {
      const dn = document.createElement('span');
      dn.className = 'jr-card-done';
      const mark = document.createElement('span');
      mark.className = 'jr-card-done-mark';
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', _t('已讀完'));
      mark.title = _t('已讀完');
      mark.textContent = '✓';
      dn.appendChild(mark);
      meta.appendChild(dn);
    }
    body.appendChild(h2);
    body.appendChild(meta);
    // v3.1.0：摘要（最多兩行，CSS 截斷）
    if (doc.summary) {
      const sm = document.createElement('div');
      sm.className = 'jr-card-summary';
      sm.textContent = String(doc.summary);
      body.appendChild(sm);
    }
    link.appendChild(body);
    // v3.20.0：沒讀完＝卡片底緣細線。放在連結裡（滑動時跟著卡片面一起移動），絕對定位、不佔高度
    if (prog.state === 'partial') {
      const bar = document.createElement('span');
      bar.className = 'jr-card-progress';
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', _t('已讀 {n}%', { n: prog.pct }));
      bar.style.width = (Math.round(prog.ratio * 1000) / 10) + '%';
      link.appendChild(bar);
    }

    card.appendChild(link);
    return card;
  }

  // ---- 觸控滑動（v2.4.0）----
  // 只認 pointerType 'touch'（滑鼠拖曳不算，桌面走右鍵選單）。卡片 CSS
  // touch-action: pan-y：垂直捲動交給瀏覽器，水平位移才由這裡處理。先移動
  // SWIPE_DECIDE_PX 再判方向——垂直為主就放手（讓頁面捲動），水平為主才接管。
  const SWIPE_DECIDE_PX = 10;
  // 放手時位移超過門檻才執行（卡片寬 30%，夾在 72–140px：手機約 100px、桌面寬卡不用拖到半張）
  function swipeThreshold(width) {
    return Math.max(72, Math.min(140, (width || 0) * 0.3));
  }
  // 放手時要執行的動作：左滑（dx < 0）＝封存、右滑＝稍後讀（Later / 封存區是移回 Inbox，
  // caps.right）；該方向沒有動作或沒過門檻 → null
  function rightKind(caps) {
    return caps.right !== undefined ? caps.right : (caps.later ? 'later' : null);
  }
  function swipeDecision(dx, width, caps) {
    const t = swipeThreshold(width);
    if (dx <= -t && caps.archive) return 'archive';
    if (dx >= t && rightKind(caps)) return rightKind(caps);
    return null;
  }
  // 卡片實際位移：沒有動作的方向給阻尼（最多 24px），拉得動一點但明顯拉不開
  function swipeOffset(dx, caps) {
    if ((dx < 0 && !caps.archive) || (dx > 0 && !rightKind(caps))) {
      return Math.sign(dx) * Math.min(24, Math.abs(dx) * 0.2);
    }
    return dx;
  }

  function resetSwipe(card) {
    const link = card && card.querySelector('.jr-card-link');
    if (link) {
      link.style.transition = '';
      link.style.transform = '';
    }
    if (card) {
      card.removeAttribute('data-swipe');
      card.classList.remove('is-swiping', 'is-armed');
    }
  }

  // onCommit(kind) 在放手且過門檻時呼叫（卡片先滑出畫面再呼叫，見 SWIPE_OUT_MS）
  const SWIPE_OUT_MS = 180;
  function attachSwipe(card, caps, onCommit) {
    if (!caps.archive && !rightKind(caps)) return;
    const link = card.querySelector('.jr-card-link');
    if (!link) return;
    const win = card.ownerDocument && card.ownerDocument.defaultView;
    let st = null;
    let suppressClickUntil = 0;

    card.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch' || e.isPrimary === false) return;
      if (card.classList.contains('is-busy') || singleActionsPaused()) return;
      st = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, horizontal: false };
    });

    card.addEventListener('pointermove', (e) => {
      if (!st || e.pointerId !== st.id) return;
      const dx = e.clientX - st.x;
      const dy = e.clientY - st.y;
      if (!st.horizontal) {
        if (Math.abs(dx) < SWIPE_DECIDE_PX && Math.abs(dy) < SWIPE_DECIDE_PX) return;
        if (Math.abs(dx) <= Math.abs(dy)) { st = null; return; } // 垂直捲動，放手
        st.horizontal = true;
        try { card.setPointerCapture(e.pointerId); } catch (_) {}
        card.classList.add('is-swiping');
        link.style.transition = 'none';
      }
      if (e.cancelable) e.preventDefault();
      st.dx = dx;
      const off = swipeOffset(dx, caps);
      link.style.transform = 'translateX(' + off + 'px)';
      card.setAttribute('data-swipe', off < 0 ? 'archive' : (off > 0 ? 'later' : ''));
      card.classList.toggle('is-armed', !!swipeDecision(dx, card.clientWidth, caps));
    });

    const finish = (e) => {
      if (!st || e.pointerId !== st.id) return;
      const s = st;
      st = null;
      if (!s.horizontal) return;
      suppressClickUntil = Date.now() + 400; // 放手後瀏覽器可能補一發 click，別誤開文章
      const kind = e.type === 'pointercancel' ? null : swipeDecision(s.dx, card.clientWidth, caps);
      card.classList.remove('is-swiping');
      link.style.transition = 'transform ' + SWIPE_OUT_MS + 'ms ease';
      if (!kind) {
        link.style.transform = '';
        card.removeAttribute('data-swipe');
        card.classList.remove('is-armed');
        return;
      }
      link.style.transform = 'translateX(' + (s.dx < 0 ? '-' : '') + '100%)';
      const run = () => onCommit(kind);
      if (win && typeof win.setTimeout === 'function') win.setTimeout(run, SWIPE_OUT_MS);
      else run();
    };
    card.addEventListener('pointerup', finish);
    card.addEventListener('pointercancel', finish);

    card.addEventListener('click', (e) => {
      if (Date.now() < suppressClickUntil) { e.preventDefault(); e.stopPropagation(); }
    }, true);
  }

  // ---- 右鍵選單（v2.4.0，桌面滑鼠）----
  // 同一時間只有一個選單；點外面 / Esc / 捲動 / 視窗縮放或失焦即關
  let openMenu = null;
  const LONG_PRESS_MS = 500;            // 觸控長按開卡片選單（與 iOS 系統長按約略同速）
  const LONG_PRESS_SLOP_PX = 10;
  // v3.14.0：Progress 分頁「隱藏封存的文章」的選擇（localStorage，每台裝置各自記；'1'＝隱藏）
  const HIDE_ARCHIVE_KEY = 'jread:progressHideArchive';        // 位移超過就當捲動 / 滑動，不算長按
  const LONG_PRESS_CLICK_GUARD_MS = 800; // 長按開選單後吞掉放手補發的 click / contextmenu
  function closeCardMenu() {
    if (!openMenu) return;
    const m = openMenu;
    openMenu = null;
    m.cleanup();
    if (m.el.parentNode) m.el.parentNode.removeChild(m.el);
    if (m.card) m.card.classList.remove('is-menu');
  }

  // items：[{ kind, label }]；onPick(kind)。回傳選單元素（測試用）
  function openCardMenu(card, x, y, items, onPick) {
    closeCardMenu();
    const document = card.ownerDocument;
    const win = document.defaultView;
    const el = document.createElement('div');
    el.className = 'jr-menu';
    el.setAttribute('role', 'menu');
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'jr-menu-item';
      b.setAttribute('role', 'menuitem');
      b.setAttribute('data-kind', it.kind);
      if (it.danger) b.classList.add('is-danger');
      b.textContent = it.label;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        closeCardMenu();
        onPick(it.kind);
      });
      el.appendChild(b);
    }
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    document.body.appendChild(el);
    // 貼齊視窗邊：右 / 下放不下就往左 / 上翻
    const vw = win ? win.innerWidth : 0;
    const vh = win ? win.innerHeight : 0;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    if (vw && w && x + w > vw - 8) el.style.left = Math.max(8, x - w) + 'px';
    if (vh && h && y + h > vh - 8) el.style.top = Math.max(8, y - h) + 'px';
    card.classList.add('is-menu');

    const onDown = (e) => { if (!el.contains(e.target)) closeCardMenu(); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeCardMenu(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const btns = Array.from(el.querySelectorAll('.jr-menu-item'));
        const i = btns.indexOf(document.activeElement);
        const n = e.key === 'ArrowDown' ? (i + 1) % btns.length : (i - 1 + btns.length) % btns.length;
        if (btns[n]) btns[n].focus();
      }
    };
    const onClose = () => closeCardMenu();
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    if (win) {
      win.addEventListener('scroll', onClose, true);
      win.addEventListener('resize', onClose);
      win.addEventListener('blur', onClose);
    }
    openMenu = {
      el, card,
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
    const first = el.querySelector('.jr-menu-item');
    if (first && typeof first.focus === 'function') first.focus();
    return el;
  }

  // v3.7.16：macOS Safari（WebKit）右鍵會在送出 contextmenu 之前先選取游標下的字——卡片整張是
  // <a>，於是整張卡片的標題／作者／摘要一起反白、壓在選單底下（Jimmy 2026-11-29 回報；Chromium 不會）。
  // preventDefault 擋不到這個選取（發生在事件之前），只能事後清掉。只清落在這張卡片內的選取，
  // 不動使用者在別處選好的字
  function clearSelectionInCard(card) {
    const win = card.ownerDocument && card.ownerDocument.defaultView;
    const sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
    if (!sel || !sel.rangeCount || sel.isCollapsed) return false;
    const r = sel.getRangeAt(0);
    if (!card.contains(r.startContainer) && !card.contains(r.endContainer)) return false;
    sel.removeAllRanges();
    return true;
  }

  // v3.1.0：每張卡片能做的動作（與右鍵選單同一份）——清單鍵盤操作（attachKeyboardNav）用。
  // 一般分頁、搜尋結果、同作者 / 同網域都經 attachContextMenu 登記，鍵盤與右鍵不會各算一套
  const CARD_ACTIONS = new WeakMap(); // card → { kinds: Set, pick(kind) }
  // 「焦點在可打字的元素裡」：單一資料源 NS.isTextInputTarget（content/namespace.js，看穿開放式 shadow root）。
  // reader 頁都有載 namespace.js；拿不到 NS（理論上不會）就當不在輸入
  function isTyping(t) {
    const N = global.__JRead;
    return !!(N && typeof N.isTextInputTarget === 'function' && N.isTextInputTarget(t));
  }

  // v3.1.0：清單多選（reader-select.js，JReader 才有）。有它時卡片右鍵多一項「選取」
  let selectHook = null;
  // 多選中單篇動作暫停（review 2026-12-03 D-17）：鍵盤、觸控滑動、長按／右鍵選單共用這一個判斷。
  // 原本只有鍵盤擋——手機上勾卡片時手指橫移過門檻就把那張單獨封存，批次名單少一篇
  function singleActionsPaused() { return !!(selectHook && selectHook.isActive()); }
  // v3.7.14：卡片右鍵「文章資訊」（Jimmy 2026-11-28；reader-info.js 的面板以清單模式開，JReader 才有）
  let infoHook = null;
  // v3.8.5：卡片右鍵「設為已閱讀」（Jimmy 2026-11-29「右鍵選單也加上設為已閱讀」）。能寫閱讀進度的服務
  // （Readwise、JReader：PC.supportsProgressWrite）才有，init 設定；{ can(doc, kind), run(doc, card, kind) }
  // v3.17.0：同一支也管「設為未讀」（kind 'markunread'）——讀完的卡片列設為未讀、沒讀完的列設為已閱讀
  let markReadHook = null;

  // 沒有任何動作時右鍵保留瀏覽器原生選單；有「刪除」等選單項時才接管
  // v3.1.0：有原始網址就多一項「開啟原始網址」（排第一個、不經 onPick，本頁直接開新分頁），所有服務都有
  function attachContextMenu(card, caps, laterText, onPick, doc) {
    const items = [];
    const RCM = global.__JReadReaderCache;
    const win = card.ownerDocument && card.ownerDocument.defaultView;
    const hasSource = !!(doc && RCM && typeof RCM.sourceUrlOf === 'function' && RCM.sourceUrlOf(doc));
    if (hasSource) items.push({ kind: 'source', label: _t('開啟原始網址') });
    if (infoHook && doc && doc.id != null) items.push({ kind: 'info', label: _t('文章資訊') });
    if (caps.later) items.push({ kind: 'later', label: laterText.menu });
    if (caps.inbox) items.push({ kind: 'inbox', label: INBOX_TEXT.menu });
    if (caps.archive) items.push({ kind: 'archive', label: _t('封存') });
    if (caps.restore) items.push({ kind: 'restore', label: _t('還原') });
    // 兩項都先放進去，開選單時依目前進度只留一項（設為已閱讀 / 設為未讀做完會互換）
    if (markReadHook && !caps.restore && markReadHook.can(doc, 'any')) {
      items.push({ kind: 'markread', label: _t('設為已閱讀') });
      items.push({ kind: 'markunread', label: _t('設為未讀') });
    }
    if (selectHook) items.push({ kind: 'select', label: _t('選取') });
    if (caps.trash) items.push({ kind: 'trash', label: _t('刪除'), danger: true });
    if (caps.purge) items.push({ kind: 'purge', label: _t('永久刪除'), danger: true });
    if (!items.length) return; // 沒動作的分頁保留瀏覽器原生選單（開新分頁 / 複製連結）
    const pick = (kind) => {
      if (kind === 'source') { RCM.openSourceUrl(win, doc); return undefined; }
      if (kind === 'info') { if (infoHook) infoHook.open(doc); return undefined; }
      if (kind === 'select') { if (selectHook) selectHook.start(card); return undefined; }
      if (kind === 'markread' || kind === 'markunread') { if (markReadHook) return markReadHook.run(doc, card, kind); return undefined; }
      return onPick(kind);
    };
    // 「設為已閱讀」做完（doc.reading_progress 變 1）就換成「設為未讀」，反之亦然：每次開選單時重算
    const menuItems = () => items.filter((it) => (it.kind !== 'markread' && it.kind !== 'markunread') || (markReadHook && markReadHook.can(doc, it.kind)));
    CARD_ACTIONS.set(card, { kinds: new Set(items.map((it) => it.kind)), pick });
    // 觸控長按（v3.2.7，Jimmy 2026-11-25「iOS 文章列表長按卡片要跳選單，不是選文字」）：
    // iOS WebKit 長按不送 contextmenu，只會進文字選取 / 系統連結選單，右鍵選單永遠叫不出來。
    // 觸控自己判長按（LONG_PRESS_MS、位移 ≤ LONG_PRESS_SLOP_PX）開同一份選單；
    // CSS（reader.html .jr-card.has-menu）在 coarse 指標關掉卡片文字選取與系統長按選單。
    // Android 長按會另送 contextmenu → 長按剛開過就只吞掉、不再開第二次
    card.classList.add('has-menu');
    let lp = null;
    let lpOpenedAt = 0;
    const lpClear = () => { if (lp && lp.timer && win) win.clearTimeout(lp.timer); lp = null; };
    card.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch' || e.isPrimary === false || !win) return;
      if (card.classList.contains('is-busy') || singleActionsPaused()) return;
      lpClear();
      const x = e.clientX, y = e.clientY;
      lp = { id: e.pointerId, x, y, timer: win.setTimeout(() => {
        lp = null;
        if (card.classList.contains('is-busy') || card.classList.contains('is-swiping')) return;
        lpOpenedAt = Date.now();
        openCardMenu(card, x, y, menuItems(), pick);
      }, LONG_PRESS_MS) };
    });
    card.addEventListener('pointermove', (e) => {
      if (!lp || e.pointerId !== lp.id) return;
      if (Math.abs(e.clientX - lp.x) > LONG_PRESS_SLOP_PX || Math.abs(e.clientY - lp.y) > LONG_PRESS_SLOP_PX) lpClear();
    });
    card.addEventListener('pointerup', lpClear);
    card.addEventListener('pointercancel', lpClear);
    // 長按開了選單後放手，瀏覽器可能補一發 click → 別誤開文章
    card.addEventListener('click', (e) => {
      if (Date.now() - lpOpenedAt < LONG_PRESS_CLICK_GUARD_MS) { e.preventDefault(); e.stopPropagation(); }
    }, true);
    card.addEventListener('contextmenu', (e) => {
      if (card.classList.contains('is-busy')) return;
      e.preventDefault();
      if (singleActionsPaused()) return;
      clearSelectionInCard(card);
      if (Date.now() - lpOpenedAt < LONG_PRESS_CLICK_GUARD_MS) return;
      openCardMenu(card, e.clientX, e.clientY, menuItems(), pick);
    });
  }

  // 渲染整個清單。docs 取前 MAX_ITEMS 篇。onAction(card, id, kind) 由 init 注入
  //（kind＝'archive' | 'later'，滑動與右鍵選單共用）；opts.archivable / opts.later /
  // opts.laterText 決定每張卡可用動作（F-11、v2.4.0）。
  function renderFeed(listEl, docs, onAction, opts) {
    closeCardMenu();
    listEl.textContent = '';
    const slice = (docs || []).slice(0, (opts && opts.limit) || MAX_ITEMS);
    const caps = cardCaps(opts);
    const laterText = (opts && opts.laterText) || LATER_TEXT.readwise;
    let n = 0;
    for (const doc of slice) {
      const card = createCard(doc, listEl.ownerDocument, opts);
      if (!card) continue;
      if (typeof onAction === 'function') {
        const run = (kind) => onAction(card, doc.id, kind, doc);
        attachSwipe(card, caps, run);
        attachContextMenu(card, caps, laterText, run, doc);
      }
      listEl.appendChild(card);
      n++;
    }
    return n;
  }

  // 樂觀執行卡片動作。deps.remove !== false（封存 / 移出本分頁）：先把卡片從 DOM
  // 移除（記住位置），失敗插回原位 + toast；deps.remove === false（動作後仍留在本
  // 分頁）：卡片彈回、成功跳 deps.successToast。回傳最終結果（{ ok } 物件），便於測試。
  //
  // 2026-11-15 review D-03：deps.isCurrent()（選填）——結果回來時「發動當下那個分頁
  // 的清單還在畫面上嗎」。#jr-list 是所有分頁共用的同一個元素，切走後 parent 仍是它，
  // 所以不能靠 parent 判斷。回 false 時只做資料面（回傳結果、失敗 toast），不把卡片
  // 插回、不呼叫 onEmpty——否則 Inbox 的卡片會被 append 到 Later 清單、或舊分頁的
  // 「清單已空」文案蓋掉新分頁的「載入中…」。沒給 isCurrent ＝ 一律視為還在。
  async function actionCard(card, id, deps) {
    const remove = deps.remove !== false;
    const parent = card.parentNode;
    const nextSibling = card.nextSibling;
    card.classList.add('is-busy');
    if (remove) { if (parent) parent.removeChild(card); } else resetSwipe(card);

    let result;
    try {
      result = await deps.actionFn({ id });
    } catch (e) {
      result = { ok: false, error: 'INTERNAL', message: String(e && e.message || e) };
    }
    card.classList.remove('is-busy');
    const current = typeof deps.isCurrent !== 'function' || deps.isCurrent() !== false;

    if (result && result.ok) {
      if (!current || result.queued) { // 離線排隊的由呼叫端提示（完成文字要註明連線後才同步）
        if (current && remove && typeof deps.onEmpty === 'function' && parent && parent.children.length === 0) deps.onEmpty();
        return result;
      }
      if (remove) {
        if (typeof deps.onEmpty === 'function' && parent && parent.children.length === 0) deps.onEmpty();
        // v3.1.0：垃圾桶動作卡片離開後也要提示（稍後讀 / 封存照舊不跳，行為不變）
        if (deps.toastOnRemove && deps.successToast && typeof deps.toastFn === 'function') deps.toastFn(deps.successToast, 'success');
      } else if (deps.successToast && typeof deps.toastFn === 'function') {
        deps.toastFn(deps.successToast, 'success');
      }
      return result;
    }
    // 失敗：插回原位（滑出的位移歸零）+ toast。
    // v1.6.24：nextSibling 可能已不在 parent 內（相鄰卡片也在 in-flight 封存中被
    // 移除）——直接 insertBefore 會丟 NotFoundError、本卡既沒還原也沒 toast。
    // 參照失效時退回 append（位置可能略移，卡片不消失比較重要）。
    resetSwipe(card);
    if (remove && parent && current) {
      const ref = (nextSibling && nextSibling.parentNode === parent) ? nextSibling : null;
      parent.insertBefore(card, ref);
    }
    if (typeof deps.toastFn === 'function') deps.toastFn(archiveErrorMessage(result, deps.action), 'error');
    return result;
  }

  // 樂觀封存（actionCard 的封存特例；deps.archiveFn）
  function archiveCard(card, id, deps) {
    return actionCard(card, id, Object.assign({}, deps, { actionFn: deps.archiveFn, action: _t('封存'), remove: true }));
  }

  // 2026-10-07 review F-10：錯誤碼 → 文案的單一資料源在 popup-core
  // `serviceErrorMessage(result, { action })`（本頁封存 / reader-article 載入共用，
  // 舊版兩頁各抄一張表、載入端還靠 `.replace('封存','載入')` 借用）。popup-core
  // 缺席（理論上不會：reader.html 先載）時退回最低限度的 generic 字串，不另帶碼表。
  function archiveErrorMessage(result, action) {
    const PC = global.__JReadPopup;
    const act = action || _t('封存');
    if (PC && typeof PC.serviceErrorMessage === 'function') return PC.serviceErrorMessage(result, { action: act });
    return _t('{action}失敗', { action: act });
  }

  // v2.2.10：reader.html?tab=<id> 指定初始分頁（文章頁退出帶回來的來源分頁）。
  // 不認得的 id（例如切換過儲存服務、舊網址）退回第一個分頁。
  // v3.1.0：清單鍵盤操作（Jimmy 2026-11-24）。J / K 下一張 / 上一張（選到的卡片有外框、捲進畫面）、
  // Enter 打開、A 封存、L 加入 Later（Instapaper：加星）、V 開啟原始網址。能不能做照卡片的右鍵選單
  //（CARD_ACTIONS）：封存區沒有 A、沒有原始網址沒有 V。動作讓卡片離開清單時選取移到下一張。
  // 輸入框裡、選字中、帶修飾鍵、事件已被別人處理（右鍵選單、確認框、快速鍵說明開著）都不收
  // v3.4.4：D＝刪除（移到垃圾桶，JReader 才有這個動作；走右鍵選單同一份 'trash'，先跳確認框、再按 D 確認）
  // v3.10.0：封存 E → A（Jimmy 2026-12-01「E 是編輯，A 是存檔」；文章頁 E 改成編輯文章，清單頁跟著換，同一個動作兩頁同一個鍵）
  // v3.26.1：上下鍵＝J / K（Jimmy 2026-12-07「使用上下鍵在資料夾的卡片間移動，enter 開啟閱讀」）。
  // 焦點在下拉選單（<select>）上時上下鍵留給選單本身
  const KB_KEYS = { j: 'next', k: 'prev', arrowdown: 'next', arrowup: 'prev', enter: 'open', a: 'archive', l: 'later', v: 'source', d: 'trash' };
  function attachKeyboardNav(listEl, doc) {
    if (!listEl || !doc) return null;
    let selId = null;
    const cards = () => Array.from(listEl.querySelectorAll('.jr-card[data-doc-id]:not(.jr-pending)'));
    const find = (id) => (id == null ? null : cards().find((c) => c.getAttribute('data-doc-id') === id) || null);
    function select(card) {
      for (const c of listEl.querySelectorAll('.jr-card.is-kb')) c.classList.remove('is-kb');
      selId = card ? card.getAttribute('data-doc-id') : null;
      if (!card) return;
      card.classList.add('is-kb');
      try { card.scrollIntoView({ block: 'nearest' }); } catch (_) { /* jsdom */ }
    }
    // 清單重畫（背景更新、換分頁、搜尋）後卡片是新的：選到的那篇還在就補回外框
    const MO = doc.defaultView && doc.defaultView.MutationObserver;
    if (MO) {
      new MO(() => {
        const c = find(selId);
        if (c && !c.classList.contains('is-kb')) c.classList.add('is-kb');
      }).observe(listEl, { childList: true });
    }
    function onKey(e) {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (openMenu) return; // 右鍵選單開著：鍵盤歸選單（上下鍵、Esc）
      if (infoHook && infoHook.isOpen()) return; // 文章資訊面板開著：清單快速鍵（封存、刪除…）不動作
      const t = e.target;
      const tag = t && t.tagName;
      if (isTyping(t)) return;
      const cmd = KB_KEYS[String(e.key || '').toLowerCase()];
      if (!cmd) return;
      // 焦點在按鈕上（點過分頁鈕、排序鈕後焦點留在那裡）：字母鍵照收，Enter 留給按鈕本身
      // （原本整個略過，點完分頁 J / K 就失效——2026-11-24 審核 A-9）
      if (tag === 'BUTTON' && cmd === 'open') return;
      if (tag === 'SELECT' && String(e.key || '').indexOf('Arrow') === 0) return;
      // 多選中只收移動（J / K）；勾選用 X（reader-select），單篇動作暫停
      if (singleActionsPaused() && cmd !== 'next' && cmd !== 'prev') return;
      const list = cards();
      if (!list.length) return;
      const cur = find(selId);
      if (cmd === 'next' || cmd === 'prev') {
        e.preventDefault();
        const i = cur ? list.indexOf(cur) : -1;
        select(cmd === 'next' ? list[Math.min(list.length - 1, i + 1)] : list[Math.max(0, i - 1)]);
        return;
      }
      if (!cur) return; // 還沒選卡片：Enter / E / L / V 不動作
      if (cmd === 'open') {
        e.preventDefault();
        const a = cur.querySelector('a.jr-card-link');
        if (a) a.click();
        return;
      }
      const act = CARD_ACTIONS.get(cur);
      if (!act || !act.kinds.has(cmd)) return;
      e.preventDefault();
      // 動作後卡片可能離開清單：先記下一張（沒有下一張就上一張）
      const i = list.indexOf(cur);
      const after = list[i + 1] || list[i - 1] || null;
      const afterId = after ? after.getAttribute('data-doc-id') : null;
      const curId = selId;
      Promise.resolve(act.pick(cmd)).catch(() => {}).then(() => {
        if (selId !== curId) return;
        select(find(curId) || find(afterId));
      });
    }
    doc.addEventListener('keydown', onKey);
    return { select, selectedId: () => selId, onKey };
  }

  function pickInitialTab(tabs, search) {
    let id = null;
    try { id = new URLSearchParams(search || '').get('tab'); } catch (_) {}
    return (id && tabs.find((t) => t.id === id)) || tabs[0];
  }

  // spec 用：注入本機縮圖（正式流程由 init 的 loadLocalThumbs 設）
  function setLocalThumbsForTest(m, keepUrls) { if (keepUrls) setLocalThumbs(m); else { localThumbs = m || new Map(); thumbObjectUrls.clear(); } }
  // ---- 列表卡片文字（v3.7.0，Jimmy 2026-11-26：整體縮放、標題與摘要行數、字型跟文章）----
  // 設定 → <html> 的 CSS 變數（reader.html 的 .jr-card-* 讀）：--jr-feed-scale、--jr-title-lines、--jr-summary-lines、
  // --jr-summary-display、--jr-feed-font。字型＝文章同一個組合（settings-defaults composeFontStack），內嵌字型的 @font-face
  // 由 styler.fontFaceCssFor 給（同一份字型清單），注入 <style id="jr-feed-fonts">。純函式 feedTextVars 供 spec 直接測
  // v3.20.0：feedShowProgress（卡片閱讀進度，預設開）不是 CSS 變數，是 <html> 的 class jr-hide-progress
  const FEED_TEXT_KEYS = ['feedFontScale', 'feedTitleLines', 'feedSummaryLines', 'feedShowProgress', 'fontFamily', 'latinSerif', 'latinSans'];
  const FEED_SCALE_MIN = 80;
  const FEED_SCALE_MAX = 150;
  function feedTextVars(s, deps) {
    const d = deps || {};
    const DEFS = d.defaults || global.__JReadSettingsDefaults || {};
    const o = s || {};
    let scale = Number(o.feedFontScale);
    if (!Number.isFinite(scale)) scale = Number(DEFS.feedFontScale) || 100;
    scale = Math.max(FEED_SCALE_MIN, Math.min(FEED_SCALE_MAX, Math.round(scale / 10) * 10));
    const t = Number(o.feedTitleLines);
    const title = t === 1 || t === 2 || t === 3 ? t : (Number(DEFS.feedTitleLines) || 2);
    const sumRaw = o.feedSummaryLines;
    const sum = sumRaw === 'all' || [0, 1, 2, 3].indexOf(Number(sumRaw)) !== -1 ? (sumRaw === 'all' ? 'all' : Number(sumRaw))
      : (DEFS.feedSummaryLines != null ? DEFS.feedSummaryLines : 2);
    const compose = d.composeFontStack || global.__JReadComposeFontStack;
    const stack = typeof compose === 'function' ? compose(o) : o.fontFamily;
    const vars = {
      '--jr-feed-scale': String(scale / 100),
      '--jr-title-lines': String(title),
      '--jr-summary-lines': sum === 'all' ? 'none' : String(sum || 1),
      '--jr-summary-display': sum === 0 ? 'none' : '-webkit-box'
    };
    // 只有明確存成 false 才關（沒設過＝預設開）
    const progress = o.feedShowProgress === undefined || o.feedShowProgress === null ? DEFS.feedShowProgress !== false : o.feedShowProgress !== false;
    return { vars, scale, title, summary: sum, progress, stack: typeof stack === 'string' && stack.trim() ? stack : '' };
  }
  function applyFeedText(doc, s, deps) {
    const d = deps || {};
    const r = feedTextVars(s, d);
    const root = doc.documentElement;
    for (const k of Object.keys(r.vars)) root.style.setProperty(k, r.vars[k]);
    root.classList.toggle('jr-hide-progress', !r.progress);
    const NS = d.NS || global.__JRead;
    const styler = NS && NS.styler;
    // 字型堆疊經 styler 同一道文法檢查（sanitizeFontFamily，擋結構注入）；不合法或 styler 不在就不套、維持頁面預設字型
    const safe = styler && typeof styler.sanitizeFontFamily === 'function' ? styler.sanitizeFontFamily(r.stack) : null;
    const faces = safe && typeof styler.fontFaceCssFor === 'function' ? styler.fontFaceCssFor(safe) : '';
    if (safe) root.style.setProperty('--jr-feed-font', safe); else root.style.removeProperty('--jr-feed-font');
    let st = doc.getElementById('jr-feed-fonts');
    if (faces) {
      if (!st) { st = doc.createElement('style'); st.id = 'jr-feed-fonts'; (doc.head || root).appendChild(st); }
      if (st.textContent !== faces) st.textContent = faces;
    } else if (st) st.remove();
    return r;
  }

  const api = {
    feedTextVars, applyFeedText, FEED_TEXT_KEYS,
    setLocalThumbsForTest,
    formatMeta, formatCardDate, encodeMeta, createCard, cardProgress, cardCaps, attachKeyboardNav, KB_KEYS, trashConfirmText, TRASH_ACTIONS, pickInitialTab, renderFeed, actionCard, archiveCard, archiveErrorMessage,
    swipeThreshold, swipeDecision, swipeOffset, openCardMenu, closeCardMenu, clearSelectionInCard,
    LONG_PRESS_MS, LONG_PRESS_SLOP_PX, HIDE_ARCHIVE_KEY,
    MAX_ITEMS, MORE_STEP, FEED_TABS, LATER_TEXT, INBOX_TEXT, SWIPE_OUT_MS
  };

  // ---- 頁面 bootstrap（只在擴充頁環境跑）----
  function init() {
    const browser = global.browser;
    const NS = global.__JRead;
    const PC = global.__JReadPopup;
    const doc = global.document;
    // v3.28.0：除錯記錄。網頁版的網址不是擴充頁，自動偵測會落到 content，這裡一律設成 reader
    const LOG = global.__JReadLogger;
    if (LOG && typeof LOG.configure === 'function') LOG.configure({ context: 'reader' });
    const dlog = (msg, data, level) => {
      try { if (LOG && typeof LOG.log === 'function') LOG.log(level || 'info', 'system', 'Article Feed：' + msg, data); } catch (_) { /* 記錄不可影響主流程 */ }
    };
    // v3.4.5：App 標記（reader.html 的 html.jr-app 規則：頂端內距縮小——App 的 WebView 上緣已避開
    // 狀態列 / 動態島，再加 32px 內距分頁列離動態島太遠，Jimmy 2026-11-25 回報）
    if (doc && NS && typeof NS.isAppRuntime === 'function' && NS.isAppRuntime()) doc.documentElement.classList.add('jr-app');
    // 缺關鍵相依（理論上不會發生；iOS 載入順序 / 模組沒掛時 surface 出來，不靜默卡白）
    if (!browser || !browser.storage || !PC || !doc) {
      const m = doc && doc.getElementById('jr-msg');
      if (m) {
        m.hidden = false;
        m.textContent = _t('Reader 初始化失敗（缺少：{list}）', {
          list: [!browser && 'browser', !(browser && browser.storage) && 'storage', !PC && 'popup-core'].filter(Boolean).join(' / ')
        });
      }
      return;
    }

    // v2.5.4：被第三方頁面用 iframe 嵌入時不載入（判定住 reader-cache.js）
    const RCG = global.__JReadReaderCache;
    if (RCG && RCG.isEmbeddedFrame(global)) {
      const m = doc.getElementById('jr-msg');
      if (m) { m.hidden = false; m.textContent = RCG.EMBEDDED_TEXT; }
      return;
    }

    const listEl = doc.getElementById('jr-list');
    const msgEl = doc.getElementById('jr-msg');

    function showMsg(text, isError) {
      if (listEl) listEl.textContent = '';
      if (!msgEl) return;
      msgEl.textContent = '';
      msgEl.hidden = false;
      msgEl.classList.toggle('jr-error', !!isError);
      // 允許含「進階設定」連結
      if (typeof text === 'string') msgEl.textContent = text;
      else if (text && text.nodeType) msgEl.appendChild(text);
    }
    // 成功渲染卡片時收起「載入中…」訊息
    function hideMsg() { if (msgEl) { msgEl.hidden = true; msgEl.textContent = ''; } }

    function toast(message, kind) {
      if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(message, { kind });
    }

    // v1.6.0：讀設定（含儲存服務二擇一 + 兩服務憑證），resolveServiceCredentials
    // 決定走 readwise 或 instapaper。套主題底色（對齊閱讀模式 theme）。
    const DEF = global.__JReadSettingsDefaults || {};
    // v1.9.14：theme 讀有效值（這台裝置套用中的設定檔會蓋過 sync flat）
    const PROFILES = global.__JReadProfiles;
    const readSettings = (d) => (PROFILES ? PROFILES.readEffective(d) : browser.storage.sync.get(d));
    // v3.1.0：文章頁做完動作跳回來（A 鍵封存）留下的提示，顯示一次
    const RCN = global.__JReadReaderCache;
    if (RCN && typeof RCN.takeFeedNotice === 'function') {
      let session = null;
      try { session = global.sessionStorage; } catch (_) { session = null; }
      const notice = RCN.takeFeedNotice(session);
      if (notice) toast(notice.message, notice.kind);
    }

    // v3.7.0：列表卡片文字設定（讀有效值：設定檔可能蓋過 sync）；功能選單改了即時套用
    const feedTextQuery = {};
    for (const k of FEED_TEXT_KEYS) feedTextQuery[k] = DEF[k];
    Promise.resolve(readSettings(feedTextQuery)).then((ft) => { try { applyFeedText(doc, ft); } catch (_) { /* */ } }, () => {});
    // v3.17.10：主題也即時套（原本只在載入時套一次）；這台裝置切了設定檔（套用狀態存本機）一樣重套——
    // 齒輪選單多了設定檔選項（Jimmy 2026-12-05），選了要當場看到
    const applyFeedTheme = (s) => { if (s && s.theme) doc.documentElement.setAttribute('data-theme', s.theme); };
    const feedLookChanged = (changes, area) => {
      if (!changes) return false;
      if (area === 'sync') return FEED_TEXT_KEYS.concat(['theme', 'profiles', 'activeProfile']).some((k) => k in changes);
      return area === 'local' && !!PROFILES && PROFILES.STATE_KEY in changes;
    };
    try {
      browser.storage.onChanged.addListener((changes, area) => {
        if (!feedLookChanged(changes, area)) return;
        Promise.resolve(readSettings(Object.assign({ theme: DEF.theme || 'gray' }, feedTextQuery))).then((ft) => {
          try { applyFeedText(doc, ft); applyFeedTheme(ft); } catch (_) { /* */ }
        }, () => {});
      });
    } catch (_) { /* */ }

    readSettings(PC.serviceSettingsQuery({
      theme: DEF.theme || 'gray' // review D-05：同 reader-article.js，預設主題讀單一資料源
    })).then((s) => {
      if (s && s.theme) doc.documentElement.setAttribute('data-theme', s.theme);
      const { service, creds, ok } = PC.resolveServiceCredentials(s);
      dlog('進場', { service, linked: !!ok }, ok ? 'info' : 'warn');
      if (!ok) {
        const span = doc.createElement('span');
        // v2.2.5：iOS App 內建 JReader 的憑證來自 App Group 鏡像，鏡像要等 Safari 擴充的
        // background 跑過一次（lib/app-sync.js pull 時把本機設定推上去）才有資料——新裝置
        // 第一次開 App 必然走到這裡，App 也叫不醒擴充（Jimmy 2026-10-28 回報）。提示改成
        // 實際可行的動作，並每 3 秒重讀鏡像：憑證一到 shim onForeground 就整頁重載
        // （Split View / 台前調度切 Safari 不一定觸發 App 的回前景通知，不能只靠它）
        if (NS && typeof NS.isAppRuntime === 'function' && NS.isAppRuntime()) {
          span.textContent = _t('還沒收到 Safari 擴充的設定：請到 Safari 開任一網頁讓 JRead 同步，回到這裡就會自動載入（若 Safari 擴充也還沒填憑證，請先到擴充功能的進階設定填入）');
          showMsg(span, true);
          const app = global.__jreadApp;
          if (app && typeof app.onForeground === 'function') setInterval(() => { app.onForeground(); }, 3000);
          return;
        }
        span.textContent = service === 'instapaper'
          ? _t('尚未連結 Instapaper 帳號，請到擴充功能的進階設定連結後再開啟 Reader')
          : service === 'jreader'
            ? _t('尚未設定 JReader 網址與 token，請到擴充功能的進階設定填入後再開啟 Reader')
            : _t('尚未設定 Readwise token，請到擴充功能的進階設定填入後再開啟 Reader');
        showMsg(span, true);
        return;
      }

      const tabs = FEED_TABS[service] || FEED_TABS.readwise;
      // v3.27.0：離線佇列（reader-outbox.js）。包住 PC 的讀寫函式，並補送上次離線時留下的動作
      const OB = global.__JReadReaderOutbox;
      if (OB && global.__JReadReaderCache) OB.start({ service, creds, storage: browser.storage.local, PC, RC: global.__JReadReaderCache, toast });

      // v3.12.0：文章重點頁（reader.html?tab=highlights，reader-hl-page.js）。整頁交給它，不建分頁列與書庫工具列
      const HP = global.__JReadReaderHlPage;
      const HLM = global.__JReadReaderHighlights;
      const hasHighlights = !!(HP && HLM && typeof PC.supportsHighlights === 'function' && PC.supportsHighlights(service));
      let wantHl = false;
      try { wantHl = new URLSearchParams((global.location && global.location.search) || '').get('tab') === (HP && HP.TAB_ID); } catch (_) { wantHl = false; }
      if (wantHl && hasHighlights) {
        const page = HP.mount({
          doc, win: global, PC, HL: HLM, NS, service, creds, storage: browser.storage.local, toast,
          listEl, msgEl, tabsEl: doc.getElementById('jr-tabs'), showMsg, hideMsg
        });
        api.refreshCurrent = () => page.refresh();
        return;
      }

      // v1.10.1：本機快取（reader-cache.js）。先畫上次的清單、背景抓新的再替換；
      // 快取模組缺席時照舊只走 API。
      const RC = global.__JReadReaderCache;
      const local = browser.storage.local;
      const account = RC ? RC.accountKey(service, creds) : '';
      // v3.27.0：離線排隊的動作（r.queued）完成文字後面註明連線後才同步；快取由 reader-outbox 改好，這裡不再拿掉那篇
      const doneMsg = (r, text) => (r && r.queued && OB ? OB.queuedText(text) : text);
      // 本頁移走過（含進行中）的 id → 影響範圍：'*'＝所有分頁（永久刪除）、或某個分頁 key
      //（Inbox 右滑移到 Later 只離開 Inbox、從垃圾桶還原只離開垃圾桶）、或 EXCEPT_PREFIX + 分頁 key＝
      // 除了那個分頁以外全部（移到垃圾桶：只該出現在垃圾桶）、或 LEFT_FOR_PREFIX + 資料夾（封存，見下）。
      // 背景抓回來的清單可能還沒反映，重畫時濾掉
      const removedIds = new Map();
      // 垃圾桶保留天數（最近畫出的清單裡文件帶的 trash_keep_days；舊版 JReader 沒有時 30）。
      // 垃圾桶說明、刪除確認文案（含多選）讀它
      let keepDays = (RC && RC.TRASH_KEEP_DAYS_FALLBACK) || 30;
      const trashNoteText = () => _t('放超過 {days} 天的文章會自動永久刪除', { days: keepDays });
      const EXCEPT_PREFIX = '*except:';
      // LEFT_FOR_PREFIX + 目的地資料夾＝「搬到那個資料夾了」：只在依資料夾篩選、而且是別的資料夾的分頁藏
      //（Inbox / Later）；目的地分頁、以及不看資料夾的分頁（Progress、JRead 標籤、同作者 / 同網域）照常顯示。
      // 封存用它。原本封存記 '*'，連 Archive 分頁自己也濾掉，要整頁重新載入才看得到；讀到一半的那篇在
      // Progress 也消失（2026-11-25 JReader 交接單 prompt-for-jread-archive-hidden，iOS App 最明顯）
      const LEFT_FOR_PREFIX = '*left-for:';
      const folderOf = (cfg) => (cfg && cfg.query && (cfg.query.location || cfg.query.folderId)) || '';
      const hiddenIn = (k, cfg) => {
        if (typeof k !== 'string') return false;
        const key = scopeKeyFor(cfg);
        if (k === '*' || k === key) return true;
        if (k.startsWith(EXCEPT_PREFIX)) return k !== EXCEPT_PREFIX + key;
        if (k.startsWith(LEFT_FOR_PREFIX)) { const f = folderOf(cfg); return !!f && f !== k.slice(LEFT_FOR_PREFIX.length); }
        return false;
      };
      const laterText = LATER_TEXT[service] || LATER_TEXT.readwise;

      // v3.1.0：JReader 書庫工具列（reader-library.js）。標籤篩選原本疊在分頁 query 上，v3.2.5 起改走
      // 工具列的搜尋路徑（只選標籤＝標籤瀏覽，有資料夾與排序），分頁清單不再帶標籤
      let lib = null;
      // 清單快取 key／本頁移走的文章「不該出現在哪些分頁」都以分頁為單位
      function scopeKeyFor(cfg) {
        return service + ':' + cfg.id;
      }
      const listKeyFor = scopeKeyFor;
      // v3.4.5：App 離線閱讀預載 Inbox / Later 前 20 篇（reader-offline.js；只在 App ＋ JReader，
      // 節流與條件都在那支）。清單載入成功（含下拉更新）時排一次
      const isAppPage = !!(NS && typeof NS.isAppRuntime === 'function' && NS.isAppRuntime());
      // v3.4.8：讀本機卡片縮圖（App 才有；IndexedDB 開不起來 / 逾時就是空的，照常用網路圖）
      function loadLocalThumbs() {
        if (!isAppPage || !RC || typeof RC.openArticleStore !== 'function') return Promise.resolve();
        return Promise.resolve(RC.openArticleStore()).then((store) => {
          if (!store || typeof store.getThumbs !== 'function') return;
          return store.getThumbs(account).then((m) => { setLocalThumbs(m); store.close(); });
        }).catch(() => {});
      }
      // v3.17.2：帶上剛載入的分頁與清單（listed），間隔內清單有沒存過的文章就立刻補抓
      function scheduleOffline(cfg, docs) {
        const OFF = global.__JReadReaderOffline;
        if (!OFF || !RC) return;
        OFF.schedule({
          listed: cfg ? { tabId: cfg.id, docs: docs || [] } : null,
          onDone: () => { loadLocalThumbs(); }, // 下一次畫清單就用得到剛存的縮圖
          PC, RC, service, creds, storage: local, account, tabs, listKeyFor,
          log: dlog
        });
      }
      // v3.14.0：Progress 分頁長按切換「隱藏封存的文章」（分頁設定 archiveToggle）。預設顯示（v3.1.0 起的行為）
      let hideArchive = false;
      try { hideArchive = global.localStorage.getItem(HIDE_ARCHIVE_KEY) === '1'; } catch (_) { hideArchive = false; }
      const archiveHiddenIn = (cfg) => !!(cfg && cfg.archiveToggle && hideArchive);
      const emptyText = (cfg) => (archiveHiddenIn(cfg) ? _t('{empty}（已隱藏封存的文章，長按 {tab} 可顯示）', { empty: cfg.empty, tab: cfg.label }) : cfg.empty);

      // v2.5.5：畫面上這份清單的來源（未過濾的整份 docs＋分頁設定＋當下的分頁世代）。
      // 動作失敗晚到時用它原地重畫（見 onAction 的 .then）
      let shown = null;
      // 畫面上那份清單與 all 是不是同一份資料（D-03）。畫面被本機改過（設為已讀、改進度…用
      // Object.assign 換過的那幾筆）而伺服器還沒跟上時會不同 → 照常重畫，偏保守
      function sameAsShown(all, cfg) {
        if (!shown || shown.gen !== tabGen || !Array.isArray(shown.all) || !Array.isArray(all)) return false;
        if (listKeyFor(shown.cfg) !== listKeyFor(cfg) || shown.all.length !== all.length) return false;
        try { return JSON.stringify(shown.all) === JSON.stringify(all); } catch (_) { return false; }
      }
      function showDocs(all, cfg) {
        shown = { all, cfg, gen: tabGen };
        const listKey = listKeyFor(cfg);
        const scopeKey = scopeKeyFor(cfg);
        if (RC && (all || []).some((d) => d && d.trash_keep_days != null)) keepDays = RC.trashKeepDays(all);
        if (trashNoteEl) trashNoteEl.textContent = trashNoteText();
        // v3.4.10：畫出來的文章帶著所在資料夾，順手同步給文章快取（淘汰時封存的先刪；合併寫入、失敗靜默）
        if (RC && typeof RC.noteLocations === 'function') RC.noteLocations(account, all);
        const docs = (all || []).filter((d) => {
          if (!d) return false;
          if (lib && lib.isPending(d.id)) return false; // 抓取中的那張由工具列畫
          if (archiveHiddenIn(cfg) && d.location === 'archive') return false; // v3.14.0 Progress 隱藏封存的
          return !hiddenIn(removedIds.get(d.id), cfg);
        });
        if (!docs.length) {
          showMsg(emptyText(cfg), false);
          return;
        }
        // v3.1.0：同作者 / 同網域的子清單跨各資料夾——右鍵選單依每張卡自己的資料夾（同搜尋結果），不掛滑動。
        // 搬資料夾：換掉這篇再重畫（資料夾標籤更新）；刪除：記成「只在垃圾桶出現」再重畫
        if (cfg.perDocMenu) {
          hideMsg();
          renderFeed(listEl, docs, null, { showLocation: true, tabId: cfg.id, limit: paging.limit });
          const byId = new Map(docs.map((d) => [String(d.id), d]));
          const trashCfg = tabs.find((t) => t.trash);
          for (const card of listEl.querySelectorAll('.jr-card[data-doc-id]')) {
            const d = byId.get(card.getAttribute('data-doc-id'));
            if (!d) continue;
            attachResultMenu(card, d, {
              changed: (nd) => {
                if (!shown || shown.cfg !== cfg) return;
                if (!nd) {
                  removedIds.set(d.id, trashCfg ? EXCEPT_PREFIX + scopeKeyFor(trashCfg) : '*');
                  if (typeof subCount === 'number') { subCount = Math.max(0, subCount - 1); renderHeadCount(); }
                }
                showDocs(nd ? shown.all.map((x) => (x && x.id === nd.id ? nd : x)) : shown.all, cfg);
              }
            });
          }
          updateMore(docs.length);
          return;
        }
        const onAction = async (card, id, kind, docItem) => {
          // v3.1.0：垃圾桶相關動作先確認（Jimmy：「刪除要確認」），取消就什麼都不做
          if (kind === 'trash' || kind === 'purge' || kind === 'restore') {
            if (!(await confirmTrashAction(kind, docItem))) return;
          }
          // review D-03：記下發動當下的分頁世代，結果回來時不同＝已切走
          const actionTabGen = tabGen;
          const isArchive = kind === 'archive';
          const isInbox = kind === 'inbox';
          const trashKind = TRASH_ACTIONS[kind] || null; // 刪除 / 還原 / 永久刪除：一律離開本分頁
          // v3.1.0：移回 Inbox（Later / 封存區）比照稍後讀：分頁設 'remove' 就離開本分頁
          const remove = isArchive || !!trashKind || (isInbox ? cfg.inbox === 'remove' : cfg.later === 'remove');
          const trashCfg = tabs.find((t) => t.trash);
          const scope = kind === 'trash' && trashCfg ? EXCEPT_PREFIX + scopeKeyFor(trashCfg)
            : kind === 'restore' ? scopeKey
              : isArchive ? LEFT_FOR_PREFIX + 'archive'
                : trashKind ? '*' : scopeKey;
          if (remove) removedIds.set(id, scope);
          const text = isInbox ? INBOX_TEXT : laterText;
          const rw = { token: creds.token, base: creds.base, id };
          actionsInFlight++;
          const done = () => { actionsInFlight = Math.max(0, actionsInFlight - 1); };
          return actionCard(card, id, {
            actionFn: trashKind
              ? () => PC[trashKind.fn](rw)
              : isArchive
                ? ({ id }) => PC.archiveDocument({ service, creds, id })
                : isInbox
                  ? ({ id }) => PC.inboxDocument({ service, creds, id })
                  : ({ id }) => PC.laterDocument({ service, creds, id }),
            action: trashKind ? trashKind.action : isArchive ? _t('封存') : text.menu,
            remove,
            successToast: trashKind ? trashKind.done : isArchive ? null : text.done,
            toastOnRemove: !!trashKind,
            toastFn: toast,
            onEmpty: () => showMsg(emptyText(cfg), false),
            isCurrent: () => actionTabGen === tabGen
          }).then((r) => {
            if (r && r.ok) {
              if (r.queued) toast(doneMsg(r, isArchive ? DONE.archive : text.done), 'success');
              else if (remove && RC) RC.removeFromFeed(local, account, id, isArchive ? undefined : listKey);
              const moved = isArchive ? 'archive' : isInbox ? 'new' : (!trashKind && kind === 'later') ? 'later' : '';
              if (moved && RC && typeof RC.noteLocations === 'function') RC.noteLocations(account, [{ id, location: moved }]);
            } else if (remove && removedIds.get(id) === scope) {
              removedIds.delete(id);
              // v2.5.5：失敗回來時世代已變（actionCard 因此沒把卡片插回），但使用者已
              // 切回發動當下那個分頁（A→B→A）、而且那份清單已經畫出來了——當時這張卡
              // 還在 removedIds 內被濾掉，之後背景抓回來的清單簽章沒變也不會重畫，卡片
              // 要等下一次載入才回來。這裡用畫面上那份 docs 原地重畫一次。
              //   - 人在別的分頁（shown.cfg 不是發動的分頁）→ 不動（D-03 要擋的情況）
              //   - 切回來但清單還沒畫（shown.gen 落後）→ 不必動，稍後那次繪製自然含這張
              //   - 世代沒變（沒切過分頁）→ actionCard 已插回原位，不重畫
              if (actionTabGen !== tabGen && shown && shown.gen === tabGen && shown.cfg.id === cfg.id) {
                showDocs(shown.all, shown.cfg);
              }
            }
          }).then(done, (err) => { done(); throw err; });
        };
        hideMsg();
        renderFeed(listEl, docs, onAction, {
          archivable: cfg.archivable !== false, later: cfg.later, inbox: cfg.inbox, laterText, tabId: cfg.id,
          showLocation: !!cfg.showLocation, deletable: !!cfg.deletable, trash: !!cfg.trash,
          limit: paging.limit
        });
        updateMore(docs.length);
        applyFeedPos();
      }

      // v3.1.0：「載入更多」。paging＝目前這份清單的翻頁狀態：limit＝顯示幾篇、cursor＝API 下一頁、
      // all＝已抓到的整份（未過濾）。第一屏 MAX_ITEMS 篇、之後每次多 MORE_STEP 篇；已抓的不夠就
      // 帶 nextPageCursor 再抓一頁接在後面。只有 API 回來的新資料才有 cursor（快取沒有）
      // tail＝「載入更多」向 API 抓回來的第 2 頁以後（review 2026-12-03 D-02：背景更新只重抓第一頁，
      // 這些要留著接回去，cursor 也不能被第一頁的蓋掉）
      const paging = { limit: MAX_ITEMS, cursor: null, gen: 0, loading: false, tail: [] };
      // v3.23.0：回到清單時接回原本的位置（Jimmy 2026-12-07「在文章卡片展開幾頁時，進入某篇文章，出來時就會回到
      // 原本資料夾的頂部」）。點進文章是整頁換到 article.html、退出再整頁載入 reader.html，所以離開這一頁時
      //（pagehide）把「哪份清單、展開到幾篇、畫面上第一張卡片是哪篇、它離畫面頂端多遠、捲到哪」記在這個分頁的
      // sessionStorage；下次這一頁啟動、載入的是同一份清單就照著展開並捲回去。只用一次（啟動時讀出就刪），
      // 搜尋畫面不記（它有自己的 restoreSearch）。卡片還在就對齊卡片（上面多了新文章也對得上），
      // 不在了（剛被封存 / 刪除）退回原本的捲動位置
      const FEED_POS_KEY = 'jread:feedPos';
      const FEED_POS_MAX_LIMIT = 1000; // 展開篇數上限：壞掉的紀錄不會讓啟動時一路抓到底
      function takeFeedPos() {
        try {
          const raw = global.sessionStorage.getItem(FEED_POS_KEY);
          if (raw == null) return null;
          global.sessionStorage.removeItem(FEED_POS_KEY);
          const p = JSON.parse(raw);
          if (!p || typeof p.key !== 'string') return null;
          const limit = Math.min(FEED_POS_MAX_LIMIT, Math.max(MAX_ITEMS, Math.floor(Number(p.limit)) || MAX_ITEMS));
          const y = Math.max(0, Number(p.y) || 0);
          return { key: p.key, limit, y, anchorId: p.anchorId != null ? String(p.anchorId) : null, anchorTop: Number(p.anchorTop) || 0 };
        } catch (_) { return null; }
      }
      const feedScrollY = () => global.scrollY || (doc.documentElement && doc.documentElement.scrollTop) || 0;
      function saveFeedPos() {
        try {
          const searching = !!(lib && lib.isSearching());
          if (searching || !shown || !currentTab || shown.cfg !== currentTab) { global.sessionStorage.removeItem(FEED_POS_KEY); return; }
          const y = feedScrollY();
          let anchorId = null;
          let anchorTop = 0;
          for (const c of listEl.querySelectorAll('.jr-card[data-doc-id]')) {
            const r = c.getBoundingClientRect();
            if (r.bottom > 0) { anchorId = c.getAttribute('data-doc-id'); anchorTop = r.top; break; }
          }
          // 沒展開也沒捲動＝預設狀態，不必記
          if (paging.limit <= MAX_ITEMS && y <= 8) { global.sessionStorage.removeItem(FEED_POS_KEY); return; }
          global.sessionStorage.setItem(FEED_POS_KEY, JSON.stringify({ key: listKeyFor(currentTab), limit: paging.limit, y, anchorId, anchorTop }));
        } catch (_) { /* 私密模式 / jsdom：不記，回來照舊從頂部 */ }
      }
      global.addEventListener('pagehide', saveFeedPos);
      // 進行中的接回：takeFeedPos() 的結果。每次畫清單（先快取、後網路）都對一次位置；
      // 使用者一動手（滾輪 / 觸控 / 按鍵 / 按下滑鼠）就放手，不把人拉回去。不能用「捲動位置跟上次設的不同」
      // 判斷：版面變高變矮時瀏覽器自己會改 scrollY（真 Chromium 實測：卡片剛畫出來比定案高，縮回去時
      // scrollY 被夾小，誤判成使用者捲過、位置差 22px）
      let restoring = null;
      const FEED_POS_INPUTS = ['wheel', 'touchstart', 'keydown', 'pointerdown'];
      function dropFeedPos() {
        restoring = null;
        for (const t of FEED_POS_INPUTS) global.removeEventListener(t, dropFeedPos, true);
      }
      function beginFeedPos(pos) {
        dropFeedPos();
        if (!pos) return;
        restoring = Object.assign({}, pos);
        for (const t of FEED_POS_INPUTS) global.addEventListener(t, dropFeedPos, true);
      }
      function applyFeedPos() {
        if (!restoring) return;
        const card = restoring.anchorId == null ? null
          : Array.from(listEl.querySelectorAll('.jr-card[data-doc-id]')).find((c) => c.getAttribute('data-doc-id') === restoring.anchorId);
        // 卡片還沒出現、而且畫的還只是快取那一小份：先不動（不然會先跳到快取清單的底、等網路回來再跳一次）
        if (!card && !restoring.final) return;
        try {
          if (card) global.scrollBy(0, card.getBoundingClientRect().top - restoring.anchorTop);
          else global.scrollTo(0, restoring.y);
        } catch (_) { /* jsdom */ }
      }
      let moreBtn = null;
      if (listEl && listEl.parentNode) {
        moreBtn = doc.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'jr-more';
        moreBtn.textContent = _t('載入更多');
        moreBtn.hidden = true;
        listEl.parentNode.insertBefore(moreBtn, listEl.nextSibling);
        moreBtn.addEventListener('click', () => loadMore());
      }
      // 對完位置後版面還會再變（真 Chromium 實測：卡片剛畫出來比定案高，之後才縮回去），所以再盯
      // FEED_POS_SETTLE_MS：清單高度一變就重新對齊。使用者一動手（dropFeedPos）或時間到就結束，
      // 之後的重畫不再對位置
      const FEED_POS_SETTLE_MS = 1500;
      function settleFeedPos(gen) {
        const cur = restoring;
        if (!cur) return;
        let ro = null;
        const stop = () => {
          if (ro) { try { ro.disconnect(); } catch (_) {} ro = null; }
          if (restoring === cur) dropFeedPos();
        };
        if (typeof global.ResizeObserver !== 'function') { stop(); return; } // jsdom：沒有版面，直接結束
        ro = new global.ResizeObserver(() => {
          if (restoring !== cur || gen !== loadGen) { stop(); return; }
          applyFeedPos();
        });
        ro.observe(listEl);
        global.setTimeout(stop, FEED_POS_SETTLE_MS);
      }
      // v3.1.0：垃圾桶相關動作的確認（reader-dialog.js）。對話框模組不在（理論上不會）就保守地不動作
      async function confirmTrashAction(kind, docItem, count) {
        const text = trashConfirmText(kind, docItem, count, keepDays);
        if (!text) return true;
        const D = global.__JReadReaderDialog;
        if (!D || typeof D.confirm !== 'function') return false;
        return D.confirm(text);
      }

      // v3.1.0：搜尋結果卡片的右鍵選單（Jimmy 2026-11-24「搜尋結果卡片沒有右鍵選單」）。結果橫跨各資料夾，
      // 選單依這張卡自己的資料夾決定：Inbox → 加入 Later / 封存；Later → 移回 Inbox / 封存；Archive → 移回 Inbox；
      // 都有「開啟原始網址」與「刪除」。不掛滑動（搜尋結果捲動為主，避免誤觸）。
      // 成功後 hooks.changed(新的 doc)：搬資料夾給更新後的 doc（搜尋端換掉卡片的資料夾標籤）、刪除給 null（拿掉卡片）
      function attachResultMenu(card, d, hooks) {
        const loc = d.location === 'shortlist' ? 'later' : d.location;
        const caps = { later: loc === 'new', inbox: loc === 'later' || loc === 'archive', archive: loc !== 'archive', trash: true };
        const TO = { archive: 'archive', inbox: 'new', later: 'later' };
        attachContextMenu(card, caps, laterText, async (kind) => {
          if (kind === 'trash' && !(await confirmTrashAction('trash', d))) return;
          const label = kind === 'trash' ? _t('刪除') : kind === 'archive' ? _t('封存') : kind === 'inbox' ? INBOX_TEXT.menu : laterText.menu;
          const done = kind === 'trash' ? DONE.trash : kind === 'archive' ? DONE.archive : kind === 'inbox' ? INBOX_TEXT.done : laterText.done;
          card.classList.add('is-busy');
          let r;
          try {
            r = kind === 'trash' ? await PC.trashJReaderDocument({ token: creds.token, base: creds.base, id: d.id })
              : kind === 'archive' ? await PC.archiveDocument({ service, creds, id: d.id })
                : kind === 'inbox' ? await PC.inboxDocument({ service, creds, id: d.id })
                  : await PC.laterDocument({ service, creds, id: d.id });
          } catch (_) { r = null; }
          card.classList.remove('is-busy');
          if (!r || !r.ok) { toast(archiveErrorMessage(r, label), 'error'); return; }
          // review 2026-12-03 D-01：這篇剛被搬到新位置，本頁先前記的「移走」遮罩已經不是事實（例如先在 Inbox
          // 封存、再從搜尋結果移回 Inbox）；留著會把它在原分頁藏到整頁重新載入
          removedIds.delete(String(d.id));
          removedIds.delete(d.id);
          // 各分頁快取裡這篇的位置都過期了：拿掉，回到分頁時由網路結果補回正確的地方
          if (RC && !r.queued) { try { await RC.removeFromFeed(local, account, d.id); } catch (_) {} }
          if (kind !== 'trash' && RC && typeof RC.noteLocations === 'function') RC.noteLocations(account, [{ id: d.id, location: TO[kind] }]);
          toast(doneMsg(r, done), 'success');
          if (hooks && typeof hooks.changed === 'function') hooks.changed(kind === 'trash' ? null : Object.assign({}, d, { location: TO[kind] }));
        }, d);
      }

      // v3.1.0：垃圾桶入口（清單最底部的淡色連結，不佔分頁列）與垃圾桶上方的「← 返回　垃圾桶　清空垃圾桶」。
      // 只有分頁設定裡有隱藏的垃圾桶（JReader）才出現
      const trashTab = tabs.find((t) => t.trash && t.hidden) || null;
      let trashLink = null;
      let trashHead = null;
      let headTitle = null;
      let headCount = null;
      let trashNoteEl = null;
      let subCount = null; // 目前子清單的總篇數（伺服器 count；刪除一篇就減一）
      function renderHeadCount() {
        if (!headCount) return;
        headCount.textContent = typeof subCount === 'number' ? _t('{n} 篇', { n: subCount }) : '';
      }
      let emptyBtn = null;
      // 「← 返回」回去的分頁：最後一個看過的一般分頁；直接從文章資訊面板進子清單時用網址的 back
      //（面板帶上文章原本的分頁），沒有就第一個分頁
      let lastNormalTab = null;
      // 從子清單打開文章再退回時網址沒有 back（文章頁只帶 tab），所以進來時把 back 記在這個分頁的 sessionStorage
      const SUBVIEW_BACK_KEY = 'jread:subviewBack';
      try {
        const sp = new URLSearchParams((global.location && global.location.search) || '');
        let b = sp.get('back');
        const isSub = /^(author|site):/.test(sp.get('tab') || '');
        if (b && isSub) global.sessionStorage.setItem(SUBVIEW_BACK_KEY, b);
        else if (isSub) b = global.sessionStorage.getItem(SUBVIEW_BACK_KEY);
        lastNormalTab = (b && tabs.find((t) => t.id === b && !t.hidden)) || null;
      } catch (_) { lastNormalTab = null; }
      // v3.31.0（Jimmy 2027-01-02 裁定）：「文章重點」「垃圾桶」的入口從清單最底部的底線文字，搬到
      // 分頁列最右邊的「更多」鈕（⋯）選單——文章多時不必捲到底才找得到，樣式跟卡片選單同一組（reader.html 的規則併列 .jr-menu / .jr-more-menu；
      // class 刻意不共用：卡片選單是用完即丟、程式與測試都以 .jr-menu-item 找「目前開著的選單」）。
      // 選單本體常駐在 DOM（hidden 開關），項目的顯示與否照舊由 updateTrashUi 控制；全部項目都藏起來時鈕也藏
      let footEl = null;
      let hlLink = null;
      let tabMoreBtn = null;
      let syncMoreBtn = () => {};
      if ((trashTab || hasHighlights) && listEl && listEl.parentNode) {
        footEl = doc.createElement('div');
        footEl.className = 'jr-more-menu';
        footEl.setAttribute('role', 'menu');
        footEl.hidden = true;
        doc.body.appendChild(footEl);
      }
      if (hasHighlights && footEl) {
        hlLink = doc.createElement('a');
        hlLink.setAttribute('role', 'menuitem');
        hlLink.className = 'jr-more-item jr-hl-link';
        hlLink.textContent = _t('文章重點');
        hlLink.href = 'reader.html?tab=' + HP.TAB_ID;
        hlLink.addEventListener('click', () => {
          const t = currentTab || initialTab;
          if (t && !t.hidden) hlLink.href = 'reader.html?tab=' + HP.TAB_ID + '&back=' + encodeURIComponent(t.id);
        });
        footEl.appendChild(hlLink);
      }
      if (trashTab && footEl) {
        trashLink = doc.createElement('button');
        trashLink.type = 'button';
        trashLink.className = 'jr-more-item jr-more-trash';
        trashLink.setAttribute('role', 'menuitem');
        trashLink.textContent = _t('垃圾桶');
        footEl.appendChild(trashLink);
        trashLink.addEventListener('click', () => selectTab(trashTab));
        trashHead = doc.createElement('div');
        trashHead.className = 'jr-trash-head';
        trashHead.hidden = true;
        const back = doc.createElement('button');
        back.type = 'button';
        back.className = 'jr-trash-back';
        back.textContent = _t('← 返回');
        back.addEventListener('click', () => selectTab(lastNormalTab || tabs[0]));
        const title = doc.createElement('span');
        title.className = 'jr-trash-title';
        title.textContent = _t('垃圾桶');
        headTitle = title;
        // v3.1.0：同作者 / 同網域清單的總篇數（Jimmy 2026-11-24「加上文章數量」），標題後面、淡色
        headCount = doc.createElement('span');
        headCount.className = 'jr-head-count';
        const empty = doc.createElement('button');
        emptyBtn = empty;
        empty.type = 'button';
        empty.className = 'jr-trash-empty';
        empty.textContent = _t('清空垃圾桶');
        empty.addEventListener('click', async () => {
          const n = shown && shown.cfg === trashTab && !paging.cursor ? (shown.all || []).length : 0;
          if (!n && shown && shown.cfg === trashTab && !paging.cursor) { toast(_t('垃圾桶是空的'), 'info'); return; }
          if (!(await confirmTrashAction('empty', null, n))) return;
          let r;
          try { r = await PC.emptyJReaderTrash({ token: creds.token, base: creds.base }); } catch (_) { r = null; }
          if (!r || !r.ok) { toast(archiveErrorMessage(r, _t('清空垃圾桶')), 'error'); return; }
          if (RC) RC.writeFeed(local, account, listKeyFor(trashTab), [], MAX_ITEMS);
          toast(_t('已清空垃圾桶'), 'success');
          loadList(trashTab);
        });
        trashHead.appendChild(back);
        trashHead.appendChild(title);
        trashHead.appendChild(empty);
        listEl.parentNode.insertBefore(trashHead, listEl);
        // 垃圾桶的自動清除說明：天數讀文件的 trash_keep_days（JReader 伺服器 TRASH_KEEP_DAYS；舊版沒有時 30），
        // 清單畫出來時（showDocs 更新 keepDays）再刷新一次
        trashNoteEl = doc.createElement('div');
        trashNoteEl.className = 'jr-trash-note';
        trashNoteEl.textContent = trashNoteText();
        trashNoteEl.hidden = true;
        listEl.parentNode.insertBefore(trashNoteEl, listEl);
      }
      // 垃圾桶與同作者 / 同網域的子清單共用上方那一列（返回 + 標題）；「清空垃圾桶」只在垃圾桶
      function updateTrashUi(cfg) {
        if (!trashTab) return;
        const inSub = !!cfg.hidden;
        if (!inSub) lastNormalTab = cfg;
        trashHead.hidden = !inSub;
        // 名字太長只截名字（.jr-head-name 省略號），篇數一定看得到
        headTitle.textContent = '';
        const name = doc.createElement('span');
        name.className = 'jr-head-name';
        name.textContent = cfg.title || cfg.label;
        headTitle.appendChild(name);
        subCount = null;
        renderHeadCount();
        if (cfg.subview) headTitle.appendChild(headCount);
        emptyBtn.hidden = cfg !== trashTab;
        trashNoteEl.hidden = cfg !== trashTab;
        trashLink.hidden = inSub;
        if (hlLink) hlLink.hidden = inSub;
        syncMoreBtn();
        if (tabsEl) for (const x of tabsEl.querySelectorAll('.jr-tab')) x.classList.toggle('is-active', !inSub && x.getAttribute('data-src') === cfg.id);
      }

      function updateMore(shownTotal) {
        if (!moreBtn) return;
        const hasBuffered = shown && shownTotal > paging.limit;
        moreBtn.hidden = !(hasBuffered || paging.cursor);
        moreBtn.disabled = paging.loading;
        moreBtn.textContent = paging.loading ? _t('載入中…') : _t('載入更多');
      }
      async function loadMore() {
        if (!shown || paging.loading) return;
        const cfg = shown.cfg;
        const gen = loadGen;
        paging.limit += MORE_STEP;
        const visible = (shown.all || []).length;
        if (visible < paging.limit && paging.cursor) {
          paging.loading = true;
          updateMore(visible);
          let r;
          try {
            r = await PC.listDocuments({ service, creds, query: Object.assign({}, cfg.query, { pageCursor: paging.cursor }) });
          } catch (_) { r = null; } // serviceErrorMessage 對 null 回通用文案（錯誤碼表只在 popup-core）
          paging.loading = false;
          // 已切分頁 / 重新載入。v3.28.3（review 2026-12-26 R8-02）：按鈕要還原——那次重新載入若結果跟畫面一樣
          // 不會重畫（也就不會經過 updateMore），按鈕會一直停在停用的「載入中…」，切分頁才恢復
          if (gen !== loadGen) { updateMore(((shown && shown.all) || []).length); return; }
          if (!r || !r.ok) {
            paging.limit -= MORE_STEP;
            toast(archiveErrorMessage(r, _t('載入更多')), 'error');
            updateMore(visible);
            return;
          }
          paging.cursor = r.nextPageCursor || null;
          const seen = new Set(shown.all.map((d) => d && d.id));
          const added = (r.results || []).filter((d) => d && !seen.has(d.id));
          paging.tail = paging.tail.concat(added);
          showDocs(shown.all.concat(added), cfg);
          return;
        }
        showDocs(shown.all, cfg);
      }

      // 載入某個分頁的清單（服務無關，走 PC.listDocuments dispatcher）。
      // v1.6.24：世代 token 防 race——快速切分頁時前一發慢回應晚到，若不丟棄會
      // 蓋掉新分頁已渲染的內容（畫面內容與分頁 highlight 不一致）。
      let loadGen = 0;
      // review D-03：分頁世代——只在「換一份清單」（切分頁 / 初次載入）時前進，下拉
      // 更新（opts.refresh）不算：那時畫面上仍是同一個分頁的清單，動作失敗的卡片要照
      // 舊插回（用 loadGen 的話，下拉更新中失敗的卡片會消失到下次載入）
      let tabGen = 0;
      let currentTab = null;
      let lastLoadAt = 0;      // 最近一次 loadList（含背景更新）的時刻，自動更新的間隔以它為準
      let actionsInFlight = 0; // 進行中的卡片動作（封存 / 移動 / 刪除），自動更新等它們結束

      // 背景更新換清單時保住正在看的那張卡：不在頁頂就記下畫面上第一張可見卡片的位置，重畫後捲回同一個位置
      //（新文章插在最上面時畫面不跳）。在頁頂就直接顯示新文章
      const scrolledAway = () => (global.scrollY || (doc.documentElement && doc.documentElement.scrollTop) || 0) > 8;
      function keepAnchor(render) {
        let anchorId = null;
        let anchorTop = 0;
        if (scrolledAway()) {
          for (const c of listEl.querySelectorAll('.jr-card[data-doc-id]')) {
            const r = c.getBoundingClientRect();
            if (r.bottom > 0) { anchorId = c.getAttribute('data-doc-id'); anchorTop = r.top; break; }
          }
        }
        render();
        if (anchorId == null) return;
        const again = Array.from(listEl.querySelectorAll('.jr-card[data-doc-id]')).find((c) => c.getAttribute('data-doc-id') === anchorId);
        if (!again) return;
        const dy = again.getBoundingClientRect().top - anchorTop;
        if (dy) { try { global.scrollBy(0, dy); } catch (_) { /* jsdom */ } }
      }
      // v2.2.13：回傳 Promise，API 結果處理完（成功 / 失敗 / 過期丟棄）才 resolve——
      // iOS App 下拉更新的原生 spinner 等它收起（refreshCurrent）。
      // opts.refresh：下拉更新——畫面上已有清單，不清成「載入中…」、不先畫快取
      // （spinner 就是 loading 提示），只等新資料替換
      // opts.silent：自動更新（autoRefresh）——失敗不跳 toast，下一輪再試
      function loadList(tab, opts) {
        const cfg = tab || tabs[0];
        const refresh = !!(opts && opts.refresh);
        const silent = !!(opts && opts.silent);
        lastLoadAt = Date.now();
        currentTab = cfg;
        const gen = ++loadGen;
        if (!refresh) tabGen++;
        const listKey = listKeyFor(cfg);
        if (!refresh) { paging.limit = MAX_ITEMS; paging.cursor = null; paging.loading = false; paging.tail = []; }
        // v3.23.0：啟動時接回上次的位置（opts.restore，只有這一頁第一次載入帶）；換清單 / 不是同一份就作廢
        const restore = !refresh && opts && opts.restore && opts.restore.key === listKey ? opts.restore : null;
        if (!refresh) beginFeedPos(restore);
        if (restore) paging.limit = restore.limit;
        if (!refresh && selectHook) selectHook.exit(); // 換清單就離開多選
        updateTrashUi(cfg);
        let freshArrived = false;
        let restoreTail = null; // 接回位置時補抓後面幾頁的結果（{ cursor }）
        let cachedSig = null;  // 非 null = 畫面上是快取版本
        if (!refresh) showMsg(_t('載入中…'), false);

        // 子清單（同作者 / 同網域）不進快取：每個作者一把 key 會一直累積
        const useCache = !!RC && !cfg.noCache;
        const cacheRead = useCache ? RC.readFeed(local, account, listKey) : Promise.resolve(null);
        // 快取裡的空清單不當成「確定沒有文章」：可能是資料夾以前空過、換過後端、帳號剛建好時存的，
        // 先畫出空狀態文字會讓人以為資料不見了。當作沒有快取，留著「載入中…」等網路確認
        //（2026-11-25 JReader 交接單 prompt-for-jread-empty-flash）。cachedSig 也不記，網路回來
        // 確實是空的才不會被「簽章沒變不重畫」卡在「載入中…」
        const usable = (docs) => Array.isArray(docs) && docs.length > 0;
        cacheRead.then((docs) => {
          if (gen !== loadGen || freshArrived || !usable(docs)) return;
          if (refresh) { cachedSig = RC.feedSignature(docs); return; } // 畫面已是這份，只記簽章
          cachedSig = RC.feedSignature(docs);
          showDocs(docs, cfg);
        });

        // 有快取時，背景更新失敗只跳 toast、不把清單換成錯誤訊息。API 可能比讀快取
        // 還早失敗（離線時 fetch 當場 reject）——先等快取讀完再決定，離線才看得到清單。
        // 空的快取比照沒有快取：顯示載入失敗，不顯示「目前沒有文章」
        // v3.8.6：裝置沒有網路時（飛航模式），畫面上已經是快取清單就不跳錯誤 toast——離線閱讀
        // 本來就是設計好的情境，使用者自己知道沒網路（Jimmy 2026-11-30）。伺服器連不上（裝置有網路）
        // 照舊跳 toast，文案由 serviceErrorMessage 分「沒有網路連線」／「連不上伺服器」
        const offline = () => !!(PC && typeof PC.isDeviceOffline === 'function' && PC.isDeviceOffline());
        const fail = (withCache, withoutCache) => {
          if (silent) return;
          cacheRead.then((docs) => {
            if (gen !== loadGen) return;
            // review 2026-12-03 D-06：更新（refresh）時畫面上真的有這份清單就只跳 toast，不靠「快取讀得到」
            // 推斷——沒有快取的子清單（同作者／同網域，cfg.noCache）下拉更新失敗時整份被換成錯誤訊息
            const onScreen = refresh && shown && shown.gen === tabGen && listKeyFor(shown.cfg) === listKeyFor(cfg) && listEl.children.length > 0;
            if (onScreen) { if (!offline()) toast(withCache, 'error'); return; }
            if (usable(docs) || (refresh && docs)) { // 背景更新：畫面上已經是清單（可能真的是空的），只跳 toast
              if (cachedSig === null) { cachedSig = RC.feedSignature(docs); showDocs(docs, cfg); }
              if (offline()) return;
              toast(withCache, 'error');
            } else {
              showMsg(withoutCache, true);
            }
          });
        };

        return PC.listDocuments({ service, creds, query: cfg.query }).then(async (r) => {
          if (gen !== loadGen) return; // 已切到別的分頁——過期回應丟棄
          // v3.23.0：接回位置時上次展開超過第一頁（100 篇）→ 先把後面幾頁抓齊再畫，卡片才都在。
          // 抓不到就用抓到的（位置對不上時 applyFeedPos 退回捲動位置，瀏覽器自己夾在頁尾）
          if (restore && r && r.ok) {
            const got = (r.results || []).slice();
            const seen = new Set(got.map((d) => d && d.id));
            let cursor = r.nextPageCursor || null;
            while (cursor && got.length < restore.limit) {
              let more;
              try { more = await PC.listDocuments({ service, creds, query: Object.assign({}, cfg.query, { pageCursor: cursor }) }); } catch (_) { more = null; }
              if (gen !== loadGen) return;
              if (!more || !more.ok) break;
              const added = (more.results || []).filter((d) => d && !seen.has(d.id));
              for (const d of added) seen.add(d.id);
              paging.tail = paging.tail.concat(added);
              got.push(...added);
              cursor = more.nextPageCursor || null;
              if (!added.length) break; // 伺服器一直回同一頁：不空轉
            }
            restoreTail = { cursor };
          }
          if (restore && restoring) restoring.final = true; // 網路結果到了（成功或失敗）：這次畫的就是定案
          freshArrived = true;
          if (!r || !r.ok) {
            fail(archiveErrorMessage(r, _t('更新清單')), archiveErrorMessage(r, _t('載入')));
            return;
          }
          // v3.1.0：整頁（最多 100 篇）留著給「載入更多」，快取與「沒變不重畫」的比對只看第一屏
          // D-02：背景更新時清單已經用「載入更多」翻過頁——第一頁用新的，後面幾頁沿用（去掉已經出現在
          // 第一頁的），cursor 維持在原本翻到的地方
          const firstPage = r.results || [];
          const keepTail = (refresh || !!restoreTail) && paging.tail.length > 0;
          const firstIds = keepTail ? new Set(firstPage.map((d) => d && d.id)) : null;
          if (keepTail) paging.tail = paging.tail.filter((d) => d && !firstIds.has(d.id));
          const all = keepTail ? firstPage.concat(paging.tail) : firstPage;
          const docs = firstPage.slice(0, FEED_CACHE_ITEMS);
          const hadMore = !!paging.cursor;
          if (restoreTail) paging.cursor = restoreTail.cursor;
          else if (!keepTail) paging.cursor = r.nextPageCursor || null;
          if (cfg.subview) { subCount = typeof r.count === 'number' ? r.count : null; renderHeadCount(); }
          if (useCache) RC.writeFeed(local, account, listKey, docs, FEED_CACHE_ITEMS);
          scheduleOffline(cfg, docs);
          if (cachedSig !== null && RC.feedSignature(docs) === cachedSig && all.length <= MAX_ITEMS && !paging.cursor) return; // 沒變，不重畫
          // review 2026-12-03 D-03：背景更新拿「畫面上那份」比，一樣就不重畫。上面那行多帶的
          // `all.length <= MAX_ITEMS && !paging.cursor` 是給第一次載入用的（快取只有第一屏、要把整份交給
          // 「載入更多」），背景更新共用同一行的結果是：分頁超過 10 篇（幾乎一定）時，每 60 秒、每次
          // 回前景都清空重建全部卡片——手指正按著的卡片被換掉，長按選單開在已脫離畫面的舊卡片上。
          // 比的是伺服器回來的整筆資料（不是 feedSignature：它不含閱讀進度，D-04），任何欄位變了都重畫
          if (refresh && sameAsShown(all, cfg) && hadMore === !!paging.cursor) return;
          if (refresh) {
            paging.limit = Math.max(paging.limit, MAX_ITEMS);
            // 不在頁頂：新文章插在上面時多畫同樣篇數，原本畫面上的卡片不被擠到「載入更多」後面，頁面才有空間捲回原位
            if (scrolledAway()) {
              const prev = new Set(Array.from(listEl.querySelectorAll('.jr-card[data-doc-id]')).map((c) => c.getAttribute('data-doc-id')));
              paging.limit += all.slice(0, paging.limit).filter((d) => d && !prev.has(String(d.id))).length;
            }
            keepAnchor(() => showDocs(all, cfg));
            return;
          }
          showDocs(all, cfg);
        }, (err) => {
          if (gen !== loadGen) return; // 過期回應丟棄（同上）
          freshArrived = true;
          // list fetch reject（iOS 偶發）：surface 出來，不要卡在「載入中…」
          const detail = String(err && err.message || err);
          if (offline()) { fail(_t('沒有網路連線，更新清單失敗'), _t('沒有網路連線，載入失敗')); return; }
          fail(_t('更新清單失敗：{detail}', { detail }), _t('載入失敗：{detail}', { detail }));
        }).then(() => {
          if (!restore) return;
          // v3.23.0：接回位置到此為止（等 fail 那條「改畫快取」跑完）。之後的重畫（背景更新、封存卡片、
          // 載入更多）不再對位置——不然錨點那張卡被封存時會被拉回舊的捲動位置
          global.setTimeout(() => {
            if (gen !== loadGen || !restoring) return;
            restoring.final = true;
            applyFeedPos(); // 「清單沒變不重畫」那條路沒經過 showDocs，這裡補對一次
            settleFeedPos(gen);
          }, 0);
        });
      }

      // v3.14.0：Progress 分頁鈕長按（觸控、滑鼠都算，LONG_PRESS_MS）或右鍵＝切換「隱藏封存的文章」。
      // 長按放手補發的 click 吞掉（不當成點分頁）；Android 長按另送 contextmenu，剛切過就只吞掉。
      // 切完：提示目前狀態；正在看這個分頁就用畫面上那份重畫（不重抓），不在就切過去
      function toggleArchiveHidden(btn, tab) {
        hideArchive = !hideArchive;
        try { global.localStorage.setItem(HIDE_ARCHIVE_KEY, hideArchive ? '1' : '0'); } catch (_) { /* 私密模式：只在這頁有效 */ }
        btn.classList.toggle('is-filtered', hideArchive);
        toast(hideArchive ? _t('{tab}：已隱藏封存的文章', { tab: tab.label }) : _t('{tab}：顯示封存的文章', { tab: tab.label }), 'info');
        const onIt = currentTab === tab && !(lib && lib.isSearching());
        if (onIt && shown && shown.cfg === tab) showDocs(shown.all, tab);
        else selectTab(tab);
      }
      function attachArchiveToggle(btn, tab) {
        btn.title = _t('長按：顯示或隱藏封存的文章');
        btn.classList.toggle('is-filtered', hideArchive);
        let lp = null;
        let firedAt = 0;
        const clear = () => { if (lp && lp.timer) global.clearTimeout(lp.timer); lp = null; };
        btn.addEventListener('pointerdown', (e) => {
          if (e.isPrimary === false || (e.button != null && e.button !== 0)) return;
          clear();
          lp = { id: e.pointerId, x: e.clientX, y: e.clientY, timer: global.setTimeout(() => {
            lp = null;
            firedAt = Date.now();
            toggleArchiveHidden(btn, tab);
          }, LONG_PRESS_MS) };
        });
        btn.addEventListener('pointermove', (e) => {
          if (!lp || e.pointerId !== lp.id) return;
          if (Math.abs(e.clientX - lp.x) > LONG_PRESS_SLOP_PX || Math.abs(e.clientY - lp.y) > LONG_PRESS_SLOP_PX) clear();
        });
        btn.addEventListener('pointerup', clear);
        btn.addEventListener('pointercancel', clear);
        btn.addEventListener('pointerleave', clear);
        btn.addEventListener('click', (e) => {
          if (Date.now() - firedAt < LONG_PRESS_CLICK_GUARD_MS) { e.preventDefault(); e.stopPropagation(); }
        }, true);
        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          if (Date.now() - firedAt < LONG_PRESS_CLICK_GUARD_MS) return;
          firedAt = Date.now();
          toggleArchiveHidden(btn, tab);
        });
      }

      // v3.19.0：資料夾狀態浮層（Jimmy 2026-12-05「點目前的資料夾名稱，顯示資料夾狀態」）。JReader 的真資料夾
      // （Inbox / Later / Archive；Progress、垃圾桶、子清單不是）才有。兩個入口：
      //   1. 點「正在看的」那個分頁鈕（showFolderStats；搜尋中不算正在看）
      //   2. v3.19.1：分頁鈕右鍵／觸控長按選單的「資料夾狀態」（attachFolderMenu；不必是正在看的分頁、不換分頁）
      const FS = global.__JReadReaderFolderStats || null;
      // 這個分頁有資料夾狀態的話回它的 location，沒有回 null
      function folderStatsLocation(tab) {
        if (!FS || typeof PC.getJReaderFolderStats !== 'function') return null;
        if (typeof PC.supportsLibraryTools !== 'function' || !PC.supportsLibraryTools(service)) return null;
        return FS.locationOfTab(tab);
      }
      function openFolderStats(btn, tab, loc) {
        return FS.open({
          doc, win: global, anchor: btn, title: tab.label,
          load: () => PC.getJReaderFolderStats({ token: creds.token, base: creds.base, location: loc }),
          isOffline: () => !!(typeof PC.isDeviceOffline === 'function' && PC.isDeviceOffline()),
          // 「已下載」只在 App 顯示（離線閱讀是 App 的功能）：文章快取裡目前在這個資料夾的篇數
          offlineCount: isAppPage && RC && typeof RC.openArticleStore === 'function' ? () => RC.openArticleStore().then((store) => {
            if (!store || typeof store.countInLocation !== 'function') return null;
            return store.countInLocation(account, loc).then((n) => { store.close(); return n; });
          }) : null
        });
      }
      // 點分頁鈕。回 true＝這次點擊由浮層接手（開或關），false＝照舊當成換分頁
      function showFolderStats(btn, tab) {
        const loc = folderStatsLocation(tab);
        if (!loc || currentTab !== tab || !btn.classList.contains('is-active') || (lib && lib.isSearching())) return false;
        openFolderStats(btn, tab, loc);
        return true;
      }
      // v3.19.1：資料夾分頁鈕的右鍵選單（Jimmy 2026-12-05「資料夾上按右鍵加入資料夾狀態選項」），目前只有
      // 「資料夾狀態」一項。跟卡片選單同一個元件（openCardMenu）、同一套長按判定：iOS 長按不送 contextmenu，
      // 觸控自己判長按；長按放手補發的 click 吞掉（不當成點分頁），Android 長按另送的 contextmenu 也只吞掉
      function attachFolderMenu(btn, tab) {
        const loc = folderStatsLocation(tab);
        if (!loc) return; // 不是資料夾（或不是 JReader）：右鍵保留瀏覽器原生選單
        const items = [{ kind: 'folderstats', label: _t('資料夾狀態') }];
        const pick = () => {
          if (FS.isOpen(btn)) FS.close(); // 已經開著：重開一次（重抓數字），不要變成關掉
          openFolderStats(btn, tab, loc);
        };
        let lp = null;
        let lpOpenedAt = 0;
        const clear = () => { if (lp && lp.timer) global.clearTimeout(lp.timer); lp = null; };
        btn.addEventListener('pointerdown', (e) => {
          if (e.pointerType !== 'touch' || e.isPrimary === false) return;
          clear();
          const x = e.clientX, y = e.clientY;
          lp = { id: e.pointerId, x, y, timer: global.setTimeout(() => {
            lp = null;
            lpOpenedAt = Date.now();
            openCardMenu(btn, x, y, items, pick);
          }, LONG_PRESS_MS) };
        });
        btn.addEventListener('pointermove', (e) => {
          if (!lp || e.pointerId !== lp.id) return;
          if (Math.abs(e.clientX - lp.x) > LONG_PRESS_SLOP_PX || Math.abs(e.clientY - lp.y) > LONG_PRESS_SLOP_PX) clear();
        });
        btn.addEventListener('pointerup', clear);
        btn.addEventListener('pointercancel', clear);
        btn.addEventListener('click', (e) => {
          if (Date.now() - lpOpenedAt < LONG_PRESS_CLICK_GUARD_MS) { e.preventDefault(); e.stopPropagation(); }
        }, true);
        btn.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          if (Date.now() - lpOpenedAt < LONG_PRESS_CLICK_GUARD_MS) return;
          openCardMenu(btn, e.clientX, e.clientY, items, pick);
        });
      }

      // 換分頁（分頁列點擊、垃圾桶連結、垃圾桶的「返回」共用）：亮對應的分頁鈕、離開搜尋、同步網址、載入
      function selectTab(picked) {
        if (!picked) return;
        if (tabsEl) for (const x of tabsEl.querySelectorAll('.jr-tab')) x.classList.toggle('is-active', x.getAttribute('data-src') === picked.id);
        if (lib && lib.isSearching()) lib.exitSearch(false);
        // 網址同步目前分頁：重新整理 / 上一頁回到這裡時停在同一分頁
        try { global.history.replaceState(null, '', 'reader.html?tab=' + encodeURIComponent(picked.id)); } catch (_) {}
        loadList(picked);
      }

      // v1.6.0：依 FEED_TABS[service] 動態建分頁（取代 reader.html 寫死的三顆）。
      let initialTab = pickInitialTab(tabs, global.location && global.location.search);
      // v3.1.0：?tab=author:… / site:…＝同作者 / 同網域的子清單（文章資訊面板點進來、或從子清單打開的文章退回）
      if (RC && typeof RC.subviewTab === 'function' && typeof PC.supportsLibraryTools === 'function' && PC.supportsLibraryTools(service)) {
        let t = null;
        try { t = new URLSearchParams((global.location && global.location.search) || '').get('tab'); } catch (_) { t = null; }
        const sub = RC.subviewTab(t);
        if (sub) initialTab = sub;
      }
      const tabsEl = doc.getElementById('jr-tabs');
      if (tabsEl) {
        tabsEl.textContent = '';
        tabs.forEach((tab) => {
          if (tab.hidden) return; // v3.1.0：垃圾桶不放分頁列（入口在清單最底部）
          const btn = doc.createElement('button');
          btn.className = 'jr-tab' + (tab === initialTab ? ' is-active' : '');
          btn.type = 'button';
          btn.setAttribute('data-src', tab.id);
          btn.textContent = tab.label;
          if (tab.archiveToggle) attachArchiveToggle(btn, tab);
          attachFolderMenu(btn, tab);
          tabsEl.appendChild(btn);
        });
        if (footEl) {
          tabMoreBtn = doc.createElement('button');
          tabMoreBtn.type = 'button';
          tabMoreBtn.className = 'jr-tab-more';
          tabMoreBtn.title = _t('更多');
          tabMoreBtn.setAttribute('aria-label', _t('更多'));
          tabMoreBtn.setAttribute('aria-haspopup', 'menu');
          tabMoreBtn.setAttribute('aria-expanded', 'false');
          const NS = 'http://www.w3.org/2000/svg';
          const svg = doc.createElementNS(NS, 'svg');
          svg.setAttribute('viewBox', '0 0 24 24');
          svg.setAttribute('class', 'jr-tab-more-icon');
          svg.setAttribute('aria-hidden', 'true');
          for (const cx of [5, 12, 19]) {
            const c = doc.createElementNS(NS, 'circle');
            c.setAttribute('cx', String(cx));
            c.setAttribute('cy', '12');
            c.setAttribute('r', '1.8');
            svg.appendChild(c);
          }
          tabMoreBtn.appendChild(svg);
          tabsEl.appendChild(tabMoreBtn);
          const closeMore = () => {
            if (footEl.hidden) return;
            footEl.hidden = true;
            tabMoreBtn.setAttribute('aria-expanded', 'false');
          };
          const openMore = () => {
            const r = tabMoreBtn.getBoundingClientRect();
            footEl.style.top = Math.round(r.bottom + 6) + 'px';
            footEl.style.right = Math.max(8, Math.round((global.innerWidth || 0) - r.right)) + 'px';
            footEl.hidden = false;
            tabMoreBtn.setAttribute('aria-expanded', 'true');
          };
          tabMoreBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (footEl.hidden) openMore(); else closeMore();
          });
          footEl.addEventListener('click', closeMore);
          doc.addEventListener('pointerdown', (e) => {
            if (footEl.hidden) return;
            const t = e.target;
            if (t && ((footEl.contains && footEl.contains(t)) || (tabMoreBtn.contains && tabMoreBtn.contains(t)))) return;
            closeMore();
          }, true);
          doc.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMore(); });
          global.addEventListener('scroll', closeMore, { passive: true });
          global.addEventListener('resize', closeMore);
          syncMoreBtn = () => {
            const any = Array.prototype.some.call(footEl.children, (c) => !c.hidden);
            tabMoreBtn.hidden = !any;
            if (!any) closeMore();
          };
          syncMoreBtn();
        }
        tabsEl.addEventListener('click', (e) => {
          const t = e.target && e.target.closest && e.target.closest('.jr-tab');
          if (!t) return;
          const picked = tabs.find((tb) => tb.id === t.getAttribute('data-src'));
          // v3.19.0：點「目前所在」的資料夾分頁鈕＝開資料夾狀態浮層（reader-folder-stats.js；JReader 的
          // Inbox / Later / Archive）。清單照舊在背景更新一次（原本點目前分頁＝重新載入，這個習慣不拿掉）
          if (picked && showFolderStats(t, picked)) { loadList(picked, { refresh: true }); return; }
          if (FS) FS.close();
          selectTab(picked);
        });
      }

      // v3.1.0：JReader 書庫工具列（搜尋 / 貼網址 / 標籤）
      const LIB = global.__JReadReaderLibrary;
      if (LIB && tabsEl && listEl && typeof PC.supportsLibraryTools === 'function' && PC.supportsLibraryTools(service)) {
        const selectTab = (id) => {
          const btn = tabsEl.querySelector('.jr-tab[data-src="' + id + '"]');
          if (btn) btn.click();
        };
        lib = LIB.attach({
          doc, win: global, PC, service, creds, toast, listEl, tabsEl, msgEl, showMsg, hideMsg, createCard,
          attachResultMenu,
          // v3.8.0：AI 搜尋用設定頁的 AI 設定（跟送出時的摘要同一份；v3.13.0 起四家供應商，
          // popup-core resolveAiConfig 解析）。網頁版沒有 browser.storage＝null，只能用 JReader 總覽頁存的
          getAiConfig: () => (typeof browser !== 'undefined' && browser.storage && browser.storage.sync && typeof PC.resolveAiConfig === 'function'
            ? Promise.resolve(browser.storage.sync.get(PC.AI_SETTINGS_DEFAULTS)).then((r) => PC.resolveAiConfig(r || {}))
            : null),
          // v3.4.10：搜尋結果的所在資料夾同步給文章快取（同 showDocs）
          noteDocs: (docs) => { if (RC && typeof RC.noteLocations === 'function') RC.noteLocations(account, docs); },
          currentTabId: () => (currentTab ? currentTab.id : null),
          switchTab: selectTab,
          // 離開搜尋：回到開始搜尋時的分頁，網址從 tab=search 換回那個分頁（重新整理才不會又叫回搜尋）
          onViewChange: () => { if (selectHook) selectHook.exit(); },
          reload: () => {
            const t = currentTab || initialTab;
            try { global.history.replaceState(null, '', 'reader.html?tab=' + encodeURIComponent(t.id)); } catch (_) {}
            return loadList(t);
          },
          // 背景更新目前的分頁清單（貼網址抓完時）：不清畫面、不離開多選（refresh 模式）
          refreshView: () => loadList(currentTab || initialTab, { refresh: true }),
          // review 2026-12-03 D-05：搜尋接手清單＝換一份清單，tabGen 也要前進——進行中的卡片動作晚回來時
          // 才不會把原分頁的卡片插回搜尋結果、或把「找不到」蓋成「目前沒有文章」
          cancelPending: () => { loadGen++; tabGen++; }
        });
      }

      attachKeyboardNav(listEl, doc);

      // v3.1.0：清單多選（JReader；reader-select.js）
      const SEL = global.__JReadReaderSelect;
      if (SEL && lib) {
        let batchIds = null; // 剛做完批次動作的 id：AI 搜尋畫面只重抓這幾篇（D-09）
        selectHook = SEL.attach({
          doc, win: global, listEl, PC, creds, toast,
          keepDays: () => keepDays,
          getView: () => {
            if (lib.isSearching()) return { kind: 'search' };
            const t = currentTab || initialTab;
            if (t.trash) return { kind: 'trash' };
            if (t.subview || (t.query && t.query.inProgress)) return { kind: 'sub' };
            return { kind: 'tab', location: t.query && t.query.location };
          },
          refresh: () => {
            const ids = batchIds; batchIds = null;
            return lib.isSearching() ? lib.refreshSearch(ids) : loadList(currentTab || initialTab);
          },
          invalidate: async (ids, req, r) => {
            // review 2026-12-03 D-01：多選批次成功後伺服器已是事實，先前卡片動作留下的遮罩一併作廢
            for (const id of ids) { removedIds.delete(id); removedIds.delete(String(id)); }
            batchIds = ids.slice();
            if (!RC) return;
            // v3.4.10：批次搬資料夾成功 → 文章快取記新位置
            if (req && req.action === 'move' && typeof RC.noteLocations === 'function') {
              RC.noteLocations(account, ids.map((id) => ({ id, location: req.location })));
            }
            if (!(r && r.queued)) await RC.removeFromFeed(local, account, ids);
          }
        });
      }

      // v3.7.14：卡片右鍵「文章資訊」（Jimmy 2026-11-28）。同一個面板（reader-info.js）以 feed 模式開：一次一個，
      // 開另一篇先拆掉舊的。面板裡搬資料夾 / 刪除 / 還原成功後比照卡片動作記進 removedIds（該離開的分頁藏起來）、
      // 用畫面上那份清單重畫一次，再背景更新；搜尋中就重跑搜尋
      const INFO_MOD = global.__JReadReaderInfo;
      if (INFO_MOD && typeof INFO_MOD.attach === 'function' && typeof PC.supportsLibraryTools === 'function' && PC.supportsLibraryTools(service)) {
        let infoPanel = null;
        const META_PATCH_KEYS = ['title', 'author', 'site_name', 'published_date', 'image_url', 'summary', 'updated_at'];
        const pickMeta = (d) => { const p = {}; for (const k of META_PATCH_KEYS) if (k in d) p[k] = d[k]; return p; };
        const onInfoChanged = (ev) => {
          const d = ev && ev.doc;
          if (!d || d.id == null) return;
          if (lib && lib.isSearching()) { lib.refreshSearch([d.id]); return; }
          const trashCfg = tabs.find((t) => t.trash);
          const cfg = currentTab || initialTab;
          if (ev.kind === 'trash') removedIds.set(d.id, trashCfg ? EXCEPT_PREFIX + scopeKeyFor(trashCfg) : '*');
          else if (ev.kind === 'purge') removedIds.set(d.id, '*');
          else if (ev.kind === 'restore') { if (cfg && cfg.trash) removedIds.set(d.id, scopeKeyFor(cfg)); }
          else if (ev.kind === 'move' && ev.location) removedIds.set(d.id, LEFT_FOR_PREFIX + ev.location);
          if (shown && shown.cfg === cfg) {
            // v3.8.3：設為已閱讀（kind 'progress'）＝清單這份資料的進度改成 100%（v3.20.0 起卡片畫進度：重畫後變成 ✓；右鍵選單在「設為已閱讀／設為未讀」之間切換也看它）
            // v3.13.1：產生摘要（kind 'summary'）＝卡片的摘要換新
            // v3.14.0：編輯文章資訊（kind 'meta'）＝卡片的標題、作者、網站、日期、封面、摘要換新
            const patch = ev.kind === 'move' ? { location: ev.location } : ev.kind === 'progress' ? { reading_progress: d.reading_progress }
              : ev.kind === 'summary' ? { summary: d.summary }
                : ev.kind === 'meta' ? pickMeta(d) : null;
            showDocs(shown.all.map((x) => (x && String(x.id) === String(d.id) && patch ? Object.assign({}, x, patch) : x)), cfg);
          }
          loadList(cfg, { refresh: true, silent: true });
        };
        infoHook = {
          isOpen: () => !!(infoPanel && infoPanel.isOpen()),
          open: (d) => {
            if (infoPanel) { try { infoPanel.destroy(); } catch (_) { /* 舊面板拆不掉不影響新的 */ } infoPanel = null; }
            const t = currentTab || initialTab;
            try {
              infoPanel = INFO_MOD.attach({
                doc, win: global, NS: global.__JRead, PC, service, creds, docData: Object.assign({}, d), container: null,
                tab: t && t.id, toast, feed: true, onChanged: onInfoChanged
              });
            } catch (_) { infoPanel = null; }
            if (infoPanel) infoPanel.open();
          }
        };
      }

      // v3.8.5：卡片右鍵「設為已閱讀」＝閱讀進度寫成 1（PC.updateReadingProgress，與位置記憶寫回、文章資訊面板同一支）。
      // 分頁清單、搜尋結果、同作者 / 同網域、AI 結果的卡片都經 attachContextMenu，一起有。垃圾桶裡的、已經讀完的不列。
      // 成功：清單快取拿掉這篇；搜尋中重跑查詢（AI 對話不重問）；分頁清單用畫面上那份重畫再背景更新（Progress 分頁會依伺服器結果增減）
      if (typeof PC.supportsProgressWrite === 'function' && PC.supportsProgressWrite(service) && typeof PC.updateReadingProgress === 'function') {
        // v3.17.0：讀完（RC.isReadDone，≥ 0.98）的列「設為未讀」（寫 0），沒讀完的列「設為已閱讀」（寫 1）
        const readDone = (d) => (RC && typeof RC.isReadDone === 'function' ? RC.isReadDone(d.reading_progress) : Number(d.reading_progress) >= 0.98);
        markReadHook = {
          can: (d, kind) => {
            if (!d || d.id == null || d.deleted_at) return false;
            if (kind === 'markread') return !readDone(d);
            if (kind === 'markunread') return readDone(d);
            return true;
          },
          run: async (d, card, kind) => {
            const unread = kind === 'markunread';
            const target = unread ? 0 : 1;
            if (card) card.classList.add('is-busy');
            let r;
            try { r = await PC.updateReadingProgress({ service, creds, id: String(d.id), progress: target }); } catch (_) { r = null; }
            if (card) card.classList.remove('is-busy');
            if (!r || !r.ok) { toast(archiveErrorMessage(r, unread ? _t('設為未讀') : _t('設為已閱讀')), 'error'); return; }
            d.reading_progress = target;
            if (RC && !r.queued) { try { await RC.removeFromFeed(local, account, d.id); } catch (_) {} }
            toast(doneMsg(r, unread ? DONE.unread : DONE.read), 'success');
            if (lib && lib.isSearching()) { if (!(typeof lib.isAiMode === 'function' && lib.isAiMode())) lib.refreshSearch(); return; }
            const cfg = currentTab || initialTab;
            if (shown && shown.cfg === cfg) {
              showDocs(shown.all.map((x) => (x && String(x.id) === String(d.id) ? Object.assign({}, x, { reading_progress: target }) : x)), cfg);
            }
            loadList(cfg, { refresh: true, silent: true });
          }
        };
      }

      // 有新文章時自動更新清單（2026-11-25 JReader 交接單 prompt-for-jread-feed-auto-refresh）：
      // 別台裝置存的、RSS / Raindrop 推進來的文章，不用手動重新整理就出現。
      //   - 回到前景（visibilitychange → visible、window focus）：距上次載入 ≥ AUTO_MIN_GAP_MS 才更新
      //   - 定時（只有 JReader）：頁面可見時每 AUTO_INTERVAL_MS 一次，隱藏就停掉計時器。Readwise list API
      //     有速率限制（約每分鐘 20 次），Instapaper 比照，只做回前景更新
      //   - 搜尋中 / 多選中 / 確認框或右鍵選單開著 / 卡片動作或貼網址抓取進行中 / 載入更多中 / 剛捲動過
      //     先不更新，每 AUTO_RETRY_MS 看一次，狀態結束補一次
      // 走同一條背景更新（loadList refresh）：不清畫面、簽章沒變不重畫、不在頁頂保住目前的卡片；失敗不跳 toast
      const AUTO_MIN_GAP_MS = 30 * 1000;
      const AUTO_INTERVAL_MS = 60 * 1000;
      const AUTO_SCROLL_IDLE_MS = 2000;
      const AUTO_RETRY_MS = 2000;
      let lastScrollAt = 0;
      let autoWanted = false;
      let autoRetryTimer = null;
      let autoTimer = null;
      function autoBlocked() {
        if (doc.hidden) return 'hidden';
        if (lib && lib.isSearching()) return 'search';
        if (selectHook && selectHook.isActive()) return 'select';
        if (DIALOG_MOD && typeof DIALOG_MOD.isOpen === 'function' && DIALOG_MOD.isOpen()) return 'dialog';
        if (openMenu) return 'menu';
        if (infoHook && infoHook.isOpen()) return 'info';
        if (actionsInFlight > 0 || (lib && typeof lib.hasPending === 'function' && lib.hasPending())) return 'busy';
        if (paging.loading) return 'paging';
        if (Date.now() - lastScrollAt < AUTO_SCROLL_IDLE_MS) return 'scroll';
        return '';
      }
      function autoRefresh() {
        autoWanted = true;
        if (autoRetryTimer) return;
        const why = autoBlocked();
        if (why === 'hidden') return; // 回到前景時補
        if (why) {
          autoRetryTimer = global.setTimeout(() => { autoRetryTimer = null; if (autoWanted) autoRefresh(); }, AUTO_RETRY_MS);
          return;
        }
        autoWanted = false;
        loadList(currentTab || initialTab, { refresh: true, silent: true });
      }
      function onForeground() {
        if (doc.hidden) return;
        if (autoWanted || Date.now() - lastLoadAt >= AUTO_MIN_GAP_MS) autoRefresh();
      }
      function syncAutoTimer() {
        if (service !== 'jreader') return;
        if (doc.hidden) {
          if (autoTimer) { global.clearInterval(autoTimer); autoTimer = null; }
          return;
        }
        if (!autoTimer) {
          autoTimer = global.setInterval(() => {
            if (!doc.hidden && Date.now() - lastLoadAt >= AUTO_INTERVAL_MS - 1000) autoRefresh();
          }, AUTO_INTERVAL_MS);
        }
      }
      global.addEventListener('scroll', () => { lastScrollAt = Date.now(); }, { passive: true });
      doc.addEventListener('visibilitychange', () => { syncAutoTimer(); onForeground(); });
      global.addEventListener('focus', onForeground);
      syncAutoTimer();

      // v3.23.0：上次離開清單時的位置（讀出就刪；回到的是搜尋畫面也一樣作廢）
      const feedPos = takeFeedPos();
      // ?tab= 指定的分頁，沒指定 = 第一個；?tab=search（搜尋結果點進文章再退出）由工具列叫回查詢
      if (lib && lib.restoreSearch(global.location && global.location.search)) {
        // 從搜尋結果的文章退回：記住開始搜尋時的分頁，之後 Esc 離開搜尋回那裡（一般分頁或同作者 / 同網域子清單）
        let from = null;
        try { from = global.sessionStorage.getItem(LIB.SEARCH_FROM_KEY); } catch (_) { from = null; }
        currentTab = (from && (tabs.find((t) => t.id === from) || (RC && typeof RC.subviewTab === 'function' && RC.subviewTab(from)))) || initialTab;
      }
      else if (isAppPage) loadLocalThumbs().then(() => loadList(initialTab, { restore: feedPos }));
      else loadList(initialTab, { restore: feedPos });
      // v2.2.13：下拉更新入口（iOS App ViewController 的 UIRefreshControl 呼叫）
      // 搜尋中下拉＝重跑這次搜尋，不能把搜尋結果換成分頁清單（2026-11-24 審核 A-1）
      api.refreshCurrent = () => (lib && lib.isSearching() ? lib.refreshSearch() : loadList(currentTab, { refresh: true }));
    }).catch((err) => {
      showMsg(_t('讀取設定失敗：{detail}', { detail: String(err && err.message || err) }), true);
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderFeed = api;
    // 頁面環境：DOM ready 後 init
    if (global.document) {
      if (global.document.readyState === 'loading') {
        global.document.addEventListener('DOMContentLoaded', init);
      } else {
        init();
      }
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
