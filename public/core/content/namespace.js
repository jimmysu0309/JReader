// JRead — Content Script 命名空間初始化
// Manifest V3 的 content script 不能用 ES module import，
// 因此子模組透過 window.__JRead 共用狀態。此檔必須最先載入。

// ─── 跨瀏覽器 API shim（v0.8.164，比照姊妹專案 Shinkansen content-ns.js）───────
// content script 不能 import ES module → 用全域方式讓後續所有 content script
// （keepalive / detector / cleaner / styler / main 等）繼承同一個 `browser`。
// Chrome：globalThis.browser 不存在 → 退回 globalThis.chrome（MV3 無 callback
// 時 chrome.* 一樣回 Promise，行為零變化）。Safari / Firefox：用原生 browser.*
// （Promise，比 Safari 的 chrome 相容層可靠——iOS 訊息掉包修法的核心）。
// namespace.js 是 content_scripts 第一個檔，此行必須在任何 browser/chrome 使用前。
// 同款 shim 另兩份：content/settings-defaults.js 頂端（popup / options / SW
// 三個 context 的第一個載入檔）與 content/home-launcher.js（獨立注入、有自己的
// 防禦性理由註解）——三份單一語意、互為鏡像。
globalThis.browser = globalThis.browser ?? globalThis.chrome;

