// JRead — JReader 畫重點（v1.10.0，Jimmy 2026-10-27 需求，只做 Readwise）
//
// Article View（article.html?id=<docId>）內：
//   1. 選取主文文字 → 浮出「畫重點」鈕（或按 H）→ 建 Readwise 重點、主文標 <mark>
//   2. 開文章時把這篇既有的重點（Readwise 網站 / App 畫的）標出來
//   3. 點既有重點 → 浮出「刪除重點」鈕 → 刪 Readwise 重點、拆掉 <mark>
//
// 「顯示既有重點」的資料來源：Readwise v2 export（popup-core exportReaderHighlights），
// 不是 Reader API v3 list——v3 沒有 parent_id 過濾、增量看不到刪除，要對帳只能
// 整批重抓，還跟文章載入共用 20/min 額度（2026-10-27 實測兩輪就把文章載入擠成
// 429）。export 的 book.external_id＝Reader 文件 id，增量（updatedAfter +
// includeDeleted）回「有變動的文章」底下的全部重點 → 整篇替換，刪除自然對帳。
//   - storage.local 快取（readerHighlightCache），開文章先用快取標、背景增量補
//   - 沒快取（第一次 / 換帳號）才全量（577 筆實測 2 頁 ≈ 4.6s，背景跑）
//   - 建立 / 刪除約 6 秒後才反映到 export：本頁的新增 / 刪除記成 local op 保留
//     LOCAL_GRACE_MS，期間的同步結果不能把它蓋回去
//   - 多個 Article View 分頁（2026-11-15 review D-08，刻意不改）：快取是「整包讀進
//     記憶體 → 整包寫回」，每個分頁各持一份，後寫的蓋掉先寫的＝last-writer-wins。
//     被蓋掉的只有另一個分頁的 local op 與 since：since 倒退只會讓下次增量多抓；
//     local op 遺失的那筆重點在 export 延遲（約 6 秒）過後由下一次開文章的增量補
//     回。Readwise 端的資料不受影響，所以不做「寫回前重讀合併」
//
// 定位（anchoring）：用重點文字在主文裡找，不用 highlight_location——那是
// html_content 原始 DOM 的路徑，sanitizeDom 拆殼 / 移除節點後路徑就對不上。比對
// 時去掉所有空白（跨段落的重點 Readwise 存成 "\n\n" 分隔，主文 textContent 段落
// 之間沒有空白），同一段文字出現多次時用 offset 挑最近的那處。export 的重點文字
// 是 Markdown（粗體 `**`、引言 `> `，2026-10-27 實查），先剝語法再比；還對不上
// 才退到「只比字母數字」的寬鬆比對（代價：頭尾標點可能沒標到）。
//
// 純函式 dual export 供 jsdom spec 測；attach() 只在擴充頁環境跑。
//
// v2.6.0 兩層分開（JReader 公開分享頁的唯讀重點）：
//   - 定位＋標記：locateHighlight / applyHighlights / wrapSegments 與 installMarkStyle。
//     不碰 API、不碰 storage，唯讀模式（attachReadOnly）只用這一層
//   - API 同步＋編輯 UI：attach()——export 同步、本機快取、選取後的「畫重點」鈕、H 鍵、
//     點重點出「刪除重點」鈕。標記一律呼叫上一層，定位只有一份實作
(function (global) {
  'use strict';

  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const HL_ATTR = 'data-jread-hl';
  const CACHE_KEY = 'readerHighlightCache';
  // v3.12.0：3＝每筆重點多存畫重點時間、每篇多存文章資訊（meta），給文章重點頁（reader-hl-page.js）用。
  // 舊版快取沒有 meta，版本不符整份作廢、重抓一次全量
  const CACHE_VERSION = 3;
  // 增量的 updatedAfter 往回退一段，吸收用戶端與 Readwise 的時鐘差 + export 的
  // 同步延遲（增量是整篇替換，重抓到同一篇沒有副作用）
  const SINCE_SLACK_MS = 5 * 60 * 1000;
  const LOCAL_GRACE_MS = 3 * 60 * 1000;
  const HOST_ID = '__jread-hl-host';
  const STYLE_ID = '__jread-hl-style';
  const TOAST_ID = 'jread-hl';

  // 段落級元素：跨這些元素的選取在送給 Readwise 時要用換行分隔
  const BLOCK_TAGS = new Set([
    'p', 'div', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5',
    'h6', 'blockquote', 'pre', 'figure', 'figcaption', 'table', 'thead', 'tbody',
    'tfoot', 'tr', 'td', 'th', 'caption', 'section', 'article', 'aside', 'header',
    'footer', 'main', 'nav', 'details', 'summary', 'hr', 'address', 'hgroup'
  ]);
  const WS_RE = /\s/;
  // 寬鬆比對只留字母 / 數字（含 CJK）。不支援 \p{} 的舊引擎退回「非空白非 ASCII
  // 標點」
  let ALNUM_RE;
  try { ALNUM_RE = new RegExp('[\\p{L}\\p{N}]', 'u'); } catch (_) { ALNUM_RE = /[^\s!-\/:-@\[-`{-~]/; }
  const keepNonSpace = (ch) => !WS_RE.test(ch);
  const keepAlnum = (ch) => ALNUM_RE.test(ch);

  // ---- 文字索引 ----------------------------------------------------------

  function textNodes(root) {
    const doc = root.ownerDocument;
    const out = [];
    const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
    let n;
    while ((n = walker.nextNode())) out.push(n);
    return out;
  }

  // 扁平字串（只留 keep 判定為真的字元，預設去空白）+ 每個字元對回 (text node,
  // offset)；raw 是含空白的累計位置，給 offset（Readwise 純文字的字元位置）挑最近
  // 的重複出現處用
  // first：text node → 它在 map 裡的第一個位置（remapIndexAfterWrap 用）
  function buildIndex(root, keep) {
    const k = keep || keepNonSpace;
    let flat = '';
    const map = [];
    const first = new Map();
    let raw = 0;
    for (const node of textNodes(root)) {
      const s = node.data;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (k(ch)) {
          if (!first.has(node)) first.set(node, map.length);
          flat += ch;
          map.push({ node, offset: i, raw: raw + i });
        }
      }
      raw += s.length;
    }
    return { flat, map, keep: k, first };
  }

  // 2026-11-15 review D-10：wrapSegments 切開 text node 之後，把索引裡指向被切節點
  // 的項目改指到切出來的新節點，取代「每標一筆重建整篇索引」（5 萬字 × 44 筆重點
  // 量到 Chromium 53ms、4 倍降速 217ms，幾乎全是重建）。splitText 不改文字內容與
  // 順序，flat / raw 都不變，只有 (node, offset) 要換——結果與重建逐項相同。
  // splits 來自 wrapSegments：{ node, s, e, target, rest }，切完後 node 留 [0, s)、
  // target 是 [s, e)（s 為 0 時 target 就是 node）、rest 是 [e, 尾)（沒切則 null）
  function remapIndexAfterWrap(index, splits) {
    if (!index || !index.first || !splits) return;
    const map = index.map;
    const first = index.first;
    for (const sp of splits) {
      let i = first.get(sp.node);
      if (i === undefined) continue;
      first.delete(sp.node);
      for (; i < map.length && map[i].node === sp.node; i++) {
        const m = map[i];
        const o = m.offset;
        if (o >= sp.e) { m.node = sp.rest; m.offset = o - sp.e; }
        else if (o >= sp.s) { m.node = sp.target; m.offset = o - sp.s; }
        if (!first.has(m.node)) first.set(m.node, i);
      }
    }
  }

  // 找重點文字在主文的位置（needle 用與索引相同的 keep 規則濃縮）。回 { start, end }
  //（flat 座標、end 不含）或 null
  function findMatch(index, content, offsetHint) {
    const k = (index && index.keep) || keepNonSpace;
    const needle = Array.from(String(content || '')).filter(k).join('');
    if (!needle || !index || !index.flat) return null;
    const hits = [];
    let from = 0;
    while (true) {
      const p = index.flat.indexOf(needle, from);
      if (p === -1) break;
      hits.push(p);
      from = p + 1;
    }
    if (!hits.length) return null;
    let best = hits[0];
    if (hits.length > 1 && typeof offsetHint === 'number') {
      let bestDist = Infinity;
      for (const p of hits) {
        const d = Math.abs(index.map[p].raw - offsetHint);
        if (d < bestDist) { bestDist = d; best = p; }
      }
    }
    return { start: best, end: best + needle.length };
  }

  // 選取的這段字是主文裡「同樣文字」的第幾處（review 2026-12-03 E-11）。回 { occurrence（從 0 起算）, total }；
  // 只出現一次或找不到回 null（不必送提示）。比對方式跟 JReader 伺服器的 locateAllInText 對齊：只留字母數字、
  // 小寫、重疊的也各算一處——兩邊數到的處數才會一樣
  function occurrenceOf(root, segs, content) {
    if (!root || !segs || !segs.length) return null;
    const index = buildIndex(root, keepAlnum);
    const flat = index.flat.toLowerCase();
    const needle = Array.from(String(content || '')).filter(keepAlnum).join('').toLowerCase();
    if (!needle || flat.length !== index.flat.length) return null;   // 小寫後長度變了（極少數字元）就不猜
    const hits = [];
    for (let p = flat.indexOf(needle); p >= 0; p = flat.indexOf(needle, p + 1)) hits.push(p);
    if (hits.length < 2) return null;
    // 選取起點落在 flat 的哪裡：起點那個 text node 裡第一個「位置 ≥ 選取起點」的保留字元
    let start = -1;
    for (let i = index.first.has(segs[0].node) ? index.first.get(segs[0].node) : index.map.length; i < index.map.length; i++) {
      const m = index.map[i];
      if (m.node !== segs[0].node) break;
      if (m.offset >= segs[0].s) { start = i; break; }
    }
    if (start < 0) return null;
    let best = 0;
    for (let i = 1; i < hits.length; i++) if (Math.abs(hits[i] - start) < Math.abs(hits[best] - start)) best = i;
    return { occurrence: best, total: hits.length };
  }

  // Readwise export 的 Markdown → 純文字（只處理重點文字實際會出現的語法）
  function markdownToPlain(md) {
    return String(md || '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')               // 圖片
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')             // 連結 → 文字
      .replace(/^[ \t]*(?:>[ \t]?)+/gm, '')                 // 引言
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')                 // 標題
      .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, '')        // 清單
      .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')    // 粗體 / 刪除線
      .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?!\w)/g, '$1$2') // 斜體 *x*
      .replace(/`+/g, '')                                 // 行內程式碼
      .replace(/\\([\\`*_{}\[\]()#+\-.!>])/g, '$1');        // 跳脫字元
  }

  // 找重點在 root 內的位置：原文 → 剝 Markdown → 寬鬆（只比字母數字）。回
  // { index, start, end } 或 null
  // ctx（選用）：{ strict, loose } 索引暫存，applyHighlights 連續定位多筆時共用
  //（D-10）；不給就每次重建
  function locateHighlight(root, h, ctx) {
    const content = String((h && h.content) || '');
    const hint = h && h.highlight_offset;
    const plain = markdownToPlain(content);
    const idx = (ctx && ctx.strict) || buildIndex(root);
    if (ctx) ctx.strict = idx;
    let m = findMatch(idx, content, hint);
    if (!m && plain !== content) m = findMatch(idx, plain, hint);
    if (m) return { index: idx, start: m.start, end: m.end };
    const loose = (ctx && ctx.loose) || buildIndex(root, keepAlnum);
    if (ctx) ctx.loose = loose;
    m = findMatch(loose, plain, hint);
    return m ? { index: loose, start: m.start, end: m.end } : null;
  }

  // flat 範圍 → 逐 text node 的 { node, s, e } 片段（同一節點合併成一段）
  function segmentsForFlatRange(index, start, end) {
    const segs = [];
    for (let i = start; i < end; i++) {
      const m = index.map[i];
      const last = segs[segs.length - 1];
      if (last && last.node === m.node) last.e = m.offset + 1;
      else segs.push({ node: m.node, s: m.offset, e: m.offset + 1 });
    }
    return segs;
  }

  // 選取範圍 → 落在 root 內的 text node 片段（選取超出 root 的部分自動略過）
  // v3.27.0：範圍 ↔ 字元位置。重套版面會拆掉再合併文字節點（styler.restore 的 normalize），原本的 Range 會被收成
  // 一個點——先記成 root 內的字元位置，換好版面再找回來。文字對不上（版面多 / 少了字）就用最近的同一段文字
  function saveRange(root, range) {
    const pre = root.ownerDocument.createRange();
    pre.selectNodeContents(root);
    try { pre.setEnd(range.startContainer, range.startOffset); } catch (_) { return null; }
    const text = range.toString();
    return text ? { start: pre.toString().length, text } : null;
  }
  function restoreRange(root, saved) {
    if (!saved) return null;
    const full = root.textContent || '';
    let start = saved.start;
    if (full.substr(start, saved.text.length) !== saved.text) {
      let best = -1;
      for (let i = full.indexOf(saved.text); i !== -1; i = full.indexOf(saved.text, i + 1)) {
        if (best === -1 || Math.abs(i - saved.start) < Math.abs(best - saved.start)) best = i;
      }
      if (best === -1) return null;
      start = best;
    }
    const end = start + saved.text.length;
    const doc = root.ownerDocument;
    const range = doc.createRange();
    const walk = doc.createTreeWalker(root, 4 /* SHOW_TEXT */);
    let at = 0;
    let open = false;
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const len = n.data.length;
      if (!open && start < at + len) { range.setStart(n, start - at); open = true; }
      if (open && end <= at + len) { range.setEnd(n, end - at); return range; }
      at += len;
    }
    return null;
  }

  function segmentsInRange(root, range) {
    const segs = [];
    if (!root || !range) return segs;
    for (const node of textNodes(root)) {
      if (!range.intersectsNode(node)) continue;
      let s = 0;
      let e = node.data.length;
      if (node === range.startContainer) s = range.startOffset;
      if (node === range.endContainer) e = range.endOffset;
      if (e > s) segs.push({ node, s, e });
    }
    return segs;
  }

  // 選取頭尾的標點 / 空白修掉（v2.4.1，Jimmy 2026-11-08 回報「反白跟畫出來的重點差
  // 一個字」，Chrome / Safari / iOS 都有）。根因：全形「。」「，」的字形墨跡在字框
  // 左側、右半是空白，看起來是「句號跟下一個字之間的空隙」；從這塊空隙開始拖選，
  // 只要落在字框左半，瀏覽器就把起點放在標點之前（Chromium / WebKit 都按字框中線
  // 判定，2026-11-08 probe 實測 45% 處 → 含句號、55% → 不含）。Readwise 上存成
  //「。他過去…」、主文也從句號開始標。
  // 結構規則：重點開頭不會是收尾標點（句號、逗號、右括號、右引號），結尾不會是開頭
  // 標點（左括號、左引號）——修掉這些。ASCII 引號 ' " 開閉同形、無法判定，不動。
  const LEAD_TRIM_RE = /[\s。．，、；：！？)\]}）］｝」』】〕〉》〗〙〛,.;:!?]/;
  const TRAIL_TRIM_RE = /[\s(\[{（［｛「『【〔〈《〖〘〚]/;

  function trimSegmentEdges(segs) {
    const out = (segs || []).map(seg => ({ node: seg.node, s: seg.s, e: seg.e }));
    while (out.length) {
      const seg = out[0];
      while (seg.s < seg.e && LEAD_TRIM_RE.test(seg.node.data[seg.s])) seg.s++;
      if (seg.s < seg.e) break;
      out.shift();
    }
    while (out.length) {
      const seg = out[out.length - 1];
      while (seg.e > seg.s && TRAIL_TRIM_RE.test(seg.node.data[seg.e - 1])) seg.e--;
      if (seg.e > seg.s) break;
      out.pop();
    }
    return out;
  }

  function blockOf(node, root) {
    let el = node.parentNode;
    while (el && el !== root) {
      if (el.nodeType === 1 && BLOCK_TAGS.has(el.localName)) return el;
      el = el.parentNode;
    }
    return root;
  }

  function hasBrBetween(a, b) {
    const doc = a.node.ownerDocument;
    try {
      const r = doc.createRange();
      r.setStart(a.node, a.e);
      r.setEnd(b.node, b.s);
      return !!r.cloneContents().querySelector('br');
    } catch (_) { return false; }
  }

  // 片段 → 送給 Readwise 的文字。跨段落 / <br> 補換行（Readwise 原文在那裡有換行，
  // 直接接起來會 400「Text not found」，2026-10-27 實測）
  function segmentsToText(segs, root) {
    let out = '';
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (i > 0) {
        const prev = segs[i - 1];
        if (blockOf(prev.node, root) !== blockOf(seg.node, root)) out += '\n\n';
        else if (hasBrBetween(prev, seg)) out += '\n';
      }
      out += seg.node.data.slice(seg.s, seg.e);
    }
    return out.trim();
  }

  // v3.6.0：文件裡的重點依出現順序 → [{ id, text }]（Textshot 左右切換用）。同一個重點跨段落時段落之間補換行
  function highlightItems(root) {
    const out = [];
    if (!root) return out;
    for (const id of markedIds(root)) {
      let text = '';
      let prevBlock = null;
      for (const m of marksFor(root, id)) {
        const b = blockOf(m, root);
        if (prevBlock && b !== prevBlock) text = text.replace(/\s+$/, '') + '\n';
        text += m.textContent;
        prevBlock = b;
      }
      text = text.replace(/[ \t]+\n/g, '\n').trim();
      if (text) out.push({ id, text });
    }
    return out;
  }

  function isMarked(node) {
    let el = node.parentNode;
    while (el) {
      if (el.nodeType === 1 && el.hasAttribute && el.hasAttribute(HL_ATTR)) return true;
      el = el.parentNode;
    }
    return false;
  }

  // 選取的非空白文字是否已全部在既有重點內（防重複建立——Readwise 對同一段重送
  // 會再建一筆，不會去重）
  function segmentsAllMarked(segs) {
    let any = false;
    for (const seg of segs) {
      const text = seg.node.data.slice(seg.s, seg.e);
      if (!text.trim()) continue;
      any = true;
      if (!isMarked(seg.node)) return false;
    }
    return any;
  }

  // 片段包成 <mark data-jread-hl="id">。純空白片段不包（多半是區塊之間的縮排
  // 換行，包在 <ul> / <tr> 底下是不合法結構）
  // splits（選用）：傳陣列進來會收到每次切割的記錄，給 remapIndexAfterWrap 用
  function wrapSegments(segs, id, splits) {
    const marks = [];
    for (const seg of segs) {
      const node = seg.node;
      if (!node.parentNode) continue;
      const text = node.data.slice(seg.s, seg.e);
      if (!text.trim()) continue;
      let target = node;
      if (seg.s > 0) target = target.splitText(seg.s);
      let rest = null;
      if (seg.e - seg.s < target.data.length) rest = target.splitText(seg.e - seg.s);
      if (splits) splits.push({ node, s: seg.s, e: seg.e, target, rest });
      const mark = node.ownerDocument.createElement('mark');
      mark.setAttribute(HL_ATTR, id);
      target.parentNode.insertBefore(mark, target);
      mark.appendChild(target);
      marks.push(mark);
    }
    return marks;
  }

  function markedIds(root) {
    const ids = new Set();
    for (const m of root.querySelectorAll('mark[' + HL_ATTR + ']')) ids.add(m.getAttribute(HL_ATTR));
    return ids;
  }

  function marksFor(root, id) {
    return Array.from(root.querySelectorAll('mark[' + HL_ATTR + ']'))
      .filter(m => m.getAttribute(HL_ATTR) === id);
  }

  // 拆掉某個重點的 <mark>、合併被切開的 text node。回拆掉的數量
  function unwrapHighlight(root, id) {
    const marks = marksFor(root, id);
    const parents = new Set();
    for (const m of marks) {
      const p = m.parentNode;
      if (!p) continue;
      while (m.firstChild) p.insertBefore(m.firstChild, m);
      p.removeChild(m);
      parents.add(p);
    }
    for (const p of parents) { try { p.normalize(); } catch (_) {} }
    return marks.length;
  }

  // v2.6.0：host 提供的重點清單 → 本檔的內部形狀 { id, content, highlight_offset }。
  // Host 合約（SPEC「Host 合約」）的欄位是 { id, text, offset }；內部形狀也照收（同一份
  // 清單可直接來自 export 快取）。id 轉字串；沒有 id 或文字的略過
  function normalizeHighlightList(list) {
    const out = [];
    for (const h of Array.isArray(list) ? list : []) {
      if (!h || h.id == null || h.id === '') continue;
      const content = typeof h.text === 'string' ? h.text : (typeof h.content === 'string' ? h.content : '');
      if (!content.trim()) continue;
      const off = typeof h.offset === 'number' ? h.offset
        : (typeof h.highlight_offset === 'number' ? h.highlight_offset : null);
      out.push({ id: String(h.id), content, highlight_offset: off });
    }
    return out;
  }

  // 把一組重點標到 root 上（已標過的 id 跳過）。回成功標上的 id 陣列
  function applyHighlights(root, highlights) {
    const done = [];
    const existing = markedIds(root);
    // D-10：索引整輪共用一份；每標一筆 text node 被切開，改用 remapIndexAfterWrap
    // 把索引對到新節點，不重建。前提是這個迴圈期間只有 wrapSegments 動 root（同步
    // 迴圈、沒有 await）
    const ctx = { strict: null, loose: null };
    for (const h of highlights || []) {
      if (!h || !h.id || existing.has(h.id)) continue;
      const loc = locateHighlight(root, h, ctx);
      if (!loc) continue;
      const splits = [];
      const marks = wrapSegments(segmentsForFlatRange(loc.index, loc.start, loc.end), h.id, splits);
      remapIndexAfterWrap(ctx.strict, splits);
      remapIndexAfterWrap(ctx.loose, splits);
      if (marks.length) { done.push(h.id); existing.add(h.id); }
    }
    return done;
  }

  // 對帳：拆掉清單裡已經沒有的重點、補標新的
  function reconcileHighlights(root, highlights) {
    const want = new Set((highlights || []).map(h => h && h.id).filter(Boolean));
    let removed = 0;
    for (const id of markedIds(root)) {
      if (!want.has(id)) removed += unwrapHighlight(root, id) ? 1 : 0;
    }
    const added = applyHighlights(root, highlights);
    return { removed, added: added.length };
  }

  // ---- 快取（storage.local readerHighlightCache）--------------------------
  // { v, account, since, docs: { <文件 id>: [[重點 id, 文字, offset, 畫重點時間 ISO], ...] },
  //   meta: { <文件 id>: { title, author, site_name, source_url, image_url, summary, note,
  //                        published_date, saved_at, trashed_at } },   ← v3.12.0（popup-core exportBookMeta）
  //   local: { <重點 id>: { t, op:'add'|'del', doc, entry } } }
  // 文章頁與文章重點頁讀寫同一份（單一資料源）：文章頁增量同步、重點頁開啟時全量同步
  // account = token 的雜湊：換帳號 / 換 token 時整份作廢（不存 token 本身）
  // since = 上次同步「開始」的用戶端時間（下次增量從這裡往回退 SINCE_SLACK_MS）

  function accountKey(token) {
    const s = String(token || '').trim();
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return 'a' + h.toString(16) + '-' + s.length;
  }

  // review 2026-12-03 E-01：快取的帳號 key 只有這一個算法（文章頁 attach、重點頁 readStoredCache /
  // syncAllHighlights 共用）。換後端網址＝換帳號：key 納入 base（readwise 沒有 base，key 與舊版相同）
  function cacheAccountKey(token, base) {
    return accountKey(base ? token + '|' + base : token);
  }

  function emptyCache(account) {
    return { v: CACHE_VERSION, account, since: '', docs: {}, meta: {}, local: {} };
  }

  function cacheUsable(cache, account) {
    return !!(cache && cache.v === CACHE_VERSION && cache.account === account &&
      cache.since && cache.docs && typeof cache.docs === 'object');
  }

  function liveEntries(list) {
    return (list || []).filter(h => h && h.id && !h.deleted).map(h => [h.id, h.content, h.offset, h.createdAt || null]);
  }

  // 全量結果 → 新快取（local op 由呼叫端另外接上）。exportMeta＝export 回的文章資訊（v3.12.0）
  function cacheFromExport(exportDocs, account, startedAt, exportMeta) {
    const c = emptyCache(account);
    c.since = new Date(startedAt).toISOString();
    for (const docId of Object.keys(exportDocs || {})) {
      const live = liveEntries(exportDocs[docId]);
      if (!live.length) continue;
      c.docs[docId] = live;
      if (exportMeta && exportMeta[docId]) c.meta[docId] = exportMeta[docId];
    }
    return c;
  }

  // 增量結果 → 有出現的文章整篇替換（增量回的是該篇全部重點，含已刪除）；文章資訊一起換新
  function mergeExport(cache, exportDocs, startedAt, exportMeta) {
    const docs = Object.assign({}, cache.docs);
    const meta = Object.assign({}, cache.meta);
    for (const docId of Object.keys(exportDocs || {})) {
      const live = liveEntries(exportDocs[docId]);
      if (live.length) {
        docs[docId] = live;
        if (exportMeta && exportMeta[docId]) meta[docId] = exportMeta[docId];
      } else {
        delete docs[docId];
        delete meta[docId];
      }
    }
    return Object.assign({}, cache, { docs, meta, since: new Date(startedAt).toISOString() });
  }

  // 本頁剛做的新增 / 刪除蓋回同步結果（export 還沒反映前不能被蓋掉）；過期的丟掉
  function applyLocalOps(cache, now) {
    const docs = Object.assign({}, cache.docs);
    const local = {};
    for (const id of Object.keys(cache.local || {})) {
      const op = cache.local[id];
      if (!op || !(now - op.t < LOCAL_GRACE_MS)) continue;
      local[id] = op;
      const list = (docs[op.doc] || []).filter(e => e[0] !== id);
      if (op.op === 'add' && op.entry) list.push(op.entry);
      if (list.length) docs[op.doc] = list;
      else delete docs[op.doc];
    }
    return Object.assign({}, cache, { docs, local });
  }

  function cacheAdd(cache, docId, h, now) {
    const entry = [h.id, h.content, h.offset == null ? null : h.offset, new Date(now).toISOString()];
    const local = Object.assign({}, cache.local, { [h.id]: { t: now, op: 'add', doc: docId, entry } });
    return applyLocalOps(Object.assign({}, cache, { local }), now);
  }

  function cacheRemove(cache, docId, id, now) {
    const local = Object.assign({}, cache.local, { [id]: { t: now, op: 'del', doc: docId } });
    return applyLocalOps(Object.assign({}, cache, { local }), now);
  }

  function highlightsForDoc(cache, docId) {
    const list = cache && cache.docs && cache.docs[docId];
    return (list || []).map(e => ({ id: e[0], content: e[1], highlight_offset: e[2] }));
  }

  // v3.12.0：文章重點頁（reader-hl-page.js）的讀取與同步。跟文章頁同一份快取、同一組純函式（cacheFromExport /
  // applyLocalOps），只差在重點頁每次開啟都做**全量**：增量只回「重點有變動」的文章，文章本身的變動（移到垃圾桶、
  // 改標題、補摘要）不會出現在增量裡；全量才對得到帳（JReader 一次一兩頁、Readwise 577 筆約 4.6 秒，背景跑）。
  // 文章頁在寬限期內畫 / 刪的（local op）照樣蓋回去。永不 reject
  async function readStoredCache(storage, token, base) {
    if (!storage) return null;
    try {
      const got = await storage.get(CACHE_KEY);
      const c = got && got[CACHE_KEY];
      return cacheUsable(c, cacheAccountKey(token, base)) ? c : null;
    } catch (_) { return null; }
  }
  async function syncAllHighlights(o) {
    const opts = o || {};
    const now = opts.now || (() => Date.now());
    const account = cacheAccountKey(opts.token, opts.base);
    const stored = await readStoredCache(opts.storage, opts.token, opts.base);
    const startedAt = now();
    let r = null;
    try { r = await opts.PC.exportReaderHighlights({ token: opts.token, base: opts.base }); } catch (_) { r = null; }
    if (!r || !r.ok) return { ok: false, result: r || { ok: false, error: 'NETWORK' }, cache: stored };
    let next = cacheFromExport(r.docs, account, startedAt, r.meta);
    next.local = Object.assign({}, stored && stored.local);
    next = applyLocalOps(next, now());
    if (opts.storage) { try { await opts.storage.set({ [CACHE_KEY]: next }); } catch (_) { /* 寫不進去下次再抓 */ } }
    return { ok: true, cache: next };
  }

  function incrementalSince(cache) {
    const t = Date.parse(cache && cache.since);
    if (isNaN(t)) return null;
    return new Date(t - SINCE_SLACK_MS).toISOString();
  }

  // ---- 頁面 UI（浮動鈕 + 樣式）--------------------------------------------
  // （PAGE_CSS 屬「定位＋標記」層：唯讀模式也注入同一份，外觀與一般 Article View 相同）

  // 半透明黃底 + 文字色沿用主題：淺色 / 灰 / 米色主題是淡黃底深字、深色主題是暗
  // 橄欖底淺字，四主題一份規則不用跟著 data-theme 切。color 的 !important 要贏
  // styler 主題規則 `[ARTICLE] *:where(...) { color }`（0,1,0）——本規則 (0,1,1)
  const PAGE_CSS = `
mark[${HL_ATTR}] {
  background-color: rgba(255, 213, 0, 0.42) !important;
  background-image: none !important;
  color: inherit !important;
  padding: 0 !important;
  border-radius: 2px;
  cursor: pointer;
  -webkit-box-decoration-break: clone;
  box-decoration-break: clone;
}
mark[${HL_ATTR}][data-jread-hl-active] {
  background-color: rgba(255, 170, 0, 0.6) !important;
}
/* v3.12.0：從文章重點頁點進來跳到的那條，閃一下（reader-article.js jumpToHighlight 加、約 2 秒後拿掉） */
mark[${HL_ATTR}][data-jread-hl-flash] {
  background-color: rgba(255, 150, 0, 0.75) !important;
  box-shadow: 0 0 0 3px rgba(255, 150, 0, 0.45);
}`;
  // 唯讀模式點重點沒有動作，游標不該暗示可點（只改游標，顏色與一般 Article View 相同）
  const READONLY_ATTR = 'data-jread-hl-readonly';
  const READONLY_CSS = `
html[${READONLY_ATTR}] mark[${HL_ATTR}] { cursor: inherit; }`;

  // 注入重點樣式（idempotent）。readOnly：另加唯讀游標規則並在 <html> 標記
  function installMarkStyle(doc, opts) {
    if (!doc) return;
    if (!doc.getElementById(STYLE_ID)) {
      const st = doc.createElement('style');
      st.id = STYLE_ID;
      st.textContent = PAGE_CSS + READONLY_CSS;
      (doc.head || doc.documentElement).appendChild(st);
    }
    if (opts && opts.readOnly && doc.documentElement) doc.documentElement.setAttribute(READONLY_ATTR, '');
  }

  // v2.6.0：唯讀重點（公開分享頁）。只做「定位＋標記」：注入同一份樣式、用 applyHighlights
  // 把 host 給的清單標上去。不掛浮動鈕 / 選取監聽 / H 鍵 / 點擊刪除，不打 API、不寫 storage。
  // ctx：{ doc, bodyEl, highlights }。回 { ready, marked }（ready 與 attach() 同形，給
  // reader-article 的重點同步記錄用）
  function attachReadOnly(ctx) {
    const { doc, bodyEl } = ctx || {};
    if (!doc || !bodyEl) return null;
    installMarkStyle(doc, { readOnly: true });
    const list = normalizeHighlightList(ctx.highlights);
    const marked = applyHighlights(bodyEl, list);
    return { ready: Promise.resolve({ ok: true, full: true, readOnly: true, marked: marked.length }), marked, hide: () => {} };
  }

  const BTN_CSS = `
    .btn {
      all: initial;
      display: none;
      position: fixed;
      padding: 7px 14px;
      border-radius: 18px;
      background: #2d3748;
      color: #fff;
      font: 600 13px/1.2 -apple-system, system-ui, "PingFang TC", "Noto Sans TC", sans-serif;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.28);
      cursor: pointer;
      white-space: nowrap;
      user-select: none;
      -webkit-user-select: none;
      -webkit-tap-highlight-color: transparent;
      pointer-events: auto;
    }
    .btn.show { display: block; }
    /* 觸控裝置建立重點：停靠視窗上緣 / 下緣置中（見 touchDockSide）。下緣墊高避開翻頁頁碼
       （iPhone 頁碼 bottom 10px + 高 19px）與 Home 指示條；App 內 env() 恆 0，改讀 shim 變數。
       v3.2.8：停靠版離選取較遠，改成醒目的大膠囊（Jimmy 2026-11-25「膠囊太小，要注意找在上面
       還是下面」）——重點同色的黃底、48px 高、筆圖示、從所在那一側滑入 */
    .btn.dock {
      left: 50% !important;
      transform: translateX(-50%);
      padding: 14px 26px 14px 22px;
      border-radius: 26px;
      background: #ffd500;
      color: #1a1a1a;
      font-size: 17px;
      line-height: 20px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32), 0 0 0 1px rgba(0, 0, 0, 0.10);
    }
    .btn.dock.show { display: flex; align-items: center; gap: 8px; }
    .btn.dock::before {
      content: '';
      width: 20px;
      height: 20px;
      flex: 0 0 auto;
      background: currentColor;
      -webkit-mask: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272.2%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M14.5%204.5l5%205L10%2019H5v-5z%27/%3E%3Cpath%20d%3D%27M12.5%206.5l5%205%27/%3E%3Cpath%20d%3D%27M4%2022h16%27/%3E%3C/svg%3E") center / contain no-repeat;
      mask: url("data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A//www.w3.org/2000/svg%27%20viewBox%3D%270%200%2024%2024%27%20fill%3D%27none%27%20stroke%3D%27black%27%20stroke-width%3D%272.2%27%20stroke-linecap%3D%27round%27%20stroke-linejoin%3D%27round%27%3E%3Cpath%20d%3D%27M14.5%204.5l5%205L10%2019H5v-5z%27/%3E%3Cpath%20d%3D%27M12.5%206.5l5%205%27/%3E%3Cpath%20d%3D%27M4%2022h16%27/%3E%3C/svg%3E") center / contain no-repeat;
    }
    .btn.dock-bottom { top: auto !important; bottom: calc(44px + max(env(safe-area-inset-bottom, 0px), var(--__jread-app-safe-bottom, 0px))); }
    .btn.dock-top { top: calc(12px + env(safe-area-inset-top, 0px)) !important; }
    .btn.dock-bottom.show { animation: jr-hl-in-bottom 0.2s ease-out; }
    .btn.dock-top.show { animation: jr-hl-in-top 0.2s ease-out; }
    @keyframes jr-hl-in-bottom { from { opacity: 0; transform: translate(-50%, 24px); } to { opacity: 1; transform: translate(-50%, 0); } }
    @keyframes jr-hl-in-top { from { opacity: 0; transform: translate(-50%, -24px); } to { opacity: 1; transform: translate(-50%, 0); } }
    @media (prefers-reduced-motion: reduce) { .btn.dock.show { animation: none; } }
    .btn.danger { background: #c53030; }
    .btn.shot { background: #2d3748; }
    /* v3.6.1：觸控裝置畫重點時「圖卡」跟停靠的大膠囊並排（同高、同一條邊），位置由 place() 算 */
    .btn.shot.mate { padding: 14px 20px; border-radius: 26px; font-size: 17px; line-height: 20px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.32); }
    .btn.shot.mate-bottom { top: auto !important; bottom: calc(44px + max(env(safe-area-inset-bottom, 0px), var(--__jread-app-safe-bottom, 0px))); }
    .btn.shot.mate-top { top: calc(12px + env(safe-area-inset-top, 0px)) !important; }
    .btn[aria-busy="true"] { opacity: 0.6; cursor: progress; }
  `;

  // 按鈕字樣用到時才查（_t），介面語言在載入後才確定
  const LABEL_CREATE = () => _t('畫重點');
  // v3.6.0：點既有重點時，「刪除重點」左邊多一顆（ctx.onTextshot 有給才出現）
  const LABEL_SHOT = () => _t('圖卡');
  const SHOT_GAP = 8;
  const LABEL_DELETE = () => _t('刪除重點');
  const GAP = 10;

  // 觸控裝置（iOS / iPadOS / Android）建立重點時，系統會在選取範圍正上方或正下方
  // 跳出自己的編輯選單（拷貝 / 查詢 / 翻譯），位置由系統決定、網頁無從得知——
  // 上方空間夠也可能放下方（Jimmy 2026-11-25 iPhone 截圖：選單在下方、與貼在選取
  // 下方的「畫重點」鈕疊在一起）。系統選單一定貼著選取範圍，所以鈕改停在視窗上緣或
  // 下緣，取離選取範圍較遠的一側：選取中心在上半 → 下緣，在下半 → 上緣。
  // 刪除重點（點既有 mark）沒有系統選單，照舊貼著目標
  function touchDockSide(selRect, vh) {
    if (!selRect || !vh) return 'bottom';
    const center = (selRect.top + selRect.bottom) / 2;
    return center > vh / 2 ? 'top' : 'bottom';
  }

  function errorMessage(r, action, PC) {
    if (r && r.error === 'NOT_FOUND') return _t('這段文字在 Readwise 的原文裡找不到，無法畫重點');
    if (PC && typeof PC.serviceErrorMessage === 'function') return PC.serviceErrorMessage(r, { action });
    return _t('{action}失敗', { action });
  }

  // 主流程。ctx：{ doc, win, bodyEl, docId, token, base?, PC, NS, storage, now? }
  // storage = browser.storage.local（get/set 回 Promise）
  // v2.6.0 base：Readwise 相容 API 的網址（jreader 服務；readwise 不給）。每支 PC 呼叫都帶
  function attach(ctx) {
    const { doc, win, bodyEl, docId, token, base, PC, NS, storage } = ctx;
    const now = ctx.now || (() => Date.now());
    if (!doc || !win || !bodyEl || !docId || !token || !PC) return null;
    const account = cacheAccountKey(token, base);
    let cache = null;
    let busy = false;
    // review D-08：背景同步回來時 busy（建立 / 刪除在途）就先不對帳——在途操作手上
    // 握著 live Range / 目標 id，對帳會動 mark。但 sync() 每頁只跑一次，跳過不補的話
    // 別處新畫 / 刪掉的重點這次開啟都不會反映。記下來，在途操作收尾時補跑一次
    let pendingReconcile = false;
    let mode = null;          // 'create' | 'delete' | null
    let activeId = null;      // delete 模式指向的重點
    let pendingRange = null;  // create 模式的選取（live Range，DOM 變動會自動調整）

    // 樣式（與唯讀模式同一份，見 installMarkStyle）
    installMarkStyle(doc);

    // 浮動鈕：shadow host 掛 <html> 直下（同 toast：不進 body、不被 styler 掃到）
    const host = doc.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all: initial; position: fixed; left: 0; top: 0; width: 0; height: 0; z-index: 2147483646; display: block';
    const shadow = host.attachShadow({ mode: 'open' });
    const btn = doc.createElement('button');
    btn.className = 'btn';
    btn.type = 'button';
    shadow.appendChild(btn);
    // v3.6.0：Textshot 入口（只在點既有重點的刪除模式出現）
    let shot = null;
    if (typeof ctx.onTextshot === 'function') {
      shot = doc.createElement('button');
      shot.className = 'btn shot';
      shot.type = 'button';
      shot.textContent = LABEL_SHOT();
      shadow.appendChild(shot);
    }
    if (NS && typeof NS.injectShadowCss === 'function') NS.injectShadowCss(shadow, BTN_CSS);
    else { const s = doc.createElement('style'); s.textContent = BTN_CSS; shadow.appendChild(s); }
    doc.documentElement.appendChild(host);

    const toast = (msg, kind) => {
      if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(msg, { kind: kind || 'error', id: TOAST_ID, duration: 3500 });
    };

    function setActive(id) {
      for (const m of bodyEl.querySelectorAll('mark[data-jread-hl-active]')) m.removeAttribute('data-jread-hl-active');
      activeId = id;
      if (id) for (const m of marksFor(bodyEl, id)) m.setAttribute('data-jread-hl-active', '');
    }

    function hide() {
      mode = null;
      pendingRange = null;
      setActive(null);
      btn.classList.remove('show');
      if (shot) shot.classList.remove('show');
      clearDock();
      resumePagedSoon();
    }

    // v3.27.0（Jimmy 2026-12-22「劃重點時如果在分頁模式，暫時改為捲動模式，完成後再恢復分頁模式」）：翻頁模式選了字、
    // 手放開後，版面暫時換成捲動（跟編輯文章同一支 NS.setPagedSuspended，設定本身不動），選取範圍才能跨頁往下拉；
    // 畫完或取消選取後換回翻頁，停在剛才那段所在的頁。選取的位置在換版面前後保持在畫面同一個高度
    const PAGED_RESUME_MS = 500;     // 取消選取後等一下再換回：常是要重選，馬上換會來回閃
    const PRESS_RECHECK_MS = 250;
    const PRESS_MAX_WAIT = 6;        // iOS 拖選取控制點時收不到放手事件，最多等這麼多次就當作放手了
    let pagedHeld = false;           // 是這裡把翻頁換掉的
    let switching = false;           // 換版面中：這段期間的 selectionchange 不是使用者動的
    let pressing = false;
    let pressWaits = 0;
    let resumeTimer = null;
    let anchorRange = null;          // 換回翻頁時要停在哪一段
    const paged = () => {
      const P = NS && NS.pagedMode;
      return P && typeof P.isInstalled === 'function' && P.isInstalled() ? P : null;
    };
    function suspendPaged() {
      if (pagedHeld || switching || !paged() || typeof NS.setPagedSuspended !== 'function') return;
      if (pressing && pressWaits < PRESS_MAX_WAIT) {
        pressWaits++;
        setTimeout(() => { if (mode === 'create') suspendPaged(); }, PRESS_RECHECK_MS);
        return;
      }
      pressWaits = 0;
      let range = pendingRange;
      const saved = range && saveRange(bodyEl, range);
      if (!saved) return;
      const topOf = () => {
        const r = range.getClientRects ? Array.from(range.getClientRects()).find((x) => x.height > 0) : null;
        return r ? r.top : null;
      };
      const before = topOf();
      pagedHeld = true;
      switching = true;
      if (NS.state) NS.state.highlightScroll = true; // 這段期間的捲動位置不寫回閱讀進度（reader-article onPosition）
      const keepPlace = () => {
        const after = topOf();
        if (before != null && after != null && Math.abs(after - before) > 1) win.scrollBy(0, after - before);
      };
      Promise.resolve(NS.setPagedSuspended(true)).catch(() => false).then(() => {
        const sel = doc.getSelection ? doc.getSelection() : null;
        // 重套期間選取被收掉（見 saveRange）就補回來；使用者這段期間自己選了別的就照他的
        const lost = !sel || sel.isCollapsed || !sel.rangeCount;
        range = (lost && restoreRange(bodyEl, saved)) || (sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : range);
        if (lost && sel && !range.collapsed) {
          try { sel.removeAllRanges(); sel.addRange(range.cloneRange()); } catch (_) { /* 選取補不回來就算取消 */ }
        }
        keepPlace();
        (win.requestAnimationFrame || ((cb) => setTimeout(cb, 16)))(() => {
          keepPlace();
          switching = false;
          onSelectionMaybeChanged();
          if (mode !== 'create') resumePagedSoon();
        });
      });
    }
    // 換回翻頁時對哪一段：剛才選的那段還看得到就用它，捲走了就用畫面中間那段
    function resumeAnchor() {
      const vh = win.innerHeight || 0;
      const seen = (r) => { const b = r && r.getBoundingClientRect ? r.getBoundingClientRect() : null; return !!b && b.height > 0 && b.bottom > 0 && b.top < vh; };
      if (seen(anchorRange)) return anchorRange;
      const at = doc.elementFromPoint ? doc.elementFromPoint((win.innerWidth || 0) / 2, vh / 2) : null;
      if (!at || at === bodyEl || !bodyEl.contains(at)) return anchorRange;
      const r = doc.createRange();
      r.selectNodeContents(at);
      return r;
    }
    function resumePagedSoon() {
      if (!pagedHeld) return;
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        // 還在選、正在送、版面還沒換好、或中途開始編輯文章：等這些結束
        if (mode === 'create' || busy || switching || pressing && pressWaits++ < PRESS_MAX_WAIT || editingArticle()) { resumePagedSoon(); return; }
        pressWaits = 0;
        const at = resumeAnchor();
        const saved = at && saveRange(bodyEl, at);
        pagedHeld = false;
        switching = true;
        Promise.resolve(NS.setPagedSuspended(false)).catch(() => false).then(() => {
          const P = paged();
          const anchor = restoreRange(bodyEl, saved);
          try {
            const page = P && anchor && typeof P.pageOfRanges === 'function' ? P.pageOfRanges([anchor])[0] : null;
            if (page != null && typeof P.goToPage === 'function') P.goToPage(page);
          } catch (_) { /* 對不到頁就停在依捲動比例換算的那頁 */ }
          anchorRange = null;
          switching = false;
          if (NS.state) NS.state.highlightScroll = false;
        });
      }, PAGED_RESUME_MS);
    }
    const press = (on) => () => { pressing = on; };
    for (const t of ['touchstart', 'mousedown']) doc.addEventListener(t, press(true), { capture: true, passive: true });
    for (const t of ['touchend', 'touchcancel', 'mouseup', 'dragend']) doc.addEventListener(t, press(false), { capture: true, passive: true });

    const coarse = (() => {
      try { return !!(win.matchMedia && win.matchMedia('(pointer: coarse)').matches); } catch (_) { return false; }
    })();

    function clearDock() {
      btn.classList.remove('dock', 'dock-top', 'dock-bottom');
      btn.style.marginLeft = '';
      if (shot) shot.classList.remove('mate', 'mate-top', 'mate-bottom');
    }

    // 鈕放在目標下方置中；下方放不下改放上方；左右夾在視窗內。
    // 觸控裝置建立重點改停靠視窗上 / 下緣（touchDockSide）
    function place(rect) {
      if (!rect) return;
      if (coarse && mode === 'create' && pendingRange) {
        const vh0 = win.innerHeight || doc.documentElement.clientHeight || 0;
        const side = touchDockSide(pendingRange.getBoundingClientRect ? pendingRange.getBoundingClientRect() : rect, vh0);
        btn.classList.add('dock');
        btn.classList.toggle('dock-top', side === 'top');
        btn.classList.toggle('dock-bottom', side === 'bottom');
        btn.style.top = '';
        btn.style.left = '';
        // v3.6.1：「圖卡」並排在大膠囊左邊，兩顆一起置中（大膠囊用 margin-left 右移半個「圖卡」寬）
        if (shot) {
          shot.classList.add('mate');
          shot.classList.toggle('mate-top', side === 'top');
          shot.classList.toggle('mate-bottom', side === 'bottom');
          const vw0 = win.innerWidth || doc.documentElement.clientWidth || 0;
          const sw0 = (shot.offsetWidth || 70) + SHOT_GAP;
          const bw0 = btn.offsetWidth || 130;
          btn.style.marginLeft = (sw0 / 2) + 'px';
          shot.style.top = '';
          shot.style.left = Math.max(4, vw0 / 2 - (sw0 + bw0) / 2) + 'px';
        }
        return;
      }
      clearDock();
      const vw = win.innerWidth || doc.documentElement.clientWidth || 0;
      const vh = win.innerHeight || doc.documentElement.clientHeight || 0;
      const bw = btn.offsetWidth || 90;
      const bh = btn.offsetHeight || 32;
      // v3.6.0：刪除模式有「圖卡」時兩顆一起置中：[圖卡] [刪除重點]
      const withShot = !!shot;
      const sw = withShot ? (shot.offsetWidth || 60) + SHOT_GAP : 0;
      const gw = bw + sw;
      let top = rect.bottom + GAP;
      if (top + bh > vh - 4) top = rect.top - GAP - bh;
      top = Math.max(4, Math.min(top, vh - bh - 4));
      let left = rect.left + rect.width / 2 - gw / 2;
      left = Math.max(4, Math.min(left, vw - gw - 4));
      btn.style.top = top + 'px';
      btn.style.left = (left + sw) + 'px';
      if (withShot) {
        shot.style.top = top + 'px';
        shot.style.left = left + 'px';
      }
    }

    function targetRect() {
      if (mode === 'create' && pendingRange) {
        const rects = pendingRange.getClientRects ? Array.from(pendingRange.getClientRects()) : [];
        const last = rects.filter(r => r.width > 0 || r.height > 0).pop();
        return last || (pendingRange.getBoundingClientRect ? pendingRange.getBoundingClientRect() : null);
      }
      if (mode === 'delete' && activeId) {
        const ms = marksFor(bodyEl, activeId);
        if (!ms.length) return null;
        const rects = ms[ms.length - 1].getClientRects();
        return rects.length ? rects[rects.length - 1] : ms[ms.length - 1].getBoundingClientRect();
      }
      return null;
    }

    function show(nextMode) {
      mode = nextMode;
      btn.textContent = nextMode === 'delete' ? LABEL_DELETE() : LABEL_CREATE();
      btn.classList.toggle('danger', nextMode === 'delete');
      btn.classList.add('show');
      // v3.6.1：畫重點（create）時也顯示「圖卡」＝畫重點＋開圖卡（Jimmy 2026-11-26「功能二合一」）
      if (shot) shot.classList.add('show');
      place(targetRect());
    }

    // 目前選取（限主文 body 內、要有非空白文字）。回 { range, segs } 或 null
    function currentSelection() {
      const sel = doc.getSelection ? doc.getSelection() : null;
      if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
      const range = sel.getRangeAt(0);
      if (!range.intersectsNode(bodyEl)) return null;
      const segs = segmentsInRange(bodyEl, range);
      if (!segs.some(s => s.node.data.slice(s.s, s.e).trim())) return null;
      return { range, segs };
    }

    // v3.10.0：編輯文章模式中（reader-edit.js 在 <html> 設的屬性）選取是要改字，不出「畫重點」、點重點不出選單
    function editingArticle() {
      const ED = global.__JReadReaderEdit;
      return !!(ED && ED.EDITING_ATTR && doc.documentElement && doc.documentElement.hasAttribute(ED.EDITING_ATTR));
    }

    // 搜尋內文開著：選取是搜尋列自己設的（沒有 CSS Custom Highlight API 的瀏覽器用選取標出目前結果），
    // 不是使用者要畫重點（review 2026-12-03 E-15）
    function findOpen() { return doc.documentElement.hasAttribute('data-jread-find-open'); }
    function onSelectionMaybeChanged() {
      if (busy || switching) return;
      if (editingArticle() || findOpen()) { if (mode) hide(); return; }
      const cur = currentSelection();
      if (cur) {
        setActive(null);
        pendingRange = cur.range.cloneRange();
        anchorRange = pendingRange;
        show('create');
        suspendPaged();
      } else if (mode === 'create') {
        hide();
      }
    }

    let selTimer = null;
    function scheduleSelectionCheck() {
      if (selTimer) clearTimeout(selTimer);
      selTimer = setTimeout(() => { selTimer = null; onSelectionMaybeChanged(); }, 120);
    }

    async function persist() {
      if (!storage || !cache) return;
      try { await storage.set({ [CACHE_KEY]: cache }); } catch (_) { /* 快取寫不進去不影響功能 */ }
    }

    // 建立 / 刪除收尾（成功、失敗都要呼叫；成功時放在 cache 記完 local op 之後，
    // 對帳才不會把剛畫的那筆拆掉）
    function flushPendingReconcile() {
      if (!pendingReconcile || busy || !cache || editingArticle()) return;
      pendingReconcile = false;
      reconcileHighlights(bodyEl, currentHighlights());
    }

    // v3.27.0：這篇目前該標的重點＝快取＋離線佇列裡還沒送出的新增 / 刪除（reader-outbox.js）
    const outbox = ctx.outbox || null;
    function currentHighlights() {
      const list = highlightsForDoc(cache, docId);
      return outbox ? outbox.overlayHighlights(list, docId) : list;
    }
    const queuedText = (text) => (global.__JReadReaderOutbox ? global.__JReadReaderOutbox.queuedText(text) : text);
    let cacheRead = false; // storage 裡的快取讀進來了沒（還沒的話讓佇列自己改 storage 那份）
    if (outbox) outbox.subscribe((ev) => {
      if (ev.doc !== docId) return false;
      if (ev.type === 'hl-rejected') { if (activeId === ev.local) hide(); unwrapHighlight(bodyEl, ev.local); return true; }
      if (ev.type === 'hl-added') {
        for (const m of marksFor(bodyEl, ev.local)) m.setAttribute(HL_ATTR, ev.id);
        if (activeId === ev.local) activeId = ev.id;
        if (!cacheRead) return false;
        cache = cacheAdd(cache || emptyCache(account), docId, { id: ev.id, content: ev.content, offset: ev.position }, now());
      } else if (ev.type === 'hl-deleted') {
        if (!cacheRead) return false;
        cache = cacheRemove(cache || emptyCache(account), docId, ev.id, now());
      } else return false;
      persist();
      return true;
    });

    async function createFromSelection() {
      if (busy) return;
      const cur = currentSelection();
      const range = cur ? cur.range.cloneRange() : pendingRange;
      if (!range) return;
      // 頭尾標點修掉，並把 range 收窄到修完的範圍——await 後包 <mark> 也用這個 range
      const segs = trimSegmentEdges(segmentsInRange(bodyEl, range));
      if (!segs.length) { hide(); return; }
      try {
        range.setStart(segs[0].node, segs[0].s);
        range.setEnd(segs[segs.length - 1].node, segs[segs.length - 1].e);
      } catch (_) { /* 收窄失敗就用原 range */ }
      if (segmentsAllMarked(segs)) { hide(); return; }
      const content = segmentsToText(segs, bodyEl);
      if (!content) { hide(); return; }
      // review 2026-12-03 E-11：同樣的字在文中出現好幾次時，告訴 JReader 畫的是第幾處（await 前算，DOM 還沒變）。
      // 只有 JReader（有 base）認得；Readwise 的 API 沒有這個欄位，維持現狀
      const occ = base ? occurrenceOf(bodyEl, segs, content) : null;
      busy = true;
      btn.setAttribute('aria-busy', 'true');
      let r;
      try {
        r = await PC.createReaderHighlight(Object.assign({ token, base, parentId: docId, content }, ctx.docMeta ? { meta: ctx.docMeta } : {},
          occ ? { occurrence: occ.occurrence, occurrenceTotal: occ.total } : {}));
      } catch (err) {
        r = { ok: false, error: 'NETWORK', message: String(err && err.message || err) };
      }
      busy = false;
      btn.removeAttribute('aria-busy');
      if (!r || !r.ok) { toast(errorMessage(r, _t('畫重點'), PC)); flushPendingReconcile(); return null; }
      // range 是 live Range：await 期間背景同步若切開了 text node，它會跟著調整
      wrapSegments(segmentsInRange(bodyEl, range), r.id);
      // 換回翻頁時對這段重點（包 <mark> 時文字節點被搬動，原本的 range 可能已經收掉）
      const firstMark = marksFor(bodyEl, r.id)[0];
      if (firstMark) { anchorRange = doc.createRange(); anchorRange.selectNodeContents(firstMark); }
      try { const sel = doc.getSelection(); if (sel) sel.removeAllRanges(); } catch (_) {}
      hide();
      if (r.queued) { // 離線：還在佇列裡，補送成功（hl-added）才進快取
        toast(queuedText(_t('已畫重點')), 'success');
        flushPendingReconcile();
        return r.id;
      }
      cache = cacheAdd(cache || emptyCache(account), docId, { id: r.id, content, offset: typeof r.position === 'number' ? r.position : null }, now());
      flushPendingReconcile();
      persist();
      return r.id;   // v3.6.1：「圖卡」二合一要拿新重點的 id
    }

    async function deleteActive() {
      if (busy || !activeId) return;
      const id = activeId;
      busy = true;
      btn.setAttribute('aria-busy', 'true');
      let r;
      try {
        r = await PC.deleteReaderDocument({ token, base, id, docId });
      } catch (err) {
        r = { ok: false, error: 'NETWORK', message: String(err && err.message || err) };
      }
      busy = false;
      btn.removeAttribute('aria-busy');
      if (!r || !r.ok) { toast(errorMessage(r, _t('刪除重點'), PC)); flushPendingReconcile(); return; }
      hide();
      unwrapHighlight(bodyEl, id);
      if (outbox) unwrapHighlight(bodyEl, outbox.realId(id)); // 送出期間暫時 id 可能已換成真的
      if (r.queued || r.local) {
        if (r.queued) toast(queuedText(_t('已刪除重點')), 'success');
        flushPendingReconcile();
        return;
      }
      cache = cacheRemove(cache || emptyCache(account), docId, id, now());
      flushPendingReconcile();
      persist();
    }

    // 按鈕：pointerdown/mousedown preventDefault——按下去不能把選取清掉
    const keepSelection = (e) => { e.preventDefault(); e.stopPropagation(); };
    btn.addEventListener('pointerdown', keepSelection);
    btn.addEventListener('mousedown', keepSelection);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (mode === 'create') createFromSelection();
      else if (mode === 'delete') deleteActive();
    });

    if (shot) {
      shot.addEventListener('pointerdown', keepSelection);
      shot.addEventListener('mousedown', keepSelection);
      const openShot = (id) => {
        try { ctx.onTextshot(id, highlightItems(bodyEl)); } catch (_) { /* 圖卡開不起來不影響閱讀 */ }
      };
      shot.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (busy) return;
        if (mode === 'create') {
          // 先存成重點（失敗時 createFromSelection 自己提示），成功才開圖卡
          const id = await createFromSelection();
          if (id) openShot(id);
          return;
        }
        const id = activeId;
        if (!id) return;
        hide();
        openShot(id);
      });
    }

    doc.addEventListener('selectionchange', scheduleSelectionCheck);
    doc.addEventListener('mouseup', scheduleSelectionCheck);
    doc.addEventListener('touchend', scheduleSelectionCheck);

    // 點既有重點（沒有選取時）→ 刪除鈕；點別處 → 收起
    doc.addEventListener('click', (e) => {
      if (busy) return;
      if (e.composedPath && e.composedPath().indexOf(host) !== -1) return;
      if (editingArticle()) { if (mode) hide(); return; }
      const sel = doc.getSelection ? doc.getSelection() : null;
      if (sel && !sel.isCollapsed) return;
      const t = e.target;
      const mark = t && t.closest ? t.closest('mark[' + HL_ATTR + ']') : null;
      if (mark && bodyEl.contains(mark)) {
        setActive(mark.getAttribute(HL_ATTR));
        show('delete');
      } else if (mode) {
        hide();
      }
    });

    // H 鍵：有選取時畫重點。window capture、在 enterFromContainer 之前註冊——
    // main.js keyguard 也掛 window capture 且會 stopImmediatePropagation，同階段
    // 依註冊順序執行，先註冊才收得到
    win.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key !== 'h' && e.key !== 'H') return;
      if (NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target)) return;
      if (!currentSelection()) return;
      e.preventDefault();
      e.stopPropagation();
      createFromSelection();
    }, true);

    // 捲動 / 翻頁 / 縮放時鈕跟著目標走（fixed 定位，目標移動要重算）
    let rafPending = false;
    const reposition = () => {
      if (!mode || rafPending) return;
      rafPending = true;
      (win.requestAnimationFrame || ((cb) => setTimeout(cb, 16)))(() => {
        rafPending = false;
        if (mode) place(targetRect());
      });
    };
    win.addEventListener('scroll', reposition, true);
    win.addEventListener('resize', reposition);

    // 既有重點：先用快取標，再背景同步
    async function sync() {
      if (outbox) await outbox.ready;
      let stored = null;
      try {
        const got = storage ? await storage.get(CACHE_KEY) : null;
        stored = got && got[CACHE_KEY];
      } catch (_) { stored = null; }
      if (!cache && cacheUsable(stored, account)) cache = stored;
      cacheRead = true;
      if (cache || outbox) applyHighlights(bodyEl, currentHighlights());

      const full = !cacheUsable(cache, account);
      const startedAt = now();
      const r = await PC.exportReaderHighlights(full ? { token, base } : { token, base, updatedAfter: incrementalSince(cache) });
      if (!r || !r.ok) return { ok: false };  // 同步失敗：留著快取標的結果，不打擾使用者
      // await 期間本頁可能新增 / 刪除過（cache 已即時更新）——local op 一併帶過去
      let next = full ? cacheFromExport(r.docs, account, startedAt, r.meta) : mergeExport(cache, r.docs, startedAt, r.meta);
      next.local = Object.assign({}, cache && cache.local);
      next = applyLocalOps(next, now());
      cache = next;
      // v3.28.3（review 2026-12-26 R9-03）：編輯文章中不對帳——在可編輯區塊裡包／拆 <mark> 會拆開游標所在的
      // 文字節點（游標跑掉、輸入法組字被打斷），多出來的 <mark> 還會讓編輯工具列誤判成「打過字」。
      // 存檔與取消編輯都會重新整理頁面，延後的這次不必補跑
      if (editingArticle()) pendingReconcile = true;
      else if (!busy) reconcileHighlights(bodyEl, currentHighlights());
      else pendingReconcile = true;
      await persist();
      return { ok: true, full };
    }

    const ready = sync().catch(() => ({ ok: false }));
    return { ready, hide, host };
  }

  const api = {
    HL_ATTR, CACHE_KEY, LOCAL_GRACE_MS, SINCE_SLACK_MS,
    buildIndex, remapIndexAfterWrap, findMatch, occurrenceOf, markdownToPlain, locateHighlight, segmentsForFlatRange, segmentsInRange, saveRange, restoreRange, segmentsToText, trimSegmentEdges,
    segmentsAllMarked, wrapSegments, unwrapHighlight, applyHighlights, reconcileHighlights,
    // v2.6.0：唯讀重點（定位＋標記層，公開分享頁用）
    normalizeHighlightList, installMarkStyle, attachReadOnly, READONLY_ATTR,
    accountKey, emptyCache, cacheUsable, cacheFromExport, mergeExport, applyLocalOps,
    cacheAdd, cacheRemove, highlightsForDoc, incrementalSince, attach, cacheAccountKey, readStoredCache, syncAllHighlights, CACHE_VERSION,
    touchDockSide, highlightItems, LABEL_SHOT
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderHighlights = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
