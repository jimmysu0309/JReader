// JRead — 文章重點頁（v3.12.0，Jimmy 2026-12-01「畫過的重點都散落在每篇文章中，請規劃能夠集中看到的功能，
// 能顯示該篇文章資訊及摘要，並顯示重點」＋「重點匯出」）
//
// 入口：Article Feed（reader.html）清單最底部的「文章重點」連結 → reader.html?tab=highlights。用 reader.html
// 的一種畫面、不另開 HTML：網頁版與 iOS App 的 host 只認既有的三支模板頁（SPEC「Host 合約」），另開一支就得
// 兩邊 host 一起改；同一支頁面換畫面，三種環境自動都有。reader-feed.js init 看到 ?tab=highlights 就交給本檔
// mount、不建分頁列與書庫工具列。從這裡點進文章再退出，文章頁的 ?tab=highlights 會帶回這裡（feedUrl 既有語意）。
//
// 資料：reader-highlights.js 的重點快取（storage.local readerHighlightCache，文章頁同一份）。開頁先畫快取、
// 背景做一次全量同步（syncAllHighlights）再重畫。只有 Readwise / JReader 有重點（PC.supportsHighlights）。
// 每篇的文章資訊（標題、作者、網站、封面、摘要、筆記、日期）來自 export 的 book（popup-core exportBookMeta）；
// JReader 在垃圾桶裡的（trashed_at）不列。
//
// 畫面：上方「← 返回　文章重點 N 篇　匯出全部」＋搜尋框＋排序（最近畫重點 / 存入日期；Readwise 的 export
// 沒有存入日期，那時只有「最近畫重點」、不放切換）。每篇一張卡片：封面、標題、作者 · 網站 · 發布日期、
// 摘要（最多 3 行，點一下展開）、文章筆記、重點清單（依在文中的位置）、底部「N 則重點 · 最後畫於 日期」＋
// 複製 / 下載（App 是分享）。點標題開文章、點某條重點開文章並跳到那條（article.html?hl=，reader-article.js
// jumpToHighlight）。
//
// 匯出：Markdown。單篇＝一份檔（YAML front matter＋內文，Obsidian / Notion 能直接匯入）；匯出全部＝一份檔，
// 每篇一個二級標題段落（front matter 只能在檔頭，所以全部匯出不用它）。複製走剪貼簿；下載走 <a download>；
// iOS App 的 WKWebView 下載不可靠，交給原生分享面板（__jreadApp.shareFile）。
//
// dual export：module.exports 給 jsdom spec、window.__JReadReaderHlPage 給頁面。
(function (global) {
  'use strict';

  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const TAB_ID = 'highlights';
  const SORT_KEY = 'jread:hlSort';
  const BACK_KEY = 'jread:hlBack';
  const PAGE_SIZE = 30;
  // label 是 getter：介面語言在載入後才確定，用到時才查
  const SORTS = [{ id: 'recent', get label() { return _t('最近畫重點'); } }, { id: 'saved', get label() { return _t('存入日期'); } }];
  // 卡片副標的間隔：跟清單卡片（reader-feed formatMeta）同一個——flex 項目開頭的半形空白會被吃掉
  const CARD_SEP = '　·　';

  // ---- 純函式 ------------------------------------------------------------------

  function plainText(text, HL) {
    const t = HL && typeof HL.markdownToPlain === 'function' ? HL.markdownToPlain(text) : String(text || '');
    return t.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function timeOf(iso) {
    const t = Date.parse(iso || '');
    return isNaN(t) ? null : t;
  }

  // v3.12.1：這篇在稍後閱讀服務裡的網址（Markdown 標題連結）。JReader＝伺服器 export 給的 reader_url（網址形狀只在
  // JReader 端一處決定：src/store.ts readerUrl）；Readwise＝Reader 文件頁（export 沒給，文件 id 組出）；其他沒有
  const READWISE_READ_URL = 'https://read.readwise.io/read/';
  function articleLinkOf(docId, meta, service) {
    if (meta && meta.reader_url) return String(meta.reader_url);
    if (service === 'readwise' && docId) return READWISE_READ_URL + encodeURIComponent(docId);
    return null;
  }

  // 快取 → 每篇一筆 { id, meta, link, highlights: [{ id, text, offset, at }], lastAt, savedAt, count }。
  // 重點依在文中的位置排（offset 沒有的排後面、再依畫的時間）；空字的重點不列；垃圾桶裡的文章不列。
  // opts.service：決定 link（articleLinkOf）
  function buildEntries(cache, HL, opts) {
    const service = opts && opts.service;
    const out = [];
    const docs = (cache && cache.docs) || {};
    const metas = (cache && cache.meta) || {};
    for (const docId of Object.keys(docs)) {
      const meta = metas[docId] || {};
      if (meta.trashed_at) continue;
      const hs = [];
      for (const e of docs[docId] || []) {
        if (!Array.isArray(e) || !e[0]) continue;
        const text = plainText(e[1], HL);
        if (!text) continue;
        hs.push({ id: String(e[0]), text, offset: typeof e[2] === 'number' ? e[2] : null, at: e[3] || null });
      }
      if (!hs.length) continue;
      hs.sort((a, b) => {
        if (a.offset != null && b.offset != null && a.offset !== b.offset) return a.offset - b.offset;
        if ((a.offset == null) !== (b.offset == null)) return a.offset == null ? 1 : -1;
        return (timeOf(a.at) || 0) - (timeOf(b.at) || 0);
      });
      let lastAt = null;
      for (const h of hs) { const t = timeOf(h.at); if (t != null && (lastAt == null || t > lastAt)) lastAt = t; }
      out.push({ id: docId, meta, link: articleLinkOf(docId, meta, service), highlights: hs, lastAt, savedAt: timeOf(meta.saved_at), count: hs.length });
    }
    return out;
  }

  // 有任何一篇帶存入時間（JReader）才提供「存入日期」排序
  function canSortBySaved(entries) {
    return (entries || []).some((e) => e.savedAt != null);
  }

  function sortEntries(entries, mode) {
    const key = mode === 'saved' ? (e) => (e.savedAt != null ? e.savedAt : e.lastAt) : (e) => e.lastAt;
    return entries.slice().sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      if (ka !== kb) {
        if (ka == null) return 1;
        if (kb == null) return -1;
        return kb - ka;
      }
      return String(a.meta.title || '').localeCompare(String(b.meta.title || ''));
    });
  }

  function siteOf(meta) {
    if (meta && meta.site_name) return String(meta.site_name);
    try { return new URL(meta.source_url).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
  }

  // 搜尋：標題、作者、網站、摘要、筆記、重點文字，不分大小寫；空白分開的每個詞都要出現（同一篇裡）
  function filterEntries(entries, query) {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return entries;
    return entries.filter((e) => {
      const m = e.meta || {};
      const hay = [m.title, m.author, siteOf(m), m.summary, m.note].concat(e.highlights.map((h) => h.text))
        .filter(Boolean).join('\n').toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  // 本地日期 YYYY-MM-DD；純日期字串（2026-11-30）原樣，不受時區影響
  function formatDate(v) {
    if (v == null || v === '') return '';
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    const t = typeof v === 'number' ? v : timeOf(v);
    if (t == null) return '';
    const d = new Date(t);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  // sep：卡片用清單卡片同一個全形間隔（reader-feed formatMeta）；Markdown 用半形
  function bylineOf(meta, sep) {
    const parts = [];
    if (meta.author) parts.push(String(meta.author));
    const site = siteOf(meta);
    if (site && site.toLowerCase() !== String(meta.author || '').toLowerCase()) parts.push(site);
    return parts.join(sep || ' · ');
  }

  // ---- Markdown 匯出 -------------------------------------------------------------

  const yamlStr = (v) => JSON.stringify(String(v));   // JSON 字串＝合法的 YAML 雙引號字串

  // 每行加前綴（引言 > 、清單續行縮排）；空行也保留前綴的非空白部分
  function prefixLines(text, first, rest) {
    return String(text).split('\n').map((line, i) => {
      const p = i === 0 ? first : rest;
      return line ? p + line : p.replace(/\s+$/, '');
    }).join('\n');
  }

  // Markdown 連結文字裡的方括號、反斜線要跳脫，否則連結斷掉
  const mdLinkText = (t) => String(t).replace(/([\\\[\]])/g, '\\$1');
  // 網址裡的空白與括號會截斷 Markdown 連結，編碼掉
  //（encodeURIComponent 不編括號，自己轉 %XX）
  const mdLinkUrl = (u) => String(u).replace(/[\s()<>]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));

  // 一篇的內文段落。level＝標題層級（單篇檔 1、全部匯出 2）。v3.12.1：標題連到這篇在 JReader（Readwise）的網址
  //（Jimmy 2026-12-01「請在重點檔案的文章標題嵌入 JReader 的文章 URL」），沒有網址就是純文字
  function entrySection(entry, level) {
    const m = entry.meta || {};
    const h = '#'.repeat(level);
    const title = m.title || _t('（沒有標題）');
    const lines = [h + ' ' + (entry.link ? '[' + mdLinkText(title) + '](' + mdLinkUrl(entry.link) + ')' : title)];
    const info = [];
    const by = bylineOf(m);
    if (by) info.push(by);
    const pub = formatDate(m.published_date);
    if (pub) info.push(pub);
    if (m.source_url) info.push('[' + _t('原文') + '](' + mdLinkUrl(m.source_url) + ')'); // 網址含括號／空白要跳脫（review 2026-12-03 E-10）
    if (info.length) lines.push('', info.join(' · '));
    if (m.summary) lines.push('', prefixLines(String(m.summary).trim(), '> ', '> '));
    if (m.note) lines.push('', h + '# ' + _t('筆記'), '', String(m.note).trim());
    lines.push('', h + '# ' + _t('重點'), '');
    for (const hl of entry.highlights) lines.push(prefixLines(hl.text, '- ', '  '));
    return lines.join('\n');
  }

  // 單篇檔：front matter（Obsidian 的文件屬性）＋內文
  function entryMarkdown(entry) {
    const m = entry.meta || {};
    const fm = ['---'];
    if (m.title) fm.push('title: ' + yamlStr(m.title));
    if (m.author) fm.push('author: ' + yamlStr(m.author));
    const site = siteOf(m);
    if (site) fm.push('site: ' + yamlStr(site));
    if (m.source_url) fm.push('url: ' + yamlStr(m.source_url));
    if (entry.link) fm.push('reader: ' + yamlStr(entry.link));
    const pub = formatDate(m.published_date);
    if (pub) fm.push('published: ' + pub);
    const saved = formatDate(m.saved_at);
    if (saved) fm.push('saved: ' + saved);
    const last = formatDate(entry.lastAt);
    if (last) fm.push('highlighted: ' + last);
    fm.push('highlights: ' + entry.highlights.length, '---', '');
    return fm.join('\n') + entrySection(entry, 1) + '\n';
  }

  // 全部匯出：一份檔，檔頭一行統計，每篇一個二級標題段落（中間用分隔線）
  function allMarkdown(entries, now) {
    const total = entries.reduce((n, e) => n + e.highlights.length, 0);
    const head = ['# ' + _t('JRead 文章重點'), '', _t('匯出日期 {date} · {n} 篇 · {total} 則重點', { date: formatDate(now == null ? Date.now() : now), n: entries.length, total })];
    const parts = entries.map((e) => entrySection(e, 2));
    return head.join('\n') + '\n\n---\n\n' + parts.join('\n\n---\n\n') + '\n';
  }

  // 檔名：拿掉檔案系統不收的字元、收斂空白、太長截斷（max 預設 80 字）
  function safeFileName(title, fallback, max) {
    const limit = max || 80;
    let n = String(title || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (n.length > limit) n = n.slice(0, limit).trim();
    return (n || fallback || 'JRead') + '.md';
  }

  // v3.12.1：單篇檔名＝「標題 - 重點 匯出日期.md」（Jimmy 2026-12-01「檔名是文章名稱，會被誤會為全文，檔名請加入
  // highlight 及日期」）。標題放前面：資料夾裡跟同一篇的其他檔案排在一起、Obsidian 筆記名也好認；「重點」標明不是全文，
  // 跟「匯出全部」的「JRead 重點 日期.md」同一個字。標題截 60 字，整個檔名不會太長
  function entryFileName(entry, now) {
    const base = safeFileName(entry && entry.meta && entry.meta.title, _t('文章'), 60).replace(/\.md$/, '');
    return _t('{title} - 重點 {date}', { title: base, date: formatDate(now == null ? Date.now() : now) }) + '.md';
  }

  // ---- 匯出動作（複製 / 下載 / App 分享）-------------------------------------------

  async function copyText(text, win, doc) {
    const nav = win && win.navigator;
    if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
      try { await nav.clipboard.writeText(text); return true; } catch (_) { /* 退回 execCommand */ }
    }
    try {
      const ta = doc.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0;';
      doc.body.appendChild(ta);
      ta.select();
      const ok = doc.execCommand && doc.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (_) { return false; }
  }

  function downloadText(text, name, win, doc) {
    try {
      const blob = new win.Blob([text], { type: 'text/markdown;charset=utf-8' });
      const url = win.URL.createObjectURL(blob);
      const a = doc.createElement('a');
      a.href = url;
      a.download = name;
      doc.body.appendChild(a);
      a.click();
      a.remove();
      win.setTimeout(() => win.URL.revokeObjectURL(url), 4000);
      return true;
    } catch (_) { return false; }
  }

  // App 有原生分享（WKWebView 的 <a download> 不可靠）→ 存檔改成分享
  function appShare(win) {
    const app = win && win.__jreadApp;
    return app && typeof app.shareFile === 'function' ? app : null;
  }

  // ---- 畫面 ----------------------------------------------------------------------

  function readSort(win) {
    try { const v = win.localStorage.getItem(SORT_KEY); return SORTS.some((s) => s.id === v) ? v : 'recent'; } catch (_) { return 'recent'; }
  }
  function writeSort(win, v) { try { win.localStorage.setItem(SORT_KEY, v); } catch (_) { /* */ } }

  // 返回的分頁：連結帶 back（清單當下的分頁）就記在 sessionStorage；從文章退回時網址沒有 back，讀記下的
  function backHrefFor(win, search) {
    let b = null;
    try { b = new URLSearchParams(search || '').get('back'); } catch (_) { b = null; }
    try {
      if (b) win.sessionStorage.setItem(BACK_KEY, b);
      else b = win.sessionStorage.getItem(BACK_KEY);
    } catch (_) { /* */ }
    return b && b !== TAB_ID ? 'reader.html?tab=' + encodeURIComponent(b) : 'reader.html';
  }

  function articleHref(docId, hlId) {
    return 'article.html?id=' + encodeURIComponent(docId) + '&tab=' + TAB_ID + (hlId ? '&hl=' + encodeURIComponent(hlId) : '');
  }

  function el(doc, tag, cls, text) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function createEntryCard(entry, doc, actions) {
    const m = entry.meta || {};
    const card = el(doc, 'article', 'jr-hl-card');
    card.setAttribute('data-id', entry.id);

    const head = el(doc, 'a', 'jr-hl-head');
    head.href = articleHref(entry.id);
    if (m.image_url) {
      const img = el(doc, 'img', 'jr-thumb jr-hl-thumb');
      img.src = m.image_url;
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', () => img.remove());
      head.appendChild(img);
    }
    const body = el(doc, 'div', 'jr-card-body');
    body.appendChild(el(doc, 'h2', 'jr-card-title', m.title || _t('（沒有標題）')));
    const metaLine = el(doc, 'div', 'jr-card-meta');
    const by = bylineOf(m, CARD_SEP);
    if (by) metaLine.appendChild(el(doc, 'span', 'jr-card-src', by));
    const pub = formatDate(m.published_date);
    if (pub) metaLine.appendChild(el(doc, 'span', 'jr-card-date', (by ? CARD_SEP : '') + pub));
    if (metaLine.childNodes.length) body.appendChild(metaLine);
    head.appendChild(body);
    card.appendChild(head);

    if (m.summary) {
      const sum = el(doc, 'p', 'jr-hl-summary', String(m.summary).trim());
      sum.setAttribute('data-open', '0');
      sum.title = _t('點一下展開 / 收合摘要');
      sum.addEventListener('click', () => sum.setAttribute('data-open', sum.getAttribute('data-open') === '1' ? '0' : '1'));
      card.appendChild(sum);
    }
    if (m.note) {
      const note = el(doc, 'p', 'jr-hl-note');
      note.appendChild(el(doc, 'span', 'jr-hl-note-label', _t('筆記')));
      note.appendChild(doc.createTextNode(String(m.note).trim()));
      card.appendChild(note);
    }

    const list = el(doc, 'ul', 'jr-hl-items');
    for (const h of entry.highlights) {
      const li = el(doc, 'li');
      const a = el(doc, 'a', 'jr-hl-item', h.text);
      a.href = articleHref(entry.id, h.id);
      a.title = _t('開啟文章並跳到這條重點');
      li.appendChild(a);
      list.appendChild(li);
    }
    card.appendChild(list);

    const foot = el(doc, 'div', 'jr-hl-foot');
    const last = formatDate(entry.lastAt);
    foot.appendChild(el(doc, 'span', 'jr-hl-count', last ? _t('{n} 則重點 · 最後畫於 {date}', { n: entry.count, date: last }) : _t('{n} 則重點', { n: entry.count })));
    const copy = el(doc, 'button', 'jr-hl-btn', _t('複製'));
    copy.type = 'button';
    copy.title = _t('把這篇的重點複製成 Markdown');
    copy.addEventListener('click', () => actions.copy(entry));
    const save = el(doc, 'button', 'jr-hl-btn', actions.saveLabel);
    save.type = 'button';
    save.title = _t('把這篇的重點存成 Markdown 檔');
    save.addEventListener('click', () => actions.save(entry));
    foot.appendChild(copy);
    foot.appendChild(save);
    card.appendChild(foot);
    return card;
  }

  // env：{ doc, win, PC, HL, NS, service, creds, storage, toast, listEl, msgEl, tabsEl, showMsg, hideMsg }。
  // 回 { refresh() }（iOS App 下拉更新接這支）
  function mount(env) {
    const { doc, win, PC, HL, service, creds, storage, listEl, tabsEl } = env;
    const toast = env.toast || (() => {});
    const showMsg = env.showMsg || (() => {});
    const hideMsg = env.hideMsg || (() => {});
    const OBM = win.__JReadReaderOutbox;
    const OB = (OBM && OBM.current()) || null;
    doc.documentElement.setAttribute('data-jr-view', TAB_ID);
    doc.title = _t('文章重點 — JRead');
    if (tabsEl) tabsEl.hidden = true;
    const backHref = backHrefFor(win, win.location && win.location.search);
    const goBack = () => { win.location.href = backHref; };

    // 上方列：← 返回　文章重點 N 篇　匯出全部（樣式沿用垃圾桶 / 子清單那一列）
    const headRow = el(doc, 'div', 'jr-trash-head jr-hl-headrow');
    const back = el(doc, 'button', 'jr-trash-back', _t('← 返回'));
    back.type = 'button';
    back.addEventListener('click', goBack);
    const title = el(doc, 'span', 'jr-trash-title');
    title.appendChild(el(doc, 'span', 'jr-head-name', _t('文章重點')));
    const countEl = el(doc, 'span', 'jr-head-count');
    title.appendChild(countEl);
    const exportBtn = el(doc, 'button', 'jr-trash-back jr-hl-export', _t('匯出全部'));
    exportBtn.type = 'button';
    exportBtn.title = _t('把目前列出的所有重點存成一份 Markdown 檔');
    headRow.appendChild(back);
    headRow.appendChild(title);
    headRow.appendChild(exportBtn);

    // 搜尋框＋排序
    const tools = el(doc, 'div', 'jr-hl-tools');
    const search = el(doc, 'input', 'jr-search jr-hl-search');
    search.type = 'search';
    search.placeholder = _t('搜尋重點、標題、作者');
    search.setAttribute('aria-label', _t('搜尋重點'));
    const sortBox = el(doc, 'div', 'jr-sort jr-hl-sort');
    sortBox.hidden = true;
    let sortMode = readSort(win);
    const sortBtns = SORTS.map((s) => {
      const b = el(doc, 'button', 'jr-sort-btn', s.label);
      b.type = 'button';
      b.setAttribute('data-sort', s.id);
      b.addEventListener('click', () => {
        if (sortMode === s.id) return;
        sortMode = s.id;
        writeSort(win, s.id);
        shownLimit = PAGE_SIZE;
        render();
      });
      sortBox.appendChild(b);
      return b;
    });
    tools.appendChild(search);
    tools.appendChild(sortBox);

    const statEl = el(doc, 'div', 'jr-hl-stat');
    const more = el(doc, 'button', 'jr-more', _t('載入更多'));
    more.type = 'button';
    more.hidden = true;
    more.addEventListener('click', () => { shownLimit += PAGE_SIZE; render(); });

    const parent = listEl.parentNode;
    parent.insertBefore(headRow, listEl);
    parent.insertBefore(tools, listEl);
    parent.insertBefore(statEl, listEl);
    parent.insertBefore(more, listEl.nextSibling);

    let entries = [];
    let loaded = false;
    let shownLimit = PAGE_SIZE;
    let lastSig = '';
    const app = appShare(win);
    const saveLabel = app ? _t('分享') : _t('下載');

    async function exportText(text, name) {
      if (app) {
        let r = null;
        try { r = await app.shareFile(text, name); } catch (_) { r = null; }
        if (!r || r.ok === false) toast(_t('分享失敗'), 'error');
        return;
      }
      if (downloadText(text, name, win, doc)) toast(_t('已下載 {name}', { name }), 'success');
      else toast(_t('下載失敗'), 'error');
    }
    const actions = {
      saveLabel,
      copy: async (entry) => {
        const ok = await copyText(entryMarkdown(entry), win, doc);
        toast(ok ? _t('已複製這篇的重點') : _t('複製失敗'), ok ? 'success' : 'error');
      },
      save: (entry) => exportText(entryMarkdown(entry), entryFileName(entry))
    };
    exportBtn.addEventListener('click', () => {
      const list = visible();
      if (!list.length) { toast(_t('沒有可以匯出的重點'), 'info'); return; }
      exportText(allMarkdown(list), _t('JRead 重點 {date}', { date: formatDate(Date.now()) }) + '.md');
    });

    function visible() {
      const mode = sortMode === 'saved' && canSortBySaved(entries) ? 'saved' : 'recent';
      return sortEntries(filterEntries(entries, search.value), mode);
    }

    function render() {
      const canSaved = canSortBySaved(entries);
      sortBox.hidden = !canSaved;
      const mode = sortMode === 'saved' && canSaved ? 'saved' : 'recent';
      for (const b of sortBtns) b.classList.toggle('is-active', b.getAttribute('data-sort') === mode);
      const total = entries.reduce((n, e) => n + e.count, 0);
      countEl.textContent = loaded || entries.length ? _t('{n} 篇 · {total} 則', { n: entries.length, total }) : '';
      exportBtn.disabled = !entries.length;
      const list = visible();
      listEl.textContent = '';
      statEl.textContent = search.value.trim() && entries.length ? _t('找到 {n} 篇', { n: list.length }) : '';
      if (!entries.length) {
        more.hidden = true;
        if (loaded) showMsg(_t('還沒有畫過重點：在文章頁選取文字後按「畫重點」（或 H 鍵）'));
        return;
      }
      if (!list.length) { more.hidden = true; showMsg(_t('找不到符合的重點')); return; }
      hideMsg();
      for (const e of list.slice(0, shownLimit)) listEl.appendChild(createEntryCard(e, doc, actions));
      more.hidden = list.length <= shownLimit;
    }

    function setCache(cache) {
      // v3.27.0：離線畫的 / 刪的重點還沒送出，一起疊上去
      const next = buildEntries(OB ? OB.overlayHighlightCache(cache) : cache, HL, { service });
      const sig = JSON.stringify(next.map((e) => [e.id, e.meta, e.highlights]));
      entries = next;
      if (sig === lastSig) return false;
      lastSig = sig;
      return true;
    }

    let searchTimer = null;
    search.addEventListener('input', () => {
      if (searchTimer) win.clearTimeout(searchTimer);
      searchTimer = win.setTimeout(() => { searchTimer = null; shownLimit = PAGE_SIZE; render(); }, 150);
    });
    // Esc：搜尋框有字先清掉，沒有就返回清單
    win.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      if (doc.activeElement === search && search.value) { search.value = ''; shownLimit = PAGE_SIZE; render(); return; }
      const t = e.target;
      if (t && t !== search && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '')) return;
      goBack();
    });

    // 補送完暫時 id 換成真的：重讀快取重畫
    if (OB) OB.subscribe(() => { sync(); return false; });
    let syncing = null;
    function sync() {
      if (syncing) return syncing;
      syncing = HL.syncAllHighlights({ PC, storage, token: creds.token, base: creds.base }).then((r) => {
        syncing = null;
        if (r.ok) {
          const changed = setCache(r.cache);
          const first = !loaded;
          loaded = true;
          if (changed || first) render();
          return r;
        }
        if (!loaded && !entries.length) {
          loaded = true;
          showMsg(PC.serviceErrorMessage(r.result, { action: _t('載入重點'), service }), true);
          countEl.textContent = '';
        } else {
          toast(PC.serviceErrorMessage(r.result, { action: _t('更新重點'), service }), 'error');
        }
        return r;
      });
      return syncing;
    }

    // 先畫快取，再背景全量同步
    (OB ? OB.ready : Promise.resolve()).then(() => HL.readStoredCache(storage, creds.token, creds.base)).then((cached) => {
      if ((cached || OB) && setCache(cached) && entries.length) { loaded = true; render(); }
      sync();
    });

    return { refresh: sync, render: () => render() };
  }

  const api = {
    TAB_ID, SORT_KEY, BACK_KEY, PAGE_SIZE, SORTS,
    plainText, buildEntries, canSortBySaved, sortEntries, siteOf, filterEntries, formatDate, bylineOf,
    entrySection, entryMarkdown, allMarkdown, safeFileName, entryFileName, articleLinkOf, copyText, downloadText, backHrefFor, articleHref,
    createEntryCard, mount
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.__JReadReaderHlPage = api;
})(typeof window !== 'undefined' ? window : globalThis);