(function () {
  'use strict';

  // v3.1.0：這一頁是不是 JRead 網頁版（web core host 頁）——擴充讓位（下面）與設定橋
  // （content/host-bridge.js）共用這一份判準，掛在 globalThis 給後者讀。
  // 兩個結構訊號都要有：(1) `<script type="application/json" id="jread-host-config">` 解得出帶
  // coreBase 的設定（同 lib/web-host-shim.js readConfig 的要求）；(2) 頁面載了 lib/web-host-shim.js
  // （Host 合約規定模板的 script 不可增減，真的網頁版一定有）。
  // 原本只看「有沒有 id=jread-host-config 的元素」：任何網站放一個空元素就能讓 JRead 在那頁失效、
  // popup 按鈕整排藏起來，部落格文章也可能剛好用到這個 id（2026-11-24 審核 C-1）。
  // 注意：Host 合約另允許 window.__JREAD_HOST_CONFIG 形式，內容腳本在 isolated world 讀不到，
  // 那種 host 擴充不會讓位（Host 合約已註明）
  function isJReadWebHostPage(doc) {
    try {
      const el = doc && doc.getElementById && doc.getElementById('jread-host-config');
      if (!el || el.tagName !== 'SCRIPT' || String(el.getAttribute('type') || '').trim().toLowerCase() !== 'application/json') return false;
      const cfg = JSON.parse(el.textContent || '');
      if (!cfg || typeof cfg !== 'object' || typeof cfg.coreBase !== 'string' || !cfg.coreBase.trim()) return false;
      return Array.from(doc.querySelectorAll('script[src]'))
        .some((s) => /(^|\/)lib\/web-host-shim\.js([?#]|$)/.test(s.getAttribute('src') || ''));
    } catch (_) { return false; }
  }
  globalThis.__JReadIsWebHostPage = isJReadWebHostPage;

  if (window.__JRead) return; // 避免重複注入（SPA 導航、重新注入時保險）

  // v3.1.0：JRead 網頁版（web core host 頁，例如 JReader）本身就是 JRead。擴充的內容腳本也會
  // 注入這種頁面，兩份 JRead 共用同一套 DOM 標記與 html.__jread-active：畫面上兩顆懸浮按鈕、
  // 搶按鍵、一份退出閱讀模式就把另一份的版型拆掉（Jimmy 2026-11-24「進入文章後有兩個 JRead icon」）。
  // 判斷：這頁是 JRead 網頁版（isJReadWebHostPage，見上），而且這份不是 host 自己載入的（host 的替身
  // 先宣告 globalThis.__jreadHost；擴充的內容腳本跑在 isolated world，看不到它）。只看結構訊號、
  // 不看網址，自架在任何網域都適用。不建立 window.__JRead，後面依賴它的模組都不會啟動
  if (isJReadWebHostPage(document) && !globalThis.__jreadHost) return;

  // v3.28.7（review 2026-12-26 R6b-06）：CJK 字的單一定義。舊範圍（假名整段含長音符、
  // 擴充 A、基本區、諺文音節）原樣保留，再加上 Unicode script 屬性涵蓋的部分：擴充 B
  // 以後的漢字、相容表意文字、部首、注音、半形片假名、諺文字母。只增不減——舊範圍裡
  // 算 2 的字一個都沒有變成 1
  const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;
  // 只在「顯示寬度」上算寬的部分（clampLongTitle 用）：CJK 符號與標點、全形英數與標點等。
  // 不進 CJK_CHAR_RE——字數門檻不該被標點撐過
  const CJK_WIDE_EXTRA_RE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;

  window.__JRead = {
    // v3.28.8（review 2026-12-26 R6b-09）：改成取用時才讀。沒有任何地方讀這個欄位，原本卻讓
    // namespace 初始化依賴 getManifest()——context 失效時那一行丟例外，整個 __JRead 建不起來
    get version() { try { return browser.runtime.getManifest().version; } catch (_) { return ''; } },

    // 閱讀模式狀態
    state: {
      active: false,          // 目前是否處於閱讀模式 / 影院模式（任一）
      cinemaActive: false,    // v0.7.133：是否處於 cinema mode（YouTube 專用），與 active 連動
      articleEl: null,        // 偵測到的主文容器
      confidence: 0,          // 偵測信心分數（0–1）
      hiddenEls: [],          // 被隱藏的雜訊元素快照，還原用
      absorbedSiblings: [],   // v1.7.13：multi-block 文章移進 articleEl 的接續兄弟區塊，退出移回用
      originalStyles: null,   // 主文容器原始 inline style，還原用
      syncScrollOnExit: true, // v1.0.21：退出時把原網頁捲回閱讀段落（進場 stash settings）
      // v2.6.0：Article View 公開唯讀模式且 host 沒給 exitUrl——沒有文章列表可回，懸浮按鈕
      // 選單不列「回到文章列表」（ESC / 短按走 NS.onReaderExit 的 no-op，不剝版型）
      readerNoExit: false,
      readerHostPage: false   // v1.0.22：本頁是否為 reader.html（擴充自有頁）——true 時退出走 NS.onReaderExit 導回 feed，不剝版型
    },

    // 子模組佔位，後續由各 script 自行掛載
    detector: null,
    cleaner: null,
    styler: null,
    toast: null,
    cinema: null,           // v0.7.133：YouTube cinema mode（cinema-mode.js 掛載）
    borderless: null,       // v0.7.134：YouTube borderless mode（youtube-borderless.js 掛載）
    xThread: null,          // v0.7.135：X / Twitter status thread reader（x-thread.js 掛載）
    fbPost: null,           // v0.7.157：Facebook permalink post reader（fb-post.js 掛載）
    editMode: null,         // v0.8.108：編輯模式手動移除雜訊（edit-mode.js 掛載）
    onReaderExit: null,     // v1.0.22：reader.html 退出 hook（reader-app.js 掛載；state.readerHostPage 為 true 時 exitReaderMode 呼叫它導回 feed）

    // v1.7.43：行內文字 tag 集——「div 是不是段落載體」判定的單一資料源，
    // styler markTextDivs 與 space-scroll 段落文字量計算共用（v1.7.36 同族
    // drift 咬過一次：markParagraphDivs vs markTextDivs）。兩端語意：子元素
    // 全落在此集合（加 text node）的 div 視為段落。BR 無文字，對「收文字」
    // 端天然無害、對「判段落」端必要（段落 div 常含 <br>）；FONT/Q/CITE/
    // BDI/BDO 是老式頁面與語意標記的行內載體，兩端都該認。改動此集合會同時
    // 影響段落間距套用（styler）與 Space 焦點單位（space-scroll）。
    INLINE_TEXT_TAGS: new Set(['SPAN', 'A', 'STRONG', 'EM', 'I', 'B', 'U', 'BR', 'MARK', 'SMALL', 'SUP', 'SUB', 'CODE', 'TIME', 'ABBR', 'S', 'DEL', 'INS', 'WBR', 'FONT', 'Q', 'CITE', 'BDI', 'BDO']),

    // 2026-10-07 review B-20 / F-2：「這個 div 的子樹只含行內元素」＝葉段落 div 的
    // 結構 predicate 單一資料源。消費端兩個：styler markTextDivs（live reader 段距 /
    // 行高）與 fb-post markParagraphDivs（Readwise 匯出 clone 轉 <p>，通用匯出也走
    // 它）。v1.7.43 T2 收斂 tag 集時漏了 fb-post（自帶 19 個 tag 的字面、少 FONT /
    // Q / CITE / BDI / BDO），兩端對含 <q> / <cite> 的段落判定相反——live 有段距、
    // 匯出端擠成一團（v1.7.36 症狀換一個 tag 重現）。tag 集固定走 INLINE_TEXT_TAGS，
    // 各端自己的 gate（styler：figure / contenteditable / computed 可見性 / 主流
    // 字級；fb-post：pre / code / inline display / 文字量）留在呼叫端疊上去。
    //
    // deep：false 只看直系 children（styler 用法，v0.8.49 起），true 另深掃整棵
    // 子樹（fb-post 用法，v1.7.36 起：`<a><div>` 在 HTML5 合法、只看直系會漏）。
    // 兩端深度刻意不統一——deep 會把「段落內含 inline <img>（emoji / 圖示）」
    // 的 div 排除（IMG 不在 tag 集），live reader 端這類段落失去段距 / 行高是
    // 可見退化；匯出端維持既有嚴格度（轉 <p> 的 HTML 合法性優先）。
    isLeafParagraphDiv(div, opts) {
      if (!div || !div.childNodes) return false;
      const tags = window.__JRead.INLINE_TEXT_TAGS;
      for (const node of div.childNodes) {
        if (node.nodeType === 1 /* ELEMENT_NODE */ && !tags.has(node.tagName)) return false;
      }
      if (opts && opts.deep && div.querySelectorAll) {
        for (const el of div.querySelectorAll('*')) {
          if (!tags.has(el.tagName)) return false;
        }
      }
      return true;
    },

    // 「裸 div 段落」標記（Readwise 匯出 clone 用）：子樹只含 inline 元素且文字 >= 4
    // 字的 div 標 data-jread-fb-para="1" + inline margin，之後由 main.js buildCleanHtml
    // 2.5 統一轉 <p>（Readwise sanitizer 剝 inline style，要靠語意 tag 才有段距）。
    // 回傳標記數。
    //
    // 2026-10-07 review C-23：原本住在 fb-post.js（v0.7.163 為 FB 貼文而寫），v1.7.21
    // 起 archive.today / 裸 div CMS 的**通用**匯出也靠它——共用層（main.js）反向
    // import 站點模組，與 site-overrides 的隔離方向相反，不載 fb-post.js 的 context
    // 會靜默少轉段落。上提到這裡與 isLeafParagraphDiv / INLINE_TEXT_TAGS 同層；
    // fb-post.js 的 NS.fbPost.markParagraphDivs 只是本函式的別名（既有 spec 相容）。
    // 邏輯逐字不變（forcing：review-1007-b6-c-mark-paragraph-divs-ns.spec 以舊版
    // inline 重現對 fixture 全集做 old/new 對照）：
    // - pre / code 內的 div 不標（v1.7.21：highlighter div-per-line 轉 <p> 拆爛 code）
    // - inline style 宣告 inline / inline-block / inline-flex / contents / none 的 div
    //   不標（v1.7.36：不生成獨立區塊的 div 轉 <p> 會把行內片段拆成段落）
    // - 結構判定走 isLeafParagraphDiv deep（`<a><div>` 合法巢狀只看直系會漏）
    // - inline margin 1.2em 不帶 !important（styler paragraphSpacing 規則可覆寫）
    markParagraphDivs(root) {
      if (!root || !root.querySelectorAll) return 0;
      const NON_BLOCK_DISPLAY = /^(inline|inline-block|inline-flex|contents|none)$/;
      let count = 0;
      for (const div of root.querySelectorAll('div')) {
        if (div.closest && div.closest('pre, code')) continue;
        if (div.style && NON_BLOCK_DISPLAY.test((div.style.display || '').trim())) continue;
        const hasBlockChild = !window.__JRead.isLeafParagraphDiv(div, { deep: true });
        const hasText = (div.textContent || '').trim().length >= 4;
        if (hasText && !hasBlockChild) {
          div.setAttribute('data-jread-fb-para', '1');
          div.style.margin = '1.2em 0';
          count++;
        }
      }
      return count;
    },

    // v0.7.143：context-invalidated guard 統一 helper（v0.7.140 原本只在
    // main.js 內、youtube-borderless.js 等其他 content script 仍直接呼
    // chrome.runtime.sendMessage 沒 guard）。提到 namespace 後**所有** content
    // script 共用同一個 entry point。invalidated 時（extension reload 後既有
    // content script 仍在跑但 browser.runtime 失效，browser.runtime.id === undefined）
    // silently no-op；fire-and-forget call site 不影響使用體驗，callback 版本
    // invoke null 讓 caller 走「沒回應」分支。
    //
    // v0.8.164：改用 browser.runtime.sendMessage（原生 Promise，比 Safari 的
    // chrome 相容層可靠——iOS 訊息可靠度修法核心）。對外仍維持 (msg, cb) callback
    // 介面（call site 不必改）：內部把 Promise resolve → cb(res)、reject → cb(null)。
    // 一律 .then(onFulfilled, onRejected) 消費 Promise，fire-and-forget（無 cb）時
    // 也不會留下 unhandled rejection。
    safeSendMessage(msg, cb) {
      if (!browser || !browser.runtime || !browser.runtime.id) {
        if (cb) { try { cb(null); } catch (_) {} }
        return;
      }
      try {
        const p = browser.runtime.sendMessage(msg);
        if (p && typeof p.then === 'function') {
          p.then(
            (res) => { if (cb) { try { cb(res); } catch (_) {} } },
            () => { if (cb) { try { cb(null); } catch (_) {} } }
          );
        } else if (cb) {
          // 非 Promise 回傳（理論上 browser.* 一律回 Promise，保險分支）
          try { cb(null); } catch (_) {}
        }
      } catch (_) {
        // race condition：guard 通過後 context 才失效（極罕見，但保留安全網）
        if (cb) { try { cb(null); } catch (_) {} }
      }
    },

    // v0.8.37：「標題去站名尾綴」單一資料源（原本 detector ×2 / main Readwise
    // / cleaner ×3 共 6 份實作、分隔符集合各不相同——「Title - Site」某些 path
    // 切得掉、某些切不掉，修分隔 bug 要改六處）。語意：
    //   - 半形分隔符（| - — – ·）必須前後有空白才切——保護連字號複合詞
    //     （COVID-19、e-mail）不被誤切（舊 cleaner 版 `/[|｜\-—–]/` 無空白
    //     要求，「COVID-19 疫情」會被切成「COVID」）
    //   - 全形 ｜ 不要求空白——中文站慣例「標題｜站名」常不加空白
    // 回傳第一段 trim 後字串；無分隔符回傳原字串 trim。
    stripSiteSuffix(title) {
      return (title || '').split(/\s+[|\-—–·]\s+|｜/)[0].trim();
    },

    // v3.20.2：過長標題收短（Jimmy 2026-12-06 回報：X 推文沒有標題 heading，
    // 送出的標題退回 document.title，而 X 把整則推文近 300 字塞進 <title> →
    // JReader 文章頁標題變成一整段）。只給「退回 document.title」那條路用——
    // 卡片內真 heading 是作者寫的標題，且 buildCleanHtml 靠「heading 文字＝
    // payload title」去重，截了會讓內文多一條重複標題。
    //   - 寬度單位：CJK / 全形字算 2、其餘算 1；上限 TITLE_MAX_WIDTH（120＝
    //     60 個中文字或 120 個英文字母），沒超過原樣回傳
    //   - 切點優先序：上限內最後一個句末標點（落在後 40% 才採用，免得只剩
    //     開頭幾個字）→ 最後一個子句標點或空白（後 60%）→ 硬切
    //   - 收尾去掉殘留的分隔標點與沒收的開引號，補「…」；問號驚嘆號保留
    clampLongTitle(title) {
      const t = (title || '').replace(/\s+/g, ' ').trim();
      const MAX = 120;
      // v3.28.7（R6b-06）：「寬字」＝表意字（NS.CJK_CHAR_RE，與 cjkWeightedLen 同一份）
      // 加上只在顯示寬度上算寬的全形符號與標點（CJK_WIDE_EXTRA_RE）
      const wide = { test: (ch) => CJK_CHAR_RE.test(ch) || CJK_WIDE_EXTRA_RE.test(ch) };
      const chars = Array.from(t);
      let width = 0;
      let keep = chars.length;
      for (let i = 0; i < chars.length; i++) {
        width += wide.test(chars[i]) ? 2 : 1;
        if (width > MAX) { keep = i; break; }
      }
      if (keep === chars.length) return t;
      const head = chars.slice(0, keep).join('');
      const lastMatchEnd = (re) => {
        let end = -1;
        let m;
        while ((m = re.exec(head))) end = m.index + m[0].length;
        return end;
      };
      let cut = head;
      const sentenceEnd = lastMatchEnd(/[。！？!?]|\.(?=\s)/g);
      if (sentenceEnd >= head.length * 0.4) {
        cut = head.slice(0, sentenceEnd);
      } else {
        const clauseEnd = lastMatchEnd(/[，、；：,;:\s]/g);
        if (clauseEnd >= head.length * 0.6) cut = head.slice(0, clauseEnd);
      }
      cut = cut.replace(/[\s，、；：,;:。.\-—–·|/「『（(《〈“‘"']+$/, '');
      return (cut || head) + '…';
    },

    // v0.7.251：標題比對用的標點正規化（detector + cleaner 共用，單一資料源）。
    // 動機：站點的 og:title / document.title（meta 標籤、CMS 後台輸出）常用
    // ASCII 直引號 / 撇號（' " ...），但渲染出的 <h1> 經排版 JS/CSS 或編輯器
    // 智慧引號轉換成 typographic 變體（’ “ ” …）。CNBC 實證：og 撇號 U+0027
    // (39) vs h1 撇號 U+2019 (8217)，strict `===` 比對失敗 → cleaner 的
    // 「含 canonical title 容器 skip」guard 失效 → 整塊文章 header（含主標）
    // 被當 link-only block 砍掉、標題消失。折疊單/雙引號家族 + 刪節號到
    // ASCII 等價字，再 collapse 空白。**刻意不折破折號**——detector 的
    // getCanonicalTitle 用 `–—|` 當站名尾綴分隔符切首段，折了會破壞 split。
    foldTitlePunct(s) {
      return (s || '')
        .replace(/[‘’‚‛`´]/g, "'") // ' ' ‚ ‛ ` ´ → '
        .replace(/[“”„‟«»]/g, '"') // " " „ ‟ « » → "
        .replace(/…/g, '...')                               // … → ...
        .replace(/\s+/g, ' ')
        .trim();
    },

    // v1.7.40：CJK 權重字數單一資料源（原 detector 內部實作上提；批次 2 review
    // D2/D3）。動機：raw length 門檻按拉丁校準會系統性誤殺中文——中文資訊密度
    // 約為拉丁 2 倍（44 字中文段落是完整段落，×2 = 88 過 80 門檻）。CJK 字元
    // （漢字 + 擴充 A + 假名 + 諺文）權重 2、其餘權重 1。
    // 注意：cleaner titleTextWeight 是另一套「權重 3 + 門檻 5」的短標題判定
    // （v0.8.142 校準），語意不同、刻意不合併。
    // v3.28.7（review 2026-12-26 R6b-06）：「什麼算 CJK 字」只有 CJK_CHAR_RE 一份
    //（clampLongTitle 的寬字、cleaner 的 titleTextWeight 都用它）。原本的範圍漏掉
    // 擴充 B 以後的漢字（𠮷）、相容表意文字、注音、半形片假名——都只算 1。
    // 全形標點與 emoji 仍算 1：不該讓標點把一段字撐過門檻。
    CJK_CHAR_RE,
    cjkWeightedLen(str) {
      let w = 0;
      for (const ch of (str || '')) w += CJK_CHAR_RE.test(ch) ? 2 : 1;
      return w;
    },

    // v2.5.11：ARIA 排的 div 表格判定（v2.5.9 起住 styler，這版上提成單一資料源——
    // cleaner 的空殼規則也要認「這是表格的一格」）。判定條件與理由見 styler.js 開頭
    // 「ARIA 排的 div 表格」註解：自己是 role=row 且不是原生 <tr>、直系子至少兩個
    // 格子類 role、祖先有 role=table / grid / treegrid / rowgroup。
    ARIA_CELL_ROLES: ['cell', 'columnheader', 'rowheader', 'gridcell'],
    ARIA_TABLE_ROLES: ['table', 'grid', 'treegrid', 'rowgroup'],
    isAriaTableRow(el) {
      if (!el || el.nodeType !== 1 || el.tagName === 'TR') return false;
      if (!el.getAttribute || el.getAttribute('role') !== 'row') return false;
      const NSref = window.__JRead;
      let cells = 0;
      for (const c of el.children) {
        if (NSref.ARIA_CELL_ROLES.indexOf(c.getAttribute('role')) !== -1) cells++;
      }
      if (cells < 2) return false;
      const sel = NSref.ARIA_TABLE_ROLES.map((r) => `[role="${r}"]`).join(', ');
      const owner = el.parentElement && el.parentElement.closest ? el.parentElement.closest(sel) : null;
      return !!owner;
    },
    // el 自己是 ARIA 表格列的一格（格子類 role、parent 是 isAriaTableRow 的列）。
    // 表格的格子是欄位的佔位：內容是空的也要留著，拿掉的話同列其餘格子會重新
    // 平分、與表頭錯位（cleaner 的空殼規則用）。只認格子本身、不含格子內的包裝
    isAriaTableCell(el) {
      if (!el || el.nodeType !== 1 || !el.getAttribute) return false;
      const NSref = window.__JRead;
      if (NSref.ARIA_CELL_ROLES.indexOf(el.getAttribute('role')) === -1) return false;
      return NSref.isAriaTableRow(el.parentElement);
    },

    // v2.5.23：數學公式渲染單元的單一資料源（cleaner 的 hide 守門與空殼判定共用）。
    // 公式在 DOM 裡的樣子跟「空殼 / 覆蓋層 / 被裁切的隱藏內容」幾乎一模一樣：
    //   - KaTeX：`span.katex` 內一份 position:absolute + clip 的 MathML 無障礙副本
    //     （.katex-mathml）＋一份用絕對定位、負 margin 拼出來的可見版（.katex-html）
    //   - MathJax 3 / 4：`<mjx-container>` 內的字是 CSS `::before{content}` 畫的
    //     （textContent 空）＋一份 `<mjx-assistive-mml>` 絕對定位副本
    //   - 原生 MathML：`<math>`
    // 所以「絕對定位覆蓋層」「裁切框外內容」「無可見文字的空殼」「分支被清空的孤兒殼」
    // 這些規則會一層一層把公式拆掉（distill 行內公式 114 個、qiita 6 個全數被藏，
    // 句子留下空洞；真站與語料庫快照同樣重現）。
    // 選擇器認的是「排版引擎的輸出格式」——MathML 標籤、MathJax 的自訂元素、KaTeX /
    // MathJax 2 文件化的輸出根 class——不是哪個站的身份（硬規則 3）：任何站用這些
    // 引擎都長這樣。
    // 這條驗 X、不驗 Y：只回答「el 是不是公式渲染單元（或在它裡面）」；公式有沒有
    // 正確渲染（站方 script 沒跑、字型沒載到、翻譯端把 MathML 改寫成純文字）不歸這裡。
    MATH_RENDER_SEL: 'math, mjx-container, .katex, .MathJax, .MathJax_Display, .MathJax_SVG, .MathJax_CHTML, .mjx-chtml',
    // el 自己是公式渲染單元、或在某個公式渲染單元裡面
    isInMathRender(el) {
      if (!el || el.nodeType !== 1 || !el.closest) return false;
      try { return !!el.closest(window.__JRead.MATH_RENDER_SEL); } catch (_) { return false; }
    },
    // v2.5.23：el 是不是「程式碼區塊裡的程式碼文字」——在 <pre> 的 <code> 裡、自己帶字、
    // 不是互動元件。語法上色把每一行、每個 token 包成 <span>，行首再放一個絕對定位的
    // 行號錨點；錨點被清掉後，那一行長得像「短文字＋已藏的子元素」而被當成孤兒殼
    // 整行藏掉（squidfunk：12 個程式碼區塊 70 行全空，只剩灰底）。cleaner 的 hide()
    // 入口用這個守門：自動規則不藏程式碼文字，複製鈕 / 行號（沒字或是互動元件）照清
    isCodeText(el) {
      if (!el || el.nodeType !== 1 || !el.closest) return false;
      const code = el.closest('code');
      if (!code || code === el || !code.closest('pre')) return false;
      if (el.closest('button, [role="button"], nav, a')) return false;
      if (el.querySelector && el.querySelector('button, [role="button"]')) return false;
      return /\S/.test(el.textContent || '');
    },
    // el 的子樹裡有沒有「看得到的」公式渲染單元（不在 JRead 已藏的子樹內、有尺寸）。
    // 空殼判定用：只裝一條公式的 <p> / <div> 沒有可見文字也沒有圖，但不是空殼。
    // 只給螢幕閱讀器的 1px MathML 副本也算（有尺寸）——寧可少清
    hasVisibleMathRender(el) {
      if (!el || !el.querySelectorAll) return false;
      let list;
      try { list = el.querySelectorAll(window.__JRead.MATH_RENDER_SEL); } catch (_) { return false; }
      for (const m of list) {
        if (m.closest && m.closest('[data-jread-hidden="1"]')) continue;
        if (!m.getBoundingClientRect) return true;
        const r = m.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
      }
      return false;
    },

    // 2026-11-15 review 批 5 A-04＋B-05：「站方 CSS 把這個元素藏起來了嗎」的單一資料源。
    // 原本 cleaner 五份（headingIsSiteHidden / carrierTextIsSiteHidden /
    // isSiteHiddenWithin / _visibleTextOf / visibleRenderedText）、detector 兩份
    // （isAncestorChainHidden / isCandidateVisiblyPresented）、styler 一份
    // （isVisiblyShown）各自讀 computed style，認的訊號各缺一塊。現在全部委派這裡，
    // 每個呼叫端用下面的訊號組合明示自己認哪些藏法——**各組合刻意不同，不是 drift**：
    //   display          computed display:none
    //   inlineDisplay    inline style display:none（detector 專用：先看 inline 省一次
    //                    getComputedStyle；inline none 被站方 !important 蓋掉時仍算藏）
    //   visibility       computed visibility:hidden
    //   collapse         computed visibility:collapse
    //   inlineVisibility inline style visibility:hidden / collapse
    //   opacity          computed opacity < 0.05（ms.now sticky 標題副本，v2.2.17）
    //   srOnly           position:absolute + overflow:hidden + 寬高 ≤ 1px（螢幕閱讀器
    //                    專用載體；newtalk 隱藏 SEO h1）
    // 為什麼不取聯集：文字走訪（TEXT）把 opacity / srOnly 當隱藏會改變「這塊有多少可見
    // 文字」的量法，牽動空殼 collapse 與主文 guard，而且 opacity:0 常是捲動進場動畫的
    // 起始狀態、不是藏起來。批 5 以合成頁 probe 找受害形狀，重現得出來的才併：
    //   - PRESENTED_EXTRA 加 srOnly（已併）：sr-only 的 og-match h1 與可見的非 heading
    //     標題載體同層時，detector 挑中看不見的 h1 當標題、cleaner 再把可見載體當重複
    //     藏掉 → 卡片沒有標題
    //   - HEADING 加 opacity（沒併）：試作後 opacity:0 標題的三種形狀結果都不變，槓桿
    //     不在這個訊號
    // 新增藏法時先改這張表，再決定哪幾個組合要認。
    SITE_HIDDEN_SIGNALS: {
      // cleaner headingIsSiteHidden 家族（含 carrierTextIsSiteHidden / isSiteHiddenWithin）
      HEADING: Object.freeze({ display: true, visibility: true, collapse: true, srOnly: true }),
      // cleaner 可見文字走訪（visibleRenderedText / hasVisibleRenderedText / _visibleTextOf 的 jsdom 分支）
      TEXT: Object.freeze({ display: true, visibility: true }),
      // styler isVisiblyShown
      DISPLAY: Object.freeze({ display: true }),
      // detector isAncestorChainHidden
      DISPLAY_OR_INLINE: Object.freeze({ display: true, inlineDisplay: true }),
      // detector isCandidateVisiblyPresented 在 display 之外多認的部分
      PRESENTED_EXTRA: Object.freeze({ visibility: true, collapse: true, inlineVisibility: true, opacity: true, srOnly: true }),
      NONE: Object.freeze({}),
    },
    // 只看 el 自身。signals＝上表其中一組；win 預設全域 window（跨 document 時傳
    // el.ownerDocument.defaultView）。getComputedStyle 不存在或丟例外＝讀不到，
    // computed 類訊號一律當沒藏。
    isSiteHidden(el, signals, win) {
      if (!el) return false;
      const s = signals || this.SITE_HIDDEN_SIGNALS.DISPLAY;
      const st = el.style;
      if (s.inlineDisplay && st && st.display === 'none') return true;
      if (s.inlineVisibility && st && (st.visibility === 'hidden' || st.visibility === 'collapse')) return true;
      if (!(s.display || s.visibility || s.collapse || s.opacity || s.srOnly)) return false;
      let cs = null;
      try {
        const w = win || window;
        cs = w.getComputedStyle ? w.getComputedStyle(el) : null;
      } catch (_) { cs = null; }
      if (!cs) return false;
      if (s.display && cs.display === 'none') return true;
      if (s.visibility && cs.visibility === 'hidden') return true;
      if (s.collapse && cs.visibility === 'collapse') return true;
      if (s.opacity) {
        const op = parseFloat(cs.opacity);
        if (!Number.isNaN(op) && op < 0.05) return true;
      }
      // v3.28.7（R6b-06／R6b-07）：新式 sr-only 寫 overflow: clip，同檔另外三處
      //（isAspectPlaceholderFrame、findBgFacadeFrame、findVideoPlayerRoots）早就兩個都認
      if (s.srOnly && cs.position === 'absolute' && (cs.overflow === 'hidden' || cs.overflow === 'clip') &&
          parseFloat(cs.width) <= 1 && parseFloat(cs.height) <= 1) return true;
      return false;
    },
    // el 自身往上到 stop 之間任一層被藏。opts：
    //   stop          走到這個祖先為止（沒給＝走到頂）
    //   includeStop   stop 自身要不要檢查（預設不檢查）
    //   skipOwnHidden JRead 自己 hide 的元素（data-jread-hidden="1"）不算站方藏的
    //   win           同 isSiteHidden
    isSiteHiddenInChain(el, signals, opts) {
      const o = opts || {};
      for (let p = el; p; p = p.parentElement) {
        if (p === o.stop && !o.includeStop) break;
        if (!(o.skipOwnHidden && p.dataset && p.dataset.jreadHidden === '1') &&
            this.isSiteHidden(p, signals, o.win)) return true;
        if (p === o.stop) break;
      }
      return false;
    },
    // 逐節點走訪的「可見文字」：跳過被藏的子樹，把 text node 串起來。opts：
    //   signals       哪些藏法算隱藏（預設 TEXT）
    //   win           同 isSiteHidden
    //   includeSelf   el 自身也要過隱藏檢查（否則只檢查後代）
    //   skipJreadHidden data-jread-hidden="1" 的子樹也跳過
    //   skipTagRe     整棵跳過的 tag（script / style 這類）
    //   sep           每個 text node 後面補的分隔字串（預設不補）
    //   any           true＝只問「有沒有任何非空白可見文字」，碰到第一個就回 true
    // 真瀏覽器要「畫面上的文字」優先用 innerText；這支是 jsdom（沒有 innerText）也
    // 成立、而且認得 JRead 自己 hide 標記的版本。
    visibleText(el, opts) {
      const o = opts || {};
      const NSref = this;
      const signals = o.signals || this.SITE_HIDDEN_SIGNALS.TEXT;
      const sep = o.sep || '';
      const any = !!o.any;
      let out = '';
      const skip = (node) =>
        (o.skipTagRe && o.skipTagRe.test(node.tagName)) ||
        (o.skipJreadHidden && node.dataset && node.dataset.jreadHidden === '1') ||
        NSref.isSiteHidden(node, signals, o.win);
      // v3.28.7（R2-07）：maxElements＝走訪的元素數上限（防巨大子樹）。超過就停，並把
      // o.capped 設成 true 讓呼叫端知道結果不完整（呼叫端每次傳新的 opts 物件）
      const cap = o.maxElements > 0 ? o.maxElements : 0;
      let visited = 0;
      let stop = false;
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (stop) return false;
          if (c.nodeType === 3) {
            if (any) { if (/\S/.test(c.textContent)) return true; }
            else out += c.textContent + sep;
            continue;
          }
          if (c.nodeType !== 1 || skip(c)) continue;
          if (cap && ++visited > cap) { stop = true; o.capped = true; return false; }
          if (walk(c)) return true;
        }
        return false;
      };
      if (!el) return any ? false : '';
      if (o.includeSelf && el.nodeType === 1 && skip(el)) return any ? false : '';
      const hit = walk(el);
      return any ? hit : out;
    },

    // v1.8.2：「aspect padding-hack 佔位框」判定的單一資料源——styler 的
    // findLazyEmbedFrame（lazy 影片嵌入偵測）與 cleaner 的播放鍵豁免共用。
    // 兩端在處理同一份事實（這個 box 是 responsive embed 的比例佔位框），
    // 分開實作必然 drift。
    // 結構訊號（硬規則 3，非站點 / class 特判）——原站 responsive embed 慣例：
    //   容器 { height: 0; padding-bottom: 56.25%; overflow: hidden }
    //   + 內容 { position: absolute; inset: 0 } 填滿 padding box
    // 判定：垂直 padding 撐出 > 40px、content box 高度 ≈ 0、overflow 裁切、
    // 且框內確實有媒體（純空框不算——沒有要保護的內容）。
    isAspectPlaceholderFrame(el) {
      if (!el || el.nodeType !== 1) return false;
      const win = el.ownerDocument && el.ownerDocument.defaultView;
      if (!win || !win.getComputedStyle) return false;
      if (!el.querySelector || !el.querySelector('img, picture, video')) return false;
      let cs;
      // 只吞 SyntaxError（jsdom nwsapi 對站點 selector 的既知行為）
      try { cs = win.getComputedStyle(el); } catch (e) {
        if (e && e.name === 'SyntaxError') return false;
        throw e;
      }
      if (!cs) return false;
      const ov = cs.overflowY;
      if (ov !== 'hidden' && ov !== 'clip') return false;
      const pt = parseFloat(cs.paddingTop) || 0;
      const pb = parseFloat(cs.paddingBottom) || 0;
      if (pt + pb <= 40) return false;
      // clientHeight 含 padding、不含 border；content box ≈ 0 即 padding hack
      return (el.clientHeight - pt - pb) <= 4;
    },

    // v2.5.18：「背景圖影片佔位殼（facade）」的播放鍵判定——cleaner 的播放鍵豁免與
    // styler 的站方配色保留（markBgFacadeUi）共用的單一資料源。
    // 場景（simonwillison.net llms-in-2024 實測，<lite-youtube> 這類輕量嵌入）：
    //   <殼 style="background-image:url(縮圖)">        ← 縮圖畫在殼自己的背景
    //     <button>（只有螢幕閱讀器看得到的標籤）</button>  ← absolute、蓋在殼正中
    //   </殼>
    // 點了才換成 iframe 播放器。v1.8.2 的 isAspectPlaceholderFrame 認的是「padding
    // hack 框＋<img> 縮圖」，這種殼沒有 img、比例靠 ::after 撐，兩邊都不認——縮圖被
    // 裝飾背景 strip 清掉、播放鍵被「按鈕一律清」藏掉，剩一個空框、影片也點不了。
    // Jimmy 2026-11-17 裁定為「按鈕一律清」開例外。判定全部是結構訊號（硬規則 3，
    // 不看 tag 名、class、站名、縮圖網址），六道 gate 全過才算：
    //   1. 按鈕自己 position:absolute（蓋在殼上，不是排在文流裡的 CTA）
    //   2. 往上 3 層內有一層「自己帶 url() 背景圖」的殼
    //   3. 殼是影片比例的大框：寬 >= 200px、寬高比 1.2–2.4（4:3 到 21:9）
    //   4. 殼裡只有這一顆互動按鈕，沒有連結、沒有任何實體媒體 / iframe
    //      （有 iframe＝已經點開、走既有 embed 路徑；輪播的前後鍵是兩顆）
    //   5. 殼裡沒有看得到的文字：按鈕以外不得有字，按鈕裡的字必須是視覺隱藏
    //      （absolute＋overflow 裁切的 sr-only 標籤）——背景圖＋標題＋「立即訂閱」
    //      的 hero / 廣告卡在這裡擋下
    //   6. 按鈕中心落在殼的正中（兩軸各 ±15%）——角落的關閉 / 放大鍵不算
    // 背景圖要量站方原值：styler 的裝飾背景 strip 生效後量到的一律是 none，量不到時
    // 用 withInjectedCssDisabled 再量一次（只在前面便宜的 gate 都過了才付這筆）。
    // v2.5.29：interactive button selector 的單一資料源搬到這裡。之前 cleaner 的
    // INTERACTIVE_BTN_SEL、這裡的 FACADE_BTN_SEL、fb-post.js 的兩處手寫 selector 是同一份
    // 事實的三份實作——v2.5.28 補 a[type="button"] 時 fb-post 那份就漏了（drift 實例）。
    // 現在三邊都讀這一個常數：cleaner `const INTERACTIVE_BTN_SEL = NS.INTERACTIVE_BTN_SEL`、
    // FACADE_BTN_SEL 是別名、fb-post pruneReaderClone 直接用。
    // <a role="button"> 被 [role="button"] 涵蓋；<a type="button"> 是同一種東西的另一種寫法
    //（元件庫把按鈕樣式套在 <a> 上、type 屬性照搬；<a> 的 type 在規範裡是連結目標的
    // MIME type 提示，值寫成 "button" 只可能是按鈕元件）。
    INTERACTIVE_BTN_SEL: 'button, [role="button"], a[type="button"], input[type="button"], input[type="submit"], input[type="reset"]',
    get FACADE_BTN_SEL() { return this.INTERACTIVE_BTN_SEL; },
    FACADE_MIN_W: 200,
    FACADE_RATIO_MIN: 1.2,
    FACADE_RATIO_MAX: 2.4,
    FACADE_CENTER_TOL: 0.15,
    findBgFacadeFrame(btn) {
      const NSx = window.__JRead;
      if (!btn || btn.nodeType !== 1 || !btn.matches || !btn.matches(NSx.FACADE_BTN_SEL)) return null;
      const win = btn.ownerDocument && btn.ownerDocument.defaultView;
      if (!win || !win.getComputedStyle) return null;
      const csOf = (el) => {
        // 只吞 SyntaxError（jsdom nwsapi 對站點 selector 的既知行為）
        try { return win.getComputedStyle(el); } catch (e) {
          if (e && e.name === 'SyntaxError') return null;
          throw e;
        }
      };
      const bcs = csOf(btn);
      if (!bcs || bcs.position !== 'absolute') return null;                      // gate 1
      // gate 5（按鈕半邊）：按鈕裡的字必須是視覺隱藏的標籤
      for (const c of btn.childNodes) {
        if (c.nodeType === 3 && /\S/.test(c.textContent)) return null;
      }
      for (const el of btn.querySelectorAll('*')) {
        let own = false;
        for (const c of el.childNodes) {
          if (c.nodeType === 3 && /\S/.test(c.textContent)) { own = true; break; }
        }
        if (!own) continue;
        const cs = csOf(el);
        const ov = cs && cs.overflow;
        if (!cs || cs.position !== 'absolute' || (ov !== 'hidden' && ov !== 'clip')) return null;
      }
      const hasUrlBg = (el) => {
        const read = () => { const cs = csOf(el); return (cs && cs.backgroundImage) || 'none'; };
        let bg = read();
        if (!/url\(/i.test(bg) && typeof NSx.withInjectedCssDisabled === 'function') {
          bg = NSx.withInjectedCssDisabled(read);
        }
        return /url\(/i.test(bg);
      };
      const br = btn.getBoundingClientRect();
      let cur = btn.parentElement;
      for (let hops = 0; cur && hops < 3; hops++, cur = cur.parentElement) {
        // gate 4
        if (cur.querySelectorAll(NSx.FACADE_BTN_SEL).length !== 1) return null;   // 再往上只會更多
        // <noscript> 裡的備援 iframe 不算（開著 script 的頁面它只是文字；jsdom 會把它
        // 解析成元素，兩邊要得到同一個答案）
        let solid = false;
        for (const m of cur.querySelectorAll('a[href], img, picture, video, audio, iframe, canvas, object, embed')) {
          if (!(m.closest && m.closest('noscript'))) { solid = true; break; }
        }
        if (solid) return null;
        // gate 5（殼半邊）：按鈕以外不得有字（noscript / script / style 不算）
        let stray = false;
        const walk = (node) => {
          for (const c of node.childNodes) {
            if (stray) return;
            if (c.nodeType === 3) { if (/\S/.test(c.textContent)) stray = true; continue; }
            if (c.nodeType !== 1 || c === btn) continue;
            if (/^(?:NOSCRIPT|SCRIPT|STYLE|TEMPLATE)$/i.test(c.tagName)) continue;
            walk(c);
          }
        };
        walk(cur);
        if (stray) return null;
        // gate 3
        const r = cur.getBoundingClientRect();
        if (!(r.width >= NSx.FACADE_MIN_W) || !(r.height > 0)) continue;
        const ratio = r.width / r.height;
        if (ratio < NSx.FACADE_RATIO_MIN || ratio > NSx.FACADE_RATIO_MAX) continue;
        // gate 6
        const dx = Math.abs((br.left + br.width / 2) - (r.left + r.width / 2));
        const dy = Math.abs((br.top + br.height / 2) - (r.top + r.height / 2));
        if (dx > r.width * NSx.FACADE_CENTER_TOL || dy > r.height * NSx.FACADE_CENTER_TOL) continue;
        // gate 2（最貴，放最後）
        if (hasUrlBg(cur)) return cur;
      }
      return null;
    },

    // v1.7.40：標題正規化單一資料源（批次 2 review D3——原 detector 內兩份
    // 同名實作：主 detect path 版只折標點、markPromotedTitleIfMissing 版多剝
    // `[...]` site prefix（v0.7.251），合一後用 stripBrackets 參數區分）。
    normalizeTitle(s, opts) {
      const stripped = (opts && opts.stripBrackets)
        ? (s || '').replace(/\[.*?\]/g, '')
        : (s || '');
      return window.__JRead.foldTitlePunct(stripped);
    },

    // 2026-10-07 review C-2：JRead 自己掛在 body 的合成 reader 容器（x-thread /
    // fb-post 的 clone 容器、shadow DOM 替身）。SPA 路由變化時 main.js 用
    // `articleEl.isConnected` 判「是不是真導航」（v0.8.45 無限捲動豁免），對這
    // 三種容器永遠 true——站方路由切換不會拆 JRead 自己掛的節點，x.com 上一頁
    // / 點另一則 status 後 reader 永遠顯示舊推文串（cage 2026-10-07 實證）。
    // 三個 attr 字串與 x-thread.js READER_ATTR / fb-post.js READER_ATTR /
    // detector.js SHADOW_REPLICA_ATTR 必須一致（forcing：review-b1-spa-synthetic-
    // container.spec.js）。
    SYNTHETIC_READER_ATTRS: ['data-jread-x-reader', 'data-jread-fb-reader', 'data-jread-shadow-replica'],
    isSyntheticReaderContainer(el) {
      if (!el || el.nodeType !== 1 || !el.hasAttribute) return false;
      for (const a of window.__JRead.SYNTHETIC_READER_ATTRS) {
        if (el.hasAttribute(a)) return true;
      }
      return false;
    },

    // v1.7.40：標題相似比對單一資料源（批次 2 review D3/D4——原 detector 內
    // titleMatches（8 字 gate）與 matchesBaseTitle（5 字 gate）兩實作已 drift，
    // 合一為對稱雙向包含 + 60% 長度比）。
    // containment gate 用 CJK 權重長度（D4）：中文標題長度中位數落在 4-7 字，
    // raw 8 字 gate 讓短中文標題只剩 exact-match 一條路（h1 多空格 / 書名號 /
    // 站方附加字即 miss）——zh.wikipedia「珍珠奶茶」H1 innerText「珍珠奶茶編輯」
    // probe 實證 raw miss、權重（4×2=8）命中。拉丁字權重 1，gate 行為不變。
    // 60% 長度比維持 raw：比值是同單位相除，權重化分子分母同乘無意義。
    // 2026-10-07 review C-6 / A-29：exact 與 containment 都改對 titleKey（去全部
    // 空白）比——v1.9.8 的「空白差異不算差異」只落在 cleaner titleMatchesCanonical，
    // 本函式（detector promoteForTitle / findSelfTitleHead / markPromotedTitleIfMissing
    // 的消費端）仍 raw 比對：商周 campaign 頁 og「聯發科不缺錢反而更要籌資」vs
    // h2「聯發科不缺錢　反而更要籌資」（U+3000）live Chromium probe 實證
    // titleSimilar=false、promote 整段 miss，只靠 cleaner 零 h1 分支兜底。
    // 60% 長度比與 CJK 權重 gate 維持 raw 字串（同單位相除、空白權重 1），非
    // 空白差異的案例判定逐字不變（forcing：review-1007-b4-title-predicate-
    // single-source.spec.js old/new 對照表）。
    titleSimilar(a, b) {
      if (!a || !b) return false;
      if (a === b) return true;
      const NSref = window.__JRead;
      const ka = NSref.titleKey(a);
      const kb = NSref.titleKey(b);
      if (!ka || !kb) return false;
      if (ka === kb) return true;
      if (NSref.cjkWeightedLen(a) >= 8 && ka.includes(kb) && b.length >= a.length * 0.6) return true;
      if (NSref.cjkWeightedLen(b) >= 8 && kb.includes(ka) && a.length >= b.length * 0.6) return true;
      return false;
    },

    // 2026-10-07 review C-6 / A-29：標題比對的「空白無關 key」單一資料源（原
    // cleaner 內 v1.9.8 的本地 titleKey 上提）。中文媒體慣例在標題語意斷點放
    // 全形空白 U+3000、英文站 headline 內 <br> / 縮排——CMS 輸出的 og:title /
    // <title> 都不帶；兩個**不同**標題只差空白的情況實務上不存在，去掉全部空白
    // 後相等即同一標題。`\s` 含 U+3000 / NBSP / 換行。
    titleKey(s) {
      return (s || '').replace(/\s+/g, '');
    },

    // 2026-10-07 review C-6 / A-29：canonical 標題來源單一資料源。原本 detector
    // getCanonicalTitle / markPromotedTitleIfMissing 與 cleaner getCanonicalTitleText
    // / canonicalTitleVariants 各自 querySelector og:title、各自決定 normalize 與
    // 剝尾綴的順序（四處；v1.6.29 只合了 cleaner 內三份、v1.7.40 只合了 detector
    // 內兩份）。本函式回四個正規化後的基礎字串，消費端只做「選哪個 / 要不要
    // containment」的政策決定：
    //   og      ：og:title 原字串（normalize 後；標題本身含 ` | ` 的站要靠它）
    //   ogHead  ：og 剝站名 / 作者尾綴（Guardian og 帶作者名、wiki 帶站名）
    //   doc     ：document.title 原字串
    //   docHead ：document.title 剝尾綴
    // opts 透傳 normalizeTitle（markPromotedTitleIfMissing 用 stripBrackets）。
    // forcing：og:title 的 querySelector 全 content script 只能出現在這裡
    // （review-1007-b4-title-predicate-single-source.spec.js）。
    canonicalTitleSources(opts) {
      const NSref = window.__JRead;
      const doc = window.document;
      const ogMeta = doc.querySelector('meta[property="og:title"]');
      const n = (s) => NSref.normalizeTitle(s || '', opts);
      const og = n(ogMeta && ogMeta.content);
      const docT = n(doc.title);
      return {
        og,
        ogHead: n(NSref.stripSiteSuffix(og)),
        doc: docT,
        docHead: n(NSref.stripSiteSuffix(docT))
      };
    },

    // canonical 標題的「可接受變體」集合（v1.7.55 cleaner 版上提）：og 原字串 /
    // og 去尾綴 / document.title 去尾綴，去重、去空、保序（og 優先）。不在此套
    // 長度門檻——cleaner 用 titleTextWeight（權重 3 / 門檻 5）、detector 用
    // cjkWeightedLen（權重 2），兩套刻意不合併（見 cjkWeightedLen 註解），各自
    // 在消費端 filter。
    getCanonicalTitleVariants(opts) {
      const s = window.__JRead.canonicalTitleSources(opts);
      const out = [];
      for (const v of [s.og, s.ogHead, s.docHead]) {
        if (v && out.indexOf(v) < 0) out.push(v);
      }
      return out;
    },

    // v1.9.5：「明確主文標題 class」判定單一資料源（原住 cleaner
    // looksLikeArticleTitleStrict；detector ensureArticleContainsTitleH1 成為第二個
    // 消費者，抽上來避免兩份 regex drift）。只接受複合 token（article-title /
    // post-title / entry-title …），不接受 bare `title`——Substack 站名 logo h1 帶
    // hash class `title-oOnUGd`，bare token 會誤中（2026-09-11 probe 實測）。
    // 檢查 heading 自身 class / id 與 parent class；class 走 classList（SVG
    // className 是 SVGAnimatedString）。
    TITLE_CLASS_STRICT_RE: /(?:^|[-_\s])(?:article|post|entry|page|news|story|content)[-_]?(?:title|headline|heading)(?:[-_\s]|$)/i,
    TITLE_CLASS_NEGATIVE_RE: /(?:sub|super|micro|tiny|aside|side)title/i,
    looksLikeArticleTitleStrict(h) {
      if (!h) return false;
      const NSref = window.__JRead;
      const check = (s) => !!s && !NSref.TITLE_CLASS_NEGATIVE_RE.test(s) &&
        NSref.TITLE_CLASS_STRICT_RE.test(s);
      const classStr = (el) => Array.from((el && el.classList) || []).join(' ');
      if (check(classStr(h))) return true;
      if (check(h.id || '')) return true;
      return check(classStr(h.parentElement));
    },

    // v0.8.74：送 Readwise 的「主標」單一資料源——從 reader card 找使用者實際
    // 看到的主標 heading 文字（main.js extractReaderTitle 呼叫）。
    //
    // 動機：v0.8.50 把 title 來源從靜態 document.title 改成 card 內可見 h1，解決
    // 「單語翻譯原地替換 h1 → 送 Readwise 卻是原文」。但部分站主標不是 h1——
    // Stratechery 用 wp-block `<h2>` post-title（Jimmy 2026-06-15 回報該站）。
    // 原本只查 h1 → card 內找不到 → fallback document.title（單語翻譯不改它）
    // → 送出原文、譯後 h2 主標又留在 body 重複出現（buildCleanHtml dedup 只比
    // 「與 title 同文的 heading」，title 是原文故比不中譯文 h2）。
    //
    // 結構性通則（與 detector articleIsSelfTitled 同款、tag-agnostic）：
    //   1. 優先取第一個可見 <h1>（多數文章主標、v0.8.50 行為延續）
    //   2. 無 h1 時 DOM order 走訪，取「第一個內文長段落（<p> 文字 > 80 字）之前
    //      出現的第一個可見 <h2>」當主標——post-header 主標必在內文之前，藉此
    //      避開文中 section <h2>
    // 隱藏節點（[data-jread-hidden] 自身或子孫，站名 logo / cleaner 標記的雜訊
    // heading）跳過；文字 > 300 字視為非主標（detector 誤圈整塊容器時的防線）。
    // innerText 取可見文字（display:none 子節點不入列）；jsdom 無 innerText 時退
    // textContent（僅測試環境會走到）。
    // v3.9.0：回傳主標元素與文字 { el, text }（統一作者列要插在主標後面）。findCardTitleHeading
    // 只取文字，兩者共用這一份判定
    findCardTitleElement(card) {
      if (!card || !card.querySelectorAll) return null;
      const visibleText = (el) => {
        if (el.closest && el.closest('[data-jread-hidden="1"]')) return null;
        const raw = el.innerText != null ? el.innerText : el.textContent;
        const text = (raw || '').replace(/\s+/g, ' ').trim();
        return (text && text.length <= 300) ? text : null;
      };
      // 0) 外置的 JRead 標題 clone（v1.7.77）
      // 翻譯頁（Shinkansen 等 content guard active）時 cleaner 的
      // placePromotedTitleClone 把主標 clone 放在 articleEl「外」（前一個 sibling、
      // 標 data-jread-promoted-outside + data-jread-title-clone），避開 guard
      // reconcile。card 內掃不到它 → 主標這份事實漏接 → 呼叫端 fallback
      // document.title（單語翻譯擴充不改 document.title）＝送 Readwise 的標題是
      // 原文，但使用者在 reader card 看到的是譯文（Jimmy 2026-08-20 回報，
      // Stratechery translate-first 實證：卡片「蘋果與歐盟…達成和解」、
      // Readwise 收到 "Apple Settles With E.U., ..."）。
      // 結構性判定（放置位置 + JRead 自建節點的雙 attribute，不綁站點）：認的是
      // 「JRead 自己 promote 出來的主標載體」，與 cleaner.articleHasPromotedTitle /
      // styler / paged-mode 對同一節點的識別方式一致。clone 可能是 heading 本身
      // （h1-h6）或包住 heading 的 wrapper——先取其內第一個可見 heading，沒有再
      // 取節點自身可見文字。
      const outside = card.previousElementSibling;
      if (outside && outside.getAttribute &&
          outside.getAttribute('data-jread-promoted-outside') === '1' &&
          outside.getAttribute('data-jread-title-clone') === '1') {
        if (outside.querySelectorAll) {
          for (const h of outside.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
            const t = visibleText(h);
            if (t) return { el: h, text: t };
          }
        }
        const t = visibleText(outside);
        if (t) return { el: outside, text: t };
      }
      // 1) 第一個可見 h1
      for (const h of card.querySelectorAll('h1')) {
        const t = visibleText(h);
        if (t) return { el: h, text: t };
      }
      // 2) 無 h1：DOM order 取內文段落前的首個可見 h2
      const doc = card.ownerDocument;
      if (doc && doc.createTreeWalker) {
        const walker = doc.createTreeWalker(card, 0x1 /* SHOW_ELEMENT */);
        let n;
        while ((n = walker.nextNode())) {
          const tag = n.tagName;
          if (tag === 'H2') {
            const t = visibleText(n);
            if (t) return { el: n, text: t };
          } else if (tag === 'P') {
            const raw = n.innerText != null ? n.innerText : n.textContent;
            // v1.7.40：內文長段落門檻改 CJK 權重（批次 2 review D2——原 raw 80
            // 讓中文 41-79 字完整段落不被認作內文，其後的 section h2 被誤取為主標）
            const t = (raw || '').replace(/\s+/g, ' ').trim();
            if (window.__JRead.cjkWeightedLen(t) > 80) break;
          }
        }
      }
      return null;
    },

    findCardTitleHeading(card) {
      const r = window.__JRead.findCardTitleElement(card);
      return r ? r.text : '';
    },

    // 2026-10-07 review C-7：這頁是否「宣告自己就是這篇文章的正式位置」——
    // link[rel=canonical] 或 meta[property=og:url] 解析後與目前頁面同站（忽略
    // 協定與 www. 前綴）。只宣告站台根（pathname '/'，而目前頁不在根）不算：那是
    // 全站共用的 head 樣板、不是對這一頁的宣告。findOriginalArticleUrl 的出版端否決用。
    pageDeclaresOwnUrl(doc, currentUrl) {
      let cur;
      try { cur = new URL(currentUrl); } catch (_) { return false; }
      const bareHost = (u) => u.hostname.replace(/^www\./i, '').toLowerCase();
      const curHost = bareHost(cur);
      const declared = [];
      const can = doc.querySelector('link[rel~="canonical" i][href]');
      if (can) declared.push(can.getAttribute('href'));
      const og = doc.querySelector('meta[property="og:url" i][content]');
      if (og) declared.push(og.getAttribute('content'));
      for (const v of declared) {
        if (!v || !v.trim()) continue;
        let u;
        try { u = new URL(v.trim(), currentUrl); } catch (_) { continue; }
        if (!/^https?:$/i.test(u.protocol)) continue;
        if (bareHost(u) !== curHost) continue;
        if (u.pathname === '/' && cur.pathname !== '/') continue;
        return true;
      }
      return false;
    },

    // v3.26.4：網頁存檔頁（archive.today 系各鏡像網域、Wayback Machine）的原始文章 URL。
    // 動機（Jimmy 2026-12-08）：付費牆文章從 archive.ph 撈回來存進 JReader，存到的
    // 網址是 https://archive.ph/Opcqj、網站欄顯示 archive.ph，不是文章原始出處。
    //
    // 結構訊號（不認網域，硬規則 3）：存檔服務給每份快照一個「自己網域＋擷取時間戳＋
    // 完整原始網址」的正式位置——
    //   archive.ph   <link rel="canonical" href="https://archive.ph/2026.12.06-093941/https://www.wsj.com/…">
    //   Wayback      <link rel="canonical" href="https://web.archive.org/web/20241231053353/https://en.wikipedia.org/…">
    //（兩者皆真頁面實測 2026-12-08；archive.ph 的 location 是短碼 /Opcqj、og:url 也是
    // 短碼，只有 canonical 帶原始網址；Wayback 的 location 本身就是這個形狀。）
    // 判定：候選＝目前網址＋同站的 canonical，任一個的路徑是
    //   /[一段前綴/]<時間戳：至少 8 位數字，可夾 . 或 -，可帶 Wayback 的 id_ / if_ 後綴>/http(s)://…
    // 且內嵌網址的網域 ≠ 目前頁面網域 → 回傳內嵌網址。時間戳是必要條件：單純
    // 「路徑裡有一個網址」的頁面（轉址頁、翻譯代理）不是快照、不換。
    // 只看同站 canonical：rel=bookmark 指向別的鏡像網域（archive.today）不採用，
    // 被存檔的原頁殘留的 canonical（指向原站、或沒有 href）也自然落選。
    archivedOriginalUrl(doc, currentUrl) {
      let cur;
      try { cur = new URL(currentUrl); } catch (_) { return null; }
      if (!/^https?:$/i.test(cur.protocol)) return null;
      const bareHost = (u) => u.hostname.replace(/^www\./i, '').toLowerCase();
      const curHost = bareHost(cur);
      const candidates = [cur];
      if (doc && doc.querySelectorAll) {
        for (const l of doc.querySelectorAll('link[rel~="canonical" i][href]')) {
          const v = (l.getAttribute('href') || '').trim();
          if (!v) continue;
          let u;
          try { u = new URL(v, currentUrl); } catch (_) { continue; }
          if (!/^https?:$/i.test(u.protocol)) continue;
          if (bareHost(u) !== curHost) continue;
          candidates.push(u);
        }
      }
      const SNAPSHOT_PATH_RE = /^\/(?:[a-z][\w-]*\/)?(\d[\d.\-]{6,24}\d)(?:[a-z]{2}_)?\/(https?):\/{1,2}([^/].*)$/i;
      for (const u of candidates) {
        // 用 href 去掉 origin 的原字串（保留內嵌網址自己的 query / hash）
        const rest = u.href.slice(u.origin.length);
        const m = SNAPSHOT_PATH_RE.exec(rest);
        if (!m) continue;
        if (m[1].replace(/\D/g, '').length < 8) continue;
        let inner;
        try { inner = new URL(m[2].toLowerCase() + '://' + m[3]); } catch (_) { continue; }
        if (!inner.hostname || inner.hostname.indexOf('.') === -1) continue;
        if (bareHost(inner) === curHost) continue;
        return inner.href;
      }
      return null;
    },

    // v1.6.19：RSS reader（Miniflux / FreshRSS 等自架閱讀器）閱讀頁的「原始文章 URL」。
    // 動機：在 RSS reader 內對某篇文章開閱讀模式、送 Readwise / Instapaper 儲存時，
    // location.href 是 RSS reader 自己的 URL（如 https://miniflux.example/unread/entry/123），
    // 存進去之後點回連的是 reader、不是文章原始出處。使用者要的是原始位置。
    //
    // 結構性訊號（非站點 / class 特判，CLAUDE.md 硬規則 3）：RSS reader 一律把「文章
    // 主標」渲染成一個指向原文的超連結，且該連結必然**跨網域**（指向文章原始站，與
    // reader 自身 origin 不同）。Miniflux entry.html：
    //   <h1 id="page-header-title"><a href="{{ .entry.URL }}" target="_blank">標題</a></h1>
    // FreshRSS / Tiny Tiny RSS 等同款把 entry 標題包成外連 <a>。一般新聞 / 部落格文章
    // 頁的主標是純文字、不含連結；就算含連結也是**同 origin** 的自連結（self-link，見
    // wordpress-pretitle-selflink），被 cross-origin gate 濾掉——故不會誤觸。
    //
    // 判定條件（全部成立才回傳）：
    //   1. 目前頁面是 http(s)（擴充自有頁 chrome-extension:// 等直接不判）
    //   2. 存在一個 <h1>，其可見文字整段就是單一 <a href>（anchor 文字涵蓋 >= 60%
    //      標題文字——「整個標題是連結」，排除標題中夾帶一小段外連的情況）
    //   3. 該 anchor 解析為 http(s) 絕對 URL 且 origin ≠ 目前頁面 origin
    //   4. 頁面沒有宣告自己的 canonical / og:url（pageDeclaresOwnUrl；review C-7——
    //      有宣告＝出版端的 link-blog 貼文，標題外連是被評論的對象、不是這篇的原始出處）
    // 搜尋範圍先 articleEl（含 promote 進 card 的 title clone）、再退整份 document
    //（Miniflux detector 選 article.entry-content，主標 h1 在外層 header.entry-header）。
    // **不跳過 [data-jread-hidden]**：原始 header h1 在閱讀模式會被隱藏（改顯示 clone），
    // 但仍是 URL 的事實來源；cross-origin gate 已足以擋掉站名 logo 自連結那類雜訊。
    // 回傳原始文章 URL 字串，或 null（非 RSS reader / 找不到訊號 → 呼叫端退回 location.href）。
    findOriginalArticleUrl(articleEl, currentUrl) {
      let curOrigin;
      try {
        const cur = new URL(currentUrl);
        if (!/^https?:$/i.test(cur.protocol)) return null;
        curOrigin = cur.origin;
      } catch (_) { return null; }
      const roots = [];
      if (articleEl && articleEl.querySelectorAll) roots.push(articleEl);
      const doc = (articleEl && articleEl.ownerDocument) || (typeof document !== 'undefined' ? document : null);
      if (doc && doc.documentElement && doc.documentElement.querySelectorAll) roots.push(doc.documentElement);
      // v3.26.4：網頁存檔頁先判（要排在下面的出版端否決之前——存檔頁的 canonical
      // 正是指回自己網域，會被當成「這頁宣告自己」而整段跳出）
      const archived = this.archivedOriginalUrl(doc, currentUrl);
      if (archived) return archived;
      // 2026-10-07 review C-7：出版端否決。link-blog 體裁（貼文標題本身就是指向被評論
      // 外站的連結）完全符合下面的「h1 整段是跨網域外連」，舊版會把 payload.url 換成
      // 外站文章——存進 Readwise 的變成「別人的文章」，且以 url 去重後同篇評論再也
      // 存不進去（probe 實證：pxlnv.com linklog 單篇頁 → url 變 cnbc.com）。
      // 區分訊號：出版者會對自己的文章頁宣告 canonical / og:url（指回自己網域的這
      // 一頁）；RSS reader 的 entry 頁是登入後的私人殼、不對 entry 宣告這兩者
      //（Miniflux layout.html / FreshRSS layout.phtml 原始碼均無）。
      if (doc && this.pageDeclaresOwnUrl(doc, currentUrl)) return null;
      const seen = new Set();
      for (const root of roots) {
        for (const h of root.querySelectorAll('h1')) {
          if (seen.has(h)) continue;
          seen.add(h);
          const raw = h.innerText != null ? h.innerText : h.textContent;
          const hText = (raw || '').replace(/\s+/g, ' ').trim();
          if (!hText || hText.length > 300) continue;
          const anchors = h.querySelectorAll('a[href]');
          if (anchors.length !== 1) continue;
          const a = anchors[0];
          const aRaw = a.innerText != null ? a.innerText : a.textContent;
          const aText = (aRaw || '').replace(/\s+/g, ' ').trim();
          if (aText.length < hText.length * 0.6) continue;
          let abs;
          try { abs = new URL(a.getAttribute('href'), currentUrl); } catch (_) { continue; }
          if (!/^https?:$/i.test(abs.protocol)) continue;
          if (abs.origin === curOrigin) continue; // 同 origin = 自連結 / 站內連結，非 RSS reader 外連
          return abs.href;
        }
      }
      return null;
    },

    // v0.8.121：標記文首 byline / dateline meta block 供 Readwise 匯出移除，回傳
    // 被標記的 live 元素陣列（呼叫端 clone 後負責還原標記）。動機：Readwise Reader
    // metadata 已記錄作者 + 發表日期，body 內重複的作者名 +「Published: ...」+ 站方
    // 作者工具列 CTA（Add as a preferred source / 分享鈕）對 Readwise 而言是垃圾
    //（Jimmy 2026-06-19 autosport.com 回報）。結構訊號（非站點 / class 特判）：以
    // <time>（HTML5 發表日期語意）為錨——位於第一個內文 <p> 之前、且 <time> 不在
    // prose（p / li / figure / figcaption / blockquote）內的「純 meta 區塊」。從
    // <time> 往上爬，取「不含 heading / 不含 <p> / 不含內容圖」的最高祖先（= 作者
    // 工具列，天然停在含 h1 / hero 的 entity-header 之下、不誤殺標題或主圖；kicker
    // 分類標籤是 entity-header 直屬、不在此區塊、保留）標記。文章無 <p> 時不動
    //（避免誤殺整篇純 div 文章）。閱讀模式仍保留 byline 顯示——標記只加在 clone
    // 來源的 live DOM、clone 後即移除（buildCleanHtml 負責）。content-img 門檻用
    // natural / rect >= 內容圖尺寸，確保 hero 永不被併入移除範圍。
    markLeadingBylineForExport(rootEl) {
      const marked = [];
      if (!rootEl || !rootEl.querySelector) return marked;
      const firstP = rootEl.querySelector('p');
      if (!firstP) return marked;
      const hasContentImg = (el) => {
        for (const img of el.querySelectorAll('img')) {
          const nw = img.naturalWidth || 0, nh = img.naturalHeight || 0;
          if (nw >= 200 && nh >= 150) return true;
          let r; try { r = img.getBoundingClientRect(); } catch (_) { r = null; }
          if (r && r.width >= 200 && r.height >= 120) return true;
        }
        return false;
      };
      const FOLLOWING = (typeof Node !== 'undefined' && Node.DOCUMENT_POSITION_FOLLOWING) || 0x04;
      for (const time of Array.from(rootEl.querySelectorAll('time'))) {
        if (time.closest('p, li, figure, figcaption, blockquote')) continue;
        if (!(time.compareDocumentPosition(firstP) & FOLLOWING)) continue;
        let cand = time, top = null;
        while (cand && cand !== rootEl) {
          if (cand.querySelector('p, h1, h2, h3, h4, h5, h6')) break;
          if (hasContentImg(cand)) break;
          top = cand;
          cand = cand.parentElement;
        }
        if (top && top !== rootEl && !top.hasAttribute('data-jread-rw-strip')) {
          top.setAttribute('data-jread-rw-strip', '1');
          marked.push(top);
        }
      }
      return marked;
    },

    // v0.8.124：reader card 內第一張「可用主圖」img 元素（hero）+ 其 cover URL。
    // 單一資料源（CLAUDE.md 硬規則 5）：main.js extractHeroImage 取 .url 當 Readwise
    // image_url；markHeroImageForExport 標記 .img 供 buildCleanHtml 從 body 去重。
    // 兩者必須選到同一張圖，否則「送的 cover」與「body 去重的圖」會 drift。
    // 條件與舊 extractHeroImage path-1 一致：natural >= 200×200（或無 natural 時
    // rect >= 200×120）、不在 [data-jread-hidden] 子孫內、srcset 最大或 src 是可用
    // http(s) URL（非 data:/blob:）。回傳 { img, url } 或 null。
    // v1.7.43 T11：可用圖片 URL 判定（單一資料源——findLeadingHeroImage 與
    // main.js extractHeroImage 的 OG meta fallback 共用；原兩份逐字重複）。
    // 轉 absolute、只接受 http(s)、拒 data:/blob:（Readwise 端不能 fetch）。
    // 回傳 absolute URL 或 null。
    usableImageUrl(raw, base) {
      if (!raw || typeof raw !== 'string') return null;
      const s = raw.trim();
      if (!s || /^data:/i.test(s) || /^blob:/i.test(s)) return null;
      try { const abs = new URL(s, base).href; return /^https?:\/\//i.test(abs) ? abs : null; }
      catch (_) { return null; }
    },

    findLeadingHeroImage(rootEl, base) {
      if (!rootEl || !rootEl.querySelectorAll) return null;
      const NS = window.__JRead;
      const isUsable = (raw) => NS.usableImageUrl(raw, base);
      const pickCandidate = (img) => {
        const srcset = img.getAttribute('srcset');
        if (srcset && NS && NS.parseSrcset) {
          const entries = NS.parseSrcset(srcset).map(({ url, desc }) => {
            const m = desc.match(/^(\d+)w$/);
            return { url, w: m ? Number(m[1]) : 0 };
          });
          if (entries.length) { entries.sort((a, b) => b.w - a.w); return entries[0].url; }
        }
        return img.currentSrc || img.src || img.getAttribute('src') || '';
      };
      // v1.7.31：keep target 必須選「匯出後會存活」的副本。art-direction 站點
      // （The Verge 桌機 + 手機雙 <img>、media query 各顯其一）在窄 viewport 下
      // DOM 第一張是 display:none 的桌機副本——選到它當保留目標時，可見副本被
      // markHeroImageForExport 當重複剝除、隱藏副本又被 stripHiddenForExport
      // 剝除 → hero 兩張全滅、Readwise body 無 hero（雙規則共用同一盲點）。
      // 故優先選「不在 display:none 子樹內」的可見副本；全部隱藏（lazy 未顯示等）
      // 才退回 DOM 第一張可用副本（image_url 仍有值，維持原行為）。
      const win = rootEl.ownerDocument && rootEl.ownerDocument.defaultView;
      const inHiddenSubtree = (el) => {
        if (!win || !win.getComputedStyle) return false;
        let cur = el;
        while (cur && cur !== rootEl) {
          try { if (win.getComputedStyle(cur).display === 'none') return true; }
          catch (_) { return false; }
          cur = cur.parentElement;
        }
        return false;
      };
      let hiddenFallback = null;
      for (const img of rootEl.querySelectorAll('img')) {
        if (img.closest('[data-jread-hidden="1"]')) continue;
        const nw = img.naturalWidth || 0, nh = img.naturalHeight || 0;
        if (nw && nh) { if (nw < 200 || nh < 200) continue; }
        else { let r; try { r = img.getBoundingClientRect(); } catch (_) { r = null; } if (!r || r.width < 200 || r.height < 120) continue; }
        const url = isUsable(pickCandidate(img));
        if (!url) continue;
        if (!inHiddenSubtree(img)) return { img, url };
        if (!hiddenFallback) hiddenFallback = { img, url };
      }
      return hiddenFallback;
    },

    // v0.8.125：標記**多餘的重複** hero 主圖供 Readwise 匯出移除，回傳被標記的 live
    // 元素陣列（呼叫端 clone 後負責還原標記）。
    // 動機演進：
    //   v0.8.124 原以為 Readwise 用 image_url 另 render in-view cover、body 殘留
    //   同圖即重複，故移除 body 內**全部**同圖 → Jimmy 2026-06-19 回報「hero 不見了」。
    //   實證修正：Readwise **不在 reading view render image_url**（只當資料庫縮圖），
    //   reading view 的 hero 完全來自 body。theverge.com 原本「重複」的根因是
    //   art-direction 把 hero 渲染成**兩張** <img>（`duet--layout--entry-image` 內
    //   `_1044qizn` 桌機 + `_1044qizm` 手機，同圖、各自 media query 顯示）——Readwise
    //   端無 CSS 兩張都現 → 重複。
    // 正解（結構通則，非站點 / class 特判）：**保留第一張（findLeadingHeroImage 選到
    // 的最佳/可見那張），只移除其餘 pathname 相同的多餘副本**。單一 hero（無
    // art-direction）站點 → 只命中保留那張、不移除任何東西。比對用 URL **pathname**
    // （忽略 `?w=` / `crop=` query）——同檔不同尺寸變體 pathname 相同、能抓到所有副本；
    // pathname 含檔名故不同圖不誤中。標記 picture 祖先（若有）整支移除、避免空
    // <picture>（在 prune keep-list 內）殘留；裸 img 標 img。figcaption 不在標記範圍
    // → 圖說保留。與 markLeadingBylineForExport 共用 data-jread-rw-strip 標記、由
    // 同一段 clone 移除邏輯處理。
    // 一張圖的身分鍵：pathname＋query 裡指出「是哪張圖」的參數；尺寸、品質、格式、簽章類的參數不算
    //（同一張圖的不同尺寸變體要算同一張）。指出是哪張圖的參數＝
    //   - 值長得像網址或路徑（http(s):// 開頭、/ 開頭、或帶圖片副檔名）：/_next/image?url=%2Fphotos%2Fa.jpg
    //   - 或名字是「來源」類（id / url / src / u / image / img / file / path / photo / pic / media / asset）
    // 不是 http(s) 可解析的網址、data: / blob: 回 null
    imageIdentityKey(raw, base) {
      if (!raw || typeof raw !== 'string') return null;
      const s = raw.trim();
      if (!s || /^data:/i.test(s) || /^blob:/i.test(s)) return null;
      let u;
      try { u = new URL(s, base || undefined); } catch (_) { return null; }
      const ids = [];
      u.searchParams.forEach((v, k) => {
        const urlLike = /^(https?:)?\/\//i.test(v) || v.charAt(0) === '/' || /\.(jpe?g|png|webp|gif|avif|svg|bmp|heic)($|[?#&])/i.test(v);
        if (urlLike || /^(id|url|src|u|image|img|file|path|photo|pic|media|asset)$/i.test(k)) ids.push(k.toLowerCase() + '=' + v);
      });
      return ids.length ? u.pathname + '?' + ids.sort().join('&') : u.pathname;
    },

    markHeroImageForExport(rootEl) {
      const marked = [];
      if (!rootEl || !rootEl.querySelectorAll) return marked;
      const NS = window.__JRead;
      const doc = rootEl.ownerDocument;
      const base = (doc && doc.defaultView && doc.defaultView.location && doc.defaultView.location.href)
        || (typeof location !== 'undefined' ? location.href : '');
      const hero = NS && NS.findLeadingHeroImage ? NS.findLeadingHeroImage(rootEl, base) : null;
      if (!hero || !hero.url) return marked;
      // v3.28.4（review 2026-12-26 R6b-01）：比對鍵＝pathname＋「決定是哪張圖」的 query 參數。原本只比 pathname，
      // 前提是「pathname 含檔名」——圖片最佳化端點（/_next/image?url=…、image.php?id=…）全站每張圖的 pathname
      // 都一樣，內文圖全被當成主圖副本剝掉，收件端只剩主圖
      const pathOf = (raw) => (NS && NS.imageIdentityKey ? NS.imageIdentityKey(raw, base) : null);
      const heroPath = pathOf(hero.url);
      if (!heroPath) return marked;
      // img 的所有 candidate URL（src + currentSrc + srcset 各 entry）任一 pathname
      // 等於 heroPath → 與 hero 同一張圖
      const imgMatchesHero = (img) => {
        if (pathOf(img.currentSrc || img.src || img.getAttribute('src') || '') === heroPath) return true;
        const srcset = img.getAttribute('srcset');
        if (srcset && NS && NS.parseSrcset) {
          for (const { url } of NS.parseSrcset(srcset)) {
            if (pathOf(url) === heroPath) return true;
          }
        }
        return false;
      };
      // 保留的那張（findLeadingHeroImage 選到的可見最佳副本）——其本身或 picture 祖先
      // 不可被標記，否則 hero 整個消失。
      const keepTarget = (hero.img.closest && hero.img.closest('picture')) || hero.img;
      for (const img of rootEl.querySelectorAll('img')) {
        if (img.closest('[data-jread-hidden="1"]')) continue;
        if (!imgMatchesHero(img)) continue;
        const target = (img.closest && img.closest('picture')) || img;
        if (target === keepTarget) continue; // 保留一張 hero
        if (target && target.setAttribute && !target.hasAttribute('data-jread-rw-strip')) {
          target.setAttribute('data-jread-rw-strip', '1');
          marked.push(target);
        }
      }
      return marked;
    },

    // v3.26.9：標記「疊在同一張圖上面的 out-of-flow 副本」供匯出移除，回傳被標記的 live
    // 元素陣列（呼叫端 clone 後負責還原標記）。
    // 根因（Jimmy 2026-12-13 回報 vocus.cc 文章存進 JReader 後每張圖都出現兩次）：
    // click-to-zoom 元件（react-medium-image-zoom 家族）在真圖旁放一份 position:absolute
    // 的同圖副本、疊在真圖正上方——閱讀模式有站方 CSS，兩張疊成一張；收件端沒有站方
    // 樣式，副本落回文件流、排在真圖下面變兩張。
    // 通則：img 到某個近祖先 P（<= 6 層、不出 rootEl）之間有 absolute / fixed 層（不佔
    // 版面＝疊在上面），且 P 內另有一張「整段 in-flow、畫面上有尺寸、任一 candidate URL
    // 相同」的 img → 這張是副本，標記（picture 祖先在副本子樹內時整支標）。in-flow 那張
    // 保留——它佔版面位置、帶站方的 alt / 尺寸。只看 URL 完全相同（src / currentSrc /
    // srcset / 常見 lazy 屬性），不用 pathname——圖片代理的不同尺寸變體不屬於這條。
    // 這條驗 X、不驗 Y：只處理「同圖 in-flow + out-of-flow 並存」；只有 out-of-flow 那份
    //（in-flow 圖沒載到）時不動，避免把唯一一張圖剝掉。
    // 同款 twin 家族：cleaner hideBlurredPlaceholderTwins（閱讀模式顯示端，v1.9.23 的
    // in-flow guard 就是為這個 vocus 元件加的）、markHeroImageForExport（art-direction 副本）
    markOverlayImageTwinsForExport(rootEl) {
      const marked = [];
      if (!rootEl || !rootEl.querySelectorAll) return marked;
      const doc = rootEl.ownerDocument;
      const win = doc && doc.defaultView;
      if (!win || !win.getComputedStyle) return marked;
      const base = (win.location && win.location.href) || '';
      const NS = window.__JRead;
      const keysOf = (img) => {
        const s = new Set();
        const add = (u) => { const a = NS.usableImageUrl(u, base); if (a) s.add(a); };
        add(img.getAttribute('src'));
        add(img.currentSrc);
        ['data-src', 'data-original-src', 'data-lazy-src', 'data-original'].forEach(a => add(img.getAttribute(a)));
        ['srcset', 'data-srcset'].forEach((a) => {
          const v = img.getAttribute(a);
          if (v && NS.parseSrcset) NS.parseSrcset(v).forEach(({ url }) => add(url));
        });
        return s;
      };
      const outOfFlowBelow = (el, stop) => {
        for (let n = el; n && n !== stop; n = n.parentElement) {
          const pos = win.getComputedStyle(n).position;
          if (pos === 'absolute' || pos === 'fixed') return true;
        }
        return false;
      };
      const isHidden = (el) => !!el.closest('[data-jread-hidden="1"], [data-jread-rw-strip="1"]');
      for (const img of rootEl.querySelectorAll('img')) {
        if (isHidden(img)) continue;
        const mine = keysOf(img);
        if (!mine.size) continue;
        let isTwin = false;
        for (let p = img.parentElement, hops = 0; p && p !== rootEl && hops < 6 && !isTwin; p = p.parentElement, hops++) {
          if (!outOfFlowBelow(img, p)) continue;
          for (const o of p.querySelectorAll('img')) {
            if (o === img || isHidden(o) || outOfFlowBelow(o, p)) continue;
            const r = o.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            for (const k of keysOf(o)) { if (mine.has(k)) { isTwin = true; break; } }
            if (isTwin) break;
          }
        }
        if (!isTwin) continue;
        // picture 在 prune 保留清單內，只剝 img 會留下帶 <source> 的空 picture、收件端照樣顯示
        const target = (img.parentElement && img.parentElement.tagName === 'PICTURE') ? img.parentElement : img;
        if (!target.hasAttribute('data-jread-rw-strip')) {
          target.setAttribute('data-jread-rw-strip', '1');
          marked.push(target);
        }
      }
      return marked;
    },

    // v3.9.0：統一作者列的文字（「作者　·　網站　·　日期」）。格式跟 JReader 文章頁
    // reader-article.js buildArticleContainer 的作者列一致（同一份事實的雙實作：分隔符
    // 「　·　」、日期 YYYY-MM-DD 本地時區、抓不到的欄位省略；reader-cache formatDay 是
    // 另一端，forcing 在 v390-meta-line.spec.js 逐筆比對兩端輸出）
    META_LINE_SEP: '　·　',
    formatDay(raw) {
      if (raw == null || raw === '') return '';
      // review 2026-12-03 B-05：純日期字串原樣用。new Date('2026-11-30') 依規格當 UTC 午夜，再用本機時區取年月日，
      // 在 UTC 以西的時區會少一天
      const pure = /^\s*(\d{4})-(\d{2})-(\d{2})\s*$/.exec(String(raw));
      if (pure && +pure[2] >= 1 && +pure[2] <= 12 && +pure[3] >= 1 && +pure[3] <= 31) return pure[1] + '-' + pure[2] + '-' + pure[3];
      const n = typeof raw === 'number' ? raw : (/^\d+$/.test(String(raw)) ? Number(raw) : NaN);
      const d = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(String(raw));
      if (isNaN(d.getTime())) return '';
      const p = (x) => String(x).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    },
    metaLineText(meta) {
      const m = meta || {};
      const parts = [];
      if (m.author) parts.push(String(m.author));
      if (m.site) parts.push(String(m.site));
      const d = window.__JRead.formatDay(m.date);
      if (d) parts.push(d);
      return parts.join(window.__JRead.META_LINE_SEP);
    },

    // v3.9.0：JSON-LD 的作者欄位（從 main.js 搬來，單一資料源）。author 是字串 / 物件 /
    // 陣列 / 藏在 @graph 裡都認；陣列＝多位作者全部收、去重、用「, 」串接。nameOnPage(name)
    // 由呼叫端提供：「組織型」作者在頁面上看不到這個名字＝佔位署名（維基百科「Contributors to
    // Wikimedia projects」），當成沒有
    findJsonLdAuthor(data, nameOnPage) {
      if (!data) return '';
      if (Array.isArray(data)) {
        for (const item of data) {
          const a = window.__JRead.findJsonLdAuthor(item, nameOnPage);
          if (a) return a;
        }
        return '';
      }
      if (typeof data !== 'object') return '';
      if (data['@graph']) {
        const a = window.__JRead.findJsonLdAuthor(data['@graph'], nameOnPage);
        if (a) return a;
      }
      if (data.author) {
        const v = data.author;
        if (typeof v === 'string') return v.trim();
        if (Array.isArray(v)) {
          // v3.9.0：多位作者全部收（原本只取第一位——統一作者列與送出的 author 欄位都少了
          // 共同作者；語料庫 The Verge / Slate / GQ / chinatalk 實例）。去重、用「, 」串接
          const names = [];
          for (const x of v) {
            let t = '';
            if (typeof x === 'string') t = x.trim();
            else if (x && typeof x === 'object' && x.name) {
              t = String(x.name).trim();
              if (t && x['@type'] === 'Organization' && nameOnPage && !nameOnPage(t)) t = '';
            }
            if (t && names.indexOf(t) === -1) names.push(t);
          }
          if (names.length) return names.join(', ');
        } else if (typeof v === 'object' && v.name) {
          const t = String(v.name).trim();
          // v3.9.0：「組織」型作者而且頁面上根本沒出現這個名字＝站方填的佔位署名（維基百科
          // 「Contributors to Wikimedia projects」／各語系同義字），當成沒抓到、往下找。
          // 只管組織型：人名在翻譯頁會被譯掉，拿頁面文字比對會誤殺
          if (t && v['@type'] === 'Organization' && nameOnPage && !nameOnPage(t)) return '';
          if (t) return t;
        }
      }
      return '';
    },

    // v3.9.0：作者名清理。抽取來源（JSON-LD / meta / 頁面上的作者元素）常夾帶非名字的字：
    // 作者元素連日期一起抓（紐約時報中文網「PATRICK McGEE2026 年 4 月 24 日」）、使用者卡片
    // 連聲望數字（Stack Overflow「Keven Augusto 1,25522」）、名單尾巴的逗號（PLOS「Amy
    // Lewis,」）、開頭的「By」。統一作者列（標題下那一行）與送出的 author 欄位共用
    // （2026-11-30 Jimmy：閱讀模式改用「作者 · 網站 · 日期」一行）。
    // 這條驗 X、不驗 Y：只剝頭尾的非名字片段；名字本身翻譯與否、對不對不在這裡判斷
    cleanAuthorName(raw) {
      let s = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!s) return '';
      s = s.replace(/^(?:written\s+)?by(?:\s*:\s*|\s+)/i, '').replace(/^(?:作者|文)\s*[:：｜|／/]\s*/, '');
      // 日期起頭的那段之後全切掉（年份＋年／年份-月、英文月份＋日、日＋英文月份）
      const MON = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
      // i18n-ignore：比對作者欄日期的 regex
      const dateRe = new RegExp('(?:(?:19|20)\\d{2}\\s*年|(?:19|20)\\d{2}[-/.]\\d{1,2}|\\b' + MON + '\\s+\\d{1,2}\\b|\\b\\d{1,2}\\s+' + MON + '\\b)');
      const dm = s.match(dateRe);
      if (dm && dm.index >= 2) s = s.slice(0, dm.index);
      // 名字後面空格接一串數字（聲望、讚數、留言數）→ 切掉
      // v3.28.8（review 2026-12-26 R6b-05）：這串至少要有一個數字——原本單獨一個逗號或句點也算，
      // 「Amy Lewis , Bob Chen」（站方在名字與逗號之間留空白）會把共同作者切掉
      const nm = s.match(/\s(?=[\d.,]*\d)[\d.,]+(?:[kKmM萬千])?(?:\s|$)/);
      if (nm && nm.index >= 2) s = s.slice(0, nm.index);
      s = s.replace(/[\s,，、;；:：|｜/／·•–—-]+$/, '').replace(/^[\s,，、;；:：|｜/／·•–—-]+/, '').trim();
      return s.length > 160 ? '' : s; // 多位作者串起來可能超過 80 字
    },

    // v0.8.127：標記 reader 內 display:none 的子樹供 Readwise 匯出移除，回傳被標記的
    // live 元素陣列（呼叫端 clone 後負責還原標記）。
    // 根因（Jimmy 2026-06-19 單語模式翻譯 theverge.com PopSockets 回報 dek 中英重複 +
    // 隱藏 byline 殘留——cage 真實 reader DOM probe 揪出）：站點用「響應式重複版本」把
    // 同一塊內容渲染成桌機 + 手機兩份、用 media query 顯示其一（The Verge lede 把標題
    // / dek / byline 各兩份）。reader 內非當前斷點那份是 display:none、使用者看不到，
    // 但 buildCleanHtml 的 outerHTML 仍序列化它 → Readwise 端無原站 CSS、把隱藏份也
    // render 出來。單語翻譯時更明顯：Shinkansen 只就地譯到可見那份（中文）、隱藏份留
    // 原文（英文）→ Readwise 同段中英重複。實測該頁 reader 內 10+ 個含文字的
    // display:none 子樹（dek / byline / 其他重複變體）。
    // 通則（結構性、非站點 / class 特判）：reader 顯示時 display:none 的子樹 = 使用者
    // 不可見 = 不屬於閱讀內容，整棵不送 Readwise。標記在 live DOM（clone 已 detach、
    // 無 layout、getComputedStyle 量不到 display）、clone 後由共用 data-jread-rw-strip
    // 移除邏輯處理、再還原 live（不影響閱讀模式顯示）。找到 display:none 即標記、不再
    // 遞迴其子樹（整棵移除）。排除 <noscript>（display:none 但 textContent 是 lazy
    // image 原始 HTML、是 Readwise 端圖片來源、buildCleanHtml 刻意保留）+ script/style。
    stripHiddenForExport(rootEl) {
      const marked = [];
      if (!rootEl || !rootEl.querySelectorAll) return marked;
      const win = rootEl.ownerDocument && rootEl.ownerDocument.defaultView;
      if (!win || !win.getComputedStyle) return marked;
      const walk = (el) => {
        for (const c of el.children) {
          const tag = c.tagName;
          if (tag === 'NOSCRIPT' || tag === 'SCRIPT' || tag === 'STYLE') continue;
          const cs = win.getComputedStyle(c);
          if (cs.display === 'none') {
            if (c.setAttribute && !c.hasAttribute('data-jread-rw-strip')) {
              c.setAttribute('data-jread-rw-strip', '1');
              marked.push(c);
            }
            // 整棵 display:none 子樹一併移除、不遞迴
          } else {
            walk(c);
          }
        }
      };
      walk(rootEl);
      return marked;
    },

    // v3.8.9：圖說內「靠站方 CSS 隔開、HTML 裡沒有空白」的相鄰兩段字，匯出時補空格。
    // 根因（Jimmy 2026-11-30，Wired 圖說送 JReader 後變「…California.Photograph: Getty
    // Images」）：圖說文字與出處是兩個相鄰 <span>、中間沒有空白字元，站方用出處的
    // ::before 空框撐出約 8px 間距；收件端沒有站方樣式，兩段直接黏在一起。
    // 通則：在 live DOM 量（clone 沒有 layout）。元素 E 前面緊接著非空白字（前一個兄弟
    // 節點結尾不是空白）、E 自己開頭也不是空白時，量「畫面上的間距」＝E 的元素框左緣到
    // E 第一個字左緣（含 padding、border、::before）＋E 的左 margin＋前一個元素的右側
    // 同款量法。≥ 4px 就標 data-jread-gap-before，buildCleanHtml 在 clone 該元素前插
    // 一個空格、再還原 live 標記。
    // 這條驗 X、不驗 Y：只掃圖說（figcaption 與 styler 認出的 div 圖說）裡的元素；內文
    // 不掃——inline code / kbd 自帶 padding，補空格會把「x`s`」拆開。換行造成的分隔
    //（站方把出處設成 block）不在範圍內
    markCaptionInlineGapsForExport(rootEl) {
      const marked = [];
      if (!rootEl || !rootEl.querySelectorAll) return marked;
      const doc = rootEl.ownerDocument;
      const win = doc && doc.defaultView;
      if (!win || !win.getComputedStyle || !doc.createRange) return marked;
      const SKIP = 'code, kbd, samp, var, pre, tt, sub, sup';
      const firstText = (el, last) => {
        const tw = doc.createTreeWalker(el, 4 /* SHOW_TEXT */);
        let t = null, n;
        while ((n = tw.nextNode())) { if (n.data.trim()) { t = n; if (!last) break; } }
        return t;
      };
      const charRect = (t, i) => {
        try {
          const r = doc.createRange();
          r.setStart(t, i); r.setEnd(t, i + 1);
          const b = r.getBoundingClientRect();
          return b && (b.width || b.height) ? b : null;
        } catch (_) { return null; }
      };
      const leadGap = (el) => {
        const t = firstText(el, false);
        if (!t) return null;
        const i = t.data.search(/\S/);
        const c = charRect(t, i);
        const rects = el.getClientRects ? el.getClientRects() : [];
        if (!c || !rects.length) return null;
        return (c.left - rects[0].left) + (parseFloat(win.getComputedStyle(el).marginLeft) || 0);
      };
      const trailGap = (el) => {
        const t = firstText(el, true);
        if (!t) return null;
        const m = t.data.match(/\S\s*$/);
        const c = m ? charRect(t, m.index) : null;
        const rects = el.getClientRects ? el.getClientRects() : [];
        if (!c || !rects.length) return null;
        return (rects[rects.length - 1].right - c.right) + (parseFloat(win.getComputedStyle(el).marginRight) || 0);
      };
      const caps = rootEl.querySelectorAll('figcaption, [data-jread-cap-div]');
      for (const cap of caps) {
        for (const el of cap.querySelectorAll('*')) {
          if (el.closest(SKIP)) continue;
          const own = el.textContent || '';
          if (!own.trim() || /^\s/.test(own)) continue;
          const prev = el.previousSibling;
          if (!prev) continue;
          const prevTxt = prev.textContent || '';
          if (!prevTxt.trim() || /\s$/.test(prevTxt)) continue;
          if (prev.nodeType === 1 && prev.closest && prev.matches(SKIP)) continue;
          const lg = leadGap(el);
          if (lg == null) continue;
          const tg = prev.nodeType === 1 ? (trailGap(prev) || 0) : 0;
          if (lg + tg < 4) continue;
          el.setAttribute('data-jread-gap-before', '1');
          marked.push(el);
        }
      }
      return marked;
    },

    // v3.8.8：div 圖說匯出成 <figure> + <figcaption>。在**傳入的 clone** 上就地操作
    //（buildCleanHtml，要在剝 data-jread-* 之前跑）。
    // 根因（Jimmy 2026-11-30 回報 Wired〈repair café〉網頁版圖說正確、送 JReader 後圖說
    // 跟內文一樣大）：styler findDivCaption 認 div 圖說要量「字級比容器小」，那是站方
    // CSS 給的；匯出後收件端沒有站方樣式（JReader 讀取端剝 style、也沒站方樣式表），
    // 圖說字級＝內文字級 → JReader 文章頁重跑 styler 時不再認得、照內文排。Readwise /
    // Instapaper 同樣只看得到一段普通文字。
    // 通則：閱讀模式已認定的圖說（CAP_DIV 標記）改寫成語意標籤，收件端不必再猜：
    //   - 圖說已在含該圖的 <figure> 裡、figure 還沒有 figcaption → 圖說元素改名 figcaption
    //   - 否則新建 <figure>：放在「圖那一支」的位置（沿 CAP_MEDIA 標記往下走到不含字的
    //     那層，避免把同格的作者列、標題一起包進去），把那一支與圖說搬進去。圖說原本的
    //     殼變空，由後面的空殼 prune 收掉
    // 這條驗 X、不驗 Y：只處理 styler 標過 CAP_DIV 的圖說；收件端怎麼排 figcaption 由
    // 收件端決定（JReader 走 styler 的 figcaption 規則）
    semanticizeDivCaptionsForExport(clone) {
      if (!clone || !clone.querySelectorAll) return 0;
      const doc = clone.ownerDocument;
      const MEDIA = '[data-jread-cap-media="1"]';
      let n = 0;
      for (const cap of Array.from(clone.querySelectorAll('[data-jread-cap-div]'))) {
        if (!clone.contains(cap) || cap.querySelector('figcaption, [data-jread-cap-div]')) continue;
        // 找圖那一支：往上找第一個「有不含圖說的子元素帶 CAP_MEDIA 標記」的祖先
        let branch = null;
        for (let a = cap.parentElement; a && !branch; a = a === clone ? null : a.parentElement) {
          for (const c of a.children) {
            if (c.contains(cap)) continue;
            if (c.matches(MEDIA)) { branch = c; break; }
          }
        }
        if (!branch) continue;
        // 往下走到不含字的那層（圖片格本身），途中只沿 CAP_MEDIA 鏈
        while (branch && (branch.textContent || '').trim()) {
          branch = Array.from(branch.children).find((c) => c.matches(MEDIA)) || null;
        }
        if (!branch) continue;
        const fc = doc.createElement('figcaption');
        for (const attr of Array.from(cap.attributes)) fc.setAttribute(attr.name, attr.value);
        while (cap.firstChild) fc.appendChild(cap.firstChild);
        const fig = cap.closest('figure');
        if (fig && fig.contains(branch) && !fig.querySelector('figcaption')) {
          cap.replaceWith(fc);
        } else {
          const nf = doc.createElement('figure');
          branch.before(nf);
          nf.appendChild(branch);
          nf.appendChild(fc);
          cap.remove();
        }
        n++;
      }
      return n;
    },

    // v3.26.11：包著圖的 <button> 拆殼。在**傳入的 clone** 上就地操作（buildCleanHtml）。
    // 根因（Jimmy 2026-12-14 回報 Bloomberg 文章閱讀模式主圖正常、存進 JReader 後只剩圖說）：
    // 站方把圖包在「點開看大圖」的 <button aria-label="Open image in viewer"> 裡。閱讀模式
    // 照常顯示；但收件端的安全過濾把 <button> 連同內容整個刪掉——JReader 伺服器 sanitizeHtml
    // 的 DROP_TAGS、JReader 文章頁 sanitizeDom 的 SANITIZE_EXCISE_TAGS 都有 button——圖跟著消失。
    // 通則：含 img / picture / video 的 button 換成它的子節點；不含媒體的子元素只在「扣掉 svg
    // 之後還有字」時保留（放大鏡圖示的字只在 svg <title> 裡，例如「Expand」，丟掉）。
    // 這條驗 X、不驗 Y：只處理真的 <button> 元素；<a role="button"> 收件端不刪、不在範圍內。
    // 不含媒體的 button 不動（互動按鈕早由 cleaner 標隱藏、在步驟 1 刪掉）
    unwrapMediaButtonsForExport(clone) {
      if (!clone || !clone.querySelectorAll) return 0;
      const MEDIA = 'img, picture, video';
      let n = 0;
      for (const btn of Array.from(clone.querySelectorAll('button'))) {
        if (!clone.contains(btn) || !btn.querySelector(MEDIA)) continue;
        for (const c of Array.from(btn.childNodes)) {
          if (c.nodeType !== 1) continue;
          if (c.matches(MEDIA) || c.querySelector(MEDIA)) continue;
          const probe = c.cloneNode(true);
          if (probe.matches('svg')) { c.remove(); continue; }
          probe.querySelectorAll('svg').forEach((s) => s.remove());
          if (!(probe.textContent || '').trim()) c.remove();
        }
        while (btn.firstChild) btn.parentNode.insertBefore(btn.firstChild, btn);
        btn.remove();
        n++;
      }
      return n;
    },

    // v0.8.138：偵測當前頁是否已被翻譯擴充（Shinkansen 等）翻譯。單一資料源——
    // cleaner.js 的 translationGuardActive（標題 promote 位置決策）與 main.js 的
    // extractReaderPayload（Readwise gate 決策）共用。訊號：Shinkansen 翻譯後在
    // 被翻譯節點留下 data-shinkansen-translated（就地譯文）或 data-shinkansen-dual-
    // source（雙語原文）。任一存在即視為翻譯頁。
    isTranslatedPage() {
      return !!document.querySelector('[data-shinkansen-translated], [data-shinkansen-dual-source]');
    },

    // v0.8.126：Shinkansen 雙語（dual）模式送 Readwise 時只留中文譯文、移除原文。
    // 在**傳入的 clone** 上就地操作（呼叫端 buildCleanHtml 的 clone，不動 live reader
    // ——閱讀模式仍維持雙語顯示）。動機：Shinkansen dual 模式對每段保留原文
    // element（標 data-shinkansen-dual-source）+ 注入 <shinkansen-translation> wrapper
    // （內含 inner = 真實 block tag 的譯文）。JRead 送 Readwise 的 outerHTML 把兩份
    // 都帶上 → 同段原文 + 譯文重複（Jimmy 2026-06-19 theverge.com PopSockets 翻譯後
    // 回報）。Jimmy 選「只留中文譯文」。
    // Shinkansen 注入結構（content-inject.js injectDual，已對源碼核實）：
    //   - block（P/BLOCKQUOTE 等）：wrapper 為 original 的 afterend sibling
    //   - LI/TD/TH：wrapper 為 original 的 appendChild（在 original 內）
    //   - inline（被當段落的 SPAN/A 等）：wrapper 插在 block 祖先 afterend
    // 演算法（結構通則，非站點 / class 特判）：
    //   1. 每個 [data-shinkansen-dual-source] 原文 O——若 O **內含** wrapper（LI/TD/TH
    //      append 模式），把 O 自身內容換成 wrapper 的 inner（只留譯文、保留 O 的 tag）；
    //      否則（sibling 模式）整個移除 O（其 wrapper 為獨立 sibling、下一步 unwrap）。
    //   2. 剩餘所有 <shinkansen-translation> wrapper → unwrap（用其子節點 inner 取代
    //      wrapper 本身，inner 已是 p/div 等 block tag、Readwise 直接 render）。
    // 未翻譯段落（無 dual-source / 無 wrapper）與 nodevalue-mutated 就地譯文（標題等，
    // 原文已不在 DOM）不受影響。未翻譯頁面（無相關節點）為 no-op。data-shinkansen* /
    // data-sk* 殘留 attribute 由 buildCleanHtml 的 stripDataAttrs 一併清除。
    collapseShinkansenDual(root) {
      if (!root || !root.querySelectorAll) return;
      const WRAP = 'shinkansen-translation';
      const doc = root.ownerDocument;
      // 1. 處理 dual-source 原文
      for (const orig of Array.from(root.querySelectorAll('[data-shinkansen-dual-source]'))) {
        const innerWrap = orig.querySelector ? orig.querySelector(WRAP) : null;
        if (innerWrap) {
          // LI/TD/TH append 模式：wrapper 在 original 內——把 original 內容換成譯文
          const frag = doc.createDocumentFragment();
          while (innerWrap.firstChild) frag.appendChild(innerWrap.firstChild);
          while (orig.firstChild) orig.removeChild(orig.firstChild);
          orig.appendChild(frag);
        } else {
          // sibling 模式：整個移除原文（wrapper 為獨立 sibling、下一步 unwrap）
          if (orig.remove) orig.remove();
          else if (orig.parentNode) orig.parentNode.removeChild(orig);
        }
      }
      // 2. unwrap 剩餘 wrapper（sibling 模式留下的）
      for (const w of Array.from(root.querySelectorAll(WRAP))) {
        const parent = w.parentNode;
        if (!parent) continue;
        while (w.firstChild) parent.insertBefore(w.firstChild, w);
        parent.removeChild(w);
      }
    },

    // v0.8.96：srcset candidate 解析（單一資料源，namespace.js absSrcset /
    // main.js extractHeroImage / cleaner.js lazy-hydrate 共用）。
    // 動機：原本三處都用 naive `val.split(',')` 拆 candidate——但 srcset 的 URL
    // 本身可以含字面逗號（Condé Nast / Cloudinary 變形參數 `w_2240,c_limit`），
    // 逗號切會把一個 URL 從中剖成兩段，後半 `c_limit/x.jpg` 再被當相對路徑以
    // 頁面 base 解析成破 URL（GQ Taiwan hero 圖送 Readwise 全破，Jimmy 2026-06-17）。
    // 改用 WHATWG srcset parsing algorithm 的精神：URL 是「一段非空白字元」、
    // candidate 分隔逗號只認「URL 尾端逗號」或「descriptor 之後的逗號」，URL 內
    // 部逗號一律保留。回傳 [{ url, desc }] 依原順序。
    parseSrcset(val) {
      if (!val || typeof val !== 'string') return [];
      const out = [];
      const len = val.length;
      const isWS = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';
      let pos = 0;
      while (pos < len) {
        // 跳過前導空白與分隔逗號
        while (pos < len && (isWS(val[pos]) || val[pos] === ',')) pos++;
        if (pos >= len) break;
        // URL：一段非空白字元（含內部逗號）
        const urlStart = pos;
        while (pos < len && !isWS(val[pos])) pos++;
        let url = val.slice(urlStart, pos);
        let desc = '';
        if (url.endsWith(',')) {
          // URL 以逗號結尾 → 該逗號是 candidate 分隔、此 candidate 無 descriptor
          url = url.replace(/,+$/, '');
        } else {
          // URL 後接 descriptor（1x / 2x / 640w），收到下一個 top-level 逗號為止
          while (pos < len && isWS(val[pos])) pos++;
          const descStart = pos;
          while (pos < len && val[pos] !== ',') pos++;
          desc = val.slice(descStart, pos).trim();
        }
        if (url) out.push({ url, desc });
      }
      return out;
    },

    // v1.7.3：把 embed-proxy iframe（embedly 代理殼）解包成殼內真正的 embed URL。
    // 動機：Medium 等站的 YouTube / Vimeo embed 實際 iframe src 是
    // `cdn.embedly.com/widgets/media.html?src=<URL-encoded 直連 embed URL>&...`
    // 代理頁。本地閱讀模式 embedly 照常 render；但送 Readwise Reader 後對方前端
    // 只 render 直連 embed host（youtube.com/embed 等）、代理殼 iframe 整顆不顯示
    // （Jimmy 2026-07-10 medium.com Bonnie Tyler 悼文實證：Readwise html_content
    // 內 5 個 embedly iframe 全在、Reader 端播放器全消失）。
    // 通則層級：embedly 是跨站 embed proxy「服務」（Medium 只是其中一個用戶），
    // 與 cleaner 的 KNOWN_MEDIA_EMBED_URL_PARTS 白名單同級的服務規則、非站點特判。
    // 解包目標取 proxy 自己宣告的 `src` query param——embedly 契約它就是「可直接
    // iframe 嵌入」的 URL，非我們自行拼裝；缺 src param 或非 http(s) 時保守不動。
    // 只在匯出 clone 上呼叫（buildCleanHtml），不動 live reader 的 embedly 顯示。
    unwrapEmbedProxyIframes(rootEl, baseUrl) {
      if (!rootEl || !rootEl.querySelectorAll) return;
      const base = window.__JRead.exportBaseUrl(rootEl, baseUrl);
      for (const f of rootEl.querySelectorAll('iframe[src]')) {
        let u;
        try { u = new URL(f.getAttribute('src'), base); } catch (_) { continue; }
        const host = u.hostname.toLowerCase();
        if (host !== 'embedly.com' && !host.endsWith('.embedly.com')) continue;
        if (!/\/widgets\/media\.html$/.test(u.pathname)) continue;
        const inner = u.searchParams.get('src');
        if (!inner) continue;
        let innerUrl;
        try { innerUrl = new URL(inner); } catch (_) { continue; }
        if (innerUrl.protocol !== 'https:' && innerUrl.protocol !== 'http:') continue;
        f.setAttribute('src', innerUrl.href);
      }
    },

    // v3.26.7：還原「還沒掛上去的嵌入 iframe」（Jimmy 2026-12-08 回報 medium found-worlds
    // 那篇存進 JReader 後兩支 YouTube 影片都不見）。
    // 根因：Medium 的嵌入影片要捲到附近才由站方 JS 掛上 iframe，在那之前 <figure> 裡只有
    // 一個撐高度的空 div（沒有 src、沒有 data-*、沒有縮圖）。沒捲到那裡就存文章時，匯出
    // clone 裡找不到任何可轉換的東西，空殼被 2.6 prune 掉，只剩圖說。
    // 資料來源：頁面自己內嵌的狀態 `window.__APOLLO_STATE__ = {…}`（inline script 文字，
    // content script 讀得到）。裡面每個段落是 `Paragraph:<文章 id>_<序號>`，嵌入段落
    // type 為 IFRAME、`iframe.mediaResource.__ref` 指到 `MediaResource:<id>`，後者有
    // iframeSrc（embedly 代理殼網址）與 title。
    // 通則層級：辨識依據是這份狀態的資料形狀（Medium 平台的頁面契約，自訂網域的 Medium
    // 刊物也一樣），不看 hostname；與上面 embedly 代理殼同級的平台規則。
    // 對位：嵌入段落在 DOM 沒有 id，改用「前一個有 id 的段落」當錨——從錨往後、到下一個
    // 有 id 的段落之前，第一個沒有媒體的 <figure> 就是它的位置。找不到錨、對不到 figure、
    // 該 figure 已有媒體（站方已掛上 iframe）都不動。
    // 只在匯出 clone 上呼叫；還原出來的 iframe 交給後面的 unwrapEmbedProxyIframes 與
    // replaceVideoEmbedsForRawHtml 照原本的流程處理。回傳還原了幾個（測試用）。
    restoreUnmountedEmbedsFromPageState(rootEl, stateText) {
      if (!rootEl || !rootEl.querySelectorAll || !stateText) return 0;
      const start = stateText.indexOf('{');
      if (start < 0) return 0;
      let state;
      try { state = JSON.parse(stateText.slice(start).trim().replace(/;\s*$/, '')); } catch (_) { return 0; }
      if (!state || typeof state !== 'object') return 0;
      const paras = [];
      for (const key of Object.keys(state)) {
        const m = /^Paragraph:(.+)_(\d+)$/.exec(key);
        const p = state[key];
        if (!m || !p || typeof p !== 'object') continue;
        paras.push({ group: m[1], idx: Number(m[2]), p });
      }
      if (!paras.length) return 0;
      paras.sort((a, b) => (a.group === b.group ? a.idx - b.idx : (a.group < b.group ? -1 : 1)));
      const MEDIA_SEL = 'img, picture, video, audio, iframe, svg, canvas, object, embed';
      const byId = (name) => {
        if (!name || typeof name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(name)) return null;
        return rootEl.querySelector('[id="' + name + '"]');
      };
      const doc = rootEl.ownerDocument;
      const FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
      let restored = 0;
      for (let i = 0; i < paras.length; i++) {
        const { group, p } = paras[i];
        const ref = p.iframe && p.iframe.mediaResource && p.iframe.mediaResource.__ref;
        const res = ref && state[ref];
        if (!res || typeof res.iframeSrc !== 'string') continue;
        let src;
        try { src = new URL(res.iframeSrc); } catch (_) { continue; }
        if (src.protocol !== 'https:' && src.protocol !== 'http:') continue;
        // 錨：同一篇裡往前找第一個在 clone 內有對應 id 的段落
        let anchor = null;
        for (let j = i - 1; j >= 0 && paras[j].group === group; j--) {
          anchor = byId(paras[j].p.name);
          if (anchor) break;
        }
        if (!anchor) continue;
        // 邊界：往後第一個在 clone 內有對應 id 的段落
        let bound = null;
        for (let j = i + 1; j < paras.length && paras[j].group === group; j++) {
          bound = byId(paras[j].p.name);
          if (bound) break;
        }
        let target = null;
        for (const fig of rootEl.querySelectorAll('figure')) {
          if (!(anchor.compareDocumentPosition(fig) & FOLLOWING) || anchor.contains(fig)) continue;
          if (bound && !(fig.compareDocumentPosition(bound) & FOLLOWING)) break;
          if (fig.getAttribute('id') || fig.querySelector(MEDIA_SEL)) continue;
          target = fig;
          break;
        }
        if (!target) continue;
        const f = doc.createElement('iframe');
        f.setAttribute('src', src.href);
        if (typeof res.title === 'string' && res.title.trim()) f.setAttribute('title', res.title.trim());
        target.insertBefore(f, target.firstChild);
        restored++;
      }
      return restored;
    },

    // 頁面內嵌的 Apollo 狀態文字（restoreUnmountedEmbedsFromPageState 的資料來源）。
    // 沒有就回 null——絕大多數站沒有這段 script，匯出流程不受影響
    findApolloStateText(doc) {
      if (!doc || !doc.querySelectorAll) return null;
      for (const s of doc.querySelectorAll('script:not([src])')) {
        const t = s.textContent || '';
        if (t.length < 20 || t.indexOf('__APOLLO_STATE__') === -1) continue;
        if (/^\s*window\.__APOLLO_STATE__\s*=/.test(t)) return t;
      }
      return null;
    },

    // v3.28.4（review 2026-12-26 R6b-03）：匯出 clone 上解析 iframe src 用的 base。iframe 的 src 讀屬性原值，
    // 協定相對（//www.youtube.com/embed/ID，舊版嵌入碼與不少 CMS 仍這樣輸出）沒有 base 會解析失敗——
    // 影片轉縮圖、embedly 解包都直接跳過，而這兩步排在 absolutizeResourceUrls 之前，收件端整顆影片消失
    exportBaseUrl(rootEl, given) {
      if (given) return given;
      const doc = rootEl && rootEl.ownerDocument;
      const win = doc && doc.defaultView;
      return (doc && doc.baseURI && doc.baseURI !== 'about:blank' && doc.baseURI)
        || (win && win.location && win.location.href)
        || (typeof location !== 'undefined' ? location.href : undefined)
        || undefined;
    },

    // v1.7.3：影片 embed iframe → 可點縮圖連結（翻譯頁匯出限定，呼叫端 gate）。
    // 動機：翻譯頁送 Readwise 走 should_clean_html=false（v0.8.138 gate，護譯文
    // 逐字），Readwise Reader 對「原樣 HTML」的前端 render 會剝掉**所有** iframe
    // ——連直連 youtube.com/embed 都不顯示（2026-07-10 Bonnie Tyler 悼文兩輪實測：
    // embedly 殼解包成直連後 html_content 內 iframe 完整、Reader 端仍無播放器）。
    // 非翻譯頁走 should_clean_html=true，Readwise 自家 pipeline 會把 YouTube iframe
    // 轉成內嵌播放器元件，不需也不可做本轉換（做了反而失去內嵌播放器）。
    // 結構性通則：raw-HTML 模式下 iframe 必被 sanitizer 剝除，影片 embed 的可攜
    // 形態是「縮圖 + 連結」（img / a 是 raw 模式必 render 的基本元素）。YouTube
    // 家族縮圖可由 video id 組出（i.ytimg.com 公開縮圖端點）；其他平台（vimeo 等）
    // 縮圖需打 API，保守不動、留待實案再擴充。
    replaceVideoEmbedsForRawHtml(rootEl, baseUrl) {
      if (!rootEl || !rootEl.querySelectorAll) return;
      const base = window.__JRead.exportBaseUrl(rootEl, baseUrl);
      for (const f of Array.from(rootEl.querySelectorAll('iframe[src]'))) {
        let u;
        try { u = new URL(f.getAttribute('src'), base); } catch (_) { continue; }
        const host = u.hostname.toLowerCase();
        let videoId = null;
        const isYtHost = host === 'youtube.com' || host.endsWith('.youtube.com')
          || host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com');
        if (isYtHost) {
          const m = u.pathname.match(/^\/embed\/([A-Za-z0-9_-]{6,})/);
          if (m) videoId = m[1];
        } else if (host === 'youtu.be') {
          const m = u.pathname.match(/^\/([A-Za-z0-9_-]{6,})/);
          if (m) videoId = m[1];
        }
        if (!videoId) continue;
        const title = (f.getAttribute('title') || '').trim();
        this.placeYouTubeThumb(f, videoId, title);
      }
    },

    // v3.4.2：匯出時影片 iframe 要不要原樣保留（否則轉縮圖＋圖說，見
    // replaceVideoEmbedsForRawHtml）。只有「送 Readwise 且沒翻譯」保留——Readwise 的
    // clean pipeline（should_clean_html=true）會把 YouTube iframe 轉成內嵌播放器；
    // 其他收件端（Readwise 翻譯頁原樣模式、JReader、Instapaper）都剝 iframe。
    // service 沒給（未知呼叫端）當成會剝，寧可留縮圖也不要整顆消失
    exportKeepsVideoIframes(service, isTranslated) {
      return service === 'readwise' && !isTranslated;
    },

    // v3.29.3：「要按播放的內容影片」判定（Jimmy 2026-12-30 回報 oneusefulthing.org
    // machines-i-built-in-my-sleep 六支影片全部沒收到）。
    // Substack 自家播放器的 <video> 沒有原生 controls（播放鍵是站方自己疊上去的按鈕）、
    // computed position:absolute——跟「裝飾性背景循環影片」（NYT 文首 cinemagraph、
    // wikiHow 步驟動畫）的結構訊號一模一樣，被 cleaner 的裝飾影片規則整塊藏掉。
    // 兩者的差別在影片自己宣告的播放方式（結構訊號，不看站點 / class）：
    //   - 裝飾影片會自己動：autoplay / loop / muted 至少有一個（沒有聲音、不需要人按）
    //   - 內容影片等人按：三者都沒有，而且作者給了封面（poster）
    // 屬性與 DOM property 都看——React 這類框架把 muted / loop 寫成 property、HTML 上沒有屬性。
    // 用途：cleaner 的裝飾影片規則放行、補原生控制列（giveClickToPlayVideosControls）
    isClickToPlayVideo(video) {
      if (!video || video.tagName !== 'VIDEO' || !video.getAttribute) return false;
      if (!(video.getAttribute('poster') || '').trim()) return false;
      for (const k of ['autoplay', 'loop', 'muted']) {
        if (video.hasAttribute(k) || video[k] === true) return false;
      }
      return true;
    },

    // v3.29.3：匯出時把「平台上傳影片」的來源換成收件端播得出來的網址。
    // Substack 上傳影片在頁面上是 <video src="blob:…">（HLS 經 MSE 餵進去），blob 網址
    // 只在這個分頁活著，存出去就是一個播不了的空框；JReader 閱讀頁的清理還會把 blob 來源
    // 整個拿掉。平台自己有穩定端點：`<文章所在 origin>/api/v1/video/upload/<上傳 id>/src`
    // 每次回 307 轉到當下有效的 mp4（2026-12-30 實測，自訂網域同樣可用），可以直接當
    // <video src>。
    // 通則層級：辨識依據是平台的頁面契約——外殼 `data-component-name="VideoEmbedPlayer"`
    // ＋ `data-media-upload-id`（與 Medium 的 Apollo 狀態、embedly 代理殼同級的平台規則，
    // 自訂網域的 Substack 刊物也一樣），不看 hostname。
    // 兩種狀態都處理：
    //   - 已掛上播放器（video 的 src 是 blob / 空）→ 換 src、補 controls、留封面
    //   - 還沒掛上（外殼裡只有撐高度的空 div，原始 HTML 就是這樣）→ 補一個 <video>
    // src 已經是 http(s) 的不動。只在匯出 clone 上呼叫，要排在清空殼（prune）之前——
    // 沒掛上的外殼沒有文字也沒有媒體，會先被清掉。回傳處理了幾支（測試用）
    restoreUploadedVideoSources(rootEl, baseUrl) {
      if (!rootEl || !rootEl.querySelectorAll) return 0;
      let origin;
      try { origin = new URL(window.__JRead.exportBaseUrl(rootEl, baseUrl)).origin; } catch (_) { return 0; }
      if (!/^https?:\/\//.test(origin)) return 0;
      const doc = rootEl.ownerDocument;
      let n = 0;
      for (const holder of rootEl.querySelectorAll('[data-component-name="VideoEmbedPlayer"][data-media-upload-id]')) {
        const id = (holder.getAttribute('data-media-upload-id') || '').trim();
        if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) continue;
        let video = holder.querySelector('video');
        if (video && /^https?:/i.test((video.getAttribute('src') || '').trim())) continue;
        if (video && video.querySelector('source[src^="http"]')) continue;
        if (!video) {
          video = doc.createElement('video');
          video.setAttribute('preload', 'metadata');
          holder.textContent = '';
          holder.appendChild(video);
        }
        video.setAttribute('src', origin + '/api/v1/video/upload/' + id + '/src');
        video.setAttribute('controls', '');
        // 站方為了自己的 MSE 播放設的屬性：crossorigin 會讓轉址後的 mp4 多一道 CORS 檢查
        video.removeAttribute('crossorigin');
        n++;
      }
      return n;
    },

    // v1.7.75：影片「縮圖 + 標題連結」——iframe 軌（上方）與 facade 軌（下方
    // linkifyVideoFacadeThumbs）共用的單一資料源。
    // v3.4.2（Jimmy 2026-11-25「比照圖說的方式」）：標題連結改放 <figcaption>，讓閱讀
    // 模式 / JReader 的圖說規則（貼著圖、置中、縮小字級，styler v2.5.23–24）接手。
    // 原本是 <a><img><br>▶ 標題</a>：標題離圖很遠、靠左。
    // 放法（target＝要被換掉的 iframe / facade 縮圖）：
    //   - 沒標題 → 只換成縮圖連結，不加圖說
    //   - target 在 <figure> 裡、該 figure 沒有別的媒體也沒有 figcaption（Medium 的
    //     figure > div > div > iframe）→ 縮圖換進原位、圖說接在該 figure 最後
    //   - 該 figure 已有 figcaption（站方自己的影片說明）→ 標題連結放進既有圖說開頭、換行
    //   - 其他（沒有 figure、或 figure 裡還有別的圖）→ 新包一個 <figure>
    placeYouTubeThumb(target, videoId, title) {
      const doc = target.ownerDocument;
      const href = 'https://www.youtube.com/watch?v=' + videoId;
      // v3.4.3（Jimmy 2026-11-25）：影片連結開新分頁——在 JReader 網頁版點下去原本會把
      // 閱讀頁換掉。iOS App 的 WKWebView 對 target=_blank 走 createWebViewWith、與一般
      // 連結同一份白名單交給系統開（ViewController.swift），App 內行為不變
      const newTab = (a) => { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); };
      const link = doc.createElement('a');
      link.setAttribute('href', href);
      newTab(link);
      const img = doc.createElement('img');
      img.setAttribute('src', 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg');
      img.setAttribute('alt', title || 'YouTube 影片'); // i18n-ignore：文章內容（會隨主文匯出），不是介面
      link.appendChild(img);
      if (!title) { target.replaceWith(link); return; }
      const capLink = doc.createElement('a');
      capLink.setAttribute('href', href);
      newTab(capLink);
      capLink.textContent = '▶ ' + title;
      const fig = target.parentElement && target.parentElement.closest('figure');
      let soleMedia = false;
      if (fig) {
        soleMedia = true;
        for (const m of fig.querySelectorAll('img, picture, video, iframe, svg, canvas, object, embed')) {
          if (m !== target && !target.contains(m) && !m.contains(target)) { soleMedia = false; break; }
        }
      }
      if (soleMedia) {
        const existingCap = fig.querySelector('figcaption');
        target.replaceWith(link);
        if (existingCap) {
          existingCap.insertBefore(doc.createElement('br'), existingCap.firstChild);
          existingCap.insertBefore(capLink, existingCap.firstChild);
        } else {
          const cap = doc.createElement('figcaption');
          cap.appendChild(capLink);
          fig.appendChild(cap);
        }
        return;
      }
      const newFig = doc.createElement('figure');
      const cap = doc.createElement('figcaption');
      cap.appendChild(capLink);
      newFig.appendChild(link);
      newFig.appendChild(cap);
      target.replaceWith(newFig);
    },

    // v1.7.75：影片 facade（縮圖佔位、點了才由站方 JS 掛 iframe）→ 可點縮圖連結。
    // 動機（latimes.com talking-heads 實證，Jimmy 2026-08-18 回報「文章中嵌入的
    // youtube 也變一張圖打不開了」）：越來越多站為了效能不直接放 iframe，而是放
    // 一張 YouTube 縮圖 + click handler（`div.youtube-video-player-facade`
    // data-video-id / data-video-title）。使用者沒點過就沒有 iframe，上面那條
    // iframe 軌完全沒有著力點，匯出後 Readwise 端就是「一張點不開的圖」。
    // 結構訊號（不綁站點 / class）：**縮圖 URL 本身**——`i.ytimg.com` /
    // `img.youtube.com` 的 `/vi/<id>/…` 或 `/vi_webp/<id>/…` 是 YouTube 公開縮圖
    // 端點，路徑第二段就是 video id，任何站的 facade 都長這樣。由它組回 watch URL
    // 就能還原「可點」這件事。
    // 收斂：已經在 `<a href>` 內的縮圖不動（站方自己有連結，或是上面 iframe 軌
    // 剛產出的節點——避免雙重包裝）。標題取站方 facade 宣告的 data-video-title
    // （跨站 facade 慣例屬性，與 Substack data-testid 同級的平台訊號），沒有就退
    // 回 img alt，都沒有就只留縮圖連結。
    // 替換目標取 `<picture>`（縮圖常包在 picture 裡，`<a>` 不能當 picture 的子層）
    // 或 img 自己。翻譯與否都做——facade 不是 iframe，Readwise 的 clean pipeline
    // 也生不出播放器，兩種模式下都只會是一張點不開的圖。
    linkifyVideoFacadeThumbs(rootEl) {
      if (!rootEl || !rootEl.querySelectorAll) return;
      const THUMB_RE = /^https?:\/\/(?:i\d*\.ytimg\.com|img\.youtube\.com)\/vi(?:_webp)?\/([A-Za-z0-9_-]{6,})\//i;
      for (const img of Array.from(rootEl.querySelectorAll('img[src]'))) {
        const m = THUMB_RE.exec((img.getAttribute('src') || '').trim());
        if (!m) continue;
        if (img.closest && img.closest('a[href]')) continue;
        const videoId = m[1];
        const holder = img.closest && img.closest('[data-video-title]');
        const title = ((holder && holder.getAttribute('data-video-title'))
          || img.getAttribute('alt') || '').trim();
        const target = (img.closest && img.closest('picture')) || img;
        if (!target.parentNode) continue;
        this.placeYouTubeThumb(target, videoId, title);
      }
    },

    // v0.8.76：把 rootEl 子樹內媒體載體（img/source/video/audio/iframe）的
    // src / poster / srcset 以 base 為基準轉成絕對 URL（就地改 attribute）；v3.15.1 起連結的 href 也轉（見下方）。
    // 動機：buildCleanHtml 送 Readwise 的是 `outerHTML`——序列化的是 src 的
    // 「屬性原值」、非瀏覽器解析後的絕對 URL。原站用根相對（`/assets/x.png`）
    // 或文件相對路徑寫圖時，Readwise 伺服器端收到相對 URL 無原站 base 可解析 →
    // 全部破圖（0xkato.xyz Ghost 站實證，Jimmy 2026-06-15）。抽成 NS 純函式
    // （單一資料源 + jsdom 可測，比對 main.js source-string forcing function
    // 強）。已是絕對 URL（含 data:/blob:/http(s)）的 new URL(s, base) 回原值不變。
    absolutizeResourceUrls(rootEl, base) {
      if (!rootEl || !rootEl.querySelectorAll || !base) return;
      const toAbs = (raw) => {
        if (!raw || typeof raw !== 'string') return null;
        const s = raw.trim();
        if (!s) return null;
        try { return new URL(s, base).href; } catch (_) { return null; }
      };
      // srcset：用共用 parseSrcset 拆 candidate（URL 可含字面逗號，見上），
      // 只轉 URL 段、保留 descriptor。
      const absSrcset = (val) => this.parseSrcset(val).map(({ url, desc }) => {
        const abs = toAbs(url);
        if (!abs) return null;
        return desc ? `${abs} ${desc}` : abs;
      }).filter(Boolean).join(', ');
      // v3.15.1：連結（<a> / <area> 的 href）一起轉（Jimmy 2026-12-02 回報 autocar.co.uk 那篇存進 JReader 後
      // 內文連結全指到 read.jread.app——根相對 `/car-review/…` 原樣送出，收件端沒有原站 base）。`#錨點` 是文內跳轉、不動
      rootEl.querySelectorAll('a[href], area[href]').forEach((el) => {
        const raw = (el.getAttribute('href') || '').trim();
        if (!raw || raw.charAt(0) === '#') return;
        const abs = toAbs(raw);
        if (abs && abs !== raw) el.setAttribute('href', abs);
      });
      rootEl.querySelectorAll('img, source, video, audio, iframe').forEach((el) => {
        for (const attr of ['src', 'poster']) {
          if (el.hasAttribute(attr)) {
            const abs = toAbs(el.getAttribute(attr));
            if (abs) el.setAttribute(attr, abs);
          }
        }
        if (el.hasAttribute('srcset')) {
          const abs = absSrcset(el.getAttribute('srcset'));
          if (abs) el.setAttribute('srcset', abs);
        }
      });
    },

    // 2026-10-07 review D-3 / D-5：「這個事件 / 目標落在 JRead 注入的 UI 上」的單一
    // 資料源。所有注入 UI 宿主（懸浮按鈕 host、toast host、編輯工具列 host、頁碼
    // 指示器、scrub 進度條、焦點條、功能浮層 host）id 一律以 `__jread-` 開頭，
    // 這是結構訊號、不綁個別模組；shadow host 在 composedPath / retarget 後的
    // target 都還是帶 id 的宿主本身，所以兩種判定都看得到。
    //   - isInjectedUiPath(e)：給 document / window 層 capture listener 用
    //     （edit-mode 的 click / mousedown 攔截）——path 內任一節點是注入 UI 即放行
    //   - isInjectedUiTarget(el)：只有 target 可看時用（paged-mode touchstart）
    // 注入進 articleEl 的標題節點（title-clone / injected-title）沒有 id、不在範圍。
    isInjectedUiPath(e) {
      const path = (e && typeof e.composedPath === 'function') ? e.composedPath() : [];
      for (const n of path) {
        if (n && n.nodeType === 1 && typeof n.id === 'string' && n.id.indexOf('__jread-') === 0) return true;
      }
      return (e && e.target) ? this.isInjectedUiTarget(e.target) : false;
    },
    isInjectedUiTarget(el) {
      if (!el || el.nodeType !== 1) return false;
      try {
        return !!(el.closest && el.closest('[id^="__jread-"]'));
      } catch (_) { return false; }
    },

    // 2026-10-07 review B-07 / A-30：inline style 的「分層擁有者」登記簿——同一個
    // 元素同一個屬性被多個模組（cleaner hide / 編輯模式 hide / styler 各 pass）各自
    // 「快照 → 寫 → 還原」時，正確性原本全靠「寫入順序與還原順序互為鏡像」。靜態
    // 進場成立，但動態 hide（observer / 編輯模式點掉 styler 已改寫 display 的
    // byline、表格）與 reapply 都會打破鏡像：styler 先還成站方值、cleaner 再把
    // styler 寫的 `block !important` 當「站方原值」寫回，退出後永久殘留（probe
    // 2026-10-07 實證：編輯模式點掉 byline → 退出後 `display:flex !important`）。
    //
    // 模型：每個 (el, prop) 一個 layer stack，每個 owner 一層、記「它蓋掉之前的
    // 值」。release(owner)：是最上層 → 把它記的 prev 寫回並彈出；不是最上層 →
    // 把自己的 prev 轉交給上一層、自己抽掉（上層最後還原時就會回到更底的值）。
    // 任意還原順序結果都是原站值；中途（reapply）抽掉底層不會動到目前可見狀態。
    // 同一 owner 重複寫同一屬性只更新值、不疊層（restyle 補寫 / 重切）。
    // 兩個 API 的 owner 字串由呼叫端自訂（'cleaner-hide' / 'styler:byline' …）。
    _inlineLayers: (typeof WeakMap !== 'undefined') ? new WeakMap() : null,
    inlineSet(el, prop, value, priority, owner) {
      if (!el || !el.style || typeof el.style.setProperty !== 'function') return;
      const layers = this._inlineLayers;
      if (layers) {
        let byProp = layers.get(el);
        if (!byProp) { byProp = new Map(); layers.set(el, byProp); }
        let stack = byProp.get(prop);
        if (!stack) { stack = []; byProp.set(prop, stack); }
        if (!stack.some((l) => l.owner === owner)) {
          stack.push({
            owner,
            prev: el.style.getPropertyValue(prop),
            prevP: (el.style.getPropertyPriority && el.style.getPropertyPriority(prop)) || ''
          });
        }
      }
      el.style.setProperty(prop, value, priority || '');
    },
    // 回傳 true = 有該 owner 的層並已處理；false = 沒登記（呼叫端可走舊的快照路徑）
    inlineRelease(el, prop, owner) {
      const layers = this._inlineLayers;
      if (!layers || !el) return false;
      const byProp = layers.get(el);
      const stack = byProp && byProp.get(prop);
      if (!stack) return false;
      const i = stack.findIndex((l) => l.owner === owner);
      if (i < 0) return false;
      const layer = stack[i];
      if (i === stack.length - 1) {
        if (el.style) {
          if (layer.prev) el.style.setProperty(prop, layer.prev, layer.prevP || '');
          else el.style.removeProperty(prop);
        }
        stack.pop();
      } else {
        stack[i + 1].prev = layer.prev;
        stack[i + 1].prevP = layer.prevP;
        stack.splice(i, 1);
      }
      if (!stack.length) {
        byProp.delete(prop);
        if (!byProp.size) layers.delete(el);
      }
      return true;
    },

    // 2026-11-15 review B-03：「主文內的 flex / grid 殼要不要塌成 block」純決策函式。
    // 同一份事實原本三處各寫各的條件：
    //   styler passGalleryFlex（v0.7.93 / v2.2.9）  直接子是媒體，或 a / span 只包一張圖
    //   cleaner collapseInnerFlexWrap（v0.7.107 / v0.8.48）  橫向 flex 子項已換行，或
    //                                               「媒體欄＋文字欄」對半 lede
    //   paged-mode singleMediaFlexShell（v2.4.5）   子樹內恰一張要貼合的大圖（翻頁才塌）
    // v2.2.9（grubstreet flex > a > img）與 v2.4.5（foreignaffairs section.topper）是同一
    // 缺口的兩次回報，一次補在 styler、一次補在 paged-mode。判定收在這裡：三處各自蒐集
    // 手上量得到的事實來問，下一個結構只要在這張表加一列，不必先猜該補哪個檔。
    //
    // facts（沒量的欄位留 undefined＝當作不成立）：
    //   display               computed display
    //   flexDirection         computed flex-direction（wrapped / twoColLede 兩列才需要）
    //   directMedia           直接子是 picture / img / figure，或 a / span 只包一張內容圖
    //   wrapped               in-flow 可見子項不在同一列（flex-wrap 已發生）
    //   twoColLede            恰兩欄、各佔 30–70%、一欄有 ≥ 150px 寬的圖、另一欄有 ≥ 80 字
    //   subtreeFitMediaCount  子樹內「要貼合的大圖」張數（翻頁模式才量）
    //   paged                 翻頁模式——政策參數
    // 回傳 { collapse, reason }。表序＝判定優先序，reason 給 log / spec 用。
    // 捲動與翻頁唯一的政策差異在最後一列：單圖殼只有翻頁要塌（WebKit 對 flex / grid
    // item 內部無視 break-*，圖會跨頁硬切）；捲動模式沒有分頁、並排版面照留。子樹內
    // 兩張以上大圖（並排 gallery）兩種模式都不因這一列而塌，避免把刻意並排的圖拆成直排。
    // 不在這張表的：cleaner collapseInnerGridFlex（寫死 px 欄寬的 grid）與
    // collapseGridWithHiddenCell（兄弟欄被藏掉）——那兩條的事實是「欄寬配置已失效」，
    // 與殼裡有沒有媒體無關，而且明文跳過媒體容器。
    FLEX_SHELL_DISPLAYS: new Set(['flex', 'inline-flex', 'grid', 'inline-grid']),
    FLEX_SHELL_RULES: [
      { reason: 'direct-media', test: (f) => f.directMedia === true },
      { reason: 'wrapped-row', test: (f) => f.isFlexRow && f.wrapped === true },
      { reason: 'two-col-lede', test: (f) => f.isFlexRow && f.twoColLede === true },
      { reason: 'paged-single-media', test: (f) => f.paged === true && f.subtreeFitMediaCount === 1 },
    ],
    flexShellVerdict(facts) {
      const f = facts || {};
      const display = String(f.display || '');
      if (!this.FLEX_SHELL_DISPLAYS.has(display)) return { collapse: false, reason: 'not-flex-grid' };
      const isFlex = display === 'flex' || display === 'inline-flex';
      const dir = String(f.flexDirection || '');
      const ctx = Object.assign({}, f, { isFlexRow: isFlex && (dir === 'row' || dir === 'row-reverse') });
      for (const rule of this.FLEX_SHELL_RULES) {
        if (rule.test(ctx)) return { collapse: true, reason: rule.reason };
      }
      return { collapse: false, reason: 'keep' };
    },

    // 2026-11-15 review B-02 / P-4：「頁面樣式表有沒有提到某個 pseudo」——站方有沒有
    // drop cap（::first-letter）、有沒有自訂選取色（::selection）的前置 gate。原本住
    // styler、每次呼叫都重走整份 CSSOM，而且掛在動態補標路徑上（cleaner observer 對每個
    // 新增節點轉呼一次）：CDP 實測新增 87 個節點時這支函式合計 18–37ms（wiki Glass
    // 1.5K 條規則 37ms、wired 4.7K 條 32ms、foreignaffairs 18ms）。翻頁模式的
    // padInitialLetterBlocks 問的是同一份事實（這頁有沒有站方 first-letter 規則）卻沒有
    // 這道 gate，每輪 relayout 對主文每個區塊元素各讀一次 pseudo computed style。
    // 搬來這裡兩邊共用，結果快取：
    //   - 快取 key＝樣式表簽名（張數＋每張的頂層規則數）。站方晚載入樣式表、CSS-in-JS
    //     insertRule 都會改變簽名 → 自動失效重走；簽名本身只讀每張表的 cssRules.length
    //   - styler.apply 開頭與 restore 各清一次（resetPseudoMemo），以 apply 為單位
    // 語意與原版一致：selectorText 含 token 且不含 excludeToken（JRead 自己的規則不算
    // 站方有寫）→ true；讀不到 cssRules 的跨網域表＝不知道，保守回 true（不快取也無妨，
    // 這條路徑不走訪規則）。先判 selectorText 再遞迴 cssRules（巢狀 CSS 的 style rule
    // 也有 cssRules）。
    _pseudoMemo: null, // { doc, sig, answers: Map<token\0exclude, boolean> }
    resetPseudoMemo() { this._pseudoMemo = null; },
    pageMayStylePseudo(doc, token, excludeToken) {
      const sheets = [];
      let sig = '';
      try {
        for (const sh of doc.styleSheets || []) sheets.push(sh);
        for (const sh of doc.adoptedStyleSheets || []) sheets.push(sh);
        sig = String(sheets.length);
        for (const sh of sheets) {
          const rules = sh.cssRules;
          if (!rules) return true;
          sig += ',' + rules.length;
        }
      } catch (_) { return true; }
      let memo = this._pseudoMemo;
      if (!memo || memo.doc !== doc || memo.sig !== sig) {
        memo = this._pseudoMemo = { doc, sig, answers: new Map() };
      }
      const key = token + '\u0000' + (excludeToken || '');
      if (memo.answers.has(key)) return memo.answers.get(key);
      const walk = (rules) => {
        for (const r of rules) {
          const sel = r.selectorText || '';
          if (sel.indexOf(token) >= 0 && (!excludeToken || sel.indexOf(excludeToken) < 0)) return true;
          if (r.cssRules && r.cssRules.length && walk(r.cssRules)) return true;
        }
        return false;
      };
      let found = false;
      try {
        for (const sh of sheets) {
          if (walk(sh.cssRules)) { found = true; break; }
        }
      } catch (_) { return true; }
      memo.answers.set(key, found);
      return found;
    },
    // 站方有沒有 ::first-letter 規則（JRead 自己那條 [data-jread-first-letter]::first-letter
    // 不算）。styler markFirstLetterColorBlocks（v2.4.9 首字色）與 paged-mode
    // padInitialLetterBlocks（v2.4.8 首字墨跡）共用——兩邊各自處理站方 drop cap 的一半，
    // 「這頁有沒有 drop cap」只問這一處。
    FIRST_LETTER_ATTR: 'data-jread-first-letter',
    pageHasSiteFirstLetterRule(doc) {
      return this.pageMayStylePseudo(doc, 'first-letter', this.FIRST_LETTER_ATTR);
    },

    // v0.8.17：編輯/互動類 element focus 判定（paged-mode 翻頁鍵 + space-scroll
    // 共用，單一資料源）。原本兩處各寫一份且 paged 版漏了 BUTTON——按鈕 focus 時
    // 方向鍵 / Space 被翻頁攔截、吃掉按鈕的鍵盤啟用（同一份事實雙實作的 drift，
    // CLAUDE.md 工作流原則 5）。傳入要判定的 element：keydown 時 paged 用
    // document.activeElement、space 用 e.target，兩者對 keydown 等價。
    //
    // 2026-10-07 review C-14 / B-13：拆成兩層。isTextInputTarget 是「真正能打字
    // 的元素」底層判定（INPUT / TEXTAREA / SELECT / contenteditable，**不含**
    // BUTTON）——main.js onEscKey / keyguardHandler 用它：button focus 時 ESC 仍應
    // 退出閱讀模式、原站快速鍵仍應攔（button 沒有「取消輸入」語意）。
    // isEditableTarget ＝ isTextInputTarget ＋ BUTTON，給 paged-mode 翻頁鍵 /
    // space-scroll / styler onSpaceScroll 用（Space 觸發 button click 的原生行為
    // 要保留）。原本 main.js 兩處各自逐字抄一份 INPUT/TEXTAREA/SELECT/contenteditable
    // ——下次補 role="textbox" / 自訂編輯器訊號時會漏一份（C7 v0.8.17 就是這樣
    // 漏 BUTTON 的）。改訊號只動 isTextInputTarget 一處。
    //
    // 2026-11-24 jreader-ui 審核（交接單問題 1）：看穿開放式 shadow root。keydown 從 shadow DOM 裡的
    // 輸入框冒出來時 e.target 被重定向成 shadow host（一個普通 div / 自訂元素），原本判成「不在輸入」：
    // 網站用開放 shadow DOM 做的輸入框在閱讀模式下按鍵被 keyguard 吞、翻頁模式空白鍵打不出、Esc 直接
    // 退出閱讀模式。現在順 el.shadowRoot.activeElement 往下找（巢狀的一層層找，最多 SHADOW_DEPTH 層）。
    // 封閉式 shadow root 拿不到 shadowRoot，行為不變。**只有這支往下看**：isEditableTarget 的 BUTTON
    // 判定只看 el 本身——焦點在 JRead 自己 shadow DOM 裡的懸浮按鈕時，翻頁鍵照常
    isTextInputTarget(el) {
      for (let depth = 0; el && depth <= 8; depth++) {
        const tag = el.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
        // contenteditable 在實機 Chrome 走 isContentEditable getter；jsdom 沒
        // 實作 getter，attribute fallback 兜底（真值為 "true" 或空字串）。
        if (el.isContentEditable) return true;
        const ce = el.getAttribute && el.getAttribute('contenteditable');
        if (ce === 'true' || ce === '' || ce === 'plaintext-only') return true;
        const root = el.shadowRoot; // 開放式才拿得到；封閉式是 null
        el = root ? root.activeElement : null;
      }
      return false;
    },
    isEditableTarget(el) {
      if (!el) return false;
      if (el.tagName === 'BUTTON') return true;
      // v3.28.6（review 2026-12-26 R4-05）：空白鍵、方向鍵在這些元素上有自己的原生行為，一樣讓出去——
      // 有控制列的 <video>／<audio>（空白鍵播放／暫停、左右鍵快轉）、<summary>（空白鍵展開／收合）、
      // role="button"（空白鍵觸發）。原本焦點在播放中的影片上按空白鍵想暫停，結果頁面往下捲、影片繼續播
      const tag = el.tagName;
      if ((tag === 'VIDEO' || tag === 'AUDIO') && el.hasAttribute && el.hasAttribute('controls')) return true;
      if (tag === 'SUMMARY') return true;
      if (el.getAttribute && el.getAttribute('role') === 'button') return true;
      return window.__JRead.isTextInputTarget(el);
    },

    // 2026-10-07 review C-18(b)：「現在跑在 Safari 擴充 runtime 嗎」的單一資料源。
    // 訊號是擴充自身的 URL scheme（safari-web-extension:// 涵蓋 macOS / iPadOS /
    // iOS Safari），結構性平台訊號、非 UA 嗅探。原本 keepalive.js 與 floating-icon.js
    // 各寫一份，main.js sendCurrentPageToService 則完全沒 gate（讀憑證的直送軌靠
    // 呼叫端分流）——三處同一份事實收斂到這裡。context 失效（reload 中）回 false。
    // 2026-11-15 review C-01 / E-08：scheme 字面值與比對改讀 settings-defaults.js 的
    // __JReadPlatform.runtimeKindOf（SW / popup / options 也讀同一份）。manifest 把
    // settings-defaults.js 排在 keepalive.js 之前（keepalive 在載入當下就呼叫本函式；
    // home-launcher 必須緊跟本檔所以不能再往前），reader 兩頁則緊接本檔（forcing：review-1115-b5-plat.spec）。
    isSafariRuntime() {
      return window.__JRead.runtimeKind() === 'safari';
    },
    // 擴充自身 URL 的 runtime 種類（'safari' | 'app' | 'chrome' | 'firefox' | 'web' |
    // 'other'）。context 失效（reload 中）或 settings-defaults 尚未載入回 'other'。
    // v2.6.0：'web' 由 web shim 宣告（globalThis.__jreadHost，見 runtimeKindOf 註解）
    runtimeKind() {
      try {
        const P = (typeof globalThis !== 'undefined' && globalThis.__JReadPlatform) || null;
        return P ? P.runtimeKindOf(browser.runtime.getURL(''), globalThis.__jreadHost) : 'other';
      } catch (_) {
        return 'other';
      }
    },
    // v2.6.0：「現在跑在一般 https 網頁當 host（JReader 網頁版）嗎」的單一資料源
    isWebRuntime() {
      return window.__JRead.runtimeKind() === 'web';
    },
    // v2.6.0：沒有 background 的 host（iOS App 內建 JReader 與網頁版）。靠 SW 的動作
    //（送出、開 Reader 分頁、popup 浮層握手）在這兩種 host 都不成立
    isHostedRuntime() {
      const k = window.__JRead.runtimeKind();
      return k === 'app' || k === 'web';
    },

    // v2.2.0：「現在跑在 iOS 宿主 App 內建的 JReader 嗎」的單一資料源。App 以 jread-app://
    // 載入擴充同一份 reader 頁，擴充 API 由 safari-app/JRead-iOS/JRead/Resources/
    // jreader-app-shim.js 替身——沒有 background，靠 SW 的動作（送出、開 Reader 分頁、
    // popup 浮層握手）在這裡都不成立。訊號同樣是 getURL 的 scheme（結構性平台訊號）。
    isAppRuntime() {
      return window.__JRead.runtimeKind() === 'app';
    },

    // 2026-10-07 review C-10：root + 全部符合 sel 的後代，回陣列、**不用 spread**。
    // `[root, ...root.querySelectorAll('*')]` / `push(...nodeList)` 把整個 NodeList 當
    // 引數展開，V8 在約 12 萬個引數就丟 RangeError（Maximum call stack size
    // exceeded）——巨頁（超長留言串 / 單頁文件站）主文子樹超過這個數，detect /
    // apply 整支炸掉。全 content script 的「self + 子孫」陣列一律走這裡
    // （forcing：review-1007-b5-perf.spec.js）。root 一律含在最前（不看是否 match sel）。
    selfAndDescendants(root, sel) {
      const out = [root];
      if (root && root.querySelectorAll) {
        for (const el of root.querySelectorAll(sel || '*')) out.push(el);
      }
      return out;
    },

    // v0.8.130：CSP-safe 樣式注入（單一資料源，CLAUDE.md 硬規則 5）。styler /
    // edit-mode / cinema / youtube-borderless 原本各自 `document.createElement('style')`
    // → 4 份相同實作、同一個潛在 bug 各踩各的。
    //
    // 根因：頁面若下嚴格 `style-src 'nonce-...'`（無 unsafe-inline，例如 Miniflux
    // 自架閱讀頁）會擋掉「沒帶 nonce 的注入 <style>」。Chrome 對 content-script 注入
    // 的 <style> 有豁免（照樣生效），**WebKit / Safari 不豁免**——套頁面 CSP 把它擋掉，
    // 所以同一頁在 iPhone 沒版型、在 Chrome 正常（Jimmy 2026-06-19 Miniflux 回報）。
    // cleaner 用 el.style.setProperty（CSSOM 賦值不受 style-src 管轄）故雜訊照清，
    // 只有 styler 的版型 CSS 被擋。
    //
    // 結構性通則（非站點特判）：注入 <style> 後若 `styleEl.sheet === null`（非空 CSS
    // 卻沒產生 CSSOM sheet＝被 CSP 擋的訊號），退回 constructable stylesheet 經
    // `document.adoptedStyleSheets` 套用——adoptedStyleSheets 不受 style-src 管轄、
    // cascade 排在作者樣式之後（與晚注入 <style> 同序，配合既有 !important 不影響勝負）。
    // 一般站 sheet 非 null → 完全不走 fallback、行為與舊版一致（零回歸風險）。
    // <style id> element 全程保留當 marker，既有 `getElementById(id)` 的「已注入?」
    // guard 與還原 remove 不變。WebKit 16.4+ 支援 adoptedStyleSheets + replaceSync。
    _adoptedStyles: (typeof Map !== 'undefined') ? new Map() : null,

    _canAdoptStyles() {
      return typeof CSSStyleSheet === 'function'
        && typeof Document !== 'undefined'
        && Document.prototype
        && 'adoptedStyleSheets' in Document.prototype
        && typeof (new CSSStyleSheet()).replaceSync === 'function';
    },

    // injectCssText 注入過的 id 登記簿——withInjectedCssDisabled 用它找出所有
    // JRead 注入的 stylesheet（v1.6.25）
    _injectedCssIds: (typeof Set !== 'undefined') ? new Set() : null,

    // 注入 / 更新 id 的樣式（css 為完整 CSS 字串）。回傳 marker <style> 元素。
    injectCssText(id, css) {
      if (this._injectedCssIds) this._injectedCssIds.add(id);
      let styleEl = document.getElementById(id);
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = id;
        (document.head || document.documentElement).appendChild(styleEl);
      }
      styleEl.textContent = css;

      const map = this._adoptedStyles;
      if (!map) return styleEl;
      let sheet = map.get(id);

      // 已在 fallback 模式 → 直接更新 adopted sheet（styleEl 仍被擋、無作用）
      if (sheet) {
        try { sheet.replaceSync(css); } catch (_) {}
        return styleEl;
      }

      // 偵測本次注入是否被 CSP 擋（非空 CSS 卻無 sheet）
      if (css && !styleEl.sheet) {
        let canAdopt = false;
        try { canAdopt = this._canAdoptStyles(); } catch (_) { canAdopt = false; }
        if (canAdopt) {
          try {
            sheet = new CSSStyleSheet();
            sheet.replaceSync(css);
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
            map.set(id, sheet);
          } catch (_) { /* fallback 失敗就維持原 <style>（最壞回到 bug 前狀態） */ }
        }
      }
      return styleEl;
    },

    // 移除 id 的樣式（marker <style> + 可能的 adopted sheet 一起清）。
    removeCssText(id) {
      if (this._injectedCssIds) this._injectedCssIds.delete(id);
      const styleEl = document.getElementById(id);
      if (styleEl) styleEl.remove();
      const map = this._adoptedStyles;
      if (map && map.has(id)) {
        const sheet = map.get(id);
        try {
          document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet);
        } catch (_) {}
        map.delete(id);
      }
    },

    // 暫時停用所有 injectCssText 注入的 stylesheet、同步執行 fn 後復原（v1.6.25）。
    // 用途：量測「原站 cascade 下」的 computed style——styler 的持久規則（例
    // article img display:block !important）注入後，直接 getComputedStyle 讀到的
    // 是 JRead 覆寫後的值，看不到站方原意（如 embed fallback img 的 stylesheet
    // display:none）。停用→量測→復原全程在同一個 JS task 內，瀏覽器不會在中間
    // paint，無閃爍；代價是每次呼叫觸發兩次 style recalc，呼叫端自行節制
    // （只在候選存在時才呼叫）。<style> 走 sheet.disabled、CSP fallback 的
    // adopted sheet 同步停用。
    withInjectedCssDisabled(fn) {
      const toggled = [];
      if (this._injectedCssIds) {
        for (const id of this._injectedCssIds) {
          const styleEl = document.getElementById(id);
          if (styleEl && styleEl.sheet && !styleEl.sheet.disabled) {
            try { styleEl.sheet.disabled = true; toggled.push(styleEl.sheet); } catch (_) {}
          }
          const adopted = this._adoptedStyles && this._adoptedStyles.get(id);
          if (adopted && !adopted.disabled) {
            try { adopted.disabled = true; toggled.push(adopted); } catch (_) {}
          }
        }
      }
      try {
        return fn();
      } finally {
        for (const s of toggled) {
          try { s.disabled = false; } catch (_) {}
        }
      }
    },

    // 2026-10-07 review A-31 / B-04：「這個 <video> 的 player root 是誰」的單一
    // 資料源——cleaner（resetMediaPlaceholderPadding 要不要拆殼）與 styler
    // （passMarkPlayers 要標到哪一層）對同一個 video 必須得到同一個答案，否則
    // 一邊把殼拆平、另一邊保留 absolute（兩模組立場相反）。
    // 結構訊號：video 往上（不含 articleEl）最近一個「position:relative +
    // overflow:hidden / clip」的自包覆容器（JW / plyr / video.js 類播放器 chrome
    // wrapper、hero 影片的固定高裁切框；clip 是 hidden 的新式寫法、語意相同）。
    // root 內含主文長段落（>= 100 字的 p / li）＝它是 layout wrapper 不是播放器
    // （v0.7.225 tymscar）→ 回 null。
    // **量的是站方原始 cascade**：reader CSS 會把含媒體的直接容器打成 static
    // （MEDIA_DIRECT_WRAP_SEL），注入後才量就永遠看不到「直接父層即 root」的結構。
    // 回傳 Map<video, root|null>；articleEl 內沒有 video 時不付 style recalc 成本。
    findVideoPlayerRoots(articleEl) {
      const roots = new Map();
      if (!articleEl || !articleEl.querySelectorAll) return roots;
      const vids = articleEl.querySelectorAll('video');
      if (!vids.length) return roots;
      const win = (articleEl.ownerDocument && articleEl.ownerDocument.defaultView) || null;
      const measure = () => {
        for (const vid of vids) {
          let root = null;
          let cur = vid.parentElement;
          while (cur && cur !== articleEl && win) {
            const cs = win.getComputedStyle(cur);
            if (cs.position === 'relative' && (cs.overflow === 'hidden' || cs.overflow === 'clip')) {
              root = cur;
              break;
            }
            cur = cur.parentElement;
          }
          if (root) {
            for (const p of root.querySelectorAll('p, li')) {
              if (window.__JRead.cjkWeightedLen((p.textContent || '').trim()) >= 100) { root = null; break; } // v3.28.7（R6b-08）：中文 50 字就是一段內文
            }
          }
          roots.set(vid, root);
        }
      };
      this.withInjectedCssDisabled(measure);
      return roots;
    },

    // CSP-safe：把 css 注入指定 ShadowRoot（floating-icon / toast 這類獨立 Shadow
    // DOM host）。與 injectCssText 同根因：嚴格 `style-src 'nonce-...'`（自架 Miniflux
    // 閱讀頁）在 WebKit 連 shadow 內的 <style> 都擋掉 → styleEl.sheet === null → 同一
    // shadow 在 iPhone 套不到內部 CSS（懸浮按鈕 .fab 拿不到 var(--fab-hit) 寬高、退回
    // <img> 原生 32px，使用者設定的尺寸被無視；Jimmy 2026-06-22 Miniflux 回報），在
    // Chrome 正常（Chrome 對注入 <style> 有豁免）。被擋時退回 shadow.adoptedStyleSheets
    // （constructable stylesheet，不受 style-src 管轄）。一般站 sheet 非 null → 不走
    // fallback、行為與舊版一致（零回歸）。
    //
    // 注意：<style> 被擋時 CSS 內的 `:host { --var: ... }` 預設值也一起失效，故呼叫端
    // 的動態值（尺寸 / 顏色 / 位置）務必另走 host 元素的 inline style——custom property
    // 會繼承進 shadow tree——不可只仰賴 CSS 裡的 :host 預設。
    injectShadowCss(shadow, css) {
      let styleEl;
      try {
        styleEl = document.createElement('style');
        styleEl.textContent = css;
        shadow.prepend(styleEl);
      } catch (_) { return null; }

      if (css && !styleEl.sheet) {
        let canAdopt = false;
        try {
          canAdopt = this._canAdoptStyles()
            && typeof ShadowRoot !== 'undefined'
            && ShadowRoot.prototype
            && 'adoptedStyleSheets' in ShadowRoot.prototype;
        } catch (_) { canAdopt = false; }
        if (canAdopt) {
          try {
            const sheet = new CSSStyleSheet();
            sheet.replaceSync(css);
            shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet];
          } catch (_) { /* fallback 失敗就維持原 <style>（最壞回到 bug 前狀態） */ }
        }
      }
      return styleEl;
    },

    // 訊息常數（與 popup / background 對齊）。
    // v0.8.37：REPORT_DETECTION_RESULT（7 處發送、全 repo 零接收、每次偵測
    // 白喚醒 SW 一次）與 UPDATE_SETTINGS（SW 有 case、零發送端——popup /
    // options 都直寫 storage.sync）兩個死協定移除；BG_WAKE_PING / JREAD_RELOAD
    // / JREAD_DEBUG_SET_THEME 原本是 inline 字面值、收進本表（單一詞彙源）。
    // message-protocol-consistency.spec 是三方一致（MSG ↔ content 發送 ↔ SW
    // case）的 forcing function。
    MSG: {
      TOGGLE_READER_MODE: 'TOGGLE_READER_MODE',
      GET_SETTINGS: 'GET_SETTINGS',
      SET_ACTIVE_ICON: 'SET_ACTIVE_ICON',
      // Readwise integration（v0.7.33）
      GET_READER_STATE: 'GET_READER_STATE',         // popup → content：reader mode 是否啟動，決定 popup 按鈕 disable 狀態
      EXTRACT_READER_HTML: 'EXTRACT_READER_HTML',   // popup → content：抽 reader card outerHTML + url + title
      // v3.2.0：iOS 分享面板——content → background：分享用 payload（{ id, result: JSON 字串 }），
      // background 經 sendNativeMessage 寫進 App Group 收件匣給分享擴充取件（lib/app-sync.js sendShare）
      SHARE_PAYLOAD: 'SHARE_PAYLOAD',
      // v0.8.148：popup → content「設定已改、請即時重套」。為什麼需要：iOS Safari
      // popup 開啟時底層頁面被掛起，storage.onChanged 廣播被丟掉（桌機 Chrome 頁面
      // 在 popup 後仍存活故照收）→ 改設定閱讀模式不即時生效、要重整。popup 每次
      // commitSave 後額外送本訊息主動觸發重套（runtime 訊息在 iOS 仍會送達——toggle
      // 走同路徑可用為證）。桌機與 onChanged 經 scheduleReapply 200ms debounce 合併。
      REAPPLY_SETTINGS: 'REAPPLY_SETTINGS',          // popup → content：設定已改、即時重套（iOS onChanged 丟事件的兜底）
      // v0.8.108：編輯模式（手動移除雜訊段落）
      EDIT_MODE_TOGGLE: 'EDIT_MODE_TOGGLE',         // popup → content：切換編輯模式（僅閱讀模式啟動時可用）
      // v0.8.65：SAVE_TO_READWISE 訊息已移除——popup 改在 extension 頁直接 fetch
      // （popup-core.sendDocument dispatcher），不再 popup → SW（iOS 背景頁掛起會 silently
      // 失敗）。快速鍵送出走 SW sendToReadwiseFromCommand，不經訊息。
      // v0.7.89：SW 透過快速鍵觸發送 Readwise 後，需要在頁面顯示結果 toast
      SHOW_TOAST: 'SHOW_TOAST',                     // SW → content：顯示 toast（payload: { message, kind }）
      // v0.7.134：YouTube borderless mode
      TOGGLE_YT_BORDERLESS: 'TOGGLE_YT_BORDERLESS', // SW / popup → content：toggle 無邊模式
      RESIZE_OWN_WINDOW: 'RESIZE_OWN_WINDOW',       // content → SW：把瀏覽器視窗高度 resize 成匹配影片比例
      // v0.7.218：自訂快速鍵——custom-shortcuts.js 命中後請 SW 走 manifest
      // commands 同一條 dispatch（payload: { command }，與 commands key 同字彙）
      CUSTOM_COMMAND: 'CUSTOM_COMMAND',             // content → SW：自訂快速鍵觸發指令
      // v0.8.162：懸浮按鈕長按選單「功能選單」（Safari path）——content 不能在 https
      // 頁 iframe 載擴充頁（Safari 限制），交 SW 開原生 popup（openPopup）/ 退新分頁
      OPEN_FEATURE_MENU: 'OPEN_FEATURE_MENU',       // content → SW：開工具列圖示選單 popup（Safari）
      // v1.0.23：懸浮按鈕長按選單「進入 Reader」——content 無 tabs 權限，交 SW 開
      OPEN_READER: 'OPEN_READER',                   // content → SW：開 reader/reader.html（Readwise feed）新分頁
      // v3.1.0：JRead 網頁版設定浮層的「進階設定」——content/host-bridge.js 轉給 SW 開進階設定頁。
      // host-bridge 跑在擴充讓位的頁面（沒有 NS），以同值常數送出；web-host-settings-bridge.spec 綁兩邊同值
      OPEN_OPTIONS: 'OPEN_OPTIONS',                 // content → SW：開擴充的進階設定頁
      // v1.7.44（X2）：panel 防 clickjacking——floating-icon 開頁內浮層前向 SW
      // 登記（sender.tab 為證、頁面 JS 無法偽造），popup(?panel=1) 載入時以
      // PANEL_HANDSHAKE（popup → SW，不在 content 詞彙）驗證後才接受互動
      PANEL_OPENED: 'PANEL_OPENED',                 // content → SW：登記本 tab 剛合法開啟功能浮層
      // v0.7.228：統一指令 dispatch 落地 content 端（iOS SW 終止後手勢/自訂鍵
      // 仍可本地觸發）；SW 只在 manifest 預設鍵（browser 層事件）時委派此訊息
      DISPATCH_COMMAND: 'DISPATCH_COMMAND',         // SW → content：dispatchLocalCommand(payload.command)
      // v3.11.4：manifest 快速鍵挑目標分頁（popup-core pickCommandTab）——多視窗時問誰有鍵盤焦點
      QUERY_FOCUS: 'QUERY_FOCUS',                   // SW → content：回 { focused: document.hasFocus() }
      // v0.8.33：Safari 限定 content 載入喚醒 ping（keepalive.js 發送）
      BG_WAKE_PING: 'BG_WAKE_PING',                 // content → SW：喚醒 background（Safari）
      // debug bridge（development install 限定，SW 端 runIfDevelopmentInstall gate）
      JREAD_RELOAD: 'JREAD_RELOAD',                 // content → SW：reload extension
      JREAD_DEBUG_SET_THEME: 'JREAD_DEBUG_SET_THEME', // content → SW：代寫 theme（cage Page Rounds 用）
      JREAD_DEBUG_SET_PAGED: 'JREAD_DEBUG_SET_PAGED', // content → SW：代寫 pagedMode（cage 驗翻頁模式切換用，v1.9.10）
      JREAD_DEBUG_SEND_READWISE: 'JREAD_DEBUG_SEND_READWISE', // content → SW：debug bridge 觸發送儲存服務（Claude 自主驗匯出用）
      // 2026-10-07 review C-18(a)：bridge 的 toggle / enter / exit / translate 也經 SW gate
      JREAD_DEBUG_ACTION: 'JREAD_DEBUG_ACTION',           // content → SW：debug bridge 動作請求（payload: { action, engine? }）
      JREAD_DEBUG_ACTION_RELAY: 'JREAD_DEBUG_ACTION_RELAY' // SW → content：development install gate 通過、執行該動作
    }
  };
})();
