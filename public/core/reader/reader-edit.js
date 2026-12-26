// JRead — Article View 編輯文章（v3.10.0）
//
// Jimmy 2026-12-01「JReader 的網頁版加入編輯文章的功能，可以針對文章翻譯的問題更正」。裁定：整篇編輯模式（按
// 「編輯文章」或 E 進入（封存從 E 改 A），點文字直接改，上方工具列「取消 / 儲存」）、所有 JReader 文章頁都有（網頁版、擴充的
// JReader 頁、iOS App；Readwise / Instapaper 與公開分享頁沒有）、標題與內文都能改。
//
// 怎麼存回去（關鍵：畫面上的 DOM 不能直接存）——閱讀模式畫出來的主文被 cleaner / styler 動過（inline 樣式、
// 隱藏、重點 <mark>、pangu 空白…），整份序列化回去會把這些都寫進伺服器。做法：
//   1. buildArticleContainer（reader-article.js，opts.keepSource）在清理前把伺服器給的 html_content 複製一份
//     「原稿」，並記下「畫面上的元素 → 原稿裡對應的元素」（WeakMap；清理是原地進行，留下來的元素就是畫面上那些）
//   2. 編輯模式只讓「葉節點區塊」（段落、標題、清單項、圖說、表格格子…裡面沒有別的區塊）可以打字，每塊各自
//     contenteditable（plaintext-only）：不能跨段刪除、Enter 只在段內換行（<br>，v3.11.2）、貼上只收純文字——
//     段落不會增減
//   3. 儲存時每個改過的區塊算「改前文字 → 改後文字」的差異，套到原稿對應元素的文字節點上（只動有改的字，
//     同一段裡沒改到的連結、粗體原樣保留），原稿整份送 PUT /api/v1/documents/<id>/content
//   4. 成功後走「重新抓取文章」同一條路（刪這篇的本機快取＋重新整理），畫面換成伺服器上的新版本
// 原稿文字跟畫面文字不一樣時（JRead 排版加了空白之類）先對齊兩者再換算位置；差太多就放棄那一段、告訴使用者。
//
//
// v3.18.0（Jimmy 2026-12-05「請將 Shinkansen 編輯譯文的功能移植到 JRead」→ 選 JReader 編輯文章；搜尋取代、逐步
// 復原、連結邊界補字三項）：
//   - 搜尋取代：工具列「搜尋取代」展開第二列。引擎在 lib/edit-find-replace.js（移植自 Shinkansen），範圍＝
//     標題＋所有可編輯區塊；取代只改文字節點，存回走原本的「改前 → 改後」字差，不必另一條路
//   - 逐步復原：工具列「復原」與 ⌘Z / Ctrl+Z。每一步記改動前那幾個區塊的 innerHTML——同一區塊連續打字算
//     一步、每次個別取代一步、「全部取代」整批一步，照相反順序還原
//   - 連結邊界補字：lib/edit-link-repair.js（移植自 Shinkansen）——刪掉連結裡的字後接著打字，新字留在連結裡
//
// dual export：module.exports 給 jsdom spec、window.__JReadReaderEdit 給頁面。
(function (global) {
  'use strict';

  // Node（spec）下直接 require；頁面上由 article.html 先載、走全域
  let FR_MOD = null;
  let LR_MOD = null;
  if (typeof module !== 'undefined' && module.exports && typeof require === 'function') {
    try { FR_MOD = require('../lib/edit-find-replace.js'); LR_MOD = require('../lib/edit-link-repair.js'); } catch (_) { /* */ }
  }

  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const EDITING_ATTR = 'data-jread-editing';      // <html> 上：編輯模式中（畫重點的選取工具列看到就不出來）
  const BLOCK_ATTR = 'data-jread-edit-block';     // 可編輯的區塊；值 'changed'＝改過
  const RUN_ATTR = 'data-jread-edit-run';         // 散落文字的暫時外殼（v3.26.2，looseRuns）
  const BAR_ID = '__jread-edit-bar';
  const STYLE_ID = '__jread-edit-style';
  // 搜尋命中的標示（CSS Custom Highlight API：只登記 Range、不改 DOM）
  const FIND_HL = 'jread-edit-find';
  const FIND_HL_CURRENT = 'jread-edit-find-current';
  const UNDO_MAX = 200;
  // 區塊元素。葉節點＝自己是區塊、裡面沒有別的區塊
  const BLOCK_TAGS = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'figcaption', 'dt', 'dd', 'td', 'th',
    'caption', 'pre', 'div', 'section', 'article', 'aside', 'header', 'footer', 'figure', 'summary', 'details', 'address',
    'main', 'nav', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'ul', 'ol', 'dl', 'hgroup'];
  const BLOCK_SEL = BLOCK_TAGS.join(', ');
  // 原稿文字跟畫面文字對不上的比例超過這個就放棄那一段（不冒險改錯地方）
  const MAX_DRIFT_RATIO = 0.3;
  // 差異之間只隔這麼幾個沒改的字就併成一段（避免逐字比對把一句改寫拆成零碎的替換、插進錯的格式裡）
  const MERGE_GAP = 2;
  // LCS 表格上限（字數相乘）：超過就整段中間當一個替換
  const LCS_MAX_CELLS = 2500000;

  // ---- 純函式 ----

  // a → b 的差異：[{ start, end, text }]（a 的 [start, end) 換成 text），依位置排序、不重疊。
  // opts.merge === false：不併相鄰差異（對齊原稿與畫面文字用，要最細的對應）
  function diffText(a, b, opts) {
    a = String(a == null ? '' : a);
    b = String(b == null ? '' : b);
    if (a === b) return [];
    let pre = 0;
    const minLen = Math.min(a.length, b.length);
    while (pre < minLen && a.charCodeAt(pre) === b.charCodeAt(pre)) pre++;
    let suf = 0;
    while (suf < minLen - pre && a.charCodeAt(a.length - 1 - suf) === b.charCodeAt(b.length - 1 - suf)) suf++;
    const am = a.slice(pre, a.length - suf);
    const bm = b.slice(pre, b.length - suf);
    const n = am.length;
    const m = bm.length;
    if (!n || !m || n * m > LCS_MAX_CELLS) return [{ start: pre, end: pre + n, text: bm }];
    // LCS 長度表（倒著填，方便正向回溯）
    const W = m + 1;
    const L = new Uint32Array((n + 1) * W);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        L[i * W + j] = am.charCodeAt(i) === bm.charCodeAt(j) ? L[(i + 1) * W + j + 1] + 1
          : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
      }
    }
    const hunks = [];
    let i = 0;
    let j = 0;
    let cur = null;
    const flush = () => { if (cur) { hunks.push(cur); cur = null; } };
    while (i < n || j < m) {
      if (i < n && j < m && am.charCodeAt(i) === bm.charCodeAt(j)) { flush(); i++; j++; continue; }
      if (!cur) cur = { start: pre + i, end: pre + i, text: '' };
      if (j < m && (i >= n || L[i * W + j + 1] >= L[(i + 1) * W + j])) { cur.text += bm[j]; j++; } else { i++; cur.end = pre + i; }
    }
    flush();
    return opts && opts.merge === false ? hunks : mergeHunks(hunks, a);
  }

  // 只隔 MERGE_GAP 個字以內的相鄰差異併成一段（中間沒改的字放進替換文字裡）
  function mergeHunks(hunks, a) {
    const out = [];
    for (const h of hunks) {
      const last = out[out.length - 1];
      if (last && h.start - last.end <= MERGE_GAP) {
        last.text += a.slice(last.end, h.start) + h.text;
        last.end = h.end;
      } else {
        out.push({ start: h.start, end: h.end, text: h.text });
      }
    }
    return out;
  }

  // 用 s → r 的差異把 r 上的位置換成 s 上的位置。落在 r 多出來的字裡：在那段開頭＝那段在 s 的開頭，否則＝結尾
  function mapOffset(hunksSR, p) {
    let sPos = 0;
    let rPos = 0;
    for (const h of hunksSR) {
      const eq = h.start - sPos;
      if (p < rPos + eq) return sPos + (p - rPos);
      rPos += eq;
      sPos = h.start;
      if (p < rPos + h.text.length || (p === rPos && h.text.length === 0)) return p === rPos ? h.start : h.end;
      rPos += h.text.length;
      sPos = h.end;
    }
    return sPos + (p - rPos);
  }

  function isExcised(node, root, excise) {
    for (let n = node.parentNode; n && n !== root; n = n.parentNode) {
      if (n.nodeType === 1 && excise.has(String(n.localName || '').toLowerCase())) return true;
    }
    return false;
  }

  // 原稿元素裡「畫面看得到」的文字節點（清理時整棵拿掉的標籤——svg、button…——裡的字不算）
  // v3.11.2（Jimmy 2026-12-01「編輯時不能換行，請修正」→ 選「Enter 只在段內換行」）：區塊文字把 <br> 算成一個
  // '\n'——畫面（打字插入的 <br>）與原稿（本來就有的 <br>）同一套算法，加減換行算得出差異、套得回原稿。
  // 編輯時為了讓游標看得到最後一行空行而補的 <br data-jread-edit-filler> 不算（只在畫面上，不存）
  const FILLER_ATTR = 'data-jread-edit-filler';
  // 區塊裡「畫面看得到」的字與換行：[{ node, len, br }]。清理時整棵拿掉的標籤（svg、button…）裡的字不算
  function piecesOf(el, excise) {
    const out = [];
    const ex = excise || new Set();
    const walk = (n) => {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) out.push({ node: c, len: c.data.length, br: false });
        else if (c.nodeType === 1) {
          const tag = String(c.localName || '').toLowerCase();
          if (tag === 'br') { if (!c.hasAttribute(FILLER_ATTR)) out.push({ node: c, len: 1, br: true }); continue; }
          if (!ex.has(tag)) walk(c);
        }
      }
    };
    if (el && !(el.nodeType === 1 && ex.has(String(el.localName || '').toLowerCase()))) walk(el);
    return out;
  }
  function textNodesOf(el, excise) {
    return piecesOf(el, excise).filter((p) => !p.br).map((p) => p.node);
  }
  function visibleText(el, excise) {
    return piecesOf(el, excise).map((p) => (p.br ? '\n' : p.node.data)).join('');
  }
  // 畫面上區塊的文字（同 visibleText 的算法；畫面上沒有被清理拿掉的標籤）
  function blockText(el) {
    return visibleText(el);
  }

  // 文字（可能含 '\n'）→ 文字節點與 <br> 交錯的 fragment
  function textFragment(doc, text) {
    const frag = doc.createDocumentFragment();
    String(text).split('\n').forEach((part, i) => {
      if (i) frag.appendChild(doc.createElement('br'));
      if (part) frag.appendChild(doc.createTextNode(part));
    });
    return frag;
  }

  // 把差異（el 可見文字上的位置）套到 el：刪的範圍可能跨好幾個節點（範圍內的 <br> 整個拿掉）；插入的字放進起點
  // 所在的節點（起點剛好在兩個節點交界時放進後面那個；在全文最後就接在最後一個節點後面），含換行時插成文字＋<br>。
  // 由後往前套、每套一段重算位置，前面的位置不會跑掉。先插入、再刪插入點後面那段
  function applyHunks(el, hunks, excise) {
    if (!piecesOf(el, excise).length) return false;
    const doc = el.ownerDocument;
    const sorted = hunks.slice().sort((x, y) => y.start - x.start);
    for (const h of sorted) {
      const spans = [];
      let off = 0;
      for (const p of piecesOf(el, excise)) { spans.push({ p, s: off, e: off + p.len }); off += p.len; }
      if (!spans.length || h.start < 0 || h.end > off || h.start > h.end) return false;
      const text = String(h.text || '');
      if (text) {
        const target = spans.find((sp) => h.start >= sp.s && h.start < sp.e)
          || spans.filter((sp) => sp.e === h.start).pop() || spans[spans.length - 1];
        const at = h.start - target.s;
        const node = target.p.node;
        if (!target.p.br && text.indexOf('\n') === -1) {
          node.data = node.data.slice(0, at) + text + node.data.slice(at);
        } else if (!target.p.br) {
          const rest = node.splitText(at);
          rest.parentNode.insertBefore(textFragment(doc, text), rest);
        } else if (h.start === target.s) {
          node.parentNode.insertBefore(textFragment(doc, text), node);
        } else {
          node.parentNode.insertBefore(textFragment(doc, text), node.nextSibling);
        }
      }
      if (h.end > h.start) {
        const ds = h.start + text.length;
        const de = h.end + text.length;
        let o = 0;
        for (const p of piecesOf(el, excise)) {
          const s0 = o;
          const e0 = o + p.len;
          o = e0;
          const a = Math.max(ds, s0);
          const b = Math.min(de, e0);
          if (a >= b) continue;
          if (p.br) { p.node.parentNode.removeChild(p.node); continue; }
          p.node.data = p.node.data.slice(0, a - s0) + p.node.data.slice(b - s0);
        }
      }
    }
    // 改到沒字的行內殼（連結、粗體…，裡面也沒有圖）拿掉，不留空的 <a>
    const empties = Array.from(el.querySelectorAll('a, b, strong, i, em, span, u, s, small, sup, sub, mark, code, q, cite, abbr'));
    for (const e of empties.reverse()) {
      if (!e.parentNode || e.textContent) continue;
      if (e.querySelector('img, picture, video, audio, br, svg, math')) continue;
      e.parentNode.removeChild(e);
    }
    return true;
  }

  // 一個區塊：使用者在畫面上把 before 改成 after；原稿元素的可見文字是 sourceText。回原稿上的差異，或 null（對不上）
  function planBlockEdit(sourceText, before, after) {
    // 編輯器打的空白常是 nbsp（連續空白、行尾）：原本沒有 nbsp 的段落一律換回一般空白再比
    if (String(before).indexOf('\u00a0') === -1) after = String(after).replace(/\u00a0/g, ' ');
    const user = diffText(before, after).map((h) => ({ start: h.start, end: h.end, text: h.text.replace(/\u00a0/g, ' ') }));
    if (!user.length) return [];
    if (sourceText === before) return user;
    const drift = diffText(sourceText, before, { merge: false });
    let changed = 0;
    for (const h of drift) changed += Math.max(h.end - h.start, h.text.length);
    if (changed > Math.max(sourceText.length, before.length) * MAX_DRIFT_RATIO) return null;
    return user.map((h) => {
      const s = mapOffset(drift, h.start);
      const e = Math.max(s, mapOffset(drift, h.end));
      return { start: s, end: e, text: h.text };
    });
  }

  // 改到的重點：before / after＝[{ id, text }]（reader-highlights highlightItems 讀畫面上的 <mark>）。回改後文字不同的
  // [{ id, text }]；整段被刪光（after 沒有這個 id）的不列——那條重點留給伺服器標失去定位；skip(id)＝這條不要送
  //（例如它有字落在排版對不上、沒存回去的段落裡）。比對忽略空白（定位本來就不看空白）
  function changedHighlights(before, after, skip) {
    const squash = (t) => String(t || '').replace(/\s+/g, '');
    const now = new Map((after || []).map((h) => [h.id, h.text]));
    const out = [];
    for (const h of before || []) {
      const t = now.get(h.id);
      if (!t || !t.trim() || squash(t) === squash(h.text)) continue;
      if (typeof skip === 'function' && skip(h.id)) continue;
      out.push({ id: h.id, text: t });
    }
    return out;
  }

  // 標題：空白收成一個、去頭尾
  function cleanTitle(t) {
    return String(t == null ? '' : t).replace(/[\s\u00a0]+/g, ' ').trim();
  }

  // 把各區塊的修改套到原稿的複本上，回 { html, applied, failed }。source＝{ root, map }（reader-article
  // articleSource）；edits＝[{ el（畫面上的區塊）, before, after, range? }]。原稿本身不動（存失敗可以再試）。
  // range＝{ first, last }：散落文字（looseRuns）在原稿裡對應的那一串節點，沒有就用 map 找 el 的原稿元素。
  // v3.26.2：改後整段沒有字（只剩空白 / 換行）＝刪掉這一段——原稿元素整個拿掉（pruneEmptied），不留空的 <p>
  //（Jimmy 2026-12-07「如果一段的文字被清空，也清空段落本來的佔位」；之前清空後瀏覽器補的 <br> 會被當成換行存回去）
  function buildEditedHtml(source, edits, excise) {
    const root = source.root;
    const all = Array.from(root.querySelectorAll('*'));
    const clone = root.cloneNode(true);
    const cloneAll = clone.querySelectorAll('*');
    const index = new Map();
    all.forEach((e, i) => index.set(e, i));
    // 原稿節點 → 複本的同一個節點（文字節點也行）。先全部找好再動手：套修改會切文字節點、搬節點，位置會跑掉
    const cloneOf = (node) => {
      const path = [];
      for (let n = node; n && n !== root; n = n.parentNode) {
        if (!n.parentNode) return null;
        path.push(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
      }
      let c = clone;
      for (let i = path.length - 1; i >= 0 && c; i--) c = c.childNodes[path[i]];
      return c || null;
    };
    const jobs = edits.map((ed) => {
      if (ed.range) return { ed, first: cloneOf(ed.range.first), last: cloneOf(ed.range.last) };
      const srcEl = source.map.get(ed.el);
      const idx = srcEl ? index.get(srcEl) : undefined;
      return { ed, target: idx != null ? cloneAll[idx] : null };
    });
    let applied = 0;
    const failed = [];
    for (const job of jobs) {
      const ed = job.ed;
      let target = job.target;
      let wrapped = false;
      if (ed.range) {
        target = wrapRange(job.first, job.last);
        wrapped = !!target;
      }
      if (!target || !target.parentNode) { failed.push(ed); continue; }
      const emptied = isBlankText(ed.after);
      const plan = planBlockEdit(visibleText(target, excise), ed.before, emptied ? '' : ed.after);
      const ok = !!plan && (!plan.length || applyHunks(target, plan, excise));
      if (ok && plan.length && emptied) pruneEmptied(target, clone);
      if (wrapped && target.parentNode) unwrap(target);
      if (!ok) { failed.push(ed); continue; }
      if (plan.length) applied++;
    }
    return { html: clone.innerHTML, applied, failed };
  }

  function isBlankText(t) { return !String(t == null ? '' : t).replace(/[\s ]+/g, ''); }
  // 同一個父節點下 first…last 這一串節點包進一個暫時的 <span>（套修改用，套完 unwrap）；不是同一串回 null
  function wrapRange(first, last) {
    if (!first || !last || !first.parentNode || first.parentNode !== last.parentNode) return null;
    const nodes = [];
    for (let n = first; n; n = n.nextSibling) { nodes.push(n); if (n === last) break; }
    if (nodes[nodes.length - 1] !== last) return null;
    const span = first.ownerDocument.createElement('span');
    first.parentNode.insertBefore(span, first);
    for (const n of nodes) span.appendChild(n);
    return span;
  }
  function unwrap(span) {
    const p = span.parentNode;
    if (!p) return;
    while (span.firstChild) p.insertBefore(span.firstChild, span);
    p.removeChild(span);
  }
  // 清空的段落：元素整個拿掉；拿掉後外層也空了（沒有字、沒有圖表）就一路往上拿，到 root 為止。
  // 裡面還有圖 / 影片 / 表格的不動（只是字沒了）；表格的格子與列不動（拿掉會讓欄位錯位）
  const PRUNE_KEEP_SEL = 'img, picture, video, audio, iframe, svg, math, canvas, object, embed, hr, table';
  const PRUNE_KEEP_TAGS = new Set(['td', 'th', 'tr', 'thead', 'tbody', 'tfoot', 'table', 'caption', 'body', 'html']);
  function pruneEmptied(el, root) {
    let cur = el;
    while (cur && cur !== root && cur.nodeType === 1 && cur.parentNode) {
      if (PRUNE_KEEP_TAGS.has(String(cur.localName || '').toLowerCase())) break;
      if (!isBlankText(cur.textContent) || cur.querySelector(PRUNE_KEEP_SEL)) break;
      const p = cur.parentNode;
      p.removeChild(cur);
      cur = p;
    }
  }

  // 畫面主文裡可以編輯的區塊：有原稿對應、裡面沒有別的區塊、有字、畫得出來
  function editableBlocks(bodyEl, source, isRendered) {
    if (!bodyEl || !source) return [];
    const vis = isRendered || ((e) => e.getClientRects && e.getClientRects().length > 0);
    const out = [];
    for (const el of Array.from(bodyEl.querySelectorAll(BLOCK_SEL))) {
      if (!source.map.has(el)) continue;
      if (el.querySelector(BLOCK_SEL)) continue;
      if (!el.textContent || !el.textContent.trim()) continue;
      if (!vis(el)) continue;
      out.push(el);
    }
    return out;
  }

  // v3.26.2（Jimmy 2026-12-07「編輯文章時有部分編輯不到」：Substack 的「升級為付費訂閱」是直接放在主文容器底下的
  // <a>，前後是 <p>）：散落文字＝「裡面還有別的區塊」的容器底下，沒被任何葉節點區塊包住的字與行內元素（裸的連結、
  // 圖下方沒包 <p> 的圖說、文末的作者列）。editableBlocks 只收區塊元素，這些字沒有自己的區塊所以點不到。
  // 回 [{ parent, nodes, range: { first, last } }]：nodes＝畫面上連續的一串節點（頭尾的空白、<br> 不算），
  // range＝原稿裡對應的那一串——用前後相鄰的元素（都要有原稿對應）在原稿裡夾出來；夾不出來的不列。
  // 呼叫端（begin）把 nodes 包進一個 <span> 當可編輯區塊，收掉編輯模式時拆掉
  function isSkippable(n) {
    if (n.nodeType === 8) return true;
    if (n.nodeType === 3) return isBlankText(n.data);
    return n.nodeType === 1 && String(n.localName || '').toLowerCase() === 'br';
  }
  function trimNodes(nodes) {
    let s = 0;
    let e = nodes.length;
    while (s < e && isSkippable(nodes[s])) s++;
    while (e > s && isSkippable(nodes[e - 1])) e--;
    return nodes.slice(s, e);
  }
  function looseRuns(bodyEl, source, isRendered) {
    if (!bodyEl || !source) return [];
    const vis = isRendered || ((e) => e.getClientRects && e.getClientRects().length > 0);
    const isBlockish = (n) => n.nodeType === 1 && (n.matches(BLOCK_SEL) || !!n.querySelector(BLOCK_SEL));
    const parents = [bodyEl].concat(Array.from(bodyEl.querySelectorAll('*'))).filter((e) => e.querySelector(BLOCK_SEL));
    const out = [];
    for (const parent of parents) {
      const kids = Array.from(parent.childNodes);
      let i = 0;
      while (i < kids.length) {
        if (isBlockish(kids[i])) { i++; continue; }
        let j = i;
        while (j < kids.length && !isBlockish(kids[j])) j++;
        const prev = i > 0 ? kids[i - 1] : null;      // 前後相鄰的區塊元素（沒有＝這一串在容器開頭 / 結尾）
        const next = j < kids.length ? kids[j] : null;
        const nodes = trimNodes(kids.slice(i, j));
        i = j;
        if (!nodes.length || isBlankText(nodes.map((n) => n.textContent || '').join(''))) continue;
        // 整串都是畫不出來的元素（display:none 的 <time>）不列
        if (nodes.every((n) => n.nodeType !== 3 || isBlankText(n.data))
          && !nodes.some((n) => n.nodeType === 1 && !isBlankText(n.textContent) && vis(n))) continue;
        if ((prev && !source.map.has(prev)) || (next && !source.map.has(next))) continue;
        const srcPrev = prev ? source.map.get(prev) : null;
        const srcNext = next ? source.map.get(next) : null;
        const srcParent = source.map.get(parent) || (srcPrev || srcNext || {}).parentNode || null;
        if (!srcParent) continue;
        if ((srcPrev && srcPrev.parentNode !== srcParent) || (srcNext && srcNext.parentNode !== srcParent)) continue;
        const srcNodes = [];
        for (let n = srcPrev ? srcPrev.nextSibling : srcParent.firstChild; n && n !== srcNext; n = n.nextSibling) srcNodes.push(n);
        const trimmed = trimNodes(srcNodes);
        if (!trimmed.length) continue;
        out.push({ parent, nodes, range: { first: trimmed[0], last: trimmed[trimmed.length - 1] } });
      }
    }
    return out;
  }

  // ---- 頁面上的編輯模式 ----

  // 工具列兩列：主列（狀態＋搜尋取代、復原、取消、儲存）、搜尋取代列（展開才出現，在主列下方）。
  // 對齊：主列按鈕同高 32；搜尋取代列兩個輸入框同寬、兩組按鈕同寬（132＝56+6+32+6+32＝52+6+74），
  // 窄版換成兩列時左右邊緣都對齊
  const BAR_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .bar {
      /* 置中用 left/right 0＋margin auto＋fit-content，不用 left:50%＋translateX：後者可用寬度只剩半個視窗，
         搜尋取代列展開或手機上按鈕會被擠成兩排（2026-12-05 真 Chromium 量：390 寬時工具列只有 200px） */
      position: fixed; z-index: 2147483600; top: calc(10px + env(safe-area-inset-top, 0px)); left: 0; right: 0; margin: 0 auto;
      width: fit-content; display: flex; flex-direction: column; gap: 8px; max-width: calc(100vw - 32px);
      padding: 8px 8px 8px 16px; border: 1px solid var(--line); border-radius: 12px;
      background: var(--bg); color: var(--fg); box-shadow: 0 6px 24px rgba(0,0,0,.18);
      font: 14px/1.4 -apple-system, BlinkMacSystemFont, "PingFang TC", "Noto Sans TC", sans-serif;
    }
    .main-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
    .label { flex: 1 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; margin-right: 2px; }
    .label b { font-weight: 600; }
    .count { color: var(--muted); }
    button {
      flex: none; width: 64px; height: 32px; padding: 0; border: 1px solid var(--line); border-radius: 8px; background: transparent;
      color: var(--fg); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;
    }
    button.find-toggle { width: 84px; }
    button.find-toggle[aria-expanded="true"] { border-color: var(--link); box-shadow: inset 0 0 0 1px var(--link); }
    button.save { background: var(--link); border-color: var(--link); color: #fff; }
    button:disabled { opacity: .55; cursor: default; }
    .find-row {
      display: none; grid-template-columns: 168px 132px 168px 132px; align-items: center; gap: 8px;
      padding: 8px 0 0; border-top: 1px solid var(--line);
    }
    .bar.find-open .find-row { display: grid; }
    .field {
      width: 100%; min-width: 0; height: 32px; padding: 0 8px; border: 1px solid var(--line); border-radius: 8px;
      background: transparent; color: var(--fg); font: inherit; font-size: 13px; outline: none;
    }
    .field::placeholder { color: var(--muted); }
    .field:focus { border-color: var(--link); }
    .cluster { display: flex; align-items: center; gap: 6px; width: 132px; }
    .hits { width: 56px; text-align: center; color: var(--muted); font-size: 13px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    button.nav { width: 32px; }
    button.rep { width: 52px; }
    button.rep-all { width: 74px; }
    @media (max-width: 700px) {
      .bar.find-open { width: min(calc(100vw - 32px), 480px); }
      .find-row { grid-template-columns: minmax(0, 1fr) 132px; }
    }
    @media (max-width: 520px) {
      .label { flex: 1 0 100%; margin-right: 0; }
    }
    /* 觸控裝置：輸入框字級 < 16px 時 iOS Safari 聚焦會自動放大整頁 */
    @media (pointer: coarse) { .field { font-size: 16px; } }
  `;
  // 改過的區塊底色與 body 往下推（工具列不壓標題）用 inline !important：styler 對主文與 body 下了權重很高的
  // !important（`[data-jread-active="1"] :not(figure):not(…)… { background: transparent !important }`），樣式表
  // 蓋不過（2026-12-01 真瀏覽器量：底色 transparent、body padding 0）。離開編輯模式時 style 屬性原樣還原
  const BAR_SPACE_PX = 64;
  // 淡藍：重點是黃色，改過的段落不能跟重點像（2026-12-01 截圖比對）
  const CHANGED_BG = 'rgba(66, 133, 244, .16)';
  const PAGE_CSS = (link) => `
    [${EDITING_ATTR}] [${BLOCK_ATTR}] { cursor: text !important; border-radius: 3px !important; outline: 1px dashed transparent !important; outline-offset: 3px !important; }
    [${EDITING_ATTR}] [${BLOCK_ATTR}]:hover { outline-color: ${link} !important; }
    [${EDITING_ATTR}] [${BLOCK_ATTR}]:focus { outline: 2px solid ${link} !important; outline-offset: 3px !important; }
    ::highlight(${FIND_HL}) { background-color: rgba(255, 170, 0, .45); }
    ::highlight(${FIND_HL_CURRENT}) { background-color: #e65100; color: #fff; text-decoration: underline; }
  `;

  // opts：{ doc, win, NS, PC, creds, docData, container, source, excise, toast?, dialog?, RC?, isPaged?, refetch?,
  //        isRendered? }。回 { start, cancel, save, isEditing, changedCount }；不能用（沒有原稿、服務不支援）回 null
  function attach(opts) {
    const o = opts || {};
    const { doc, win, NS, PC, creds, docData, container, source } = o;
    if (!doc || !win || !PC || typeof PC.updateJReaderContent !== 'function') return null;
    if (!creds || !creds.token || !docData || docData.id == null || !container || !source) return null;
    const id = String(docData.id);
    const excise = o.excise || new Set();
    const RC = o.RC || global.__JReadReaderCache;
    const toast = o.toast || ((msg, kind) => {
      if (NS && NS.toast && typeof NS.toast.show === 'function') NS.toast.show(msg, { kind: kind || 'info', id: 'jr-edit' });
    });
    const D = o.dialog || global.__JReadReaderDialog;
    const confirmDialog = (text) => (D && typeof D.confirm === 'function' ? D.confirm(text, { doc, win }) : Promise.resolve(true));

    let editing = false;
    let busy = false;
    let blocks = [];          // [{ el, before }]
    let titleEl = null;
    let titleBefore = '';
    let hostEl = null;
    let countEl = null;
    let saveBtn = null;
    let cancelBtn = null;
    let styleEl = null;
    let savedExit = null;
    let bodyStyle = null;     // 進編輯模式前 body 的 style 屬性（null＝沒有）
    let hlBefore = [];        // 進編輯模式時每條重點的文字（v3.10.1：存檔時改到的重點文字跟著更新）
    // v3.18.0：搜尋取代、逐步復原、連結邊界補字
    const FR = o.findReplace || global.__JReadEditFindReplace || FR_MOD;
    const LR = o.linkRepair || global.__JReadEditLinkRepair || LR_MOD;
    const undoStack = [];     // [{ kind: 'typing' | 'replace', items: [{ el, html }] }]，html＝那一步之前的 innerHTML
    let undoBtn = null;
    let barEl = null;
    let findToggleBtn = null;
    let findInput = null;
    let replaceInput = null;
    let hitsEl = null;
    let prevBtn = null;
    let nextBtn = null;
    let repBtn = null;
    let repAllBtn = null;
    let findOpen = false;
    let findTimer = null;
    const linkRepair = LR && typeof LR.createEditLinkRepair === 'function'
      ? LR.createEditLinkRepair({ editableSelector: '[' + BLOCK_ATTR + ']', isEditableHost: () => editing }) : null;
    // 搜尋範圍：標題＋可編輯區塊（文件順序：標題在主文上方）
    const findRoots = () => {
      if (!editing) return [];
      const out = [];
      if (titleEl && titleEl.isConnected !== false) out.push(titleEl);
      for (const b of blocks) if (b.el.isConnected !== false) out.push(b.el);
      return out;
    };
    const finder = FR && typeof FR.createDomFinder === 'function'
      ? FR.createDomFinder({ getRoots: findRoots, highlightNames: { all: FIND_HL, current: FIND_HL_CURRENT } }) : null;
    const HLM = o.highlights || global.__JReadReaderHighlights;
    const hlAttr = (HLM && HLM.HL_ATTR) || 'data-jread-hl';
    const readHighlights = () => {
      const bodyEl = container.querySelector('[data-jread-reader-body]');
      try { return bodyEl && HLM && typeof HLM.highlightItems === 'function' ? HLM.highlightItems(bodyEl) : []; } catch (_) { return []; }
    };

    function themeColors() {
      const c = RC && typeof RC.themeColorsOf === 'function' ? RC.themeColorsOf(win, container) : null;
      return c || { bg: '#ffffff', fg: '#1a1a1a', muted: 'rgba(26,26,26,0.62)', line: 'rgba(26,26,26,0.14)', link: '#1a73e8' };
    }

    function changed() {
      const list = blocks.filter((b) => blockText(b.el) !== b.before);
      const t = titleEl ? cleanTitle(titleEl.textContent) : titleBefore;
      return { list, title: titleEl && t !== titleBefore ? t : null };
    }
    function changedCount() {
      const c = changed();
      return c.list.length + (c.title != null ? 1 : 0);
    }
    function updateBar() {
      const mark = (b, on) => {
        b.el.setAttribute(BLOCK_ATTR, on ? 'changed' : '');
        if (on) b.el.style.setProperty('background-color', CHANGED_BG, 'important');
        else restoreStyle(b);
      };
      for (const b of blocks) mark(b, blockText(b.el) !== b.before);
      if (titleEl) mark(titleBlock, cleanTitle(titleEl.textContent) !== titleBefore);
      const n = changedCount();
      if (countEl) countEl.textContent = '　·　' + (n ? _t('已修改 {n} 處', { n }) : _t('點文字直接修改'));
      if (saveBtn) saveBtn.disabled = busy || !n;
      if (cancelBtn) cancelBtn.disabled = busy;
      if (undoBtn) undoBtn.disabled = busy || !undoStack.length;
    }

    // ---- 逐步復原 ----
    function pushUndo(kind, items) {
      undoStack.push({ kind, items });
      if (undoStack.length > UNDO_MAX) undoStack.shift();
      if (undoBtn) undoBtn.disabled = busy || !undoStack.length;
    }
    // 打字 / 貼上 / 換行改動前記下那個區塊。同一區塊連續編輯算一步：堆疊頂端已經是它的打字快照就不再疊
    function snapshotTyping(el) {
      if (!el) return;
      const top = undoStack[undoStack.length - 1];
      if (top && top.kind === 'typing' && top.items[0].el === el) return;
      pushUndo('typing', [{ el, html: el.innerHTML }]);
    }
    // ⌘Z 的分工（v3.18.1，Jimmy 2026-12-05「改」）：打字用瀏覽器自己的復原（一次退幾個字、⌘⇧Z 可重做），
    // 我們動過 DOM（取代、工具列復原）之後瀏覽器的復原記錄對不上新的文字節點，不能再往回退。
    // floorSig＝最近一次我們動完 DOM（或剛進編輯）時全部區塊的內容；畫面跟它一樣＝這之後沒有打過字（或已經用
    // 瀏覽器復原退光了），這時 ⌘Z 才走工具列這一套；不一樣就放給瀏覽器
    let floorSig = null;
    function contentSig() { return findRoots().map((el) => el.innerHTML).join('\u0001'); }
    function markFloor() { floorSig = editing ? contentSig() : null; }
    function typedSinceFloor() { return floorSig != null && contentSig() !== floorSig; }
    function undo() {
      if (!editing || busy) return false;
      // 跳過還原後畫面不會變的步驟（打的字已經用瀏覽器的 ⌘Z 退掉，那一步的快照就等於現在）
      let entry = undoStack.pop();
      while (entry && entry.items.every((it) => it.el.innerHTML === it.html)) entry = undoStack.pop();
      if (!entry) { updateBar(); return false; }
      for (const it of entry.items) { if (it.el.isConnected !== false) it.el.innerHTML = it.html; }
      markFloor();
      if (linkRepair) linkRepair.reset(); // 整段換回後記著的連結已經不在頁面上
      updateBar();
      if (findOpen) recomputeFind(); // 文字節點換過，命中重算（停在原本那一筆附近，不捲動）
      return true;
    }

    // ---- 搜尋取代 ----
    function updateFindUi() {
      if (!hitsEl || !finder) return;
      const total = finder.total();
      hitsEl.textContent = (finder.currentIndex() + 1) + ' / ' + total;
      const empty = total === 0;
      for (const b of [prevBtn, nextBtn, repBtn, repAllBtn]) if (b) b.disabled = empty || busy;
    }
    // 工具列變高（搜尋取代列展開、窄版換成兩列）時 body 跟著往下推，不壓到標題
    function syncBarSpace() {
      if (!doc.body || !editing) return;
      let bottom = 0;
      try { bottom = barEl ? barEl.getBoundingClientRect().bottom : 0; } catch (_) { /* */ }
      doc.body.style.setProperty('padding-top', Math.max(BAR_SPACE_PX, Math.ceil(bottom) + 12) + 'px', 'important');
    }
    function revealFind() {
      if (!finder || !barEl) return;
      let top = 0;
      try { top = barEl.getBoundingClientRect().bottom || 0; } catch (_) { /* */ }
      try { finder.reveal({ top }); } catch (_) { /* jsdom 沒有版面 */ }
    }
    // ro：{ anchor?, fromViewport?, reveal? }（見 lib createDomFinder.recompute）
    function recomputeFind(ro) {
      if (!finder) return;
      const r = ro || {};
      if (findTimer) { win.clearTimeout(findTimer); findTimer = null; }
      finder.recompute(findOpen && findInput ? findInput.value : '', r);
      updateFindUi();
      if (r.reveal) revealFind();
    }
    function findStep(direction) {
      if (!finder) return;
      finder.step(direction);
      updateFindUi();
      revealFind();
    }
    // 個別取代：只換目前那一筆，然後跳到下一筆
    function replaceCurrent() {
      if (!finder || !editing || busy || !findInput) return false;
      // v3.28.8（review 2026-12-26 R9-07）：打字後的命中清單是延後 150ms 重算的；還沒重算就按取代，
      // 用的是舊的命中位置。先同步重算一次
      if (findTimer) { win.clearTimeout(findTimer); findTimer = null; recomputeFind(); }
      const r = finder.replaceCurrent(findInput.value, replaceInput ? replaceInput.value : '');
      if (!r) return false;
      if (r.changed) { pushUndo('replace', [{ el: r.root, html: r.html }]); markFloor(); } // 取代成一樣的字不留空的復原步驟
      if (linkRepair) linkRepair.reset();
      updateBar();
      recomputeFind({ anchor: r.anchor, reveal: true });
      return !!r.changed;
    }
    // 全部取代：整批算一步復原。回取代處數
    function replaceAll() {
      if (!finder || !editing || busy || !findInput || finder.total() === 0) return 0;
      const r = finder.replaceAll(findInput.value, replaceInput ? replaceInput.value : '');
      if (r.items.length) { pushUndo('replace', r.items); markFloor(); }
      if (linkRepair) linkRepair.reset();
      updateBar();
      recomputeFind();
      toast(_t('已取代 {n} 處', { n: r.count }), 'info');
      return r.count;
    }
    function setFindOpen(open) {
      if (!finder || !barEl) return;
      findOpen = !!open && editing;
      barEl.classList.toggle('find-open', findOpen);
      if (findToggleBtn) findToggleBtn.setAttribute('aria-expanded', findOpen ? 'true' : 'false');
      syncBarSpace();
      if (!findOpen) {
        if (findTimer) { win.clearTimeout(findTimer); findTimer = null; }
        finder.clear();
        updateFindUi();
        return;
      }
      // 頁面上正選著一小段字：直接帶進搜尋框
      let picked = '';
      try { picked = String((doc.getSelection && doc.getSelection()) || ''); } catch (_) { /* */ }
      if (picked && picked.length <= 100 && !/[\r\n]/.test(picked)) findInput.value = picked;
      recomputeFind({ fromViewport: true, reveal: true });
      try { findInput.focus(); findInput.select(); } catch (_) { /* */ }
    }

    function buildBar() {
      hostEl = doc.createElement('div');
      hostEl.id = BAR_ID;
      const root = hostEl.attachShadow ? hostEl.attachShadow({ mode: 'open' }) : hostEl;
      const c = themeColors();
      for (const k of ['bg', 'fg', 'muted', 'line', 'link']) hostEl.style.setProperty('--' + k, c[k]);
      const style = doc.createElement('style');
      style.textContent = BAR_CSS;
      root.appendChild(style);
      const bar = doc.createElement('div');
      bar.className = 'bar';
      bar.setAttribute('role', 'toolbar');
      bar.setAttribute('aria-label', _t('編輯文章'));
      barEl = bar;
      const mainRow = doc.createElement('div');
      mainRow.className = 'main-row';
      const mkBtn = (cls, text, onClick) => {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = cls;
        btn.textContent = text;
        btn.addEventListener('click', onClick);
        return btn;
      };
      const label = doc.createElement('span');
      label.className = 'label';
      const b = doc.createElement('b');
      b.textContent = _t('編輯中');
      label.appendChild(b);
      countEl = doc.createElement('span');
      countEl.className = 'count';
      label.appendChild(countEl);
      mainRow.appendChild(label);
      if (finder) {
        findToggleBtn = mkBtn('find-toggle', _t('搜尋取代'), () => { setFindOpen(!findOpen); });
        findToggleBtn.setAttribute('aria-expanded', 'false');
        mainRow.appendChild(findToggleBtn);
      }
      undoBtn = mkBtn('undo', _t('復原'), () => { undo(); });
      mainRow.appendChild(undoBtn);
      cancelBtn = doc.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'cancel';
      cancelBtn.textContent = _t('取消');
      cancelBtn.addEventListener('click', () => { cancel(); });
      saveBtn = doc.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'save';
      saveBtn.textContent = _t('儲存');
      saveBtn.addEventListener('click', () => { save(); });
      mainRow.appendChild(cancelBtn);
      mainRow.appendChild(saveBtn);
      bar.appendChild(mainRow);
      if (finder) {
        // 搜尋取代列：[搜尋框][n / m ↑ ↓][取代框][取代 全部取代]
        const findRow = doc.createElement('div');
        findRow.className = 'find-row';
        const mkField = (ph) => {
          const f = doc.createElement('input');
          f.type = 'text';
          f.className = 'field';
          f.placeholder = ph;
          f.setAttribute('aria-label', ph);
          f.setAttribute('autocomplete', 'off');
          f.setAttribute('autocapitalize', 'off');
          f.setAttribute('spellcheck', 'false');
          return f;
        };
        findInput = mkField(_t('搜尋'));
        replaceInput = mkField(_t('取代為'));
        hitsEl = doc.createElement('span');
        hitsEl.className = 'hits';
        prevBtn = mkBtn('nav', '↑', () => { findStep(-1); });
        nextBtn = mkBtn('nav', '↓', () => { findStep(1); });
        prevBtn.title = _t('上一筆'); prevBtn.setAttribute('aria-label', prevBtn.title);
        nextBtn.title = _t('下一筆'); nextBtn.setAttribute('aria-label', nextBtn.title);
        const navCluster = doc.createElement('div');
        navCluster.className = 'cluster';
        navCluster.appendChild(hitsEl); navCluster.appendChild(prevBtn); navCluster.appendChild(nextBtn);
        repBtn = mkBtn('rep', _t('取代'), () => { replaceCurrent(); });
        repAllBtn = mkBtn('rep-all', _t('全部取代'), () => { replaceAll(); });
        const repCluster = doc.createElement('div');
        repCluster.className = 'cluster';
        repCluster.appendChild(repBtn); repCluster.appendChild(repAllBtn);
        findRow.appendChild(findInput); findRow.appendChild(navCluster); findRow.appendChild(replaceInput); findRow.appendChild(repCluster);
        bar.appendChild(findRow);
        findInput.addEventListener('input', () => { recomputeFind({ fromViewport: true, reveal: true }); });
        updateFindUi();
      }
      root.appendChild(bar);
      doc.documentElement.appendChild(hostEl); // 注入 UI 掛 <html>，不掛 body（styler / cleaner 不碰）
      styleEl = doc.createElement('style');
      styleEl.id = STYLE_ID;
      styleEl.textContent = PAGE_CSS(c.link);
      (doc.head || doc.documentElement).appendChild(styleEl);
    }

    // style 屬性原樣放回（進編輯模式前記下的）
    function restoreStyle(b) {
      if (b.style == null) b.el.removeAttribute('style');
      else b.el.setAttribute('style', b.style);
    }
    let titleBlock = null;

    function makeEditable(el) {
      // plaintext-only：不能套格式、貼上只進純文字。不支援的引擎（isContentEditable 仍是 false）退回 true
      el.setAttribute('contenteditable', 'plaintext-only');
      if (el.isContentEditable === false) el.setAttribute('contenteditable', 'true');
      el.setAttribute('spellcheck', 'false');
      el.setAttribute(BLOCK_ATTR, '');
    }
    function unmakeEditable(el) {
      el.removeAttribute('contenteditable');
      el.removeAttribute('spellcheck');
      el.removeAttribute('aria-busy');
      el.removeAttribute(BLOCK_ATTR);
    }

    function findTitle() {
      const want = cleanTitle(docData.title);
      if (!want) return null;
      const hs = Array.from(container.querySelectorAll('h1'));
      const body = container.querySelector('[data-jread-reader-body]');
      return hs.find((h) => !(body && body.contains(h)) && cleanTitle(h.textContent) === want) || null;
    }

    // v3.10.1（Jimmy 2026-12-01「翻頁模式下無法編輯文章，請自動切到捲動模式，編輯完畢後再切回來」）：翻頁模式下
    // 先請 o.suspendPaged(true)（main.js NS.setPagedSuspended：暫時用捲動版面、不改設定）、等版面換好才開始。
    // 結束時：存檔成功 / 取消有改過＝重新整理，設定沒動所以自然回到翻頁；沒改就收＝當場 suspendPaged(false) 切回。
    // 回 boolean，或翻頁模式時回 Promise<boolean>
    let switching = false;
    let pagedByEdit = false;   // 這次編輯是我們把翻頁暫停的（結束時要切回）
    function start() {
      if (editing || busy || switching) return false;
      if (typeof o.isPaged === 'function' && o.isPaged()) {
        if (typeof o.suspendPaged !== 'function') {
          toast(_t('翻頁模式下不能編輯，請先切換成捲動模式'), 'info');
          return false;
        }
        switching = true;
        toast(_t('先切換成捲動模式編輯，編輯完會切回翻頁'), 'info');
        return Promise.resolve().then(() => o.suspendPaged(true)).catch(() => false).then(() => {
          switching = false;
          pagedByEdit = true;
          if (o.isPaged()) {   // 沒切過去（不在閱讀模式之類）：放棄、還原
            resumePaged();
            toast(_t('翻頁模式下不能編輯，請先切換成捲動模式'), 'info');
            return false;
          }
          const ok = begin();
          if (!ok) resumePaged();
          return ok;
        });
      }
      return begin();
    }
    function resumePaged() {
      if (!pagedByEdit) return;
      pagedByEdit = false;
      try { Promise.resolve(o.suspendPaged(false)).catch(() => {}); } catch (_) { /* */ }
    }

    function begin() {
      const bodyEl = container.querySelector('[data-jread-reader-body]');
      const els = editableBlocks(bodyEl, source, o.isRendered);
      // v3.26.2：散落文字（沒被段落包住的連結、圖說…）包進 <span data-jread-edit-run> 當可編輯區塊
      const vis = o.isRendered || ((e) => e.getClientRects && e.getClientRects().length > 0);
      const runs = [];
      for (const r of looseRuns(bodyEl, source, o.isRendered)) {
        const span = doc.createElement('span');
        span.setAttribute(RUN_ATTR, '');
        r.parent.insertBefore(span, r.nodes[0]);
        for (const n of r.nodes) span.appendChild(n);
        if (!vis(span)) { unwrap(span); continue; }
        runs.push({ el: span, range: r.range });
      }
      titleEl = findTitle();
      if (!els.length && !runs.length && !titleEl) { toast(_t('這篇沒有可以編輯的文字'), 'info'); return false; }
      editing = true;
      blocks = els.map((el) => ({ el, before: blockText(el), style: el.getAttribute('style') }))
        .concat(runs.map((r) => ({ el: r.el, before: blockText(r.el), style: null, range: r.range })));
      // 文件順序（搜尋取代的上下一筆照這個順序走）
      blocks.sort((x, y) => (x.el.compareDocumentPosition && (x.el.compareDocumentPosition(y.el) & 4) ? -1 : 1));
      titleBefore = titleEl ? cleanTitle(titleEl.textContent) : '';
      titleBlock = titleEl ? { el: titleEl, style: titleEl.getAttribute('style') } : null;
      hlBefore = readHighlights();
      if (doc.body) {
        bodyStyle = doc.body.getAttribute('style');
        doc.body.style.setProperty('padding-top', BAR_SPACE_PX + 'px', 'important');
      }
      for (const b of blocks) makeEditable(b.el);
      if (titleEl) makeEditable(titleEl);
      doc.documentElement.setAttribute(EDITING_ATTR, '');
      try { const sel = doc.getSelection && doc.getSelection(); if (sel) sel.removeAllRanges(); } catch (_) { /* */ }
      buildBar();
      updateBar();
      syncBarSpace(); // 窄螢幕工具列是兩排，比預留的高
      markFloor();
      // 編輯中離開頁面（Esc / 懸浮按鈕「退出」）：有改過先確認
      savedExit = NS ? NS.onReaderExit : null;
      const orig = savedExit;
      if (NS && typeof orig === 'function') {
        NS.onReaderExit = function () {
          if (!changedCount()) { stop({ leaving: true }); return orig.apply(this, arguments); }
          const args = arguments;
          const self = this;
          confirmDialog({ title: _t('放棄修改？'), message: _t('還沒儲存的修改會不見'), confirmLabel: _t('放棄修改'), danger: true })
            .then((ok) => { if (ok) { stop({ leaving: true }); orig.apply(self, args); } });
          return undefined;
        };
      }
      return true;
    }

    // 存檔請求送出期間：所有可編輯區塊暫時設成不可編輯。回被鎖的元素與原本的屬性值，失敗時 unlockBlocks 還原
    function lockBlocks() {
      const out = [];
      for (const el of findRoots()) {
        const was = el.getAttribute('contenteditable');
        if (was == null || was === 'false') continue;
        out.push({ el, was });
        el.setAttribute('contenteditable', 'false');
        el.setAttribute('aria-busy', 'true');
      }
      const act = doc.activeElement;
      if (act && typeof act.blur === 'function' && out.some((x) => x.el === act)) { try { act.blur(); } catch (_) { /* */ } }
      return out;
    }
    function unlockBlocks(list) {
      for (const x of list || []) {
        if (x.el.isConnected === false) continue;
        x.el.setAttribute('contenteditable', x.was);
        x.el.removeAttribute('aria-busy');
      }
    }

    // 收掉編輯模式（不還原文字；呼叫端決定要不要重新整理）。opts.leaving＝接著要重新整理或離開這頁：翻頁不必
    // 當場切回（重新整理後照設定回到翻頁；當場切回會多一次整頁重排）
    function stop(opts) {
      if (!editing) return;
      if (!(opts && opts.leaving)) resumePaged();
      else pagedByEdit = false;
      editing = false;
      for (const b of blocks) { unmakeEditable(b.el); restoreStyle(b); }
      for (const f of Array.from(container.querySelectorAll('[' + FILLER_ATTR + ']'))) f.parentNode.removeChild(f);
      for (const b of blocks) if (b.range) unwrap(b.el);   // 散落文字的暫時外殼拆掉
      if (titleBlock) { unmakeEditable(titleBlock.el); restoreStyle(titleBlock); }
      if (doc.body) restoreStyle({ el: doc.body, style: bodyStyle });
      blocks = [];
      titleEl = null;
      titleBlock = null;
      doc.documentElement.removeAttribute(EDITING_ATTR);
      if (hostEl && hostEl.parentNode) hostEl.parentNode.removeChild(hostEl);
      if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
      hostEl = countEl = saveBtn = cancelBtn = styleEl = null;
      if (findTimer) { win.clearTimeout(findTimer); findTimer = null; }
      if (finder) finder.clear();
      if (linkRepair) linkRepair.reset();
      findOpen = false;
      undoStack.length = 0;
      floorSig = null;
      undoBtn = barEl = findToggleBtn = findInput = replaceInput = hitsEl = prevBtn = nextBtn = repBtn = repAllBtn = null;
      if (NS && savedExit) NS.onReaderExit = savedExit;
      savedExit = null;
    }

    function reload() {
      if (typeof o.refetch === 'function') return o.refetch();
      try { win.location.reload(); } catch (_) { /* */ }
      return null;
    }

    async function cancel() {
      if (!editing || busy) return false;
      if (!changedCount()) { stop(); return true; }
      const ok = await confirmDialog({ title: _t('放棄修改？'), message: _t('還沒儲存的修改會不見'), confirmLabel: _t('放棄修改'), danger: true });
      if (!ok) return false;
      stop({ leaving: true });
      // 畫面上的字已經被改過：重新整理回到原本的版本（本機快取還是舊的，不必重抓）
      try { win.location.reload(); } catch (_) { /* */ }
      return true;
    }

    async function save() {
      if (!editing || busy) return null;
      const c = changed();
      if (!c.list.length && c.title == null) { stop(); toast(_t('沒有修改'), 'info'); return null; }
      if (c.title === '') { toast(_t('標題不能空白'), 'error'); return null; }
      let built = null;
      if (c.list.length) {
        built = buildEditedHtml(source, c.list.map((b) => ({ el: b.el, before: b.before, after: blockText(b.el), range: b.range })), excise);
        if (built.failed.length) {
          if (!built.applied && c.title == null) {
            toast(_t('這 {n} 段的排版跟原文對不上，無法存回', { n: built.failed.length }), 'error');
            return null;
          }
          const ok = await confirmDialog({
            title: _t('有 {n} 段無法存回', { n: built.failed.length }),
            message: _t('這幾段的排版跟原文對不上，修改不會存。其他修改要先儲存嗎'), confirmLabel: _t('儲存其他修改')
          });
          if (!ok) return null;
        }
      }
      const payload = { token: creds.token, base: creds.base, id };
      if (built && built.applied) {
        payload.html = built.html;
        // v3.10.1（Jimmy 2026-12-01 選「重點跟著更新」）：改到的重點換成改後的文字一起送，伺服器先換文字再重新定位，
        // 重點留在原位。有字在「沒存回去」的段落裡的重點不動（那段的字沒變，換了反而對不上）
        const failedEls = (built.failed || []).map((f) => f.el);
        const inFailed = (hid) => failedEls.some((el) => el.querySelector('[' + hlAttr + '="' + String(hid).replace(/["\\]/g, '\\$&') + '"]'));
        // v3.27.0：離線畫、還沒補送的重點伺服器還不認得（暫時 id），不送
        const hls = changedHighlights(hlBefore, readHighlights(), inFailed).filter((h) => !String(h.id).startsWith('local-'));
        if (hls.length) payload.highlights = hls;
      }
      if (c.title != null) payload.title = c.title;
      if (payload.html == null && payload.title == null) { stop(); return null; }
      // review 2026-12-03 E-03：帶上原稿的版本（這頁畫出來的那份 doc 的 updated_at）。這頁若是舊快取畫的、
      // 而文章在別處改過，伺服器會拒絕（CONFLICT），不讓舊稿＋這次的幾段蓋掉別處的修改
      if (payload.html != null && typeof docData.updated_at === 'string') payload.baseUpdatedAt = docData.updated_at;
      busy = true;
      if (saveBtn) saveBtn.textContent = _t('儲存中');
      updateBar();
      // v3.28.3（review 2026-12-26 R9-02）：送出期間鎖住編輯區——要送的內容在上面已經算好，這段時間再打的字
      // 不在裡面，存檔成功後重新整理就不見了（iOS 逾時 90 秒，網路慢時這段很長）。失敗時還原成可編輯
      const locked = lockBlocks();
      let r;
      try { r = await PC.updateJReaderContent(payload); } catch (_) { r = null; }
      busy = false;
      if (!r || !r.ok) {
        unlockBlocks(locked);
        if (saveBtn) saveBtn.textContent = _t('儲存');
        updateBar();
        // 留在編輯模式：使用者可以先把改的字複製起來，再取消編輯、重新抓取
        if (r && r.error === 'CONFLICT') { toast(_t('這篇在別處改過，請取消編輯、重新抓取文章後再改'), 'error'); return r; }
        toast(PC.serviceErrorMessage ? PC.serviceErrorMessage(r, { action: _t('儲存修改'), service: 'jreader' }) : _t('儲存失敗'), 'error');
        return r;
      }
      stop({ leaving: true });
      toast(_t('已儲存修改'), 'success');
      reload();
      return r;
    }

    // 編輯中的輸入限制：不斷段（不會多出新段落）、不套格式、貼上只收純文字、不接受拖放。
    // v3.11.2：Enter（含 Shift+Enter、手機鍵盤的換行）＝段內換行，自己插 <br>（不交給瀏覽器：各引擎在
    // contenteditable 按 Enter 的結果不一樣，有的會切出新的 <div>）；標題不換行。貼上的多行文字也換成 <br>
    function inBlock(t) {
      const e = t && t.nodeType === 1 ? t : t && t.parentNode;
      return !!(editing && e && e.closest && e.closest('[' + BLOCK_ATTR + ']'));
    }
    function hostOf(n) {
      const e = n && n.nodeType === 1 ? n : n && n.parentNode;
      return e && e.closest ? e.closest('[' + BLOCK_ATTR + ']') : null;
    }
    // node 後面（同一個區塊裡）還有沒有看得到的字或換行
    function hasContentAfter(node, host) {
      const w = doc.createTreeWalker(host, 5); // SHOW_ELEMENT | SHOW_TEXT
      w.currentNode = node;
      let n;
      while ((n = w.nextNode())) {
        if (n.nodeType === 3 && n.data.length) return true;
        if (n.nodeType === 1 && ((n.localName === 'br' && !n.hasAttribute(FILLER_ATTR)) || /^(img|picture|video|audio)$/.test(n.localName))) return true;
      }
      return false;
    }
    // 在游標處插入文字（'\n'＝<br>），取代選取的內容；回 false＝不在可編輯的內文區塊裡（或是標題）
    function insertAtSelection(text) {
      const sel = doc.getSelection && doc.getSelection();
      if (!sel || !sel.rangeCount) return false;
      const r = sel.getRangeAt(0);
      const host = hostOf(r.startContainer);
      if (!host || host === titleEl || !host.contains(r.endContainer)) return false;
      snapshotTyping(host); // 自己動 DOM、不會有 beforeinput：復原要的快照在這裡補
      r.deleteContents();
      const frag = textFragment(doc, text);
      const last = frag.lastChild;
      if (!last) { updateBar(); return true; }
      r.insertNode(frag);
      // 最後插的是 <br> 而且後面沒有字：補一個不存的 filler <br>，新的那一行才畫得出來、游標才放得進去
      if (last.nodeName === 'BR' && !hasContentAfter(last, host)) {
        const f = doc.createElement('br');
        f.setAttribute(FILLER_ATTR, '');
        last.parentNode.insertBefore(f, last.nextSibling);
      }
      const nr = doc.createRange();
      nr.setStartAfter(last);
      nr.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nr);
      updateBar();
      return true;
    }
    doc.addEventListener('beforeinput', (e) => {
      if (!inBlock(e.target)) return;
      const it = String(e.inputType || '');
      if (it === 'insertParagraph' || it === 'insertLineBreak') { e.preventDefault(); insertAtSelection('\n'); return; }
      if (it.indexOf('format') === 0 || it === 'insertFromDrop') { e.preventDefault(); return; }
      // v3.18.0：beforeinput 在 DOM 改動之前——這個區塊這一輪第一次被改時記下原樣（復原用）。
      // v3.28.8（review 2026-12-26 R9-04）：瀏覽器自己的復原／重做不記——那一筆會把「打完字、還沒退回」
      // 的內容推進我們的堆疊，之後按工具列「復原」反而變成重做
      if (it.indexOf('history') !== 0) snapshotTyping(hostOf(e.target));
      if (linkRepair) linkRepair.onBeforeInput(e);
    }, true);
    doc.addEventListener('paste', (e) => {
      if (!inBlock(e.target)) return;
      e.preventDefault();
      let text = String((e.clipboardData && e.clipboardData.getData('text/plain')) || '').replace(/\r\n?/g, '\n');
      if (!text) return;
      if (hostOf(e.target) === titleEl) text = text.replace(/\n+/g, ' ');
      if (text.indexOf('\n') !== -1 && insertAtSelection(text)) return;
      snapshotTyping(hostOf(e.target)); // Chromium 對 execCommand 的改動不發 beforeinput
      try { doc.execCommand('insertText', false, text); } catch (_) { /* */ }
    }, true);
    doc.addEventListener('drop', (e) => { if (inBlock(e.target)) e.preventDefault(); }, true);
    doc.addEventListener('input', (e) => {
      if (!inBlock(e.target)) return;
      if (linkRepair) linkRepair.onInput(e);
      updateBar();
      // 搜尋取代列開著時直接在段落裡打字：文字變了，命中稍後重算（不捲動畫面）
      if (findOpen) {
        if (findTimer) win.clearTimeout(findTimer);
        findTimer = win.setTimeout(() => { findTimer = null; recomputeFind(); }, 150);
      }
    }, true);
    // v3.18.0 連結邊界補字：輸入法提交後補位；明確移動游標（點一下、方向鍵）＝放棄補位
    doc.addEventListener('compositionend', (e) => {
      if (!linkRepair || !inBlock(e.target)) return;
      linkRepair.onCompositionEnd(e);
      updateBar();
    }, true);
    doc.addEventListener('pointerdown', () => { if (linkRepair && editing) linkRepair.onPointerDown(); }, true);
    doc.addEventListener('keydown', (e) => { if (linkRepair && editing) linkRepair.onKeyDown(e); }, true);

    // 按鍵：window capture、要在 main.js keyguard 之前註冊（reader-article 在 enterFromContainer 前 attach）。
    // 編輯中：Esc＝取消、⌘S / Ctrl+S＝儲存、Enter＝段內換行（v3.11.2）；其他按鍵在可編輯區塊裡就是打字（各模組的快速鍵看到
    // contenteditable 會自己讓開）。沒在編輯：E＝進入編輯模式（Jimmy 2026-12-01；封存改 A）
    win.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (editing) {
        // 焦點在工具列裡（shadow DOM：這一層看到的 target 是宿主，實際的輸入框從 composedPath 拿）
        const inBar = !!hostEl && e.target === hostEl;
        const field = inBar && typeof e.composedPath === 'function' ? e.composedPath()[0] : null;
        if (e.key === 'Escape') {
          e.preventDefault(); e.stopImmediatePropagation();
          if (inBar && findOpen) setFindOpen(false); // 在搜尋取代列按 Esc＝收起那一列，不是取消編輯
          else cancel();
          return;
        }
        if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 's' || e.key === 'S')) {
          e.preventDefault(); e.stopImmediatePropagation(); save(); return;
        }
        if (inBar) {
          // 搜尋框 Enter / Shift+Enter＝下一筆 / 上一筆；取代框 Enter＝取代目前這一筆
          if (e.key === 'Enter' && field && (field === findInput || field === replaceInput)) {
            e.preventDefault(); e.stopImmediatePropagation();
            if (field === replaceInput) replaceCurrent(); else findStep(e.shiftKey ? -1 : 1);
          }
          return; // 其餘按鍵（含輸入框自己的 ⌘Z）照瀏覽器預設
        }
        // ⌘Z / Ctrl+Z：上次取代 / 工具列復原之後打過字 → 放給瀏覽器（一次退幾個字、可重做）；
        // 沒打過字（或已經退光）→ 走工具列的「復原」，把取代退回去。見 floorSig 的說明
        if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
          if (typedSinceFloor()) return;
          e.preventDefault(); e.stopImmediatePropagation(); undo(); return;
        }
        if (e.key === 'Enter' && inBlock(e.target)) { e.preventDefault(); e.stopImmediatePropagation(); insertAtSelection('\n'); return; }
        return;
      }
      if (e.key !== 'e' && e.key !== 'E') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return;
      if (NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      start();
    }, true);
    // 有沒存的修改時關分頁 / 重新整理先問（瀏覽器自己的對話框）
    win.addEventListener('beforeunload', (e) => {
      if (!editing || busy || !changedCount()) return;
      e.preventDefault();
      e.returnValue = '';
    });

    return {
      start, cancel, save, stop, isEditing: () => editing, changedCount,
      undo, undoDepth: () => undoStack.length, setFindOpen, isFindOpen: () => findOpen, replaceCurrent, replaceAll, findStep,
      findTotal: () => (finder ? finder.total() : 0)
    };
  }

  const api = {
    FIND_HL, FIND_HL_CURRENT, UNDO_MAX,
    attach, changedHighlights, diffText, mergeHunks, piecesOf, blockText, textFragment, FILLER_ATTR, mapOffset, textNodesOf, visibleText, applyHunks, planBlockEdit, buildEditedHtml,
    editableBlocks, looseRuns, pruneEmptied, RUN_ATTR, cleanTitle, EDITING_ATTR, BLOCK_ATTR, BLOCK_SEL, BAR_ID, MAX_DRIFT_RATIO
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    global.__JReadReaderEdit = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
