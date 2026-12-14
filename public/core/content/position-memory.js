// JRead — 閱讀位置記憶（v0.8.40）
//
// 文章看到一半離開（關分頁、退出閱讀模式、SPA 換頁）時記住閱讀位置，
// 在效期內（settings.positionMemoryDays，預設 3 天、上限 7、0 = 停用）
// 重新進入閱讀模式自動回到上次位置：
//
//   - 捲動模式：記「目前閱讀段落」的文字簽名 + 段落 index + 整篇進度比例。
//     回復時先用文字簽名在 space-scroll 的段落清單（NS.spaceScroll.getBlocks，
//     單一資料源——li / 圖庫拆圖等收集規則自動一致）找回同一段、捲到
//     REST_FRACTION 落點並把指示條錨上去；簽名找不到（內容改版）退 index、
//     再退進度比例。
//   - 翻頁模式：記頁碼 + 總頁數。回復時總頁數沒變直接跳同一頁；變了（字級 /
//     版心 / 視窗改變導致重新分頁）按進度比例換算。
//   - 跨模式（存的時候是捲動、回來開了翻頁，或反之）：用進度比例近似換算。
//
// 儲存：chrome.storage.local（快取類資料，依 CLAUDE.md 不放 sync——entry 含
// 段落文字、量大且無跨裝置意義）。單一 key `readingPositions` 存 { urlKey:
// entry } map；每次寫入順手淘汰過期 entry + 超量 entry（舊的先丟，上限
// MAX_ENTRIES）。urlKey 由 main.js 的 spaRouteKey 提供（呼叫端傳入——錨點
// hash 不分流、hash-router 分流，與 SPA 導航偵測同一份 key 語意）。
//
// 追蹤：reader mode 啟動期間 scroll / wheel / touch / keydown / click 觸發
// debounce 寫入；pagehide / 分頁切到背景立即 flush；退出閱讀模式時 main.js
// 在 pagedMode.uninstall **之前**呼叫 endSession()（uninstall 會把頁碼歸零、
// styler.restore 會還原排版——必須趁位置還有效時 flush）。
//
// 位置還在開頭（翻頁第 1 頁 / 捲動進度 < MIN_RATIO 且段落 index 0）時不記、
// 並刪掉舊 entry——「從頭開始」不需要回復，留著反而讓使用者重開時跳到開頭
// 以外的殘留位置。
//
// 跨環境匯出：content script 走 NS.positionMemory；純邏輯（效期 / 淘汰 /
// 段落比對 / 頁碼換算）走 module.exports 給 jsdom regression spec。
(function (global) {
  'use strict';

  const STORAGE_KEY = 'readingPositions';
  const DIAG_KEY = 'readingPositionsDiag';  // 寫入失敗診斷（獨立 key，options 除錯區塊讀取顯示）
  // v1.7.42：v1.5.10 的 restore 診斷儀器（RESTORE_DIAG_KEY / recordRestoreDiag /
  // _restoreBase）觀察期結束移除（Jimmy 2026-08-05 裁定）——每次 restore 多
  // 2-3 次 storage 寫入，iOS storage 寫入是本模組痛點。舊 key
  // 'readingPositionsRestoreDiag' 殘值由 options「清除快取」（storage.local.clear）
  // 一併帶走，不另寫遷移碼。
  const DEFAULT_DAYS = 3;     // 預設效期（settings-defaults.js positionMemoryDays 的鏡像，spec 校對）
  const MAX_DAYS = 7;         // 效期上限（Jimmy 2026-06-11 指定）
  const MAX_ENTRIES = 100;    // map 超量淘汰上限（舊的先丟）
  const SAVE_DEBOUNCE_MS = 1000;
  const MIN_WRITE_INTERVAL_MS = 5000; // v1.7.44 E3：可見路徑整包寫入節流窗口（見 writeThrottleDelay）
  const REASSERT_MS = 1200;   // lazy-load 內容推移版面後的二次對位延遲
  const MIN_RATIO = 0.02;     // 捲動進度低於此視為「還在開頭」→ 不記
  const SIG_LEN = 120;        // 段落文字簽名長度
  const REST_FRACTION = 0.1;  // 回復落點（space-scroll REST_FRACTION 的鏡像字面值，spec 校對）
  const DAY_MS = 86400000;

  // ---- 純邏輯（jsdom spec 直接測）----

  // 效期天數消毒：缺值 / 非數字回預設、超界 clamp 到 [0, MAX_DAYS]。
  // null / '' 必須先擋——Number(null) === 0 會把「缺值」誤判成「停用」
  //（升版舊 storage 沒這欄時整個功能靜默關閉）。
  function clampDays(v) {
    if (v === null || v === undefined || v === '') return DEFAULT_DAYS;
    const n = Number(v);
    if (!Number.isFinite(n)) return DEFAULT_DAYS;
    return Math.max(0, Math.min(MAX_DAYS, Math.round(n)));
  }

  function isFresh(entry, now, days) {
    if (!entry || typeof entry.ts !== 'number') return false;
    if (!(days > 0)) return false;
    return now - entry.ts < days * DAY_MS;
  }

  // 淘汰：過期（依 days）+ 超量（新的留、舊的丟）。回傳新 map、不動原物件。
  function pruneMap(map, now, days, cap) {
    const keep = [];
    for (const k of Object.keys(map || {})) {
      if (isFresh(map[k], now, days)) keep.push([k, map[k]]);
    }
    keep.sort((a, b) => b[1].ts - a[1].ts);
    const out = {};
    for (const [k, e] of keep.slice(0, cap || MAX_ENTRIES)) out[k] = e;
    return out;
  }

  // 移除孤兒 surrogate（合法代理對保留、單獨的高位或低位移除）。
  // 兩個來源：① slice(0, SIG_LEN) 可能從中切斷一個代理對、留下孤兒高位；
  // ② 少數頁面文字本身就含非法 UTF-16。孤兒 surrogate 進到 storage 值裡，
  // iOS Safari 的 storage.local.set 可能整包寫入失敗（Chrome 容忍）——一筆壞
  // 簽名就能讓「讀回整包 → 改一筆 → 整包寫回」的後續存檔全部卡死（即使總量
  // 只有幾 KB，與容量無關）。簽名只用於段落比對、丟掉個別字元無損功能。
  function stripLoneSurrogates(s) {
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF) {
        const n = s.charCodeAt(i + 1);
        if (n >= 0xDC00 && n <= 0xDFFF) { out += s[i] + s[i + 1]; i++; } // 合法代理對
        // else：孤兒高位 → 略過
      } else if (c >= 0xDC00 && c <= 0xDFFF) {
        // 孤兒低位 → 略過
      } else {
        out += s[i];
      }
    }
    return out;
  }

  // 段落文字簽名：collapse 空白後取前 SIG_LEN 字、再消毒孤兒 surrogate。
  // 圖片等無文字單位簽名為空字串。
  function blockSignature(text) {
    return stripLoneSurrogates((text || '').replace(/\s+/g, ' ').trim().slice(0, SIG_LEN));
  }

  // 在段落簽名清單內找回儲存的段落：
  //   1. 簽名完全相符（同文重複時取離儲存 index 最近者——保護重複句式）
  //   2. fallback：儲存 index 仍在範圍內（內容微改、簽名變了但結構沒大動）
  //   3. 都不行回 -1（caller 退進度比例）
  function findBlockIndex(signatures, savedIndex, savedText) {
    const sig = blockSignature(savedText);
    if (sig) {
      let best = -1;
      for (let i = 0; i < signatures.length; i++) {
        if (signatures[i] !== sig) continue;
        if (best === -1 || Math.abs(i - savedIndex) < Math.abs(best - savedIndex)) best = i;
      }
      if (best !== -1) return best;
    }
    if (Number.isInteger(savedIndex) && savedIndex >= 0 && savedIndex < signatures.length) {
      return savedIndex;
    }
    return -1;
  }

  // 翻頁模式回復頁碼：總頁數沒變直接用儲存頁碼；變了（重新分頁）/ 跨模式
  // （捲動 entry 回到翻頁模式）按進度比例換算。回 0-based 頁碼。
  // v2.4.11（2026-11-15 review D-02）：JReader Article View 的 key 由「path + 整段
  // search」收斂成「path + ?id=」（main.js stripVolatileExtensionOrigin）。升級前存下
  // 的記錄 key 是 `<新 key>&meta=…` / `<新 key>&tab=…`（feed 連結 id 一律排第一個
  // 參數）——新 key 查不到時取這些舊 key 裡最新的一筆有效記錄，升級當下不會全部
  // 歸零。只認「新 key + '&'」前綴：一般網頁的 key 不會以另一把 key 加 & 開頭，
  // 限定 reader 文章頁再保險一層。舊記錄不搬不刪，照既有效期 / 上限自然淘汰。
  // 純函式（jsdom spec 直接測）
  function legacyKeyMatch(map, key, now, days) {
    if (!map || typeof key !== 'string' || key.indexOf('/reader/article.html?id=') === -1) return null;
    const prefix = key + '&';
    let best = null;
    for (const k of Object.keys(map)) {
      // 擴充頁舊 key 以 prefix 開頭；App（jread-app://app/…）舊 key 前面多一段 origin、
      // 且沒帶 meta / tab 時整把以新 key 結尾
      if (k === key || !(k.indexOf(prefix) !== -1 || k.endsWith(key))) continue;
      const e = map[k];
      if (!isFresh(e, now, days)) continue;
      if (!best || (e.ts || 0) > (best.ts || 0)) best = e;
    }
    return best;
  }

  // v2.4.14（2026-11-15 review C-03，Jimmy 裁定）：本機記錄 vs 外部進度（Readwise
  // reading_progress）挑哪一個當還原位置。原本「本機有效就一律本機」，結果外部進度
  // 每台裝置每篇只會用到一次——開過就有本機記錄，之後手機 Readwise App 讀到 80%，
  // 回這台重開仍落在本機的 20%。
  //   - 兩邊都有：外部比本機遠超過 FALLBACK_LEAD_MIN 才用外部（reading_progress 是
  //     「讀過最遠處」只增不減，比本機遠＝在別處往後讀了）；否則本機——同一台裝置的
  //     段落錨點 / 頁碼比比例準（兩邊排版不同，比例只是近似），差距小不值得換
  //   - 外部比本機近：本機（在這台往後讀了；JRead 不能把進度寫回 Readwise）
  //   - 任一邊的 ratio 不是有效數字：無從比較，本機優先
  // local 由呼叫端先過 isFresh（過期 / 無記錄傳 null）。採用外部位置後，捲動與退出
  // flush 會把本機記錄寫到同一位置，下次差距 ≈ 0 走本機，不會來回跳。
  // 兩種 entry 都帶 ratio（capture 的翻頁分支 idx / (total − 1)、捲動分支
  // scrollTop / maxTop），與 reading_progress 同為 0–1。
  const FALLBACK_LEAD_MIN = 0.05;
  // v2.5.0（Jimmy 2026-11-15）：JReader 把閱讀位置寫回 Readwise 之後，外部進度不再是
  // 「讀過最遠處、只增不減」，而是「最後一次閱讀的位置」（往回重讀也會寫回）。判準從
  // 「外部比較遠」改成「外部在這台上次同步之後有沒有被別處改過」：
  //   本機 entry 帶 rw（這台最後一次看到 / 寫出的外部進度）與 rwAt（那個值的時刻）：
  //     - 外部與 rw 相差不到 REMOTE_CHANGE_EPS → 沒人動過 → 本機（段落錨點比比例準）
  //     - 有差、但外部的 updatedAt 不比 rwAt 新 → 是舊快取（feed 快取還沒更新到這台
  //       自己剛寫出去的值）→ 本機。少了這條，同一台重開會被自己的舊快取拉回去
  //     - 有差且較新（或任一邊沒有時刻可比）→ 別的裝置讀過了 → 外部
  //   本機 entry 沒有 rw（v2.4.14 以前留下的記錄）：沿用 C-03 的規則（外部比本機遠
  //     超過 FALLBACK_LEAD_MIN 才用外部），還原後 restore 會補上 rw，下次起走新判準
  // rwAt 在「寫出」時是這台的時鐘、updatedAt 是 Readwise 伺服器時間：這台時鐘偏快時，
  // 寫出後那段偏差時間內別處的更新會被當成舊快取（下次別處再更新就恢復）；偏慢時
  // 自己寫出的值會被當成外部更新、以比例套回同一位置（無害）。
  // v3.17.0：外部進度在開頭（設為未讀、從沒讀過）時 reader-article 也給 ratio 0 的 fallback——有本機記錄時照上面的
  //   判準決定要不要回到開頭（設為未讀後重開不再跳回舊位置）；沒有本機記錄就不套（本來就從開頭開始，
  //   不必多一次對位）
  const REMOTE_CHANGE_EPS = 0.02;
  function pickRestoreEntry(local, fallback) {
    if (!local) return fallback && !(fallback.ratio <= 0) ? fallback : null;
    if (!fallback) return local;
    const lr = typeof local.ratio === 'number' ? local.ratio : NaN;
    const fr = typeof fallback.ratio === 'number' ? fallback.ratio : NaN;
    if (!Number.isFinite(lr) || !Number.isFinite(fr)) return local;
    const rw = typeof local.rw === 'number' ? local.rw : NaN;
    if (Number.isFinite(rw)) {
      if (Math.abs(fr - rw) <= REMOTE_CHANGE_EPS) return local;
      const fa = typeof fallback.updatedAt === 'number' ? fallback.updatedAt : NaN;
      const la = typeof local.rwAt === 'number' ? local.rwAt : NaN;
      if (Number.isFinite(fa) && Number.isFinite(la) && fa <= la) return local;
      return fallback;
    }
    return fr - lr > FALLBACK_LEAD_MIN ? fallback : local;
  }

  // 還原當下決定這個 session 的「外部進度已知值」（之後每次寫本機記錄都帶著）：
  //   採用了外部位置、或本機是沒有 rw 的舊記錄 → 以這次看到的外部值為準
  //   否則（外部沒變 / 是舊快取）→ 沿用本機記錄原有的 rw / rwAt
  // 沒有外部值、本機也沒有 → null（一般網頁的閱讀模式永遠走這條，entry 不多欄位）
  function remoteSeenAfterRestore(local, fallback, pick) {
    const fromFallback = () => {
      const r = fallback && typeof fallback.ratio === 'number' && Number.isFinite(fallback.ratio) ? fallback.ratio : NaN;
      if (!Number.isFinite(r)) return null;
      const at = typeof fallback.updatedAt === 'number' && Number.isFinite(fallback.updatedAt) ? fallback.updatedAt : undefined;
      return at === undefined ? { rw: r } : { rw: r, rwAt: at };
    };
    const fromLocal = () => {
      if (!local || typeof local.rw !== 'number' || !Number.isFinite(local.rw)) return null;
      return typeof local.rwAt === 'number' ? { rw: local.rw, rwAt: local.rwAt } : { rw: local.rw };
    };
    if (fallback && pick === fallback) return fromFallback();
    return fromLocal() || fromFallback();
  }

  function resolvePageIndex(entry, total) {
    if (!entry || !(total > 1)) return 0;
    if (entry.mode === 'paged' && entry.pages === total && Number.isInteger(entry.page)) {
      return Math.max(0, Math.min(total - 1, entry.page));
    }
    const r = Number(entry.ratio);
    if (!Number.isFinite(r) || r <= 0) return 0;
    return Math.max(0, Math.min(total - 1, Math.round(r * (total - 1))));
  }

  // v1.0.21：退出同步——把目前閱讀段落的 viewport 相對位置（rectTop）換算成
  // 還原後原網頁該捲到的絕對 scrollTop。錨點段落上方留 margin × viewport 高度
  // 的呼吸空間（不要把段落頂死在 viewport 最上緣）。負值 clamp 到 0。
  // 純函式：DOM 量測（scrollTop / rectTop / innerHeight）在呼叫端取得，這裡只算
  // 數值，jsdom spec 可直接測。
  const EXIT_SCROLL_MARGIN = 0.12;
  function computeExitScrollTop(scrollTop, rectTop, innerHeight, margin) {
    const m = Number.isFinite(margin) ? margin : EXIT_SCROLL_MARGIN;
    const top = Number(scrollTop) + Number(rectTop) - Number(innerHeight) * m;
    return Math.max(0, top);
  }

  // 位置值不值得記：開頭不記（回復無意義，殘留反而誤導）
  function shouldPersist(pos) {
    if (!pos) return false;
    if (pos.mode === 'paged') return pos.page > 0;
    return pos.ratio > MIN_RATIO || pos.blockIndex > 0;
  }

  // 從記憶體 map 算出寫入 payload：先 prune（過期 + 超量）再套用/刪除當前 entry。
  // shouldPersist 為 true → 寫入 { ts, ...pos } 並回該 entry；否則刪掉 key、回
  // null entry（回到開頭，殘留反而誤導）。回 { next, entry }。
  // 抽成純函式：persistNow 的同步寫入路徑（iOS 背景凍結防護）靠它在 handler 內
  // 同步算好 payload，不必先 async 讀回 storage。jsdom spec 直接測。
  // v2.5.0：extra＝這個 session 的外部進度已知值 { rw, rwAt }（見 pickRestoreEntry），
  // 有才併進 entry
  function computeNextMap(map, key, pos, now, days, cap, extra) {
    const next = pruneMap(map || {}, now, days, cap || MAX_ENTRIES);
    let entry = null;
    if (shouldPersist(pos)) {
      entry = Object.assign({ ts: now }, pos, extra || null);
      next[key] = entry;
    } else {
      delete next[key];
    }
    return { next: next, entry: entry };
  }

  // v1.7.41（P2）：把其他分頁寫入 storage 的 readingPositions 合併進本分頁的
  // memMap。兩分頁同時可見（並排視窗 / Split View）時 visibilitychange 不觸發、
  // v1.6.24 的可見時 re-seed 接不到——各分頁持 stale 快照整包覆蓋 readingPositions
  // 會互抹 entry（A 分頁關閉後 B 持續以缺 A entry 的快照寫回 → A 位置永久遺失）。
  // 合併策略：以 storage 的 newValue 為基底（其他分頁的 entry 全收），本分頁自己
  // 的 entry 取 ts 較新者保留（自己剛捲動、debounce 還沒 flush 時 memMap 比
  // storage 新，不能被舊值蓋回）。純函式供 jsdom spec 直測。
  function mergeExternalMap(mem, incoming, ownKey) {
    const next = Object.assign({}, incoming || {});
    if (ownKey && mem && mem[ownKey]) {
      const own = mem[ownKey];
      const inc = next[ownKey];
      if (!inc || (own.ts || 0) >= (inc.ts || 0)) next[ownKey] = own;
    }
    return next;
  }

  // v1.7.44（E3）：可見路徑寫入節流決策。捲動中每次 debounce 都整包序列化
  // readingPositions（滿載 ~100 entry 約 20-30KB）寫 storage＝每秒一次白付的
  // 序列化 + IPC。節流成窗口內至多一次；窗口內的呼叫回傳剩餘毫秒數，呼叫端排
  // trailing 寫入把停止捲動後的最後位置補上。force（flush 路徑：pagehide /
  // visibilitychange hidden / endSession）一律立即寫——iOS 背景凍結防護與退出
  // 落盤語意不變，節流只作用在「頁面可見、持續捲動」的中間態。純函式供 spec 直測。
  // 回傳 0 = 立即寫；> 0 = 應延後的毫秒數。
  function writeThrottleDelay(now, lastTs, force) {
    if (force) return 0;
    const elapsed = now - (lastTs || 0);
    return elapsed >= MIN_WRITE_INTERVAL_MS ? 0 : MIN_WRITE_INTERVAL_MS - elapsed;
  }

  // ---- DOM 模組 ----

  let syncOnly = false;    // review 2026-12-03 C-02：位置記憶停用時的進場對位 session（不追蹤、不寫入）
  const SYNC_ONLY_KEY = '__jread-sync-only__';
  let sessionKey = null;   // 進入閱讀模式時的 urlKey（SPA 換頁後 location 已變，flush 必須用進場時的 key）
  let memMap = null;       // 進場 restore 時 seed 的 readingPositions 整包記憶體副本——
                           // 讓 flush 能同步算 payload + 同步發 set（iOS 背景凍結 event
                           // loop 時，先 async 讀回再寫的舊路徑回呼永遠等不到 → set 從未
                           // 發出 → 強制關閉前位置丟失）。endSession 清回 null。
  let days = DEFAULT_DAYS;
  let articleEl = null;
  let listening = false;
  let saveTimer = null;
  let lastWriteTs = 0;     // 上次整包寫 storage 的時刻（writeThrottleDelay 節流基準）
  let reassertTimer = null;
  // v2.5.9：原本的 interacted 一個旗標身兼兩職，拆成兩個（判定見 onUserInteract /
  // noteMovement 註解）：
  let userInput = false;   // 乙：這個 session 有過使用者輸入事件 → 不再做二次對位
  let moved = false;       // 甲：使用者真的把閱讀位置移離基準 → 允許 onPosition 寫回外部進度（成立後鎖住）
  let touchDragging = false; // v2.5.10：手指已經開始拖（touchmove）→ 同樣不再做二次對位；不參與甲（見 onTouchDrag）
  let baseline = null;     // 甲的比較基準（readSpot 形狀）：進場 / 還原套用完當下的位置
  // v3.11.3：搜尋內文的跳轉不算閱讀進度（Jimmy 2026-12-01 選「跳轉不算進度」）。searchHold＝搜尋列開著；
  // parkSpot＝搜尋列關了、畫面還停在搜尋帶到的位置（readSpot 形狀）。兩者任一成立時本機記錄與外部進度
  // 都不寫——留在進搜尋前存的位置；關閉後使用者從那裡動了（翻頁 / 捲動超過容差）才解除，並算讀過（moved）
  let searchHold = false;
  let parkSpot = null;
  // v3.12.0：文章重點頁點某條重點進來（article.html?hl=）——跳到那條重點（jumpTo）。跳過之後進場還原不再套
  //（還原要等 storage 讀回來，可能比跳轉晚到，會把畫面拉回上次讀到的位置）
  let jumped = false;
  let remoteSeen = null;   // v2.5.0：這個 session 的外部進度已知值 { rw, rwAt }（restore 決定、寫出後更新）
  let onPosition = null;   // v2.5.0：beginSession 傳入的回呼——每次寫本機記錄前通知目前位置

  // keydown 涵蓋翻頁鍵（←/→/Space）；click 涵蓋 space-scroll 點段落移指示條；
  // touchcancel 涵蓋 iOS 圖片上滑動翻頁（paged-mode onTouchCancel 補判路徑）。
  // 桌面滑鼠拖頁碼 scrub（mousedown + window mousemove / mouseup）不在清單但仍算
  // 互動（2026-10-07 review D-14 probe 實證，不另加 mousedown）：(a) 每跨一頁
  // paged-mode `triggerHaptic` 的 `label.click()` 派發 click 冒泡到 window；(b) 瀏覽器
  // 對 down / up 不同 target 的滑鼠手勢在最近共同祖先派發 click（UI Events 規範，
  // Chromium / WebKit / Gecko 皆然）——合成頁 probe：進場 300ms 拖到末頁、1.2s reassert
  // 後仍在末頁、沒被拉回儲存頁。
  const INTERACT_EVENTS = ['wheel', 'touchend', 'touchcancel', 'keydown', 'click'];

  // v1.5.28：擴充 context 是否仍有效。擴充 reload / 自動更新後，已開分頁的舊
  // content script 變孤兒——`browser.storage`（Chrome 下 = chrome.storage）被
  // 剝離、`browser.runtime.id` 變 undefined（namespace.js 也用此訊號）。此時任何
  // 寫入都會丟「Cannot read properties of undefined (reading 'local')」，那是預期
  // 情況、非真正寫入失敗，應安靜略過不噴 warn 給使用者（Jimmy 2026-07-02 Instapaper
  // 舊分頁實測）。
  function contextValid() {
    try {
      return !!(typeof browser !== 'undefined' && browser &&
        browser.runtime && browser.runtime.id &&
        browser.storage && browser.storage.local);
    } catch (_) { return false; }
  }

  function localGet(cb) {
    // v0.8.164：browser.storage.local.get 原生 Promise（reject → cb(null)，與舊
    // lastError 分支同語意）。context 失效 → cb(null)（安靜略過）。
    if (!contextValid()) { cb(null); return; }
    try {
      browser.storage.local.get({ [STORAGE_KEY]: {} }).then((v) => {
        cb((v && v[STORAGE_KEY]) || {});
      }).catch(() => cb(null));
    } catch (_) { cb(null); }
  }

  // 對 storage.local.set 的單一封裝：一律回 Promise（同步 throw——context
  // invalidated——也包成 reject 統一處理）。context 失效 → resolve no-op（無有效
  // storage 可寫，安靜當成功、不觸發 self-heal / warn）。
  function rawSet(obj) {
    if (!contextValid()) return Promise.resolve();
    try { return Promise.resolve(browser.storage.local.set(obj)); }
    catch (e) { return Promise.reject(e); }
  }

  // 寫入失敗診斷：另存獨立 key 給 options 除錯區塊讀。poison 是 readingPositions
  // 值專屬時、乾淨小 key 仍寫得進；整個 store 全 wedge 時這也會失敗（best-effort、
  // 吞掉）。同步印 console 一份。
  function recordWriteError(err) {
    // context 失效（reload / 更新後舊分頁孤兒）造成的寫入失敗是預期情況，
    // 安靜略過——不寫 diag、不噴 warn（否則使用者看到誤導性錯誤通知）。
    if (!contextValid()) return;
    const msg = String((err && (err.message || err)) || 'unknown').slice(0, 200);
    try { rawSet({ [DIAG_KEY]: { ts: Date.now(), error: msg } }).catch(() => {}); } catch (_) {}
    try { if (typeof console !== 'undefined') console.warn('[JRead] 閱讀位置寫入失敗：' + msg); } catch (_) {}
  }

  // 寫入整包 map + 自癒。setter(payloadObj) 回傳 Promise。整包寫入失敗（iOS
  // Safari 偶發 set reject）→ 退回只寫當前這一筆 { key: entry }、丟掉可能毀損的
  // 歷史 map，避免一筆壞資料卡死所有後續存檔（使用者不必手動清快取也會自癒）。
  // setter 注入以利 jsdom spec 純測。回傳 Promise<'ok'|'healed'|'failed'>。
  function writeWithSelfHeal(setter, key, entry, fullMap) {
    return Promise.resolve(setter({ [STORAGE_KEY]: fullMap })).then(
      () => 'ok',
      (err) => {
        recordWriteError(err);
        if (!key || !entry) return 'failed'; // 刪除情境（回到開頭）沒有可救的當前 entry
        const minimal = {}; minimal[key] = entry;
        return Promise.resolve(setter({ [STORAGE_KEY]: minimal })).then(() => 'healed', () => 'failed');
      }
    );
  }

  // 讀目前閱讀位置。翻頁模式 → 頁碼；捲動模式 → 進度比例 + 段落錨點
  function capture() {
    const NS = global.__JRead;
    if (!NS) return null;
    if (NS.pagedMode && NS.pagedMode.isInstalled()) {
      const p = NS.pagedMode.getPosition();
      if (!p) return null;
      return {
        mode: 'paged',
        page: p.idx,
        pages: p.total,
        ratio: p.total > 1 ? p.idx / (p.total - 1) : 0
      };
    }
    const scroller = document.scrollingElement || document.documentElement;
    if (!scroller) return null;
    const maxTop = Math.max(0, scroller.scrollHeight - window.innerHeight);
    const ratio = maxTop > 0 ? scroller.scrollTop / maxTop : 0;
    let blockIndex = -1;
    let blockText = '';
    if (NS.spaceScroll && typeof NS.spaceScroll.currentAnchor === 'function') {
      const a = NS.spaceScroll.currentAnchor(articleEl);
      if (a) {
        blockIndex = a.index;
        blockText = blockSignature(a.el.textContent);
      }
    }
    return { mode: 'scroll', ratio, blockIndex, blockText };
  }

  function persistNow(force) {
    if (!sessionKey || syncOnly || !(days > 0)) return;
    noteMovement();                     // 停放中先看使用者是不是已經從那裡動了
    if (searchHold || parkSpot) return; // v3.11.3：搜尋帶到的位置不寫（見 searchHold 註解）
    if (!contextValid()) return;  // 擴充 context 失效（reload / 更新後舊分頁孤兒）→ 安靜略過
    const now = Date.now();
    // v1.7.44 E3：可見路徑節流（見 writeThrottleDelay 註解）。窗口內不寫盤、
    // 排 trailing 寫入補最後位置；flush 路徑 force=true 一律立即寫
    const delay = writeThrottleDelay(now, lastWriteTs, !!force);
    if (delay > 0) {
      if (!saveTimer) {
        saveTimer = setTimeout(() => { saveTimer = null; persistNow(); }, delay);
      }
      return;
    }
    lastWriteTs = now;
    const key = sessionKey;
    const pos = capture();
    // v2.5.0：通知外部同步（JReader 文章頁把位置寫回 Readwise）。只在使用者真的移動過
    // 閱讀位置之後（v2.5.9：moved，見 noteMovement）——剛進場還沒動就退出時，畫面位置
    // 可能是舊快取套出來的，寫回去會把別處較新的進度蓋掉。回呼回 true＝這個位置已
    // 送出：先樂觀記成外部已知值，跟著下面這次本機寫入一起落盤（退出 / 背景化時頁面
    // 隨時會被凍結，等不到回應再記）。送出失敗的後果見 pickRestoreEntry 註解（外部
    // 沒變且較舊 → 本機優先，不會跳）。本機記錄不看 moved，下面照寫
    noteMovement();
    if (moved && onPosition && pos && Number.isFinite(pos.ratio)) {
      let sent = false;
      try { sent = onPosition({ ratio: pos.ratio, final: !!force }) === true; } catch (_) { /* 外部同步失敗不影響本機記錄 */ }
      if (sent) remoteSeen = { rw: pos.ratio, rwAt: now };
    }
    if (memMap) {
      // 同步寫入路徑（iOS 背景凍結防護）：用進場 seed 的記憶體 map 同步算出
      // payload + 同步發出 set，不先 async 讀回。iOS Safari 頁面背景化會立刻凍結
      // event loop——「先 localGet 再於回呼裡 set」的舊路徑回呼永遠等不到、set 從
      // 未發出 → 使用者強制關閉前的位置丟失（重開停在第 1 頁）。直接 set 的 IPC 在
      // visibilitychange / pagehide handler 內同步送達 background 即落地。
      const r = computeNextMap(memMap, key, pos, now, days, MAX_ENTRIES, remoteSeen);
      memMap = r.next;
      writeWithSelfHeal(rawSet, key, r.entry, r.next);
      return;
    }
    // memMap 尚未 seed（剛進場、restore 的讀取還沒回）→ 退回 async 讀改寫，順手 seed。
    // 2026-10-07 review D-13：回呼晚到時 session 可能已結束（ESC 退出 → endSession
    // 清 memMap）甚至已換成新 session——寫入照做（舊 session 的最後位置仍有效），
    // 但 **只有 session 仍是同一個** 才 seed memMap；否則會把已清掉的 memMap 復活成
    // 舊快照，新 session 在自己的 restore 回來前就以舊快照同步整包覆寫 storage
    //（jsdom 重現：新 session 第一筆寫入帶著上一輪的 key）。v1.7.39 P1 只補了
    // restore 主路徑的 session guard，這條 fallback 是同型缺口。
    localGet((map) => {
      if (!map) return;
      const r = computeNextMap(map, key, pos, now, days, MAX_ENTRIES, sessionKey === key ? remoteSeen : null);
      if (sessionKey === key) memMap = r.next;
      writeWithSelfHeal(rawSet, key, r.entry, r.next);
    });
  }

  function scheduleSave() {
    if (!sessionKey) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = null; persistNow(); }, SAVE_DEBOUNCE_MS);
  }

  // v2.5.9：閱讀互動拆成兩個判定（Jimmy 2026-11-16 裁定）。原本一個 interacted 旗標
  // 身兼兩職、任何輸入事件都打開，於是「按了 x」「切了翻頁模式」「點了一下」之後退出，
  // 都會把還原後原封不動的位置寫回 Readwise；v2.5.5 / v2.5.6 / v2.5.8 逐個補例外
  //（ESC、浮動圖示、Article View 的 E 鍵），洞補不完。兩件事要的鬆緊相反：
  //
  //   乙（userInput，取消還原後的二次對位）要寬——任何 INTERACT_EVENTS 都算，不留例外。
  //     使用者手一動就取消，寧可少補對一次，不可把正在操作的頁面拉回去。
  //   甲（moved，允許 onPosition 寫回外部進度）要嚴——「有過使用者輸入」而且「位置相對
  //     基準真的變了」才成立，成立後鎖住到 session 結束（翻過去又翻回原頁照樣算讀過）。
  //
  // 基準（baseline）＝進場當下的位置；還原套用完重設。比較（compareSpot）：
  //   - 翻頁模式比頁碼；捲動模式比 scrollTop，差距超過 MOVE_TOLERANCE_PX 才算
  //   - 模式換了（翻頁 ↔ 捲動）、總頁數變了、捲動模式文件高度變了＝版面重排（⌥P、
  //     功能選單面板改字級、lazy 圖晚載入、縮放），位置數值的意義已經不同 → 重設基準、
  //     不算移動
  // 檢查時機（noteMovement）：每個輸入事件當下（capture 階段、其他 handler 還沒跑——
  // 觸控拖動在 touchend 之前已經捲完，這一拍就看得到）、事件後下一個 tick（翻頁 handler
  // 在同一次派發內同步改頁碼，實測滾輪 / 滑動 / 按鍵皆然）、之後每個 scroll 事件
  //（捲動模式的平滑捲動與慣性）、每次存檔 / flush 前。沒有使用者輸入之前不比也不重設
  // ——程式造成的位移只會來自還原 / 二次對位（見 applyWithReassert）。
  //
  // 舊的三個例外（isExitKey / isOwnControlEvent / isArchiveKey）全部由這套涵蓋、已刪除：
  // ESC、點或拖浮動圖示、E 封存都不移動閱讀位置，自然不寫回；它們現在會取消二次對位
  //（ESC 與短按圖示緊接著就退出；E 封存失敗留在本頁、拖移圖示之後少補對一次，回到
  // v2.5.7 以前的行為）。
  //
  // 這條驗 X、不驗 Y：只判「這個 session 內使用者有沒有把位置移走」；不判讀了多久、
  // 不判移動方向。同一次手勢內拖頁碼出去又拖回原頁、或捲動模式來回不超過容差，
  // 不算移動。捲動模式下「沒有任何輸入事件、文件高度也沒變」的 scrollTop 飄移，會在
  // 下一個輸入事件被當成移動（Article View 合成文章實測 6 秒飄移 0px）。
  // 觸控拖動途中（touchend 之前）對甲不算輸入——拖頁碼出去又拖回原頁不算移動，靠的
  // 就是放手那一拍才比。乙那一側 v2.5.10 起由 onTouchDrag 另外補（手指一開始拖就取消
  // 二次對位），兩邊不共用旗標
  //
  // 實測位移（Chromium 1280×800，捲動模式）：滑鼠滾輪一格 100px、方向鍵 40px、
  // PageDown 760px、觸控板最小 1px；到底後的滾輪 / 方向鍵、無作用鍵、點段落皆 0px
  const MOVE_TOLERANCE_PX = 24;
  function readSpot() {
    const NS = global.__JRead;
    if (NS && NS.pagedMode && NS.pagedMode.isInstalled()) {
      const p = NS.pagedMode.getPosition();
      return p ? { mode: 'paged', page: p.idx, pages: p.total } : null;
    }
    const scroller = document.scrollingElement || document.documentElement;
    if (!scroller) return null;
    return { mode: 'scroll', top: scroller.scrollTop, height: scroller.scrollHeight };
  }
  // 純函式：'moved'（位置真的變了）/ 'same' / 'rebase'（版面或模式變了，基準作廢）
  function compareSpot(base, cur, tolerancePx) {
    if (!cur) return 'same';              // 讀不到位置：不下結論
    if (!base || base.mode !== cur.mode) return 'rebase';
    if (cur.mode === 'paged') {
      if (base.pages !== cur.pages) return 'rebase';
      return base.page !== cur.page ? 'moved' : 'same';
    }
    if (base.height !== cur.height) return 'rebase';
    return Math.abs(cur.top - base.top) > tolerancePx ? 'moved' : 'same';
  }
  function resetBaseline() { baseline = readSpot(); }
  function noteMovement() {
    if (searchHold) return;   // v3.11.3：搜尋列開著時的跳轉不算移動
    if (parkSpot && userInput && sessionKey) {
      const cur = readSpot();
      const v = compareSpot(parkSpot, cur, MOVE_TOLERANCE_PX);
      if (v === 'rebase') { parkSpot = cur; return; }
      if (v !== 'moved') return;
      // 從搜尋帶到的位置繼續讀了：解除停放、從這裡開始算
      parkSpot = null;
      moved = true;
      return;
    }
    if (moved || !userInput || !sessionKey) return;
    const cur = readSpot();
    const verdict = compareSpot(baseline, cur, MOVE_TOLERANCE_PX);
    if (verdict === 'rebase') baseline = cur;
    else if (verdict === 'moved') moved = true;
  }

  // 封存鍵（Article View 的 A；v3.10.0 前是 E，Jimmy 2026-12-01 改：E 讓給編輯文章）按鍵形狀的單一來源：無修飾鍵的 a / A、非組字、焦點不在
  // 可打字元素。reader-article.js attachArchiveKey 的 keydown 用這個函式（v2.5.9 收成
  // 單一來源；v2.5.8 是兩邊各寫一份、靠 spec 對拍）。住這個檔的理由：本檔在一般網頁與
  // Article View 都會載入、且排在 reader-article.js 之前；反過來一般網頁拿不到。
  // **不看 repeat**——長按不重複觸發由 attachArchiveKey 呼叫端自己擋。
  // v2.5.9 起位置記憶自己不再用它（E 鍵不寫回進度改由 moved 判定涵蓋），只負責提供。
  // forcing：v259-archive-key-single-source.spec.js
  function isArchiveKeyShape(e, NS) {
    if (!e || e.type !== 'keydown') return false;
    if (e.key !== 'a' && e.key !== 'A') return false;
    if (e.isComposing || e.keyCode === 229) return false;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
    if (NS && typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target)) return false;
    return true;
  }
  function onUserInteract() {
    userInput = true;
    settle = null; // v2.5.18：使用者動過了，版面再重排也不搬位置
    if (reassertTimer) { clearTimeout(reassertTimer); reassertTimer = null; }
    noteMovement();
    setTimeout(noteMovement, 0);
    scheduleSave();
  }
  // v2.5.10：手指拖著捲超過 REASSERT_MS 才放手時，途中會被二次對位拉回（touchend /
  // touchcancel 才進 onUserInteract；Playwright WebKit / Chromium 觸控實測捲動模式
  // 還原後 0.1 秒起拖、1.2 秒那一拍 scrollTop 3659 → 3419）。手指一開始拖（第一個
  // touchmove）就取消二次對位。**只做乙這一件事**：不設 userInput、不呼叫 noteMovement
  // / scheduleSave——甲（moved）與存檔時機維持「放手那一拍才看」，與 v2.5.9 完全相同。
  // 不聽 touchstart：按住不動（長按選單、選字起手）不是拖動，維持原行為。
  // 翻頁模式按住頁碼拖本來就不受影響（每跨一頁 triggerHaptic 的 click 已進 onUserInteract）。
  // 這條驗 X、不驗 Y：只看「有過 touchmove」；不分方向、不分落點（在浮動圖示上拖也算）
  function onTouchDrag() {
    if (touchDragging) return;
    touchDragging = true;
    settle = null; // v2.5.18：同二次對位
    if (reassertTimer) { clearTimeout(reassertTimer); reassertTimer = null; }
  }
  function onScroll() { noteMovement(); scheduleSave(); }
  function flushNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    persistNow(true); // flush 語意：略過節流、立即落盤（iOS 背景凍結防護不變）
  }
  function onVisibilityChange() {
    if (document.visibilityState === 'hidden') { flushNow(); return; }
    // v1.6.24：恢復可見時重新 seed memMap——同步寫入路徑用「進場 seed 的快照 +
    // 本分頁 entry」整包覆蓋 readingPositions，若使用者在其他分頁也在閱讀並存了
    // 位置，本分頁的舊快照會把對方剛存的 entry 整包抹掉（跨分頁 last-writer-wins）。
    // 頁面可見時 event loop 未凍結、async 讀取安全（iOS 背景凍結防護只影響
    // hidden 路徑）；本分頁最後位置已在轉 hidden 時 flush 落盤，重讀不掉資料。
    if (document.visibilityState === 'visible' && sessionKey) {
      localGet((map) => {
        if (map && sessionKey) memMap = map;
      });
    }
  }

  // v1.7.41（P2）：storage.onChanged 即時合併其他分頁的寫入（詳見 mergeExternalMap
  // 註解）。session 期間才掛（installListeners / removeListeners 生命週期一致）。
  // 自己的寫入也會觸發——merge 冪等（newValue 已含自己剛寫的 entry、ts 相同取
  // memMap 版本，結果不變）。
  function onStorageChanged(changes, area) {
    if (area !== 'local' || !changes || !changes[STORAGE_KEY]) return;
    if (!sessionKey || !memMap) return;
    memMap = mergeExternalMap(memMap, changes[STORAGE_KEY].newValue, sessionKey);
  }

  function installListeners() {
    if (listening) return;
    // capture phase：必須先於 keyguard 收到 keydown（keyguard 對非 ESC 鍵
    // stopImmediatePropagation，晚註冊的同 phase listener 收不到翻頁鍵）。
    // main.js finalizeEnter 在 installKeyguard 之前呼叫 beginSession 保證順序。
    window.addEventListener('scroll', onScroll, { passive: true });
    for (const t of INTERACT_EVENTS) {
      window.addEventListener(t, onUserInteract, { capture: true, passive: true });
    }
    window.addEventListener('touchmove', onTouchDrag, { capture: true, passive: true });
    window.addEventListener('pagehide', flushNow);
    document.addEventListener('visibilitychange', onVisibilityChange);
    try {
      if (contextValid() && browser.storage.onChanged &&
          typeof browser.storage.onChanged.addListener === 'function') {
        browser.storage.onChanged.addListener(onStorageChanged);
      }
    } catch (_) { /* onChanged 不可用（孤兒 context 等）→ 退化為舊行為 */ }
    listening = true;
  }
  function removeListeners() {
    if (!listening) return;
    window.removeEventListener('scroll', onScroll, { passive: true });
    for (const t of INTERACT_EVENTS) {
      window.removeEventListener(t, onUserInteract, { capture: true, passive: true });
    }
    window.removeEventListener('touchmove', onTouchDrag, { capture: true, passive: true });
    window.removeEventListener('pagehide', flushNow);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    try {
      if (typeof browser !== 'undefined' && browser && browser.storage &&
          browser.storage.onChanged &&
          typeof browser.storage.onChanged.removeListener === 'function') {
        browser.storage.onChanged.removeListener(onStorageChanged);
      }
    } catch (_) { /* 對稱移除 best-effort */ }
    listening = false;
  }

  // 把儲存的 entry 套到目前版面（restore 主體；lazy-load 二次對位也走這條）
  function applyEntry(entry, el) {
    const NS = global.__JRead;
    if (!NS) return;
    if (NS.pagedMode && NS.pagedMode.isInstalled()) {
      const p = NS.pagedMode.getPosition();
      if (!p) return;
      // v2.5.18：進場錨點帶 locate（main.js resolveEnterPagedOverride）時，頁碼用
      // 「重新量錨點段落現在落在第幾頁」、不用比例換算。量得到就以它為準（含第 1 頁——
      // 版面變動後錨點可能退回第 1 頁）；量不到（null）才走下面的既有換算
      const located = locateEntryPage(entry, p.total);
      if (located !== null) {
        if (located !== p.idx) NS.pagedMode.goToPage(located);
        return;
      }
      const n = resolvePageIndex(entry, p.total);
      if (n > 0) NS.pagedMode.goToPage(n);
      return;
    }
    // 捲動模式：段落錨點優先、進度比例 fallback
    let target = null;
    if (entry.mode === 'scroll' && NS.spaceScroll && typeof NS.spaceScroll.getBlocks === 'function') {
      const blocks = NS.spaceScroll.getBlocks(el);
      const sigs = blocks.map((b) => blockSignature(b.textContent));
      const i = findBlockIndex(sigs, entry.blockIndex, entry.blockText);
      if (i >= 0) target = blocks[i];
    }
    const scroller = document.scrollingElement || document.documentElement;
    if (!scroller) return;
    if (target) {
      const r = target.getBoundingClientRect();
      const top = scroller.scrollTop + r.top - window.innerHeight * REST_FRACTION;
      scroller.scrollTop = Math.max(0, top);
      if (NS.spaceScroll && typeof NS.spaceScroll.anchorTo === 'function') {
        NS.spaceScroll.anchorTo(target);
      }
    } else {
      const r = Number(entry.ratio);
      if (Number.isFinite(r) && r > 0) {
        const maxTop = Math.max(0, scroller.scrollHeight - window.innerHeight);
        scroller.scrollTop = maxTop * Math.min(1, r);
      }
    }
  }

  // v2.5.18：entry.locate() 回「錨點段落現在落在第幾頁」（0-based 整數；量不到回 null）。
  // 只有進場捲動同步的 override 會帶（main.js resolveEnterPagedOverride）；本機記錄、
  // 外部進度這些存下來的 entry 沒有 locate、一律回 null（行為不變）。純函式。
  function locateEntryPage(entry, total) {
    if (!entry || typeof entry.locate !== 'function' || !(total >= 1)) return null;
    let n = null;
    try { n = entry.locate(); } catch (_) { return null; }
    if (!Number.isInteger(n)) return null;
    return Math.max(0, Math.min(total - 1, n));
  }

  // v2.5.18：翻頁版面重排完成的通知（paged-mode remeasureAndReconcile 尾端呼叫——
  // 進場 1 秒 / 3 秒的固定重測、晚載入媒體的重測、編輯模式 refresh）。
  //
  // 對應 bug：捲到中段再進翻頁，落點差幾頁（en.wikipedia Taiwan 390 寬捲 40% 落第 119
  // 頁、畫面上那段在第 104 頁）。probe 時間軸：進場當下量到的頁碼對的是「當下的版面」，
  // 之後 0.3–1.5 秒錨點前面的內容還在變（總頁數 304 → 261），1.2 秒的二次對位拿
  // 「頁碼 ÷ 總頁數」比例換算（139 / 304 × 261 = 119），錨點其實已經移到第 104 頁。
  //
  // 修法兩處、同一個判定：① 二次對位改成重新量錨點（applyEntry 的 locate 分支）；
  // ② 之後版面每重排一次就再量一次——不自己輪詢，掛翻頁模組既有的重測時機。
  // 閘門與二次對位同一組：使用者一有輸入（onUserInteract）或手指開始拖（onTouchDrag）
  // 就把 settle 清掉、之後不再搬；session 換了也不搬。只處理帶 locate 的 entry。
  let settle = null; // { key, entry, el }
  function onPagedRelayout() {
    const s = settle;
    if (!s || userInput || touchDragging || sessionKey !== s.key) return;
    applyEntry(s.entry, s.el);
  }

  // 套 entry + lazy-load 二次對位（使用者還沒互動、手指也沒在拖才對）
  // v2.5.9：套用完重設「真的移動過」的比較基準（程式搬的位置不算使用者移動）。二次對位
  // 不必再重設：版面沒變時它落在同一個位置；版面變了（總頁數 / 文件高度不同）
  // compareSpot 自己會判成 rebase
  function applyWithReassert(key, entry, el) {
    applyEntry(entry, el);
    resetBaseline();
    settle = (entry && typeof entry.locate === 'function') ? { key, entry, el } : null; // v2.5.18
    if (reassertTimer) clearTimeout(reassertTimer);
    reassertTimer = setTimeout(() => {
      reassertTimer = null;
      if (!userInput && !touchDragging && sessionKey === key) applyEntry(entry, el);
    }, REASSERT_MS);
  }

  // v2.5.4：JReader Article View 的位置還原記錄點。只在 reader 宿主頁（NS.state
  // .readerHostPage，reader-article.js 進場前設）記——一般網頁不記。**只讀**
  // pickRestoreEntry 已經算出的結果（pick 與 local / fallback 的物件同一性），不參與
  // 決策。used：local＝本機記錄、remote＝外部進度（Readwise）、none＝從頭開始
  function describeRestore(local, fallback, pick, storageFailed) {
    const num = (e) => (e && typeof e.ratio === 'number' ? Math.round(e.ratio * 1000) / 1000 : null);
    return {
      used: !pick ? 'none' : (pick === fallback && pick !== local ? 'remote' : 'local'),
      localRatio: num(local),
      localMode: local ? (local.mode || '') : '',
      remoteRatio: num(fallback),
      storageFailed: !!storageFailed
    };
  }
  function logRestore(local, fallback, pick, storageFailed) {
    try {
      const NS = global.__JRead;
      const L = global.__JReadLogger;
      if (!L || typeof L.log !== 'function' || !(NS && NS.state && NS.state.readerHostPage)) return;
      L.log(storageFailed ? 'warn' : 'info', 'system', 'Article View：位置還原', describeRestore(local, fallback, pick, storageFailed));
    } catch (_) { /* 記錄不可影響還原 */ }
  }

  // v2.1.0：fallbackEntry——外部位置（JReader 文章頁傳入 Readwise reading_progress
  // 換算的 { mode: 'ratio', ratio }）。v2.4.14 起與本機記錄誰優先由
  // pickRestoreEntry 決定（外部比本機遠超過 5% 才用外部）。
  // v3.26.3：startAtTop＝這篇已讀完（JReader Article View 進場時外部進度 ≥ 讀完門檻）——一律從頭開始，不套本機記錄
  //（Jimmy 2026-12-08「已讀完的文章再度開啟時，一律從第一頁開啟」）。值是 { rw, rwAt? }：這次看到的外部進度，
  // 當成這個 session 的 remoteSeen 寫進之後的本機記錄（設為未讀後重開，pickRestoreEntry 才認得外部進度變了）。
  // 進場捲動同步（entryOverride）與跳到重點（jumped）不受影響：前者只有一般網頁才有，後者在下面照舊優先
  function restore(key, el, entryOverride, fallbackEntry, startAtTop) {
    // v1.7.49：進場捲動同步 override（main.js captureEnterScrollAnchor）——
    // 使用者在原頁已捲離文首才開閱讀模式，以原頁當下位置為準、不套 storage
    // 的上次位置（兩者衝突時「剛才讀到哪」才是使用者要的）。memMap seed 照舊
    //（之後的寫入路徑需要）；override 是本次進場的即時幾何、不受 isFresh 效期
    // 檢查。同步 apply（不等 storage 往返）——版面此刻已就緒，早一拍到位。
    if (entryOverride) {
      localGet((map) => {
        if (sessionKey !== key) return;
        if (map) memMap = map;
      });
      applyWithReassert(key, entryOverride, el);
      return;
    }
    localGet((map) => {
      // v1.7.39：storage 往返期間可能已 endSession（快速 ESC / SPA 導航——exit
      // 是同步的，async 讀回來時 session 已結束）。過期回呼不得：① memMap 被
      // 復活成殘留快照；② 對已還原的原站頁面執行捲動；③ 經 spaceScroll
      // .getBlocks → ensureBlocksCacheInvalidators 在 uninstall 之後重掛
      // MutationObserver / ResizeObserver / resize listener（洩漏到下次進
      // reader 才拆）。同函式下方 reassert timer 本就有同款 guard，主路徑補齊。
      if (sessionKey !== key) return;
      if (jumped) { if (map) memMap = map; return; } // v3.12.0：已經跳到重點，不再還原
      if (!map) {
        if (startAtTop) { logRestore(null, fallbackEntry, null, true); return; }
        // storage 讀取失敗：本機記錄不可知，外部位置照套
        logRestore(null, fallbackEntry, fallbackEntry || null, true);
        if (fallbackEntry) applyWithReassert(key, fallbackEntry, el);
        return;
      }
      memMap = map; // seed 記憶體 map：之後寫入走同步路徑（不再 async 讀回）
      if (startAtTop) {
        remoteSeen = Number.isFinite(startAtTop.rw)
          ? (Number.isFinite(startAtTop.rwAt) ? { rw: startAtTop.rw, rwAt: startAtTop.rwAt } : { rw: startAtTop.rw }) : null;
        logRestore(map[key] || null, fallbackEntry, null, false);
        return;
      }
      const now = Date.now();
      // v2.4.11（review D-02）：新 key 沒有記錄時，找升級前帶 &meta / &tab 的舊 key
      const entry = map[key] || legacyKeyMatch(map, key, now, days);
      if (!isFresh(entry, now, days)) {
        // 過期殘留：順手清掉（不等下次寫入）
        if (entry) {
          const pruned = pruneMap(map, now, days, MAX_ENTRIES);
          memMap = pruned;
          rawSet({ [STORAGE_KEY]: pruned }).catch(() => {});
        }
      }
      const local = isFresh(entry, now, days) ? entry : null;
      const pick = pickRestoreEntry(local, fallbackEntry);
      remoteSeen = remoteSeenAfterRestore(local, fallbackEntry, pick);
      logRestore(local, fallbackEntry, pick, false);
      // lazy-load 圖片 / 晚到內容會推移版面——短延遲後使用者還沒互動就再對位一次
      if (pick) applyWithReassert(key, pick, el);
    });
  }

  // 進入閱讀模式：回復位置 + 開始追蹤。main.js finalizeEnter 在
  // syncPagedMode / syncSpaceScroll 之後（模組已 install、頁數已算好）、
  // installKeyguard 之前（listener 順序 invariant）呼叫。
  // v1.7.49：opts.entryOverride——進場捲動同步的 entry（見 restore 註解）
  // v2.1.0：opts.fallbackEntry——外部位置（見 restore / pickRestoreEntry 註解）。
  // v3.26.3：opts.startAtTop——已讀完的文章從頭開始（見 restore 註解）。
  // 位置記憶停用（days=0）時不套：它是跨 session 記憶的一種，受同一個開關管
  function beginSession(key, settings, el, opts) {
    endSession(); // 保險：理論上 enter 前必 exit
    // 2026-10-07 review D-13：無 session 時 endSession 直接 return 不清 memMap——
    // 無條件清掉，新 session 一律由自己的 restore 重新 seed（不吃上一輪殘留快照）
    memMap = null;
    days = clampDays(settings && settings.positionMemoryDays);
    const override = opts && opts.entryOverride;
    if (!(days > 0) || !key) {
      // 位置記憶停用（days=0）時進場同步仍要套——那不是跨 session 記憶，
      // 是「接續使用者剛才在原頁讀到的位置」的當下對位，不受記憶開關管
      // review 2026-12-03 C-02：只套一次不夠——進場後 0.3–1.5 秒版面還在變（v2.5.18），二次對位與
      // 翻頁重排後的重量錨點都掛在 session 上。這裡開一個「只對位、不寫入」的 session（syncOnly）：
      // 有 sessionKey 供那兩道閘門用、裝互動監聽來取消對位，persistNow 見到 syncOnly 不寫盤
      if (override && el) {
        sessionKey = key || SYNC_ONLY_KEY;
        syncOnly = true;
        articleEl = el;
        userInput = false;
        moved = false;
        touchDragging = false;
        installListeners();
        applyWithReassert(sessionKey, override, el);
      }
      return;
    }
    syncOnly = false;
    sessionKey = key;
    articleEl = el || null;
    userInput = false;
    moved = false;
    touchDragging = false;
    searchHold = false;
    parkSpot = null;
    jumped = false;
    resetBaseline(); // 沒有可還原的位置時，基準＝進場位置；有的話 applyWithReassert 會再重設
    remoteSeen = null;
    onPosition = opts && typeof opts.onPosition === 'function' ? opts.onPosition : null;
    installListeners();
    restore(key, articleEl, override, opts && opts.fallbackEntry, opts && opts.startAtTop);
  }

  // v1.7.43 T11：session 收尾共用（endSession 與 setDays(0) 停用路徑原本各寫
  // 一份、逐項重複）。flush=true 把最後位置立即落盤（flushNow 內含 saveTimer
  // 清理）；flush=false 只停止追蹤、丟棄 pending 寫入（設定改 0 = 使用者要求
  // 停用，既有記錄保留、不再寫入）。
  function teardown(opts) {
    if (opts && opts.flush) {
      flushNow();
    } else if (saveTimer) {
      clearTimeout(saveTimer); saveTimer = null;
    }
    if (reassertTimer) { clearTimeout(reassertTimer); reassertTimer = null; }
    settle = null; // v2.5.18
    removeListeners();
    remoteSeen = null;
    onPosition = null;
    baseline = null;
    searchHold = false;
    parkSpot = null;
    jumped = false;
    sessionKey = null;
    syncOnly = false;
    articleEl = null;
    memMap = null; // 下次進場 restore 重新 seed（避免跨 session 用到舊快照）
  }

  // 退出閱讀模式：flush 最後位置 + 停止追蹤。必須在 pagedMode.uninstall /
  // styler.restore 之前呼叫（位置此刻才有效）。未開始 session 時 no-op。
  function endSession() {
    if (!sessionKey) return;
    teardown({ flush: true });
  }

  // v3.11.3：搜尋內文（reader/reader-find.js）開 / 關時呼叫。開：先把目前位置照常落盤（進搜尋前讀到哪），
  // 之後搜尋造成的跳轉都不寫；關：畫面停在結果那裡，但記成「停放」——使用者沒再動就離開＝進度留在原處
  function holdForSearch(on) {
    if (on) {
      if (searchHold) return;
      if (sessionKey && !parkSpot) flushNow();
      searchHold = true;
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      return;
    }
    if (!searchHold) return;
    searchHold = false;
    parkSpot = sessionKey ? (readSpot() || { mode: 'none' }) : null;
  }

  // v3.12.0：程式跳轉（文章重點頁點某條重點進來，reader-article.js jumpToHighlight）。apply＝實際搬位置的函式。
  // ① 取消進場還原：二次對位計時、翻頁重排時的錨點重量都清掉，還沒讀回來的 storage 還原也不再套（jumped）；
  // ② 比照搜尋跳轉不算閱讀進度：跳完記成停放（parkSpot），使用者從那裡動了才開始算，沒動就離開＝進度留在原處。
  // 沒有 session（位置記憶停用）時只搬位置
  function jumpTo(apply) {
    if (!sessionKey) { try { apply(); } catch (_) { /* */ } return; }
    jumped = true;
    if (reassertTimer) { clearTimeout(reassertTimer); reassertTimer = null; }
    settle = null;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { apply(); } catch (_) { /* 搬不了就留在原處 */ }
    parkSpot = readSpot() || { mode: 'none' };
  }

  // 設定即時變更（storage.onChanged）。改成 0 = 停用：停止追蹤（既有記錄
  // 保留，效期判定在讀取端）；0 → 正值在下次進入閱讀模式生效。
  function setDays(v) {
    days = clampDays(v);
    if (!(days > 0) && sessionKey) teardown({ flush: false });
  }

  const api = {
    clampDays,
    isFresh,
    pruneMap,
    blockSignature,
    stripLoneSurrogates,
    writeWithSelfHeal,
    contextValid,
    recordWriteError,
    findBlockIndex,
    resolvePageIndex,
    locateEntryPage,
    onPagedRelayout,
    pickRestoreEntry,
    describeRestore,
    isArchiveKeyShape,
    compareSpot,
    remoteSeenAfterRestore,
    legacyKeyMatch,
    computeExitScrollTop,
    shouldPersist,
    computeNextMap,
    mergeExternalMap,
    writeThrottleDelay,
    beginSession,
    endSession,
    setDays,
    holdForSearch,
    jumpTo,
    isSearchHeld: () => searchHold || !!parkSpot,
    isTracking: () => !!sessionKey && !syncOnly,
    STORAGE_KEY, DIAG_KEY, DEFAULT_DAYS, MAX_DAYS, MAX_ENTRIES, MIN_RATIO, REST_FRACTION, FALLBACK_LEAD_MIN, REMOTE_CHANGE_EPS,
    MIN_WRITE_INTERVAL_MS, MOVE_TOLERANCE_PX
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  // content script 環境：掛上 NS（namespace.js 先載入）
  if (typeof window !== 'undefined' && global === window && window.__JRead) {
    window.__JRead.positionMemory = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
