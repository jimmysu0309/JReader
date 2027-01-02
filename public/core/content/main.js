// JRead — Content Script 進入點
// 負責：監聽 popup / background 訊息、串接 detector → cleaner → styler、
// 僅在主文偵測失敗時顯示 toast（v0.7.27 Jimmy 要求移除「已進入/離開
// 閱讀模式」等狀態通知，圖示 + 卡片出現本身就是回饋）、SPA 導航偵測（v0.8.21）。
(function () {
  'use strict';

  function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

  const NS = window.__JRead;
  if (!NS) return;

  // v1.7.42：重複注入 guard（比照 touch-gestures / custom-shortcuts）。popup 的
  // injection fallback（scripting.executeScript）可能在 manifest 注入已存在時把
  // 整包 content scripts 再跑一次；namespace.js 的 guard 只保護 NS 物件本身，
  // 保不到 main.js 掛的 onMessage / storage.onChanged / pageshow listener——
  // 重複掛 = 每則訊息處理兩次（toggle 一按進又出）。
  if (NS._mainInstalled) return;
  NS._mainInstalled = true;

  function showToast(message, kind, opts) {
    if (NS.toast && typeof NS.toast.show === 'function') {
      NS.toast.show(message, Object.assign({ kind }, opts || {}));
    }
  }

  // v0.7.143：safeSendMessage 已提到 namespace.js（NS.safeSendMessage），
  // main.js / youtube-borderless.js / 其他 content script 共用同一個 entry。
  // 此處 const alias 保留檔內 call site 簡潔（safeSendMessage(...) 不必每處寫
  // NS.safeSendMessage(...)）。
  const safeSendMessage = NS.safeSendMessage;

  // v0.7.235：直讀 chrome.storage.sync（defaults 來自單一資料源
  // content/settings-defaults.js），不再 round-trip background 的 GET_SETTINGS。
  // 根因：iOS Safari 的 background event page 訊息會無聲掉包（SW 回收後不再
  // 喚醒 thread 758346；iOS 18.4+ sendMessage 掉包 regression thread 787958），
  // 掉包時舊版 getSettings 回 undefined → 下游所有設定 fallback 預設值——
  // theme / fontSize 靜默退化難察覺，pagedMode 永遠 false（「翻頁模式 iOS
  // 沒功能」根因，simulator instrument 實證 round-trip undefined / 直讀正常）。
  // storage API 在 content script 直接可用、不依賴 background 存活，與
  // v0.7.228 觸發路徑去 SW 化同一條設計原則。
  // fallback：chrome.storage 失效（extension reload 後 context invalidated
  // 會 throw）時退回 GET_SETTINGS round-trip——Chrome 的 SW 正常時仍可救；
  // 兩邊都死則 resolve(null)，與舊行為的降級結果一致。
  async function getSettings() {
    // v3.28.2（review 2026-12-26 R6-01）：憑證欄位不讀。content 端從不使用任何憑證（v1.6.26 的原則），
    // 但原本只有 SW 的 GET_SETTINGS fallback 有裁、這條主路徑拿整份預設值當 key 去讀——每個分頁載入
    // 就把全部 token／API key 讀進來，還序列化進設定簽章（在設定頁改 token 會多觸發一次版面重套）。
    // 兩條通道回同一個形狀。需要憑證的路徑（Safari 直送、floating-icon 的 jreaderUrl）各自直讀 storage
    const allDefaults = window.__JReadSettingsDefaults || {};
    const stripCred = window.__JReadStripCredentialSettings;
    const defaults = typeof stripCred === 'function' ? stripCred(allDefaults) : allDefaults;
    return new Promise(resolve => {
      // v0.8.144：在讀取邊界把英文（拉丁）fallback 字型選擇前接到 fontFamily
      // base stack——styler 下游維持「只認 fontFamily 整串字面值」的契約不變。
      const compose = (values) => {
        const composeStack = window.__JReadComposeFontStack;
        if (values && typeof composeStack === 'function') {
          const composed = composeStack(values);
          if (composed) values.fontFamily = composed;
        }
        // v3.10.1：編輯文章期間暫時用捲動模式（NS.setPagedSuspended）——只蓋讀到的值、不改存著的設定，
        // 編輯完拿掉就回到使用者原本的翻頁模式
        if (values && NS.state && NS.state.pagedSuspended && values.pagedMode === true) {
          values = Object.assign({}, values, { pagedMode: false });
        }
        resolve(values);
      };
      // v1.9.14：設定檔改每台裝置各自套用——sync 讀回的是「自訂」那組 flat 欄位，
      // 這裡疊上本機套用中的設定檔快照與草稿（storage.local profileState），下游
      // 拿到的就是有效版面。alreadyEffective = 值來自 SW 的 GET_SETTINGS（SW 端
      // 已疊過；effective 重疊第二次會丟草稿，見 settings-defaults 註解）。
      const finish = (values, alreadyEffective) => {
        const P = window.__JReadProfiles;
        if (!values || alreadyEffective || !P || typeof P.readLocalState !== 'function') {
          compose(values);
          return;
        }
        // v3.13.2：再疊這台的本機設定（字級等，P.readDevice；舊版 settings-defaults 沒有就略過）
        const readDev = typeof P.readDevice === 'function' ? P.readDevice() : Promise.resolve(undefined);
        Promise.all([P.readLocalState(), readDev]).then(([local, device]) => compose(P.effective(values, local, device)));
      };
      // v1.6.24：fallback 加 timeout 兜底——iOS SW 死亡後 sendMessage 可能石沉大海
      //（callback 永不回），getSettings 懸空會讓 enterReaderMode 的 enterInFlight
      // 永久卡 true、之後所有 toggle 靜默失效。逾時以 undefined resolve（與「兩邊
      // 都死」的既有降級結果一致）；finish 重複呼叫無害（resolve 二次是 no-op）。
      const FALLBACK_TIMEOUT_MS = 3000;
      const fallbackViaBackground = () => {
        const t = setTimeout(() => finish(undefined), FALLBACK_TIMEOUT_MS);
        safeSendMessage({ type: NS.MSG.GET_SETTINGS }, (values) => {
          clearTimeout(t);
          finish(values, true);
        });
      };
      // v0.8.164：browser.storage.sync.get 原生 Promise（無 callback / lastError）；
      // reject 或回空值 → 退回 GET_SETTINGS round-trip（Chrome SW 正常時仍可救），
      // 兩邊都死則 finish(undefined) → resolve(undefined)，與舊行為降級結果一致。
      let p;
      try {
        p = browser.storage.sync.get(defaults);
      } catch (_) {
        fallbackViaBackground();
        return;
      }
      if (p && typeof p.then === 'function') {
        p.then((values) => {
          if (!values) { fallbackViaBackground(); return; }
          finish(values);
        }).catch(() => fallbackViaBackground());
      } else {
        fallbackViaBackground();
      }
    });
  }

  // v0.7.101：ESC 鍵退出閱讀模式。reader mode 啟動期間 install window keydown
  // capture-phase listener（比原站 bubble listener 早收到 ESC），按下無修飾鍵
  // 的 ESC → exitReaderMode。例外：input / textarea / select / contenteditable
  // focus 時放行——使用者在主文 input 留言或編輯時 ESC 通常用於取消輸入 /
  // 關閉自己 focus 的下拉選單，不該被搶走當退出觸發。退出時必 remove listener
  // 避免 reader mode 關閉後 ESC 仍被攔。
  // editable 判定刻意不用 NS.isEditableTarget（含 BUTTON）——button focus 時 ESC
  // 仍應退出閱讀模式（button 沒有「取消輸入」語意）；keyguardHandler 同理。
  // NS.isEditableTarget 的 BUTTON 豁免是給 paged-mode 翻頁鍵用的（space 觸發
  // button click 的原生行為要保留）。2026-10-07 review C-14：不含 BUTTON 的底層
  // 判定收斂成 NS.isTextInputTarget 單一資料源，本檔兩處不再各抄一份。
  function onEscKey(e) {
    if (e.key !== 'Escape' && e.code !== 'Escape') return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // v3.28.6（review 2026-12-26 R7b-03）：按住不放的重複 keydown 不處理——同一下按鍵只關一層。
    // 圖片預覽第一個 keydown 就關掉並拆掉自己的 listener，按得久一點（約半秒）系統送來的重複
    // keydown 已經沒有預覽層讓位，會接著退出閱讀模式（真 Chromium 實測 Esc 的 repeat 序列是
    // false、true、true）。選單、浮層同理
    if (e.repeat) return;
    // v3.28.6（R7b-01）：懸浮圖示的選單開著時讓位，由選單自己的 Esc 處理收掉
    if (NS.floating && typeof NS.floating.isMenuOpen === 'function' && NS.floating.isMenuOpen()) return;
    // v1.7.41（M3）：懸浮圖示長按面板開啟時，ESC 讓 floating-icon 的
    // panelKeyHandler 關面板——本 listener 註冊早、capture phase 先執行，
    // 不讓位會 stopPropagation + 同時退出閱讀模式（一顆 ESC 撞兩層 UI）。
    // v3.17.3（review C2-03）：改問 isOverlayOpen——連 v3.3.0 的 App 設定頁浮層一起讓位
    if (NS.floating && typeof NS.floating.isOverlayOpen === 'function' &&
        NS.floating.isOverlayOpen()) return;
    // v2.5.27：圖片預覽開著時 Esc 只關預覽（image-viewer 自己的 keydown 處理），
    // 不退出閱讀模式——同一顆 Esc 不撞兩層
    if (NS.imageViewer && NS.imageViewer.isOpen()) return;
    if (NS.isTextInputTarget(document.activeElement)) return;
    e.preventDefault();
    e.stopPropagation();
    exitReaderMode();
  }

  // v0.7.131：reader mode 啟動時攔截原站快速鍵（settings.blockPageShortcuts=true）。
  // 動機：Jimmy 2026-05-18 — 在 Gmail / YouTube 等 keyboard-shortcut-heavy 站點
  // 開閱讀模式時，誤按 j / k / e / # 等鍵會觸發原站 archive / next / delete 等
  // 破壞性操作。
  //
  // 攔截方式：window keydown/keypress/keyup capture-phase listener、命中即
  // stopImmediatePropagation()——阻止頁面 JS 的後續 listener 收到事件。
  // **不** preventDefault：保留瀏覽器原生 default action（space 滾頁 / tab 跳焦
  // 等），只擋 page JS 監聽。
  //
  // 放行條件：
  //   - IME composition（e.isComposing / keyCode 229）：中文輸入第一階段不擋
  //   - INPUT / TEXTAREA / SELECT / contenteditable focus：使用者打字 / 編輯
  //   - ESC 鍵：讓 onEscKey 處理（雖然 onEscKey 註冊在前先跑，安全冗餘）
  //
  // 與 onEscKey 共存：兩者都 window capture phase。enterReaderMode 內**先**
  // addEventListener(onEscKey) 再 addEventListener(keyguardHandler)——capture
  // phase 同階段 listener 按註冊順序執行，onEscKey 先收到 ESC、處理完已 exit。
  function keyguardHandler(e) {
    // IME 中文輸入第一階段（composition 進行中）不擋。e.isComposing 是標準；
    // 老瀏覽器用 keyCode 229 sentinel 兜底。
    if (e.isComposing || e.keyCode === 229) return;
    // v2.5.27：圖片預覽開著時讓位給 image-viewer 自己的按鍵處理——它註冊得比本
    // listener 晚，這裡先 stopImmediatePropagation 的話它收不到按鍵、擋不了 Space /
    // 方向鍵的原生捲動（真 Chromium probe 實證：預覽開著按 Space 底下捲 860px）。
    // 頁面 JS 照樣收不到：image-viewer 那邊對所有非 Cmd / Ctrl 按鍵同樣 stop。
    if (NS.imageViewer && NS.imageViewer.isOpen()) return;
    // 真正能輸入的 element focus 時不擋（搜尋框、留言、編輯器等）——
    // NS.isTextInputTarget 單一資料源（不含 BUTTON，理由見 onEscKey 註解）
    if (NS.isTextInputTarget(e.target)) return;
    // ESC 放行給 onEscKey 處理
    if (e.key === 'Escape' || e.code === 'Escape') return;
    // v1.9.16：site-overrides 指定放行給原站的按鍵（Readwise Reader 選取文字後
    // 按 H 畫重點）。哪個站放哪個鍵是站點特判，規則表與決策函式住
    // content/site-overrides.js，這裡只收集事實。
    if (siteOverridePassesKey(e)) return;
    // v1.9.24（review D-8）：編輯模式中放行復原 / 重做組合鍵。keyguard 掛 window
    // capture、edit-mode 的 onKeyDown 掛 document capture——前者先跑，不放行的話
    // Cmd/Ctrl+Z 到不了 edit-mode 的 undo。這是 keyguard 與編輯模式唯一的衝突點，
    // 所以編輯期間 keyguard 保留（原站 j / k / e 這類快速鍵照擋）、只開這個口。
    if (NS.editMode && typeof NS.editMode.isActive === 'function' &&
        NS.editMode.isActive() && isUndoRedoCombo(e)) return;
    // 攔截：阻止 page JS listener 收到（chrome 原生 shortcut 不受影響、由
    // browser 自己處理；瀏覽器原生 default action 也保留）
    e.stopImmediatePropagation();
  }

  // 復原 / 重做組合鍵：Cmd/Ctrl+Z、Cmd/Ctrl+Shift+Z、Ctrl+Y（Windows / Linux 重做）。
  // 一律要求帶 Cmd 或 Ctrl 且不帶 Alt——裸 z / y 是原站快速鍵（Gmail z = 復原）、照擋。
  function isUndoRedoCombo(e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
    if (e.key === 'z' || e.key === 'Z' || e.code === 'KeyZ') return true;
    return e.ctrlKey && !e.metaKey && !e.shiftKey &&
      (e.key === 'y' || e.key === 'Y' || e.code === 'KeyY');
  }

  function hasSelectionInArticle() {
    const articleEl = NS.state && NS.state.articleEl;
    if (!articleEl) return false;
    const sel = document.getSelection ? document.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
    return articleEl.contains(sel.anchorNode) && !!String(sel).trim();
  }

  function siteOverridePassesKey(e) {
    const so = window.__JReadSiteOverrides;
    if (!so || typeof so.shouldPassKeyToPage !== 'function') return false;
    return so.shouldPassKeyToPage({
      hostname: location.hostname,
      key: e.key,
      altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
      // 2026-10-07 review C-15：傳函式不傳值——site-overrides 只在 host + key 都命中
      // 且規則 requireSelection 時才呼叫（String(sel) 對 wiki 全選一次 3.7–5.7ms，
      // 每個按鍵三個事件，沒有規則的站不該付這筆）
      hasSelectionInArticle: hasSelectionInArticle
    });
  }

  let keyguardInstalled = false;
  function installKeyguard() {
    if (keyguardInstalled) return;
    window.addEventListener('keydown',  keyguardHandler, true);
    window.addEventListener('keypress', keyguardHandler, true);
    window.addEventListener('keyup',    keyguardHandler, true);
    keyguardInstalled = true;
  }
  function uninstallKeyguard() {
    if (!keyguardInstalled) return;
    window.removeEventListener('keydown',  keyguardHandler, true);
    window.removeEventListener('keypress', keyguardHandler, true);
    window.removeEventListener('keyup',    keyguardHandler, true);
    keyguardInstalled = false;
  }

  // v0.7.216：Space 段落焦點卷動（仿 Readwise Reader）——實作在
  // content/space-scroll.js 的 NS.spaceScroll 模組（焦點段落指示條 + 門檻
  // 卷動 + rAF 動畫）。此 wrapper 負責 main.js 自有的 keyguard 順序
  // invariant：spaceScrollHandler 必須先於 keyguardHandler 註冊（keyguard
  // 對非 ESC 鍵 stopImmediatePropagation，晚註冊的同 phase listener 收不到
  // 事件）。各 enter 路徑在 installKeyguard 之前呼叫本 wrapper 天然滿足；
  // onChanged 把 ratio 從 0 動態改回正值時 sync 內新 install 的 listener 會
  // 排在 keyguard 後面——重掛 keyguard 把它推回隊尾。
  function syncSpaceScrollFromSettings(settings) {
    if (!NS.spaceScroll) return;
    // v0.7.227：翻頁模式啟動時停用 Space 段落卷動——文件已鎖垂直卷動，
    // Space 由 paged-mode.js 接手為「翻下一頁」。兩模組對同一個 Space 鍵
    // 是互斥事實，以 pagedMode installed 狀態作單一判定源。
    if (NS.pagedMode && NS.pagedMode.isInstalled()) {
      NS.spaceScroll.uninstall();
      return;
    }
    // v3.28.3（review 2026-12-26 R6-02）：編輯模式中不裝——suspendReaderInteractions 進編輯時拆掉了，但任何一次
    // 重套（翻頁模式暫停排的那次、編輯中改字級）都會經過這裡把它裝回來，Space 又變成捲一段。
    // 離開編輯時 restoreReaderInteractions 會再 sync 一次
    if (NS.editMode && typeof NS.editMode.isActive === 'function' && NS.editMode.isActive()) {
      NS.spaceScroll.uninstall();
      return;
    }
    const wasInstalled = NS.spaceScroll.isInstalled();
    NS.spaceScroll.sync(settings, NS.state.articleEl);
    if (!wasInstalled && NS.spaceScroll.isInstalled() && keyguardInstalled) {
      uninstallKeyguard();
      installKeyguard();
    }
  }

  // v1.7.62：閒置隱藏游標（idle-cursor.js）settings 同步 wrapper。模組本身只
  // 認 settings.idleCursorHide，「什麼時候該裝」的三個閱讀模式狀態條件收在這裡
  //（模組不讀 NS.state，維持可獨立 jsdom 測試）：
  //   - 沒在閱讀模式 → 拆（原站瀏覽時藏游標會嚇到人）
  //   - 影院模式 → 不裝（YouTube 播放器自己會在閒置時藏 controls 與游標）
  //   - 編輯模式進行中 → 拆（要靠 hover 指出雜訊段落，游標不見就沒法用）
  // onChanged 動態切換與退出編輯模式的還原都走同一支，單一資料源。
  function syncIdleCursorFromSettings(settings) {
    if (!NS.idleCursor) return;
    if (!NS.state.active || NS.state.cinemaActive ||
        (NS.editMode && NS.editMode.isActive())) {
      NS.idleCursor.uninstall();
      return;
    }
    NS.idleCursor.sync(settings);
  }

  // v0.7.227：翻頁模式（paged-mode.js）settings 同步 wrapper。與
  // syncSpaceScrollFromSettings 同款 keyguard 順序 invariant：模組的
  // keydown listener（←/→/Space 翻頁）必須先於 keyguardHandler 收到事件
  // （keyguard 對非 ESC 鍵 stopImmediatePropagation）——onChanged 動態開啟
  // 時新 listener 排在 keyguard 後面，重掛 keyguard 推回隊尾。
  // 2026-10-07 review D-1：uninstallOpts 轉給 pagedMode.sync → uninstall（設定切換
  // 路徑用 { deferScrollRestore: true } 關掉模組內的 rAF 捲回，捲動由 scheduleReapply
  // 以目前頁錨點接管——詳見該處註解）。
  function syncPagedModeFromSettings(settings, uninstallOpts) {
    if (!NS.pagedMode) return;
    const wasInstalled = NS.pagedMode.isInstalled();
    // v2.5.27：捲動 / 翻頁切換會整個重排，預覽層對應的位置不再成立，先關
    closeImageViewer();
    NS.pagedMode.sync(settings, NS.state.articleEl, uninstallOpts);
    if (!wasInstalled && NS.pagedMode.isInstalled() && keyguardInstalled) {
      uninstallKeyguard();
      installKeyguard();
    }
  }

  // v0.7.133：YouTube watch page 走 cinema mode 分支（不跑 cleaner/styler，改
  // 注入 player-fixed-center 的 CSS）。ESC listener 仍裝（讓使用者退出），**不**
  // install keyguard——YouTube 的 j/k/l/space/f/m 是 player 控制必備，攔下去會
  // 打殘觀影體驗（reader mode 才需要擋 Gmail j archive 那類）。獨立成 helper
  // 是為了 enterReaderMode body 不被撐大、keyguard.spec 等 forcing function 的
  // slice 假設仍能命中 settings.blockPageShortcuts 那段。
  function enterCinemaMode() {
    if (!NS.cinema) return false;
    // v0.7.143：cinema / borderless 互斥——使用者在 borderless 模式按 cinema 快速鍵
    // 視為「切換到 cinema」，先退掉 borderless 避免兩條 CSS 軸對 #movie_player 打架
    // （cinema 設 fixed center、borderless 設 fullscreen 全屏）。同樣 borderless
    // 入口也會 mutex 退掉 cinema。SPEC.md 從 v0.7.134「可同時開」改為 v0.7.143
    // 「單一 active」單軸設計。
    if (NS.borderless && NS.borderless.isActive && NS.borderless.isActive()) {
      NS.borderless.toggle();
    }
    const ok = NS.cinema.enter();
    if (!ok) return false;
    NS.state.active = true;
    NS.state.cinemaActive = true;
    NS.state.articleEl = null;
    NS.state.confidence = 1;
    window.removeEventListener('keydown', onEscKey, true);
    window.addEventListener('keydown', onEscKey, true);
    safeSendMessage({ type: NS.MSG.SET_ACTIVE_ICON, payload: { active: true } });
    return true;
  }

  // v0.8.149：通知翻譯擴充（Shinkansen）JRead 閱讀模式進入 / 退出，讓它在閱讀模式
  // 期間暫停每秒的 content guard reconcile。否則 guard 把 JRead 排版誤判成「譯文被
  // 覆蓋」、每秒重建被翻譯 articleEl 的子節點 → 畫面每秒閃一下（translate-first 才會、
  // 與 v0.8.131 標題被清同根因；2026-06-10 曾 WONTFIX，改以本握手根治）。閱讀卡片是
  // articleEl 本身、在 guard 管轄區內，無法像 v0.8.131 標題那樣挪到 articleEl 外閃避。
  // 跨 extension content script 用 DOM CustomEvent 溝通（與 JRead 觸發 Shinkansen 翻譯
  // 的 shinkansen-debug-request 同機制、已實證可跨 isolated world）。無 Shinkansen 時
  // 無 listener、純 no-op；只是一個 window event，零成本。
  function signalReaderModeToTranslator(active) {
    try {
      window.dispatchEvent(new CustomEvent('jread-reader-mode', { detail: { active: !!active } }));
    } catch (_) { /* dispatch 失敗不阻斷 reader 流程 */ }
  }

  // v2.5.14：翻頁模式的進場捲動同步——把 captureEnterScrollAnchor 的錨點換成真正的頁碼。
  //
  // 對應 bug：翻頁第 N 頁退出再進場不回第 N 頁（en.wikipedia Glass 390 寬第 4 頁 →
  // 第 11 頁、simonwillison 第 4 頁 → 第 7 頁）。根因：退出時 applyExitScrollAnchor 把
  // 原頁捲到第 N 頁的內容 → 再進場 captureEnterScrollAnchor 看到原頁已捲離文首、回
  // override → position-memory 以 override 為準、本機記錄（mode:'paged', page:N-1）不看；
  // 而 override 的 ratio 是「段落序號 ÷ 段落數」（還是清理前的段落數），翻頁模式拿它
  // 乘總頁數——段落長短不一（wiki 開頭一串短段落、表格、圖說）時差好幾頁。再退出
  // 時錯的頁又被寫回本機記錄。
  //
  // 修法（只在翻頁模組已裝好時；捲動模式的 override 原樣不動）：
  //   - 錨點段落實際落在哪一頁用量的（pagedMode.pageCoverageOf，與退出錨點同一套量法）
  //   - 本機記錄的頁若落在「原頁畫面上看得到的段落」涵蓋的頁範圍內，用本機記錄的頁
  //    （判定在 pagedMode.pickEnterPage）
  // 回傳的 entry 是 mode:'paged'＋pages＝目前總頁數，position-memory applyEntry 直接
  // 跳那一頁。
  // 量不到（錨點被 cleaner 藏掉且畫面上其他段落也量不到、API 不在）→ 回傳舊 override 的內容。
  //
  // v2.5.18：entry 多帶 locate()——「現在再量一次，錨點落在第幾頁」（同一套量法、同一個
  // pickEnterPage；量不到回 null）。進場當下量到的頁碼只對當下的版面：之後 0.3–1.5 秒
  // 錨點前面的內容還在變（wiki Taiwan 390 寬總頁數 304 → 261），舊做法在 1.2 秒二次
  // 對位時拿「頁碼 ÷ 總頁數」換算，落點差 5–15 頁。position-memory 在二次對位與之後每次
  // 翻頁版面重排時呼叫 locate()（使用者動過就不再呼叫，閘門在那邊）。locate 是函式、
  // 掛在只活在這次進場的 override 物件上——位置記憶存檔用的是 capture() 另外組的物件，
  // 不會把它寫進 storage。當下量不到也照樣帶（回舊 override 的複本＋locate）：晚一點
  // 量得到時就改用量的。
  function resolveEnterPagedOverride(anchor, refs, localEntry) {
    if (!anchor) return anchor;
    try {
      const pm = NS.pagedMode;
      if (!pm || !pm.isInstalled() || typeof pm.pageCoverageOf !== 'function' ||
          typeof pm.pickEnterPage !== 'function' || !refs || !refs.anchorEl) return anchor;
      const vis = Array.isArray(refs.visibleEls) ? refs.visibleEls : [];
      const els = [refs.anchorEl].concat(vis);
      const measure = () => {
        if (!pm.isInstalled()) return null;
        const p = pm.getPosition();
        if (!p || !(p.total >= 1)) return null;
        const covs = pm.pageCoverageOf(els);
        if (!covs) return null;
        const page = pm.pickEnterPage(covs[0], refs.anchorFrac, covs.slice(1), localEntry, p.total);
        return (page === null || page === undefined) ? null : { page, total: p.total };
      };
      const locate = () => {
        try { const m = measure(); return m ? m.page : null; } catch (_) { return null; }
      };
      const m = measure();
      if (!m) return Object.assign({}, anchor, { locate });
      return { mode: 'paged', page: m.page, pages: m.total, ratio: m.total > 1 ? m.page / (m.total - 1) : 0, locate };
    } catch (_) { return anchor; }
  }

  // v2.5.14：讀這一頁的本機位置記錄（只取翻頁模式的記錄），給 resolveEnterPagedOverride
  // 比對用。查法與 position-memory restore 相同（同一個 key、舊 key 相容、效期），零件
  // 全部取自 positionMemory 的匯出——**這是同一份事實的第二個讀取點**：restore 的查法
  // 改了這裡要跟著改。位置記憶停用（days=0）時不讀。storage 沒回應（iOS 偶發）時
  // 最多等 LOCAL_POS_READ_TIMEOUT_MS，逾時當作沒有記錄——不可讓進場卡在這裡。
  const LOCAL_POS_READ_TIMEOUT_MS = 300;
  async function readLocalPagedPosition(settings) {
    try {
      const PM = NS.positionMemory;
      if (!PM || typeof PM.isFresh !== 'function' || !(browser.storage && browser.storage.local)) return null;
      const days = PM.clampDays(settings && settings.positionMemoryDays);
      if (!(days > 0)) return null;
      const key = spaRouteKey(location.href);
      let timer = null;
      const v = await Promise.race([
        browser.storage.local.get({ [PM.STORAGE_KEY]: {} }),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), LOCAL_POS_READ_TIMEOUT_MS); })
      ]);
      if (timer) clearTimeout(timer);
      const map = (v && v[PM.STORAGE_KEY]) || null;
      if (!map) return null;
      const now = Date.now();
      const entry = map[key] || PM.legacyKeyMatch(map, key, now, days);
      return (PM.isFresh(entry, now, days) && entry.mode === 'paged') ? entry : null;
    } catch (_) { return null; }
  }

  // v0.8.37：三條 enter 路徑（generic / x-thread / fb-post）的共用收尾。
  // 歷史上三段 ~80% 重複且實際 drift 過（silent flag 只有 generic path 尊重、
  // v0.8.36 才補齊——同一份事實三實作的典型代價）。差異點只剩「容器怎麼來、
  // cleaner 跑不跑」，由各 caller 設定 state 後呼叫本函式統一收尾。
  // 順序不變（v0.7.233 定案）：captureScrollY（styler 注入 overflow hidden 前
  // 捕捉卷動位置）→ styler.apply → active → ESC listener（remove+add 防重複）
  // → syncPagedMode → syncSpaceScroll（依 pagedMode installed 讓位）→
  // keyguard（依 settings.blockPageShortcuts；註冊順序在 onEscKey 之後，同
  // 階段 listener 按註冊順序執行、ESC 先給 onEscKey）→ SET_ACTIVE_ICON。
  // v1.7.49：opts.enterScrollAnchor——generic path 進場前捕捉的原頁位置
  //（captureEnterScrollAnchor），交給 positionMemory 蓋過 storage 的上次位置。
  // x-thread / fb-post / reader 頁（enterFromContainer）是合成容器、無原頁
  // 捲動語意，不傳（undefined = 原行為）。
  function finalizeEnter(container, settings, opts) {
    // v1.0.21：記住此 session 是否要在退出時把原網頁捲回閱讀段落（退出流程沒有
    // settings 參數，進場時 stash）。預設 true，明確設 false 才關。
    NS.state.syncScrollOnExit = !(settings && settings.syncScrollOnExit === false);
    if (NS.pagedMode) NS.pagedMode.captureScrollY();
    noteAppliedSettings(settings); // review 2026-11-15 C-04：resume 重套比對用
    NS.state.originalStyles = NS.styler ? NS.styler.apply(container, settings) : null;
    NS.state.active = true;
    window.removeEventListener('keydown', onEscKey, true);
    window.addEventListener('keydown', onEscKey, true);
    syncPagedModeFromSettings(settings);
    syncSpaceScrollFromSettings(settings);
    syncIdleCursorFromSettings(settings);
    // v0.8.40：閱讀位置記憶——回復上次位置 + 開始追蹤。必須在 syncPagedMode
    // 之後（翻頁模組已 install、頁數已算好才能 goToPage）、installKeyguard
    // 之前（模組的 keydown listener 要先於 keyguard 收到翻頁鍵——keyguard 對
    // 非 ESC 鍵 stopImmediatePropagation）。urlKey 用 spaRouteKey（與 SPA
    // 導航偵測同一份 key 語意：錨點 hash 不分流、hash-router 分流）。
    // v2.1.0：opts.fallbackPosition——JReader 文章頁傳入的 Readwise 閱讀進度，
    // 本機沒記錄時才套（見 position-memory restore 註解）
    if (NS.positionMemory) {
      // v2.5.14：翻頁模式時把進場錨點換成真正的頁碼（見 resolveEnterPagedOverride）
      const entryOverride = opts ? resolveEnterPagedOverride(opts.enterScrollAnchor, opts.enterScrollRefs, opts.localPagedEntry) : undefined;
      NS.positionMemory.beginSession(spaRouteKey(location.href), settings, container,
        opts ? { entryOverride, fallbackEntry: opts.fallbackPosition, onPosition: opts.onPosition, startAtTop: opts.startAtTop } : undefined);
    }
    if (!settings || settings.blockPageShortcuts !== false) {
      installKeyguard();
    } else {
      uninstallKeyguard();
    }
    safeSendMessage({ type: NS.MSG.SET_ACTIVE_ICON, payload: { active: true } });
    // v0.8.149：閱讀模式已就緒，叫翻譯擴充暫停 content guard（防每秒閃動）
    signalReaderModeToTranslator(true);
    return true;
  }

  // v0.7.135：X / Twitter status 頁走合成 reader 容器分支。detector 短路回
  // isXThread=true 時呼叫 NS.xThread.enter() 在 body 開頭注入合成 `<article
  // data-jread-x-reader>`，後續 cleaner / styler / Readwise / keyguard / ESC
  // 流程都對這個合成容器跑——所以這分支只是「在跑 cleaner/styler 之前先建容器」，
  // 退出時除了走 styler.restore / cleaner.restore 之外多 remove 合成容器。
  // 進場途中的 await 回來後，頁面還是不是進場當下那一頁（R6-05）
  function enterWentStale(routeBefore, container) {
    return spaRouteKey(location.href) !== routeBefore || !container || !container.isConnected;
  }
  // detect() 走 shadow DOM fallback 時會把文章複本掛到 body；進場中途放棄時要收掉（R6-05）
  function dropDetectArtifacts() {
    try { document.querySelectorAll('[data-jread-shadow-replica="1"]').forEach((r) => r.remove()); } catch (_) { /* noop */ }
  }

  async function enterXThreadMode(opts) {
    // v0.8.36：尊重 silent flag（v0.7.155 漏網——x.com 是 SPA，路由變化
    // silent 重進在容器偵測失敗時不該彈錯誤 toast）
    const silent = !!(opts && opts.silent);
    if (!NS.xThread) return false;
    const container = NS.xThread.enter();
    if (!container) {
      if (!silent) showToast(_t('此頁無法偵測主推文'), 'error');
      return false;
    }
    const routeBefore = spaRouteKey(location.href);
    const settings = await getSettings();
    // v3.28.6（review 2026-12-26 R6-05）：await 之後重驗（generic 路徑 v1.7.41 就有，這兩條合成容器
    // 路徑漏了）。空窗裡 SPA 換頁時不對舊貼文的合成容器完成進場
    if (enterWentStale(routeBefore, container)) {
      try { NS.xThread.exit(); } catch (_) { /* noop */ }
      return false;
    }
    NS.state.articleEl = container;
    NS.state.confidence = 1;
    // v1.6.27：與 generic path 同款累加器模式（rollback 缺口修法）
    const xHiddenEls = [];
    NS.state.hiddenEls = xHiddenEls;
    if (NS.cleaner) NS.cleaner.clean(container, { out: xHiddenEls });
    if (NS.xThread && typeof NS.xThread.injectAuthorHeaders === 'function') {
      NS.xThread.injectAuthorHeaders();
    }
    // X 是 keyboard-shortcut-heavy 站（j/k 換推文、l 點讚、r reply 等），跟
    // reader mode 純閱讀完全衝突——finalizeEnter 內的 keyguard 攔截。
    return finalizeEnter(container, settings);
  }

  // v0.7.157：Facebook permalink post 走合成 reader 容器分支。fb-post.js 找
  // 到主貼文 wrapper 後 clone 進 `<article data-jread-fb-reader>` 注入 body
  // 開頭，後續 cleaner / styler 流程沿用。FB 跟 X 同樣 keyboard-shortcut-heavy
  // （j/k 換貼文等），install keyguard 攔截。
  async function enterFbPostMode(opts) {
    // v0.8.36：尊重 silent flag（理由見 enterXThreadMode 同位置註解）
    const silent = !!(opts && opts.silent);
    if (!NS.fbPost) return false;
    // v0.7.204 photo page：先點「查看更多」展開截斷文字，等 React re-render
    if (NS.fbPost.expandSeeMore && NS.fbPost.expandSeeMore()) {
      await new Promise(function (r) { setTimeout(r, 500); });
    }
    const container = NS.fbPost.enter();
    if (!container) {
      if (!silent) showToast(_t('此頁無法偵測主貼文'), 'error');
      return false;
    }
    const routeBefore = spaRouteKey(location.href);
    const settings = await getSettings();
    if (enterWentStale(routeBefore, container)) {
      try { NS.fbPost.exit(); } catch (_) { /* noop */ }
      return false;
    }
    NS.state.articleEl = container;
    NS.state.confidence = 1;
    // FB 合成容器跳過 cleaner.clean——fb-post.js pruneReaderClone 已做精準清理
    // （留言 / button / placeholder / reactions metadata），通用 cleaner 對 FB
    // 巢狀 emotion-hash DIV 結構過於激進、會把主貼文文字 wrapper 也誤殺
    // （probe 實證：cleaner 在 reader card 內把含「川普」1741 字 wrapper 標
    // data-jread-hidden=1）。
    NS.state.hiddenEls = [];
    return finalizeEnter(container, settings);
  }

  // v1.0.22：Readwise Reader 整合——reader.html（擴充自有頁）自建 article 容器
  // （內容來自 Reader API 的 html_content），走與 x-thread / fb-post 同款「繞過
  // detector → finalizeEnter」路徑，重用真 styler + positionMemory（單一資料源，
  // 不另造排版）。container 已是 Readwise 清乾淨的主文，跳過通用 cleaner
  // （hiddenEls=[]，比照 enterFbPostMode——通用 cleaner 為 live web DOM 雜訊調校，
  // 對乾淨文章 HTML 會過度修剪）。reader-app.js 建好 container 後直接呼叫。
  // 2026-10-07 review C-22 / F-3：四條 enter 路徑中唯一沒包容錯的一條。
  // finalizeEnter 內 styler.apply（Readwise 任意 HTML：表格 / 深巢狀 / 奇異
  // attr）中途 throw 時 NS.state.active 停在 false、articleEl 已設、keyguard /
  // ESC / positionMemory 沒裝——而 reader 頁的退出語意全靠 exitReaderMode →
  // NS.onReaderExit，`!active` guard 讓這個 hook 永遠走不到：使用者卡在裸文章、
  // 沒有訊息、ESC / 懸浮按鈕都無聲。比照 enterReaderModeImpl（v0.8.36）：catch
  // 內走 exitReaderModeImpl 還原半套 state（對部分設定的 state 安全）、回 false
  // 讓呼叫端（reader-article.js）顯示失敗文案與回 feed 連結。
  // v2.1.0：opts.fallbackPosition 透傳給 finalizeEnter（Readwise 閱讀進度）
  async function enterFromContainer(container, opts) {
    if (!container) return false;
    const settings = await getSettings();
    NS.state.articleEl = container;
    NS.state.confidence = 1;
    NS.state.hiddenEls = [];
    try {
      // v2.5.0：opts.onPosition 同樣透傳（JReader 把閱讀位置寫回 Readwise）
      // v3.26.3：opts.startAtTop 透傳（已讀完的文章從頭開始，見 position-memory restore）
      return finalizeEnter(container, settings, { fallbackPosition: opts && opts.fallbackPosition, onPosition: opts && opts.onPosition, startAtTop: opts && opts.startAtTop });
    } catch (err) {
      console.warn('[JRead] reader 頁套用版型失敗，還原半套狀態：', err);
      try { exitReaderModeImpl(); } catch (_) { /* 還原失敗：console 已有訊號 */ }
      return false;
    }
  }

  // v0.7.143：in-flight guard 防快速雙擊快速鍵造成的 race。
  // enterReaderMode 是 async（有 await getSettings），中間時間窗若第二次 toggle
  // 進來會看到 NS.state.active 還是 false、再跑一次 enterReaderMode——
  // NS.state.hiddenEls + originalStyles 被第二輪 snapshot 蓋掉，第一輪 hide 的
  // 元素永遠回不來。
  // v0.8.37：移除 exitInFlight 死 guard——exitReaderModeImpl 全同步、flag 在
  // 同一個 task 內 set→clear，沒有任何 async gap 能讓第二個呼叫觀察到 true
  // （enterReaderMode 開頭的 `|| exitInFlight` 同理永 false）。
  let enterInFlight = false;

  async function enterReaderMode(opts) {
    if (enterInFlight) return false;
    enterInFlight = true;
    try {
      return await enterReaderModeImpl(opts);
    } finally {
      enterInFlight = false;
    }
  }

  async function enterReaderModeImpl(opts) {
    // v0.7.155：silent flag — auto-enable 網域命中後 caller 沒主動按鈕、偵測
    // 失敗彈「此頁無法偵測主文」反而干擾。手動 toggle / 快速鍵走 opts 預設 falsy
    // 路徑，行為不變。
    const silent = !!(opts && opts.silent);
    // v0.8.36：detect() 會做 DOM mutation（shadow replica appendChild / inject
    // H1），throw 時半套 artifacts 留在頁面（replica 是可見的文章複本）。包
    // try/catch、失敗走 exitReaderModeImpl 清乾淨（該函式無 active guard、
    // 對未設定的 state 各步驟都安全 no-op）。
    let result;
    try {
      result = NS.detector && NS.detector.detect();
    } catch (err) {
      console.warn('[JRead] detector.detect() 失敗，清理半套 artifacts：', err);
      try { exitReaderModeImpl(); } catch (_) { /* 清理失敗：console 已有訊號 */ }
      if (!silent) showToast(_t('此頁無法偵測主文'), 'error');
      return false;
    }
    if (!result) {
      if (!silent) showToast(_t('此頁無法偵測主文'), 'error');
      return false;
    }
    // v0.8.36：detect 成功後的 enter pipeline 整段包 try/catch。舊行為：cleaner
    // / styler 中途 throw → NS.state.active 停在 false → exitReaderMode() 開頭
    // 的 !active guard 直接 no-op——已 hide 的元素 / shadow replica / injected
    // H1 全部永遠無法還原（使用者只能 reload）；rejection 沿 onMessage 的
    // async IIFE 上傳，sendResponse 懸空。改成 catch 內走完整 exit 流程還原
    // 半套狀態（exitReaderModeImpl 無 active guard，對部分設定的 state 安全）。
    // v0.8.36：silent flag 同時傳進 x-thread / fb-post 分支（v0.7.155 漏網
    // ——x.com 本身是 SPA，路由變化 silent 重進在偵測失敗時會彈錯誤 toast）。
    try {
      if (result.isYouTubeCinema) {
        return enterCinemaMode();
      }
      if (result.isXThread) {
        return await enterXThreadMode(opts);
      }
      if (result.isFbPost) {
        return await enterFbPostMode(opts);
      }
      return await enterGenericReaderMode(result, silent);
    } catch (err) {
      console.warn('[JRead] 進入閱讀模式失敗，還原半套狀態：', err);
      try { exitReaderModeImpl(); } catch (_) { /* 還原失敗：console 已有訊號 */ }
      if (!silent) showToast(_t('此頁無法啟用閱讀模式'), 'error');
      return false;
    }
  }

  async function enterGenericReaderMode(result, silent) {
    void silent; // generic path 目前無 toast；參數保留語意對齊三分支
    const settings = await getSettings();
    // v1.7.41（M2）：await 期間 SPA 真導航會把 result.el 從 DOM 拆掉——
    // onSpaRouteChange 在這個空窗看到 active=false 判定無事並更新 _spaLastUrl，
    // await 回來後若照跑會對 disconnected 元素完成整套 enter：active=true 但
    // 畫面沒有卡片，800ms 輪詢也不會修正（URL 已被記成「處理過」）。與
    // scheduleReapply 的 isConnected guard 同款慣例。
    if (!result.el || !result.el.isConnected) { dropDetectArtifacts(); return false; }
    // v2.5.14：翻頁模式進場要拿本機位置記錄與原頁位置比對（resolveEnterPagedOverride）。
    // 放在捕捉錨點之前讀——「捕捉 → cleaner.clean」之間不可再插 await。讀完同樣要
    // 重驗 isConnected（與上面 getSettings 的空窗同一個理由）
    const localPagedEntry = (settings && settings.pagedMode === true)
      ? await readLocalPagedPosition(settings) : null;
    if (!result.el.isConnected) { dropDetectArtifacts(); return false; }
    NS.state.articleEl = result.el;
    NS.state.confidence = result.confidence;
    // v1.7.49：進場捲動同步——必須趁 cleaner.clean 還沒動幾何時捕捉（見函式註解）
    let enterScrollAnchor = null;
    const enterScrollRefs = {};
    try { enterScrollAnchor = captureEnterScrollAnchor(result.el, enterScrollRefs); } catch (_) { /* 捕捉失敗不阻斷 enter */ }
    // v1.7.13：multi-block 文章——把 detector 識別的接續兄弟區塊移進 articleEl
    // （必須先於 cleaner.clean：區塊進了 articleEl，cleaner 視為主文內容、不再
    // 整塊 hide；區塊內的雜訊仍受 in-article 規則處理）。累加器先掛 state 再
    // 交給 detector 邊移邊登記——中途 throw 時上層 catch 走 exitReaderModeImpl
    // 照樣逐筆移回（對齊 v1.6.27 hiddenEls 教訓）。
    const absorbedSiblings = [];
    NS.state.absorbedSiblings = absorbedSiblings;
    if (NS.detector && typeof NS.detector.absorbContinuationSiblings === 'function' &&
        Array.isArray(result.continuationEls) && result.continuationEls.length > 0) {
      NS.detector.absorbContinuationSiblings(result.el, result.continuationEls, absorbedSiblings);
    }
    // promotedFrom + promotedTitleHead 傳給 cleaner 做 narrowPromotedSiblings
    // （v0.7.12 ebc 深層 single-child wrapper 修法 + v0.7.21 Stratechery h2
    // post-title 白名單保護，讓 WordPress block theme h2 不被 narrow 誤殺）
    // v1.6.27 rollback 缺口修法：累加器先掛上 state 再交給 cleaner 邊做邊
    // 登記——clean 中途 throw 時 state.hiddenEls 已有做過的每一筆，上層 catch
    // 走 exitReaderModeImpl 照樣逐筆還原（舊寫法「做完才賦值」炸掉時清單
    // 交不出去、已 hide 的元素永遠掛著）。
    const hiddenEls = [];
    NS.state.hiddenEls = hiddenEls;
    if (NS.cleaner) NS.cleaner.clean(result.el, {
      promotedFrom: result.promotedFrom,
      promotedTitleHead: result.promotedTitleHead,
      out: hiddenEls
    });
    // v0.7.87：cleaner 跑完後才 promote 主標——cleaner 已 hide hidden h1-h4
    // 後，articleEl 內若無 visible heading，找等同 og:title 的 text element
    // 加 attribute + inline 大字 style（newtalk.tw 主標寫在 p.name 等非 h1-h4
    // tag 的場景）。需要 cleaner 先跑，guard 才能正確識別「visible heading」。
    if (NS.detector && typeof NS.detector.markPromotedTitleIfMissing === 'function') {
      NS.detector.markPromotedTitleIfMissing(result.el);
    }
    const container = result.el;
    return finalizeEnter(container, settings, { enterScrollAnchor, enterScrollRefs, localPagedEntry });
  }

  // v2.5.27：關圖片預覽（立即、不做淡出）。宿主掛在 <html>、不屬於 styler / cleaner
  // 的還原範圍，退出閱讀模式或切換捲動 / 翻頁時不關就會留在畫面上。
  function closeImageViewer() {
    try { if (NS.imageViewer) NS.imageViewer.close(true); } catch (_) { /* noop */ }
  }

  function exitReaderMode() {
    if (!NS.state.active) return;
    closeImageViewer(); // v2.5.27：含 reader.html「回 feed」在內的任何退出路徑
    // v1.0.22：reader.html（擴充自有頁）的退出語意是「回 feed」，不是把版型從
    // 合成 article 剝掉留下裸文章。reader-app.js 進文章時設 NS.state.readerHostPage
    // = true + NS.onReaderExit（導回 reader.html feed）。對一般內容頁惰性
    // （flag 預設未設、hook 不存在）。ESC / floating-icon 短按都會走到這裡。
    if (NS.state.readerHostPage && typeof NS.onReaderExit === 'function') {
      NS.onReaderExit();
      return;
    }
    exitReaderModeImpl();
  }

  // v1.0.21：退出捲動同步——抓「目前閱讀段落」的真實 DOM 節點，退出還原雜訊後
  // 把原網頁捲回該節點（否則退出停在原站開頭附近：主文 card 留在原文件流、雜訊
  // 只是被隱藏，還原後版面變高、原 scrollTop 對到的內容偏移）。錨點段落是
  // articleEl 內的真實節點、styler/cleaner.restore 不移除它，故還原後仍可量測。
  // 必須在 spaceScroll.uninstall 之前呼叫——uninstall 清掉 focusedBlock，之後抓
  // 只能退 firstVisibleBlock。與閱讀位置記憶共用同一份「正在讀哪段」事實。
  // 翻頁模式（v1.6.8）：改走 pagedMode.captureExitAnchor——逐 text node/替換
  // 元素的 Range fragment rect（scrollLeft=0 下量）建頁碼覆蓋對映，取目前頁
  // 第一個內容節點。舊三法失準的根因是 element bounding rect 對跨欄 block 回
  // as-if-unfragmented 聯集；fragment line box 量法與頁數計算（v0.7.231）同款、
  // 兩引擎實證可靠。回傳可能是 text node（applyExitScrollAnchor 以 Range 量）。
  function captureExitScrollAnchor() {
    if (!NS.state.syncScrollOnExit || !NS.state.articleEl) return null;
    if (NS.pagedMode && NS.pagedMode.isInstalled()) {
      return typeof NS.pagedMode.captureExitAnchor === 'function'
        ? NS.pagedMode.captureExitAnchor() : null;
    }
    if (!NS.spaceScroll || typeof NS.spaceScroll.currentAnchor !== 'function') return null;
    const a = NS.spaceScroll.currentAnchor(NS.state.articleEl);
    return a && a.el ? a.el : null;
  }

  // v1.7.49：進場捲動同步（exit anchor 的鏡像）——使用者已在原頁讀到一半才開
  // 閱讀模式時，reader 應接續原頁當下位置，而不是 position memory 的上次位置
  //（Readwise Reader 這類「平常不開 JRead 讀」的站，兩者長期脫鉤；Jimmy
  // 2026-08-06 回報進場位置不同步）。量測全用 viewport 幾何
  //（getBoundingClientRect），與原頁捲動主體是 window 還是內部 overflow 容器
  // 無關。必須在 cleaner.clean 之前呼叫——雜訊 hide 後主文 block 幾何整體
  // 位移，viewport 內可見的 block 就不再是使用者讀到的那塊。
  // 回傳 position-memory entry 形狀（{ mode:'scroll', blockIndex, blockText,
  // ratio }），餵 beginSession 的 entryOverride 走既有 applyEntry 對映
  //（scroll 模式 signature 對位、翻頁模式 ratio 近似頁）。
  // 第一個可見 block 是 index 0（文首仍可見）回 null——沒捲離文首，讓
  // position memory 照舊恢復上次跨 session 位置。
  // v2.5.17：文首若是一串釘在畫面上的區塊（fixed / sticky），判定時跳過，見函式內註解。
  // v2.5.14：refs（選填）——同一次掃描順手帶出元素本身，給翻頁模式把錨點換成真正的
  // 頁碼（resolveEnterPagedOverride）：anchorEl 錨點段落、anchorFrac 它已捲過頂端的
  // 比例、visibleEls 畫面上看得到的段落（上限 ENTER_VISIBLE_CAP 個）。回傳的 entry
  // 不變。
  const ENTER_VISIBLE_CAP = 80;
  // v2.5.17：這個區塊（自己或 articleEl 以內的祖先）是不是釘在畫面上——
  // position: fixed / sticky。釘住的區塊 rect 永遠在視窗內，不代表讀到哪。
  // 結構判定、不看 class。量不到（測試替身、detached）一律當作沒釘住。
  function isPinnedBlock(el, articleEl) {
    try {
      if (typeof window.getComputedStyle !== 'function') return false;
      for (let cur = el; cur && cur.nodeType === 1 && cur !== articleEl; cur = cur.parentElement) {
        const pos = window.getComputedStyle(cur).position;
        if (pos === 'fixed' || pos === 'sticky') return true;
      }
    } catch (_) { /* 量不到當作沒釘住 */ }
    return false;
  }
  function captureEnterScrollAnchor(articleEl, refs) {
    if (!articleEl || !NS.spaceScroll || typeof NS.spaceScroll.getBlocks !== 'function') return null;
    let blocks;
    try { blocks = NS.spaceScroll.getBlocks(articleEl); } catch (_) { return null; }
    if (!blocks || blocks.length < 2) return null;
    // v2.5.17：排在所有內容之前、釘在畫面上的區塊不算數（isPinnedBlock）。
    // en.wikipedia 窄版（390 / 420 寬）捲離文首後，Vector 的目錄下拉選單變成
    // position: fixed、它的 <h2>Contents</h2> 是第 0 個 block、rect 永遠在視窗內 →
    //「第一個看得到的是第 0 個」→ 被當成沒捲動、回 null，進翻頁永遠停在第 1 頁。
    // 只跳過「前面還沒出現過一般區塊」的那一串（leading）：後面才出現的釘住區塊
    //（1280 寬 wiki 的 sticky 側欄）照舊——那條路目前靠 visibleEls 備援落在對的頁，
    // 這輪不動。沒有釘住區塊的頁，判定與舊版逐值相同（null ⇔ 第一個看得到的是第 0 個）。
    let firstVisible = -1;
    let sawFlowBlock = false; // 第一個看得到的區塊之前，有沒有一般（沒釘住）的區塊
    for (let i = 0; i < blocks.length; i++) {
      if (!sawFlowBlock && isPinnedBlock(blocks[i], articleEl)) continue;
      const r = blocks[i].getBoundingClientRect();
      if (r.bottom > 0 && r.width > 0 && r.height > 0) { firstVisible = i; break; }
      sawFlowBlock = true;
    }
    if (firstVisible < 0 || !sawFlowBlock) return null;
    // 從第一個可見 block 起找第一個有文字的（純圖 figure 跳過——signature
    // 對映需要文字；讀者停在整屏圖上時取圖後第一段，偏差一屏內可接受）
    for (let i = firstVisible; i < blocks.length; i++) {
      const r = blocks[i].getBoundingClientRect();
      if (r.bottom <= 0 || r.width <= 0 || r.height <= 0) continue;
      const text = (blocks[i].textContent || '').trim();
      if (text.length < 4) continue;
      if (refs) {
        refs.anchorEl = blocks[i];
        refs.anchorFrac = r.top < 0 ? Math.min(1, -r.top / r.height) : 0;
        const vh = window.innerHeight || 0;
        const vis = [];
        for (let k = firstVisible; k < blocks.length && vis.length < ENTER_VISIBLE_CAP; k++) {
          const rr = blocks[k].getBoundingClientRect();
          if (rr.width <= 0 || rr.height <= 0 || rr.bottom <= 0) continue;
          if (rr.top >= vh) break;
          vis.push(blocks[k]);
        }
        refs.visibleEls = vis;
      }
      return {
        mode: 'scroll',
        blockIndex: i,
        blockText: text,
        ratio: i / Math.max(1, blocks.length - 1)
      };
    }
    return null;
  }

  // v1.6.8：anchor 的還原後 viewport top。翻頁模式的 anchor 是 text node——
  // 必以自身 Range rect 量，不可退 parentElement（巨型單一容器站的 parent 高
  // 數萬 px、rect.top = 文首，probe 實證假綠燈）；取第一個可見 line box 的 top。
  function exitAnchorRectTop(target) {
    if (target.nodeType === 3) {
      try {
        const range = document.createRange();
        range.selectNodeContents(target);
        for (const r of range.getClientRects()) {
          if (r.width > 0 && r.height > 0) return r.top;
        }
        return range.getBoundingClientRect().top;
      } catch (e) { return 0; }
    }
    return target.getBoundingClientRect().top;
  }

  // v1.7.49：退出捲回的目標 scroller——原頁的捲動主體不一定是 window。
  // Readwise Reader 這類 SPA 把文章放在 overflow:auto 的內部容器捲、window 恆
  // 在 0，對 document.scrollingElement scrollTo 是 no-op、退出永遠停在文首。
  // 通則：沿 anchor 祖先鏈找第一個「overflowY 可捲且內容真的溢出」的容器；
  // 找不到退回 document.scrollingElement（一般 window 捲動站，行為不變）。
  function exitScrollContainerOf(target) {
    let cur = target.nodeType === 3 ? target.parentElement : target;
    cur = cur && cur.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      try {
        const cs = getComputedStyle(cur);
        if (/(auto|scroll|overlay)/.test(cs.overflowY) &&
            cur.scrollHeight > cur.clientHeight + 1) {
          return cur;
        }
      } catch (_) { /* getComputedStyle 異常（detached 等）：跳過這層 */ }
      cur = cur.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  // v1.0.21：原站版面已完全還原——把原網頁捲到退出前讀到的段落（節點仍在 DOM）。
  // v1.7.49：scroller 改由 exitScrollContainerOf 判定；內部容器時 rectTop 換算
  // 成相對容器頂端、viewport 高改用容器 clientHeight（document.scrollingElement
  // 的 getBoundingClientRect().top 在已捲動時是負值，不可套同一式）。
  function applyExitScrollAnchor(el) {
    if (!el || !el.isConnected) return;
    const scroller = exitScrollContainerOf(el);
    if (!scroller) return;
    const rectTop = exitAnchorRectTop(el);
    const isDoc = scroller === (document.scrollingElement || document.documentElement);
    const relTop = isDoc ? rectTop : rectTop - scroller.getBoundingClientRect().top;
    const viewH = isDoc ? window.innerHeight : scroller.clientHeight;
    const top = NS.positionMemory
      ? NS.positionMemory.computeExitScrollTop(scroller.scrollTop, relTop, viewH)
      : Math.max(0, scroller.scrollTop + relTop - viewH * 0.12);
    scroller.scrollTo(0, top);
  }

  // 2026-10-07 review D-1：翻頁 → 捲動設定切換後，把 reader 捲動版面捲到剛才讀到
  // 的那一頁（anchor 是 pagedMode.captureExitAnchor 回的 text node / 替換元素，
  // 與真退出共用 applyExitScrollAnchor；量不到錨點時以頁碼比例近似）。必須在
  // syncSpaceScrollFromSettings 之前呼叫——焦點條要錨在捲完的位置。
  function applyPagedSwitchScroll(anchor, ratio) {
    try {
      if (anchor && anchor.isConnected) { applyExitScrollAnchor(anchor); return; }
      const sc = document.scrollingElement || document.documentElement;
      if (!sc) return;
      const maxTop = Math.max(0, sc.scrollHeight - window.innerHeight);
      if (maxTop > 0 && ratio > 0) window.scrollTo(0, Math.round(maxTop * Math.min(1, ratio)));
    } catch (_) { /* 捲動失敗不阻斷 reapply */ }
  }

  function exitReaderModeImpl() {
    // v1.7.39：退出路徑逐段容錯。enter pipeline 已在 v0.8.36 整段 try/catch
    //（中途 throw 留半套 artifacts），exit 是同型風險的鏡像缺口：styler /
    // cleaner restore 任一 throw 時 state.active 卡 true、ESC listener 已拆、
    // 再 toggle 又走 exit 再炸——wedge 到使用者只能 reload 自救。改成單段失敗
    // console.warn + 跳過、其餘還原照跑、結尾 state 清理無條件執行。
    const safeStep = (fn) => {
      try { fn(); } catch (err) {
        try { console.warn('[JRead] exit 還原步驟失敗，跳過：', err); } catch (_) { /* noop */ }
      }
    };
    // v0.8.149：退出閱讀模式——恢復翻譯擴充的 content guard（任一退出路徑都送、
    // idempotent；Shinkansen 端未暫停時設 false 無副作用）。
    safeStep(() => signalReaderModeToTranslator(false));
    // v0.8.108：先拆編輯模式（silent：reader teardown 自己會還原 interaction
    // layer + cleaner.restore 還原手動隱藏的元素，不需 editMode 的 onExit 再
    // 裝回 keyguard 等）。必須在 cleaner.restore 之前——只移除編輯 UI / listener，
    // 手動隱藏的記錄續留 NS.state.hiddenEls 由下方 cleaner.restore 一併還原。
    if (NS.editMode && NS.editMode.isActive()) {
      try { NS.editMode.exit(true); } catch (_) { /* 拆 UI 失敗不阻斷退出 */ }
    }
    // v0.8.40：先 flush 閱讀位置記憶——必須在 pagedMode.uninstall（頁碼歸零）
    // 與 styler.restore（捲動位置還原成原站排版）之前，位置此刻才有效。
    // 未開始 session（cinema / 停用 / enter 失敗 rollback）時 no-op。
    safeStep(() => { if (NS.positionMemory) NS.positionMemory.endSession(); });
    // v1.0.21：退出捲動同步——還原前先抓閱讀段落（detail + 為何在 uninstall 前見函式）
    let exitScrollAnchorEl = null;
    safeStep(() => { exitScrollAnchorEl = captureExitScrollAnchor(); });
    // v0.7.101：移除 ESC keydown listener（避免 reader mode 關閉後 ESC 仍被攔）
    window.removeEventListener('keydown', onEscKey, true);
    // v0.7.131：一律拆掉 keyguard（即使先前 settings 是 false 也保險呼叫）
    uninstallKeyguard();
    // v0.7.216：一律拆掉 Space 段落焦點卷動（listener + 指示條 + 進行中動畫）
    safeStep(() => { if (NS.spaceScroll) NS.spaceScroll.uninstall(); });
    // v1.7.62：一律拆掉閒置隱藏游標（listener + timer + 注入 CSS + attribute）——
    // 漏拆的話原站瀏覽時游標會憑空消失，是使用者救不回來的狀態。cinema 分支在
    // 下方提早 return，故必須排在它之前。
    safeStep(() => { if (NS.idleCursor) NS.idleCursor.uninstall(); });
    // v0.7.227：一律拆掉翻頁模式（listener + 頁碼指示）。必須在 styler.restore
    // 之前呼叫。resetPosition：退出 reader mode = 閱讀 session 結束，下次進入
    // 從第一頁起。
    // v1.7.41（P3b）：savedScrollY 還原改由本函式在 styler.restore 之後**同步**
    // 執行（deferScrollRestore 拿回 y）——舊版 uninstall 內排 rAF，背景分頁 rAF
    // 被 throttle / 凍結（v0.8.84 教訓），晚到的 scrollTo 會打在還原後的新狀態上。
    let pagedExitScrollY = 0;
    safeStep(() => {
      if (NS.pagedMode) {
        pagedExitScrollY = NS.pagedMode.uninstall({ deferScrollRestore: true }) || 0;
        NS.pagedMode.resetPosition();
      }
    });
    // v0.7.133：cinema mode 走獨立 restore 路徑（沒有 cleaner/styler 副作用要還原）
    if (NS.state.cinemaActive) {
      safeStep(() => { if (NS.cinema) NS.cinema.exit(); });
      NS.state.cinemaActive = false;
      NS.state.active = false;
      NS.state.articleEl = null;
      NS.state.confidence = 0;
      safeSendMessage({ type: NS.MSG.SET_ACTIVE_ICON, payload: { active: false } });
      return;
    }
    safeStep(() => { if (NS.styler) NS.styler.restore(NS.state.articleEl, NS.state.originalStyles); });
    // v1.7.41（P3b）：styler.restore 已移除 overflow hidden、文件恢復可捲動——進場前
    // 卷動位置（pagedExitScrollY）的同步還原原本排在這裡；2026-10-07 review D-6 搬到
    // 最末段與 applyExitScrollAnchor 合為一步（見下），理由：anchor 可能在後面的
    // 注入標題移除段才失效，fallback 用不用要在那一刻判定；且 cleaner.restore 之後
    // 文件才回到原站高度，先捲會被還沒長回來的短文件 clamp。
    safeStep(() => { if (NS.cleaner) NS.cleaner.restore(NS.state.hiddenEls); });
    // v1.7.13：把 multi-block 吸收的接續兄弟區塊移回原位。必須在 styler /
    // cleaner restore 之後——restore 作用於「區塊仍在 articleEl 內」的狀態，
    // 先移回會讓 in-article 還原漏掉這些節點。
    safeStep(() => {
      if (NS.detector && typeof NS.detector.restoreAbsorbedSiblings === 'function') {
        NS.detector.restoreAbsorbedSiblings(NS.state.absorbedSiblings);
      }
    });
    NS.state.absorbedSiblings = [];
    // v0.7.86：移除 detector shadow-DOM fallback 建立的 light DOM 替身。
    // 替身是 deepClone 出來的、原 shadow content 不動，移除替身後原站視覺
    // 完全還原。多個替身（理論上不該發生，但保險）一起清。
    safeStep(() => {
      const replicas = document.querySelectorAll('[data-jread-shadow-replica="1"]');
      replicas.forEach(r => r.remove());
    });
    // v0.7.88：移除 detector inject 的 H1（data-jread-injected-title）
    // + restore 原 promoted-title-source 元素的 display（detector hide 它
    // 避免標題重複）+ 清原元素的 attribute。
    // 2026-10-07 review C-11：這三段原本是 exit 流程裡唯一裸跑的 DOM 寫入
    //（v1.7.39 safeStep 漏包）——站方以 CSSOM 鎖住的元素 setProperty 一 throw，
    // 後面的 xThread / fbPost 容器移除、捲回、state 清理整段跳過 → wedge。
    // 各自包 safeStep，與其餘還原步驟同一條容錯政策。
    safeStep(() => {
      document.querySelectorAll('[data-jread-injected-title="1"]').forEach(el => el.remove());
    });
    safeStep(() => {
      document.querySelectorAll('[data-jread-promoted-title-source="1"]').forEach(el => {
        el.removeAttribute('data-jread-promoted-title-source');
        // v1.7.41（D5）：detector hide 時 snapshot 過原 inline display（站方 JS 設過
        // `style="display:flex"` 之類）→ 寫回原值；沒 snapshot（原本無 inline display）
        // 才 removeProperty。舊版一律 removeProperty 會把站方 inline 值洗掉、退出後
        // 原頁被永久改變（違反「退出完全還原」不變式；cleaner hide() 一直有 snapshot）。
        if (el.style && typeof el.style.removeProperty === 'function') {
          const prev = el.getAttribute('data-jread-prev-display');
          if (prev !== null && typeof el.style.setProperty === 'function') {
            el.style.setProperty('display', prev, el.getAttribute('data-jread-prev-display-priority') || '');
          } else {
            el.style.removeProperty('display');
          }
        }
        el.removeAttribute('data-jread-prev-display');
        el.removeAttribute('data-jread-prev-display-priority');
      });
    });
    safeStep(() => {
      document.querySelectorAll('[data-jread-promoted-title="1"]').forEach(el => {
        el.removeAttribute('data-jread-promoted-title');
      });
    });
    // v0.7.135：清掉 X / Twitter 合成 reader 容器（NS.xThread.enter() 注入的
    // [data-jread-x-reader]）。styler / cleaner 已 restore 過了，容器自身只是
    // 包裝體、直接 remove 不影響原 X DOM。
    safeStep(() => {
      if (NS.xThread && typeof NS.xThread.exit === 'function') {
        NS.xThread.exit();
      }
    });
    // v0.7.157：清掉 Facebook permalink 合成 reader 容器
    safeStep(() => {
      if (NS.fbPost && typeof NS.fbPost.exit === 'function') {
        NS.fbPost.exit();
      }
    });
    // v1.0.21：原站版面已完全還原——捲回退出前讀到的段落。
    // 2026-10-07 review D-6：anchor 已從 DOM 移除（JRead 自建標題節點被上面的
    // 注入標題 / clone 還原段拿掉）時退回 pagedExitScrollY（翻頁模式進場前的原頁
    // scrollY；捲動模式 uninstall 回 0 → 不動）。兩層 fallback 由這一步統一裁決，
    // 不再各自判定（舊版 uninstall 見 handoff 即回 0，anchor 失效時兩層都不捲）。
    safeStep(() => {
      if (exitScrollAnchorEl && exitScrollAnchorEl.isConnected) applyExitScrollAnchor(exitScrollAnchorEl);
      else if (pagedExitScrollY > 0) window.scrollTo(0, pagedExitScrollY);
    });
    NS.state.active = false;
    NS.state.articleEl = null;
    NS.state.hiddenEls = [];
    NS.state.originalStyles = null;
    NS.state.confidence = 0; // v0.8.37：與 cinema exit 路徑對齊（原本只有 cinema 重置）
    safeSendMessage({ type: NS.MSG.SET_ACTIVE_ICON, payload: { active: false } });
  }

  // 抽 reader card 的 outerHTML 給 popup 送 Readwise（v0.7.33）。
  // 取 [data-jread-active] 容器後 clone 一份，把 cleaner 標記為 hidden 的節點
  // 從 clone 裡刪掉（直接送 outerHTML 會帶進雜訊節點——cleaner 只 inline display:none、
  // Readwise parser 不認 jread 的 stylesheet rule 會把那些節點重新渲染出來）；
  // 同時剝掉 jread 內部用的 data-jread-* attribute 和 jread 注入的 style 元素。
  // 抓 document.title 的分隔前首段當 title——多數站把站名接在「| Site Name」之後，
  // 切掉避免 Readwise 顯示「文章標題 | 中央社 CNA」這種尾巴。
  // isTranslated：翻譯頁匯出走 should_clean_html=false 原樣模式（v0.8.138），
  // Readwise 端剝 iframe——需把影片 embed 轉縮圖連結（步驟 3.45）。
  function buildCleanHtml(rootEl, title, isTranslated, service) {
    // v0.8.121：先在 live DOM 標記文首 byline meta（邏輯單一資料源在
    // NS.markLeadingBylineForExport），clone 後移除標記節點、再還原 live 標記
    //（不影響閱讀模式顯示）。layout / naturalWidth 在 detached clone 上量不到，
    // 故偵測必須跑在 live rootEl。
    // v3.28.4（review 2026-12-26 R6-06）：五支標記函式改 live DOM，原本還原寫在 clone 之後、沒有 try/finally——
    // 任何一支或 cloneNode 丟錯，前面標好的 data-jread-rw-strip 就留在頁面上；下一次送出時 clone 會把
    // 上次殘留的標記元素一起刪掉（例如主圖比對換了結果，上次標的那張就憑空消失）。標記收進 marks，
    // 不論成敗都在 finally 還原
    const marks = { strip: [], gap: [] };
    const track = (list, key) => { for (const el of list) marks[key].push(el); return list; };
    const restoreMarks = () => {
      marks.strip.forEach(el => el.removeAttribute('data-jread-rw-strip'));
      marks.gap.forEach(el => el.removeAttribute('data-jread-gap-before'));
      marks.strip.length = 0; marks.gap.length = 0;
    };
    let clone;
    try {
    track((NS && NS.markLeadingBylineForExport)
      ? NS.markLeadingBylineForExport(rootEl) : [], 'strip');
    // v0.8.124：標記重複的文首 hero 主圖（Readwise 用 image_url 另 render cover、
    // body 殘留同張 hero 會重複）。與 byline 共用 data-jread-rw-strip 標記。
    track((NS && NS.markHeroImageForExport)
      ? NS.markHeroImageForExport(rootEl) : [], 'strip');
    // v0.8.127：標記 reader 內 display:none 的子樹（站點響應式重複版本中非當前斷點
    // 那份；使用者看不到、但 outerHTML 會序列化 → Readwise 無 CSS 全 render 出來，
    // 翻譯時造成同段中英重複 + 隱藏 byline 殘留）。必須在 clone 前標記 live（clone
    // 無 layout 量不到 computed display）。與 byline / hero 共用 data-jread-rw-strip。
    track((NS && NS.stripHiddenForExport)
      ? NS.stripHiddenForExport(rootEl) : [], 'strip');
    // v3.26.9：疊在同一張圖上面的 out-of-flow 副本（click-to-zoom overlay）。要量
    // computed position 與 rect，在 clone 前標 live；排在 hero / 隱藏子樹之後——in-flow
    // 那張若已被剝，副本就不算重複、保留
    track(NS.markOverlayImageTwinsForExport(rootEl), 'strip');
    // v3.8.9：圖說內靠站方 CSS 隔開、HTML 沒有空白的相鄰兩段字（Wired 圖說與出處）。
    // 要量 layout，在 clone 前標 live；clone 後在標記元素前補空格、還原 live
    track(NS.markCaptionInlineGapsForExport(rootEl), 'gap');
    clone = rootEl.cloneNode(true);
    } finally { restoreMarks(); }
    clone.querySelectorAll('[data-jread-gap-before]').forEach((el) => {
      el.parentNode.insertBefore(el.ownerDocument.createTextNode(' '), el);
    });
    // 0. 移除文首 byline / dateline meta（Readwise metadata 已記錄作者 + 發表日期）
    //    + 重複的 hero 主圖（image_url 另 render cover）+ display:none 隱藏子樹
    clone.querySelectorAll('[data-jread-rw-strip="1"]').forEach(n => n.remove());
    // 0.5 Shinkansen 雙語（dual）模式：只留中文譯文、移除原文（避免同段原文 + 譯文
    //     重複送進 Readwise）。在 clone 上操作、不動 live reader 的雙語顯示。
    //     未翻譯 / 非 dual 頁面為 no-op。邏輯單一資料源在 NS.collapseShinkansenDual。
    if (NS && NS.collapseShinkansenDual) NS.collapseShinkansenDual(clone);
    // 1. 移除被 cleaner 標記隱藏的節點
    const hidden = clone.querySelectorAll('[data-jread-hidden="1"]');
    hidden.forEach(n => n.remove());
    // 1.1 選取文字當下放行的站方浮動工具列（v1.9.15，cleaner allowSelectionToolbar）
    //     是 UI 不是內容，不送出
    clone.querySelectorAll('[data-jread-sel-toolbar="1"]').forEach(n => n.remove());
    // 1.2 統一作者列（v3.9.0，styler passMetaLine 注入）不送出：收件端用 author /
    //     published_date 欄位自己顯示（JReader 文章頁就是這一行的出處），body 再帶一份會重複
    clone.querySelectorAll('[data-jread-meta-line]').forEach(n => n.remove());
    // 2. 移除 jread 注入的 style 元素（避免汙染 Readwise 端）
    const injected = clone.querySelectorAll('style#__jread-style, style[data-jread]');
    injected.forEach(n => n.remove());
    // 2.4 div 圖說 → <figure> + <figcaption>（v3.8.8）。收件端沒有站方樣式、認不出
    // 「比內文小的那段字是圖說」，改用語意標籤交代。要在 2.45 轉 <p> 之前（圖說殼
    // 常是裸 div）、2.6 空殼 prune 之前（搬走圖說後留下的空殼交給 prune）、3 剝標記
    // 之前跑。單一資料源在 NS.semanticizeDivCaptionsForExport
    NS.semanticizeDivCaptionsForExport(clone);
    // 2.42 包著圖的 <button> 拆殼（v3.26.11）。收件端的安全過濾把 button 連同內容整個刪掉，
    // 「點開看大圖」按鈕裡的圖會跟著消失（Bloomberg 主圖）。要在 2.6 空殼 prune 之前。
    // 單一資料源在 NS.unwrapMediaButtonsForExport
    NS.unwrapMediaButtonsForExport(clone);
    // 2.45 通用「裸 div 段落」標記（v1.7.21）。archive.today 改寫頁 / 部分 CMS
    // 的正文段落是裸 <div>（零 <p>），Readwise Reader 端 sanitizer 剝 inline
    // style、raw 模式（翻譯頁）又不吃站方 stylesheet → 段落全擠在一起
    // （archive.ph WSJ 翻譯頁實證，Jimmy 2026-07-27 截圖；本地 reader card 靠
    // 站方 style 有間距、只有匯出端壞）。與 FB 段落 div 同一根因，直接重用
    // markParagraphDivs 當單一資料源（「直接含 text node + 無 block child 的
    // leaf div」才標，巢狀 wrapper / 含 block 子元素的 div 不會誤標；pre / code
    // 內不標）。標記後由下方 2.5 統一轉 <p>，Readwise 以語意辨識段落結構。
    // 只動 clone、不動 live reader 顯示。
    // 2026-10-07 review C-23：函式從站點模組 fb-post.js 上提到 namespace.js
    //（NS.markParagraphDivs，與 NS.isLeafParagraphDiv / INLINE_TEXT_TAGS 同層）——
    // 通用匯出邏輯住在站點特化模組是層次顛倒（共用層反向 import 站點層），某個
    // context 不載 fb-post.js 時這裡會靜默少轉段落。改無條件呼叫：缺席即是 bug。
    NS.markParagraphDivs(clone);
    // 2.5 FB permalink 段落 div → p。NS.markParagraphDivs 把 FB 主貼文的
    // 「直接含文字的 leaf div」標 data-jread-fb-para="1" + 設 inline margin。本地
    // reader card 靠 inline margin（+ styler 注入的 [data-jread-fb-para] 規則）
    // 顯示段落間距，但送 Readwise Reader 後對方 sanitizer 會砍 inline style，
    // 段落全擠在一起。把 div 改寫成 <p> 讓 Readwise 用語意辨識段落結構。
    // 限定 fb-para tag：markParagraphDivs 已 guard「children 只有 text node 或
    // inline element（span / a / strong / em ...）」、不會抓到含 block child 的 div，
    // 因此轉 <p> 不會違反 HTML 規則（p 不可含 block-level child）。
    const fbParas = clone.querySelectorAll('[data-jread-fb-para="1"]');
    fbParas.forEach(div => {
      const p = document.createElement('p');
      for (const attr of Array.from(div.attributes)) {
        p.setAttribute(attr.name, attr.value);
      }
      while (div.firstChild) p.appendChild(div.firstChild);
      div.replaceWith(p);
    });
    // 2.6 空殼 prune（v0.8.53）：cleaner 把 li / 容器內部的 interactive 元素
    // （follow / share / topic 按鈕群）標 hidden 後，步驟 1 刪掉那些節點會留下
    // 「沒有任何可見內容的殼」——本地 reader card 殼高度為 0 看不見，但 outerHTML
    // 送到 Readwise Reader 後對方不吃本地 CSS，空 <li> 渲染成一排空 bullet
    // （theverge 頂端 topic chips ul + 文末 follow widget ul 實證）。
    // 結構性通則：post-order 走訪，沒有非空白文字、也沒有媒體子孫的元素整個移除
    // （先清子孫再判自身，讓 li → ul 這類殼鏈逐層塌掉）。保護邊界：
    //   - 表格結構元素不 prune（空 td/th 撐欄位對齊是合法結構）
    //   - 媒體 / void 元素自身不 prune；含媒體子孫的容器視為有內容
    //   - <noscript> 的 textContent 是原始 HTML 字串（非空）→ 自然保留
    //     （站點 lazy image 的 noscript fallback 是 Readwise 端的圖片來源）
    // 2.55 還原還沒掛上去的嵌入 iframe（v3.26.7）。Medium 的嵌入影片要捲到附近才掛
    // iframe，沒捲過就存的話 figure 裡是空殼、會被下面 2.6 prune 掉只剩圖說。要在 prune
    // 之前做；邏輯單一資料源在 NS.restoreUnmountedEmbedsFromPageState
    if (clone.querySelector('figure')) {
      const stateText = NS.findApolloStateText(document);
      if (stateText) NS.restoreUnmountedEmbedsFromPageState(clone, stateText);
    }
    // 2.56 平台上傳影片的來源換成收件端播得出來的網址（v3.29.3）。頁面上的 blob 來源
    // 存出去播不了；還沒掛上播放器的空殼會被下面 2.6 prune 掉。邏輯單一資料源在
    // NS.restoreUploadedVideoSources
    if (NS && NS.restoreUploadedVideoSources) NS.restoreUploadedVideoSources(clone, location.href);
    const PRUNE_KEEP_TAGS = new Set([
      'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'CAPTION',
      'COLGROUP', 'COL', 'BR', 'HR', 'WBR',
      'IMG', 'PICTURE', 'SOURCE', 'TRACK', 'VIDEO', 'AUDIO', 'IFRAME',
      'SVG', 'EMBED', 'OBJECT', 'CANVAS'
    ]);
    const PRUNE_MEDIA_SEL = 'img, picture, video, audio, iframe, svg, embed, object, canvas';
    function pruneEmptyHusks(node) {
      for (const child of Array.from(node.children)) pruneEmptyHusks(child);
      if (node === clone) return;
      if (PRUNE_KEEP_TAGS.has(node.tagName.toUpperCase())) return;
      if ((node.textContent || '').trim()) return;
      if (node.querySelector(PRUNE_MEDIA_SEL)) return;
      node.remove();
    }
    pruneEmptyHusks(clone);
    // 3. 剝掉所有 data-jread-* attribute（v0.8.126：一併剝 data-shinkansen* /
    //    data-sk*——dual collapse 後未翻譯段落 / inner 上殘留的 Shinkansen 標記、
    //    mark 樣式屬性，送 Readwise 是雜訊）
    function stripDataAttrs(node) {
      if (node.attributes) {
        const toRemove = [];
        for (const attr of node.attributes) {
          if (attr.name.startsWith('data-jread') ||
              attr.name.startsWith('data-shinkansen') ||
              attr.name.startsWith('data-sk')) toRemove.push(attr.name);
        }
        toRemove.forEach(name => node.removeAttribute(name));
      }
      for (const child of node.children) stripDataAttrs(child);
    }
    stripDataAttrs(clone);
    // 3.4 embed-proxy iframe 解包（v1.7.3）。embedly 代理殼 iframe 換成殼內
    // 直連 embed URL——Readwise Reader 前端只 render 直連 embed host、代理殼
    // 不顯示（播放器整顆消失）。邏輯單一資料源在 NS.unwrapEmbedProxyIframes。
    if (NS && NS.unwrapEmbedProxyIframes) NS.unwrapEmbedProxyIframes(clone);
    // 3.45 影片 embed iframe → 縮圖＋圖說連結。收件端會剝掉所有 iframe 時要轉，
    // 否則影片整顆消失；縮圖 + 連結是 raw 模式的可攜形態：
    //   - Readwise 翻譯頁（should_clean_html=false 原樣模式）：raw-HTML render 剝 iframe
    //     （直連 youtube.com/embed 也不例外）
    //   - JReader（v3.4.2）：伺服器存檔與閱讀頁清理都整個刪掉 iframe，沒翻譯的頁面
    //     原本不轉＝影片連縮圖都沒有（Jimmy 2026-11-25 回報 medium Rube Goldberg 篇時查到）
    //   - Instapaper：同樣是原樣 HTML、不轉成播放器，比照轉
    // 只有「Readwise 非翻譯頁」不轉——Readwise 自家 clean pipeline 會把 YouTube
    // iframe 轉成內嵌播放器。判斷單一資料源在 NS.exportKeepsVideoIframes，轉換在
    // NS.replaceVideoEmbedsForRawHtml。
    if (NS && NS.replaceVideoEmbedsForRawHtml && !NS.exportKeepsVideoIframes(service, isTranslated)) {
      NS.replaceVideoEmbedsForRawHtml(clone);
    }
    // 3.46 影片 facade（縮圖 + click handler、沒點過就沒有 iframe）→ 可點縮圖連結
    // （v1.7.75）。翻譯與否都做：facade 不是 iframe，Readwise 的 clean pipeline
    // 也生不出播放器，不轉就是一張點不開的圖（latimes 實證）。邏輯單一資料源在
    // NS.linkifyVideoFacadeThumbs。
    if (NS && NS.linkifyVideoFacadeThumbs) NS.linkifyVideoFacadeThumbs(clone);
    // 3.5 媒體資源 URL 轉絕對（v0.8.76）。outerHTML 序列化的是 src / srcset 的
    // 「屬性原值」（相對路徑），Readwise 伺服器端無原站 base 可解析 → 破圖
    // （0xkato.xyz Ghost 站 `/assets/transformer-*.png` 實證，Jimmy 2026-06-15）。
    // 邏輯抽在 NS.absolutizeResourceUrls（單一資料源 + jsdom 可測）。
    if (NS && NS.absolutizeResourceUrls) NS.absolutizeResourceUrls(clone, location.href);
    // 4. 去重「與 payload title 同文的主標 heading」（v0.8.62）。
    // Readwise Reader 端用 payload 的 title 欄位另外渲染一條主標 header，body 內
    // 若殘留同名 heading 會被重複渲染成第 2、第 3 條標題（theatlantic 實證：
    // detector 注入的可見主標 h1 + 站方原生 ArticleTitle h1（被 detector 設
    // display:none 但未標 data-jread-hidden，逃過步驟 1）兩份都進了 outerHTML）。
    // 結構性通則：「主標」這份事實送 Readwise 時由 title 欄位單一承擔，body 不該
    // 再出現——折疊標點 + 大小寫後與 title 文字相等的 h1-h6 全部移除。比對全文
    // 相等（非 includes）避免誤殺「標題是某段 heading 子字串」的合法 section
    // heading；reader card 主標一律 <= 300 字，title 來源同此上限。
    if (title) {
      const fold = (s) => (NS && NS.foldTitlePunct ? NS.foldTitlePunct(s) : (s || '').replace(/\s+/g, ' ').trim()).toLowerCase();
      const foldedTitle = fold(title);
      if (foldedTitle) {
        clone.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => {
          const t = fold(h.textContent || '');
          if (t && t === foldedTitle) h.remove();
        });
      }
    }
    return clone.outerHTML;
  }

  // v0.7.166：抽 hero / cover image URL 送 Readwise Reader 的 image_url 欄位。
  // 策略（多層 fallback）：
  //   1. reader card 內第一張「visible 主圖」：natural >= 200×200（或無 naturalWidth
  //      時 fallback rect >= 200×120）、不在 [data-jread-hidden] 子孫內、URL 非
  //      data:/blob:。reader card 是 detector + cleaner 之後的主文範圍，第一張
  //      通過大小門檻的圖視為主圖（hero）。
  //   2. <meta property="og:image"> / og:image:url / og:image:secure_url /
  //      twitter:image / twitter:image:src 任一存在（site OG metadata）。做為
  //      reader card 內無圖時的 fallback——Wikipedia / 純文字 blog / Substack
  //      newsletter 等可能主圖只在 OG meta。
  // URL 必須 absolute http(s)——透過 new URL(src, base) 轉、不接受 data:/blob:
  // （Readwise 端不能 fetch 這類 URL 當 cover image）。
  function extractHeroImage(articleEl) {
    if (!articleEl) return '';
    const base = location.href;
    // v1.7.43：URL 判定收斂到 NS.usableImageUrl（與 findLeadingHeroImage 同一份）
    const isUsable = (raw) => (NS && NS.usableImageUrl) ? NS.usableImageUrl(raw, base) : null;
    // 1. reader card 內第一張符合條件的 img
    // v0.8.124：選擇邏輯抽到 NS.findLeadingHeroImage——與 markHeroImageForExport
    // 共用同一張 hero（杜絕「送的 cover」與「body 去重的圖」drift，硬規則 5）。
    const hero = (NS && NS.findLeadingHeroImage) ? NS.findLeadingHeroImage(articleEl, base) : null;
    if (hero && hero.url) return hero.url;
    // 2. fallback：og:image / twitter:image meta
    const metaSelectors = [
      'meta[property="og:image"]',
      'meta[property="og:image:url"]',
      'meta[property="og:image:secure_url"]',
      'meta[name="twitter:image"]',
      'meta[name="twitter:image:src"]'
    ];
    for (const sel of metaSelectors) {
      const m = document.head && document.head.querySelector(sel);
      if (!m) continue;
      const u = isUsable(m.getAttribute('content'));
      if (u) return u;
    }
    return '';
  }

  // v0.7.167：抽 author 字串送 Readwise Reader 的 author 欄位。
  // 三條分支:
  //   1. Facebook 合成 reader（[data-jread-fb-reader]）：優先 URL vanity
  //      username（fb-post.js extractAuthorVanityFromUrl）;reserved path
  //      (groups / story.php / permalink.php / share)沒 vanity → fallback
  //      讀合成 header [data-jread-fb-author] strong 的 displayName。
  //   2. X / Twitter 合成 reader（[data-jread-x-reader]）：URL pathname
  //      第一段是 handle,送 @handle 形式。
  //   3. 一般網站:多層 fallback —— JSON-LD Article.author.name → meta
  //      [name="author"] / [property="article:author"](filter URL 形式)→
  //      [rel="author"] / [itemprop="author"] / .byline 等 byline 元素 →
  //      og:site_name 的「刊物名 by 作者」尾段（v0.8.73，最低優先序）。
  // 找不到回空字串,buildReadwisePayload 端會省略該欄。
  function extractAuthor() {
    if (document.querySelector('[data-jread-fb-reader]')) {
      const vanity = (NS.fbPost && typeof NS.fbPost.extractAuthorVanityFromUrl === 'function')
        ? NS.fbPost.extractAuthorVanityFromUrl()
        : '';
      if (vanity) return vanity;
      const header = document.querySelector('[data-jread-fb-author] strong');
      if (header) {
        const t = (header.textContent || '').trim();
        if (t) return t;
      }
      return '';
    }
    if (document.querySelector('[data-jread-x-reader]')) {
      return extractXAuthorHandle();
    }
    // v3.9.0：清掉作者名夾帶的日期、數字、By、尾標點（NS.cleanAuthorName 單一資料源）
    return NS.cleanAuthorName(extractGenericAuthor());
  }

  // 註：x.com/twitter.com hostname 比對是 X 合成 reader（x-thread.js site module）
  // 的配套邏輯，屬硬規則 3 允許的「明確隔離站點特例」——只在 data-jread-x-reader
  // 分支內執行，不影響通用偵測路徑。
  function extractXAuthorHandle() {
    try {
      const u = new URL(location.href);
      const host = u.hostname.replace(/^www\./i, '');
      if (host !== 'x.com' && host !== 'twitter.com') return '';
      const m = u.pathname.match(/^\/([A-Za-z0-9_]+)\/status\/\d+/);
      if (!m) return '';
      return '@' + m[1];
    } catch (_) {
      return '';
    }
  }

  // v0.8.18 C8：JSON-LD 共用單次 parse。author / date 抽取原本各自重跑一次
  // LD script 的 querySelectorAll + JSON.parse,同一份 LD 區塊在一次 payload
  // 抽取裡被解析兩次。改成 memoize:同一輪抽取只解析
  // 一次,extractReaderPayload 開頭 resetJsonLdCache() 重置（換頁後重新解析）。
  // 維持兩個 extractXxx 函式空參數列（readwise-save.spec.js forcing 依賴）。
  let _jsonLdCache = null;
  function getJsonLd() {
    if (_jsonLdCache) return _jsonLdCache;
    const out = [];
    const ldNodes = document.querySelectorAll('script[type="application/ld+json"]');
    for (const node of ldNodes) {
      try { out.push(JSON.parse(node.textContent || '')); }
      catch (_) { /* 跳過解析失敗的 LD 區塊 */ }
    }
    _jsonLdCache = out;
    return out;
  }
  function resetJsonLdCache() { _jsonLdCache = null; }

  function extractGenericAuthor() {
    // 1. JSON-LD（Article / NewsArticle / BlogPosting 等 schema 慣用 author.name）
    for (const data of getJsonLd()) {
      const a = findJsonLdAuthor(data);
      if (a) return a;
    }
    // 2. <meta name="author">（純名字最常見載體）
    const m1 = document.head && document.head.querySelector('meta[name="author"]');
    if (m1) {
      const c = (m1.getAttribute('content') || '').trim();
      if (c && c.length < 200) return c;
    }
    // 3. <meta property="article:author">（OG 規範；FB 常用,值可能是 profile URL,排除）
    const m2 = document.head && document.head.querySelector('meta[property="article:author"]');
    if (m2) {
      const c = (m2.getAttribute('content') || '').trim();
      if (c && c.length < 200 && !/^https?:\/\//i.test(c)) return c;
    }
    // 4. byline 元素（[rel=author] / [itemprop=author] / 慣用 class）
    const sels = [
      '[itemprop="author"] [itemprop="name"]',
      '[itemprop="author"]',
      '[rel="author"]',
      '.byline-author',
      '.author-name',
      '.byline .author',
      '.byline'
    ];
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t && t.length < 100) return t;
    }
    // 5. og:site_name 的「刊物名 by 作者」格式（v0.8.73）——單人部落格 /
    //    newsletter（Substack / Ghost / 個人 WordPress）常省略文章層級署名，
    //    作者只活在站名裡（Sharp Text by Andrew Sharp / Stratechery by Ben
    //    Thompson / Money Stuff by Matt Levine）。**只在前 4 條正規信號全失敗
    //    才用**（最低優先序 fallback，避免誤蓋有正式 byline 的站）。
    const fromSite = extractAuthorFromSiteName();
    if (fromSite) return fromSite;
    return '';
  }

  // v0.8.73：從 og:site_name 解析「<刊物名> by <作者>」尾段。結構通則、非站點
  // 特判——任何 og:site_name 走同一條 regex。多重 guard 壓低誤判：必須有空白
  // 邊界的「by」（不誤命中 standby / rugby 等）、作者段 2–60 字、含字母、不含
  // URL / @ / 斜線（排除把網址或 handle 當作者）。抓不到回空字串。
  function extractAuthorFromSiteName() {
    const m = document.head && document.head.querySelector('meta[property="og:site_name"]');
    if (!m) return '';
    const site = (m.getAttribute('content') || '').replace(/\s+/g, ' ').trim();
    if (!site) return '';
    const match = site.match(/(?:^|\s)by\s+(.+?)\s*$/i);
    if (!match) return '';
    const name = match[1].trim();
    if (name.length < 2 || name.length > 60) return '';
    if (/[\/@]|https?:/i.test(name)) return '';
    if (!/[A-Za-z一-鿿]/.test(name)) return '';
    return name;
  }

  function jsonLdNameOnPage(name) {
    const sq = (x) => String(x || '').replace(/\s+/g, '').toLowerCase();
    // 看得到的字（innerText）：textContent 會把 body 裡的 JSON-LD <script> 本身算進去
    //（英文維基 JSON-LD 放在 body，名字永遠「找得到」）。閱讀卡片優先，沒有才看整頁
    const root = (NS.state && NS.state.articleEl) || document.body;
    const raw = root ? (root.innerText != null ? root.innerText : root.textContent) : '';
    const body = sq(raw);
    return !!body && body.indexOf(sq(name)) !== -1;
  }

  // v3.9.0：解析邏輯搬到 NS.findJsonLdAuthor（jsdom 可直接測的單一資料源）；
  // 「組織型作者要在頁面上出現」的判斷由這裡提供（讀 live 頁面）
  function findJsonLdAuthor(data) {
    return NS.findJsonLdAuthor(data, jsonLdNameOnPage);
  }

  // v0.7.167：抽 published_date 送 Readwise Reader（ISO 8601 字串)。
  // 多層 fallback:JSON-LD Article.datePublished → meta property=
  // "article:published_time"(OG 規範,最普及)→ 各種 meta 變體 → <time
  // datetime="..."> 第一個 parseable 的。new Date(raw).toISOString() 正規化:
  // raw 可能是 "2026-05-22"(純日期)/ "2026-05-22T10:00:00+08:00"(含時區)/
  // "Fri, 22 May 2026 10:00:00 GMT"(RFC 2822) —— Date 都能解析,toISOString
  // 統一輸出 UTC ISO 8601(Readwise 文件範例格式)。
  //
  // v0.7.168 分流:
  //   - FB 合成 reader([data-jread-fb-reader]):DOM 結構性沒絕對日期
  //     (FB 只用 aria-label="50分鐘前" 相對時間),Jimmy 2026-05-22 確認
  //     寧可不送也不要倒推不精準時間 → 直接 return ''。
  //   - X / Twitter 合成 reader([data-jread-x-reader]):一般 fallback 用
  //     document.querySelectorAll 第一個 time 會抓到 reply article 而非主推
  //     文(Jimmy 2026-05-22 cage probe 實證 article[0]=reply 在前),改從
  //     合成容器的第一個 article(主推文 clone)抓**最後一個** time[datetime]
  //     ——X 主推文 article 慣例:quoted tweet 時間在前、主推文 timestamp
  //     在後;沒 quoted tweet 時 article 內只有 1 個 time 也是主推文。
  function extractPublishedDate() {
    if (document.querySelector('[data-jread-fb-reader]')) {
      return '';
    }
    if (document.querySelector('[data-jread-x-reader]')) {
      return extractXPublishedDate();
    }
    // 1. JSON-LD datePublished / dateCreated（v0.8.18 C8：共用單次 parse）
    for (const data of getJsonLd()) {
      const d = findJsonLdDate(data);
      if (d) {
        const iso = normalizeIsoDate(d);
        if (iso) return iso;
      }
    }
    // 2. meta tags
    const metaSels = [
      'meta[property="article:published_time"]',
      'meta[name="article:published_time"]',
      'meta[name="pubdate"]',
      'meta[name="publishdate"]',
      'meta[name="date"]',
      'meta[name="DC.date"]',
      'meta[name="DC.date.issued"]',
      'meta[itemprop="datePublished"]'
    ];
    for (const sel of metaSels) {
      const m = document.head && document.head.querySelector(sel);
      if (!m) continue;
      const iso = normalizeIsoDate(m.getAttribute('content'));
      if (iso) return iso;
    }
    // 3. <time datetime="...">
    const times = document.querySelectorAll('time[datetime]');
    for (const t of times) {
      const iso = normalizeIsoDate(t.getAttribute('datetime'));
      if (iso) return iso;
    }
    return '';
  }

  function findJsonLdDate(data) {
    if (!data) return '';
    if (Array.isArray(data)) {
      for (const item of data) {
        const d = findJsonLdDate(item);
        if (d) return d;
      }
      return '';
    }
    if (typeof data !== 'object') return '';
    if (data['@graph']) {
      const d = findJsonLdDate(data['@graph']);
      if (d) return d;
    }
    if (typeof data.datePublished === 'string') return data.datePublished;
    if (typeof data.dateCreated === 'string') return data.dateCreated;
    return '';
  }

  function normalizeIsoDate(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const s = raw.trim();
    if (!s) return '';
    const d = new Date(s);
    if (isNaN(d.getTime())) return '';
    return d.toISOString();
  }

  // v0.7.168:X / Twitter 合成 reader 容器內取主推文發文時間。
  // 合成容器內第一個 :scope > article 是主推文 clone(x-thread.js
  // collectThreadArticles 把 mainArticle 放在最前)。X 主推文 article 內若
  // 有 quoted tweet 會有 2 個 time(quoted 時間在前、主推文 timestamp 在
  // 後);沒 quoted tweet 時只有 1 個 time。一律取最後一個。
  function extractXPublishedDate() {
    const container = document.querySelector('[data-jread-x-reader]');
    if (!container) return '';
    const firstArticle = container.querySelector(':scope > article');
    if (!firstArticle) return '';
    const times = firstArticle.querySelectorAll('time[datetime]');
    if (!times.length) return '';
    const last = times[times.length - 1];
    return normalizeIsoDate(last.getAttribute('datetime'));
  }

  // v0.8.50：title 來源改以 reader card 內第一個可見 <h1> 為主、document.title
  // 為 fallback。動機：document.title 是頁面載入時的靜態 metadata，DOM 後續被
  // 改寫（翻譯擴充原地替換 heading 文字、SPA 換頁）時不會跟著變——使用者在
  // reader card 看到譯後標題、送 Readwise 卻是原文（Jimmy 2026-06-12 回報，
  // Shinkansen 譯後情境）。結構性通則：「使用者看到的主標」單一資料源就是
  // card 內渲染中的 h1，不綁任何翻譯擴充的標記。
  //   - 跳過 cleaner 標記隱藏的 h1（[data-jread-hidden] 自身或子孫——站名
  //     logo h1 類雜訊）
  //   - 用 innerText 取「可見文字」（display:none 子節點不入列）；jsdom 沒
  //     實作 innerText 時退 textContent（僅測試環境會走到）
  //   - 文字過長（> 300 字）視為非標題（detector 誤圈整塊容器時的防線）
  //   - card 內沒 h1（X / FB 合成 reader、無標題頁）→ fallback document.title
  //     並沿用 NS.stripSiteSuffix 去站名尾綴。h1 路徑不做尾綴切割——站名尾綴
  //     是 document.title 的慣例，h1 本文常含合法的「 — 」分隔，切了會截斷標題
  function extractReaderTitle() {
    // v0.8.74：選主標 heading 的邏輯收斂到 NS.findCardTitleHeading（單一資料源
    // + jsdom 可測）。h1 優先、無 h1 時取內文前首個 h2（Stratechery wp-block
    // post-title 是 h2，原本只查 h1 → fallback document.title 送出原文）。
    const fromCard = NS.findCardTitleHeading(NS.state.articleEl);
    if (fromCard) return fromCard;
    const rawTitle = (document.title || '').trim();
    // v0.8.37：站名尾綴切法收斂到 NS.stripSiteSuffix（單一資料源）
    // v3.20.2：沒有標題 heading 的頁面（X 推文）document.title 可能是整段內文 → 收短
    return NS.clampLongTitle(NS.stripSiteSuffix(rawTitle) || rawTitle);
  }

  // v3.9.0：統一作者列（styler passMetaLine）要的三個欄位。跟送出的 payload 同一套抽取
  //（作者 extractAuthor、日期 extractPublishedDate、網站＝原文網址的網域去 www，JReader
  // 伺服器沒收到 site_name 時也是這樣補）——閱讀模式看到的就是 JReader 會顯示的那行
  NS.readerMeta = function (articleEl) {
    resetJsonLdCache();
    const card = articleEl || NS.state.articleEl;
    const url = (card && NS.findOriginalArticleUrl && NS.findOriginalArticleUrl(card, location.href)) || location.href;
    let site = '';
    try { site = new URL(url).hostname.replace(/^www\./i, ''); } catch (_) { site = ''; }
    return { author: extractAuthor(), date: extractPublishedDate(), site };
  };

  // v3.4.2：opts.service＝這次要送去的儲存服務（'readwise' / 'instapaper' / 'jreader'），
  // 決定影片 iframe 要不要轉縮圖＋圖說（buildCleanHtml 步驟 3.45）
  function extractReaderPayload(opts) {
    const service = opts && opts.service;
    // v0.7.133：cinema mode 沒主文 outerHTML 可送 Readwise，明確回 NOT_APPLICABLE
    // 而非 NOT_ACTIVE（後者讓 popup 顯示「閱讀模式未啟動」會讓使用者困惑——
    // cinema 是有啟動的）。popup 端 cinema mode 已 hide readwise 按鈕，這是
    // 防呆 fallback。
    if (NS.state.cinemaActive) {
      return { ok: false, reason: 'NOT_APPLICABLE_IN_CINEMA' };
    }
    if (!NS.state.active || !NS.state.articleEl) {
      return { ok: false, reason: 'NOT_ACTIVE' };
    }
    // v0.8.138：翻譯頁標記——供 buildReadwisePayload 決定 should_clean_html。
    // 翻譯擴充（Shinkansen）注入的譯文（dual collapse 後留在 body 的 <p> / 就地
    // 譯文）會被 Readwise 的 should_clean_html readability pipeline 當外來節點清掉
    //（reader 端只剩英文原文）；翻譯頁必須關 should_clean_html 原樣保留。偵測在
    // live document（collapse 前），html 字串裡的 data-shinkansen* 已被剝掉、判不了。
    // v1.7.3 移到 buildCleanHtml 之前：翻譯頁匯出需把影片 embed 轉縮圖連結
    //（raw 模式 Readwise 剝 iframe），buildCleanHtml 要吃這個 flag。
    const isTranslated = !!(NS.isTranslatedPage && NS.isTranslatedPage());
    resetJsonLdCache(); // v0.8.18 C8：每輪 payload 抽取重新解析 JSON-LD
    const title = extractReaderTitle();
    const html = buildCleanHtml(NS.state.articleEl, title, isTranslated, service);
    const imageUrl = extractHeroImage(NS.state.articleEl);
    const author = extractAuthor();
    const publishedDate = extractPublishedDate();
    // v0.8.72：主文純文字 + domain 供 Gemini 摘要使用（popup / SW 端視
    // readwiseSummary 設定決定是否呼叫）。head-truncate 到 50K 字元——避免極長文
    // 灌爆 message channel；popup-core 端會再依 GEMINI_MAX_CHARS 截一次。
    const rawText = NS.state.articleEl.innerText || NS.state.articleEl.textContent || '';
    const text = rawText.replace(/\n{3,}/g, '\n\n').trim().slice(0, 50000);
    const domain = location.hostname || '';
    // v1.6.19：RSS reader（Miniflux 等）內開閱讀模式時，location.href 是 reader 自己的
    // URL、非文章原始出處。若偵測到主標包一個跨網域外連（RSS reader 通例），送 Readwise /
    // Instapaper 用原文 URL（Readwise + Instapaper 共用此 payload.url，一改兩者受惠）。
    const url = (NS.findOriginalArticleUrl && NS.findOriginalArticleUrl(NS.state.articleEl, location.href)) || location.href;
    return {
      ok: true,
      payload: {
        url,
        html,
        title,
        imageUrl,
        author,
        publishedDate,
        text,
        domain,
        isTranslated
      }
    };
  }

  // v3.29.0：送出流程共用的抽取入口。YouTube 影片頁沒有主文，改由 youtube-save.js 合成
  //（縮圖＋說明＋逐字稿，非同步）；其他頁面照舊走 extractReaderPayload。三條送出路徑
  //（content 直送、EXTRACT_READER_HTML 訊息、分享面板）都經這裡，分流只寫一次
  function isYouTubeSavePage() {
    return !!(NS.youtubeSave && NS.youtubeSave.applies());
  }
  async function extractPayloadForSave(opts) {
    if (isYouTubeSavePage()) return NS.youtubeSave.buildPayload(opts);
    return extractReaderPayload(opts);
  }

  // v0.8.108：編輯模式（手動移除雜訊段落，NS.editMode）的 reader-interaction
  // 暫停 / 還原。進編輯模式前暫停與它衝突的 interaction layer，退出時依當前
  // settings 重新裝回。這些 layer 的生命週期本就住在 main.js，故由 main.js 主導
  // suspend/restore，edit-mode.js 只負責編輯互動本身、退出時 onExit 回呼通知這裡
  // 還原。各 layer 與編輯模式的實際衝突點：
  //   - onEscKey：ESC 在編輯中＝退出編輯模式（edit-mode 自己接），不可同時退出閱讀模式
  //   - space-scroll：段落焦點卷動的 Space 與編輯中的捲動 / 點選意圖不合
  //   - idle-cursor：編輯靠 hover 指段落，游標不能藏
  //   - keyguard：**不拆**（v1.9.24，review D-8）。v0.8.108 以來這裡把 keyguard 整支
  //     拆掉、註解歸因為「與編輯 click 衝突」——歸因錯：keyguard 只管鍵盤、與 click
  //     無關；真正的衝突只有 window-capture 的 keyguard 先於 document-capture 的
  //     edit-mode 吃掉 Cmd/Ctrl+Z。整支拆掉的代價是編輯期間原站快速鍵（Gmail
  //     j / k / e / # 等）全部復活，而編輯模式是閱讀模式的子狀態、誤觸風險沒有變小。
  //     現改成 keyguardHandler 在編輯中放行復原 / 重做組合鍵（isUndoRedoCombo），
  //     keyguard 本體維持安裝；ESC 本來就放行，edit-mode 收得到。
  function suspendReaderInteractions() {
    window.removeEventListener('keydown', onEscKey, true);
    if (NS.spaceScroll) NS.spaceScroll.uninstall();
    // 翻頁模式**不**拆（2026-10-07 review D-2）：v0.8.108 以來這裡
    // `pagedMode.uninstall({ suspend: true })` 只拆 JS 模組、styler 的翻頁 CSS
    //（fixed 滿版 multicol + overflow hidden）照舊——編輯期間 scrollLeft 被歸 0、
    // 鍵盤 / 滾輪 / swipe 全拆，使用者只看得到第 1 頁、第 2 頁起的雜訊碰不到
    //（編輯模式的用途正是清文中 / 文末殘留）；position-memory 的 capture 走捲動
    // 分支量到 ratio 0 → 把已存頁碼刪掉（probe 實證 storage entry 消失）。翻頁的
    // 輸入（←/→/Space/wheel/swipe）跟編輯模式的 click 不衝突，維持安裝即可翻頁
    // 找雜訊；點掉 block 後 edit-mode 呼叫 pagedMode.refresh() 重測頁數。
    // 頁碼指示器 / scrub 的 mousedown 由 edit-mode 的 NS.isInjectedUiPath 放行。
    // v1.7.62：編輯模式靠 hover 指出要刪的段落，游標藏起來就沒法用——暫停。
    // restore 時由 syncIdleCursorFromSettings 依當前 settings 裝回。
    if (NS.idleCursor) NS.idleCursor.uninstall();
  }

  async function restoreReaderInteractions() {
    // 退出編輯模式時 reader mode 可能已被退出（使用者按完成的同時 SPA 導航等）——
    // 守住才還原，否則會對 inactive 狀態裝 listener。
    if (!NS.state.active || NS.state.cinemaActive || !NS.state.articleEl) return;
    const settings = await getSettings();
    // v1.6.24：await 期間閱讀模式可能被退出（SPA 導航 / popup toggle / debug bridge
    // 的 exit 都是同步、不被 enterInFlight 擋）——必須重跑 guard，否則會對已退出
    // 的原站頁面 installKeyguard + 重掛 onEscKey，keyguard 持續吞掉頁面快速鍵
    //（同 scheduleReapply 的 v0.8.36 await 後重跑 guard 處理）。
    if (!NS.state.active || NS.state.cinemaActive || !NS.state.articleEl) return;
    // v1.9.24（review D-8）：編輯期間 keyguard 沒拆，先拆再由本函式尾端依 settings
    // 裝回——維持「onEscKey / 翻頁 / space-scroll 的 listener 先於 keyguard 註冊」
    // 的順序 invariant（同 capture 階段按註冊順序執行）。
    uninstallKeyguard();
    window.removeEventListener('keydown', onEscKey, true);
    window.addEventListener('keydown', onEscKey, true);
    syncPagedModeFromSettings(settings);
    syncSpaceScrollFromSettings(settings);
    syncIdleCursorFromSettings(settings);
    if (!settings || settings.blockPageShortcuts !== false) installKeyguard();
    else uninstallKeyguard();
  }

  function enterEditMode() {
    if (!NS.state.active || NS.state.cinemaActive || !NS.state.articleEl) {
      return { ok: false, active: false, reason: 'NOT_ACTIVE' };
    }
    if (!NS.editMode) return { ok: false, active: false, reason: 'NO_MODULE' };
    if (NS.editMode.isActive()) return { ok: true, active: true };
    suspendReaderInteractions();
    const ok = NS.editMode.enter(NS.state.articleEl, { onExit: () => { restoreReaderInteractions(); } });
    if (!ok) {
      // enter 失敗（理論上不會）：立即還原 interaction layer，不留半套
      restoreReaderInteractions();
      return { ok: false, active: false, reason: 'ENTER_FAILED' };
    }
    return { ok: true, active: true };
  }

  function exitEditMode() {
    // 使用者主動退出（popup 再點 / 完成 / ESC 已在模組內處理）：exit() 觸發
    // onExit → restoreReaderInteractions。
    if (NS.editMode && NS.editMode.isActive()) NS.editMode.exit();
  }

  // v0.7.228：toggle 主體抽成具名函式——onMessage handler 與 dispatchLocalCommand
  // 共用，單一資料源。
  async function toggleReader() {
    if (NS.state.active) {
      exitReaderMode();
      return { active: false };
    }
    const ok = await enterReaderMode();
    return { active: ok };
  }

  // v0.7.134 / v0.7.143 語意原樣搬出（原 TOGGLE_YT_BORDERLESS handler 內文）：
  // 啟動 borderless 時若 cinema 已 active 先走完整 exitReaderMode 清狀態 + icon；
  // 退出 borderless 不踩這條（willEnter guard）。
  function toggleBorderless() {
    const willEnter = !(NS.borderless && NS.borderless.isActive && NS.borderless.isActive());
    if (willEnter && NS.state.cinemaActive) {
      exitReaderMode();
    }
    if (NS.borderless && typeof NS.borderless.toggle === 'function') {
      NS.borderless.toggle();
    }
    return { ok: true, active: NS.borderless ? NS.borderless.isActive() : false };
  }

  // v0.7.228：統一指令 dispatch（content 端單一資料源，含 cross-mode 重導）。
  //
  // 動機：iOS Safari 的 MV3 service worker 被系統回收後**不再喚醒**（Apple
  // Forums thread 758346，iOS 17.4 起迄今未修）——任何「content → SW → content」
  // round-trip 在 SW 死亡後石沉大海：3 指手勢 / 自訂快速鍵全部失效，使用者只能
  // 強制關閉 Safari 重建 extension 程序自救。
  //
  // 修法：cross-mode 重導（v0.7.134「任一模式快速鍵都當退出當前 active 模式」）
  // 從 SW dispatchCommand 搬進這裡——重導需要的狀態（NS.state / NS.borderless）
  // 本來就在 content 端，SW 原先還得 GET_READER_STATE round-trip 來問。觸控
  // 手勢與自訂快速鍵直接本地呼叫（零訊息傳遞、SW 死活無關）；manifest 預設鍵
  // （browser 層事件只進得了 SW）由 SW 委派 DISPATCH_COMMAND 訊息接回這條，
  // 重導決策不雙實作。
  async function dispatchLocalCommand(command) {
    const borderlessActive = !!(NS.borderless && NS.borderless.isActive && NS.borderless.isActive());
    if (command === 'toggle-reader-mode') {
      // 重導：borderless active 時改退無邊模式（= 按 ESC 效果）
      if (borderlessActive) return toggleBorderless();
      return toggleReader();
    }
    if (command === 'toggle-youtube-borderless') {
      // 重導：cinema active 時改走 reader toggle 退出影院模式
      if (NS.state.cinemaActive) return toggleReader();
      return toggleBorderless();
    }
    if (command === 'toggle-paged-mode') return togglePagedMode();
    // v3.4.9：工具列圖示選單在「還沒進閱讀模式」時按「送到 …」——交給本頁送出流程
    //（sendCurrentPageToService 自己進閱讀模式、自己顯示進度與結果）。不等送完就回覆：
    // popup 收到就關掉，結果看頁面 toast。點下當刻先彈「送出中…」（同懸浮按鈕 sendToService）
    if (command === 'send-to-service') {
      const P = (typeof window !== 'undefined' && window.__JReadPopup) || null;
      showToast(P ? P.SAVE_PROGRESS.sending : _t('送出中…'), 'info', {
        id: P ? P.SAVE_PROGRESS_TOAST_ID : 'jread-save',
        duration: P ? P.SAVE_PROGRESS_TOAST_MS : 15000
      });
      Promise.resolve().then(() => sendCurrentPageToService()).catch(() => {});
      return { ok: true };
    }
    return { ok: false };
  }
  NS.dispatchLocalCommand = dispatchLocalCommand;

  // v1.9.9：翻頁模式快速鍵（manifest 預設 ⌥P / options 自訂鍵）。
  //
  // 事實單一資料源是 storage.sync.pagedMode（與 popup「翻頁模式」checkbox 同一個
  // 欄位）——這裡只翻設定值，實際 styler 重建 + paged-mode 模組 install / uninstall
  // 走既有 storage.onChanged → scheduleReapply → syncPagedModeFromSettings 路徑，
  // 不另長一條 toggle 路徑（工作流原則 5：同一份事實不雙實作）。
  //
  // 三種狀態：
  //   - 閱讀模式啟動中：翻 pagedMode，toast 告知結果
  //   - 閱讀模式未啟動：「以翻頁模式進入閱讀模式」——先把 pagedMode 寫成 true
  //     再 enterReaderMode（進場即翻頁、不閃一下捲動版）；進場失敗（偵測不到主文）
  //     把設定寫回原值，不留副作用
  //   - 影院模式：沒有翻頁概念，toast 告知後 no-op
  //
  // 設定檔：pagedMode 屬 PROFILE_KEYS。v1.9.14 起寫入一律經 PROFILES.writeLayout
  // 分流——本機套用中設定檔時進 storage.local 草稿（popup 顯示「已修改」、設定檔
  // 本身與其他裝置不受影響），自訂時照舊寫 storage.sync。
  async function togglePagedMode() {
    if (NS.state.cinemaActive) {
      showToast(_t('影院模式不支援翻頁模式'), 'error');
      return { ok: false };
    }
    const settings = await getSettings();
    const current = !!(settings && settings.pagedMode === true);
    if (!NS.state.active) {
      if (!current) await writePagedMode(true);
      const ok = await enterReaderMode();
      if (!ok && !current) await writePagedMode(false);
      return { ok, active: ok, pagedMode: ok };
    }
    const next = !current;
    await writePagedMode(next);
    showToast(next ? _t('翻頁模式已開啟') : _t('翻頁模式已關閉'), 'info');
    return { ok: true, pagedMode: next };
  }

  async function writePagedMode(next) {
    const patch = { pagedMode: next };
    try {
      const P = window.__JReadProfiles;
      if (P && typeof P.writeLayout === 'function') await P.writeLayout(patch);
      else await browser.storage.sync.set(patch);
    } catch (_) { /* context invalidated 等：設定沒寫成，onChanged 也不會來，靜默 */ }
  }

  // v3.11.3：JRead 網頁版 / iOS App 的文章頁接 ⌥P 切換翻頁（Jimmy 2026-12-01「加入快速鍵 opt+P 切換翻頁模式」）。
  // 擴充的頁面與一般網站由瀏覽器層 commands（manifest 預設鍵）→ SW → DISPATCH_COMMAND 接；沒有 background
  // 的 host（網頁版、App）收不到瀏覽器層指令，兩條入口：
  //   (1) 頁面自己接 keydown（沒裝擴充的瀏覽器、App 外接鍵盤）
  //   (2) 裝了擴充的 Chrome 開網頁版：⌥P 先被瀏覽器層吃掉、頁面收不到 keydown，擴充的設定橋（host-bridge.js）
  //       把 DISPATCH_COMMAND 轉成 postMessage，web-host-shim 收到後呼叫 NS.dispatchHostedCommand
  // 兩條入口共用這一個判斷。按鍵固定是 manifest 預設鍵（shortcut-utils MANIFEST_DEFAULTS 鏡像）：Article View
  // 不載 custom-shortcuts（2026-11-15 裁定），擴充文章頁的瀏覽器層預設鍵同樣不受自訂影響，各 host 一致
  const HOSTED_COMMANDS = ['toggle-paged-mode'];
  function dispatchHostedCommand(command) {
    if (HOSTED_COMMANDS.indexOf(command) < 0) return false;
    // 只在文章頁、文章進場後：清單頁沒有閱讀模式；進場前按會走「以翻頁模式進入閱讀模式」，Article View 沒這回事
    if (!NS.state.readerHostPage || !NS.state.active) return false;
    if (NS.imageViewer && typeof NS.imageViewer.isOpen === 'function' && NS.imageViewer.isOpen()) return false;
    dispatchLocalCommand(command);
    return true;
  }
  NS.dispatchHostedCommand = dispatchHostedCommand;
  function hostedCommandOfKey(e) {
    const SC = window.__JReadShortcuts;
    if (!e || !SC || !SC.MANIFEST_DEFAULTS || typeof SC.matches !== 'function' || e.repeat) return null;
    // 打字中不接（筆記、標籤、編輯文章時 ⌥P 是在輸入字元）
    if (typeof NS.isTextInputTarget === 'function' && NS.isTextInputTarget(e.target)) return null;
    for (const cmd of HOSTED_COMMANDS) if (SC.matches(e, SC.MANIFEST_DEFAULTS[cmd])) return cmd;
    return null;
  }
  NS.hostedCommandOfKey = hostedCommandOfKey;
  if (typeof NS.isHostedRuntime === 'function' && NS.isHostedRuntime()) {
    // capture、載入時就註冊：早於進場時才掛的 keyguard，不會被它吞掉
    window.addEventListener('keydown', (e) => {
      const cmd = hostedCommandOfKey(e);
      if (!cmd || !NS.state.readerHostPage || !NS.state.active) return;
      // preventDefault 擋掉 macOS ⌥P 的字元輸入（π）
      e.preventDefault();
      e.stopImmediatePropagation();
      dispatchHostedCommand(cmd);
    }, true);
  }

  // v1.7.79：懸浮按鈕長按選單「送到 <儲存服務>」的 content 端直送流程（Safari /
  // iOS / iPadOS 用）。v0.8.165 首次實作、v0.8.166 因「iOS 上 toast 不顯示、無回饋」
  // 整段撤掉；此次依 Jimmy 2026-08-20 需求復活。
  //
  // 為什麼要在 content 端 fetch：原本長按選單送出走 CUSTOM_COMMAND → SW
  // sendToReadwiseFromCommand 由 **service worker** 端 fetch，iOS Safari 的背景頁被
  // 系統積極掛起、背景 fetch silently 失敗（與快速鍵送出同一先天限制；popup 軌早在
  // v0.8.65 就因此改成 extension 頁直送繞過 SW）。content script 在前景分頁不會被
  // 掛起，且 Safari / Firefox 的 content script 帶 host_permissions `<all_urls>` 的
  // 跨來源 fetch 權限、不受 CORS 擋。Chrome 自 M85 起 content fetch 改走頁面來源
  // CORS 會被擋，故 Chrome / Firefox 仍轉 SW（分流在 floating-icon.js sendToService）。
  //
  // 當年「toast 不顯示」的根因很可能已被 v1.6.24 根治：那時 toast host 掛在 body，
  // 而本流程會先 enterReaderMode()——cleaner 的動態 observer 會把 body 直系子當雜訊
  // 藏掉，toast 剛好在該範圍內。v1.6.24 起 toast host 改掛 documentElement（與
  // floating-icon 同款），結構上不再被掃到。仍需 TestFlight 實機覆核。
  //
  // 單一資料源：憑證 → 摘要 → 送出 → 結果訊息走 popup-core.saveDocumentFlow，
  // 與 SW 快速鍵軌同一個函式；本函式只負責「確保有主文可抽」與 toast 呈現。
  // ---- 除錯記錄（v1.8.0）--------------------------------------------------
  // lib/logger.js 是 content_scripts 第一筆，此處只負責把開關同步進去（設定在
  // storage.sync.debugLog）。記錄策略見 lib/logger.js 檔頭；content 端目前只埋
  // 送出流程（save 分類），detect / clean / style 的埋點另行分批加入。
  // 開關的即時同步掛在**既有的** storage.onChanged listener 內（下方 reader 設定
  // 那條），不另外註冊一個——多註冊一個 listener 會讓「main.js 的 onChanged
  // listener」不再唯一，既有 forcing spec（keyguard / space-scroll / reapply）
  // 靠「第一個 addListener 區塊」定位，會全部抓錯對象
  const JLog = (typeof window !== 'undefined' && window.__JReadLogger) || null;
  if (JLog) {
    JLog.configure({ context: 'content' });
    getSettings().then((s) => { if (s) JLog.setEnabled(!!s.debugLog); }).catch(() => {});
  }
  function logSave(message, data, level) {
    if (!JLog) return;
    try { JLog.log(level || 'info', 'save', message, data); } catch (_) { /* log 不可影響主流程 */ }
  }

  // review 2026-12-03 F2-02：頁面直送（Safari）進行中再觸發不開第二輪（SW 軌的守門在 service-worker.js）
  let sendingToService = false;
  async function sendCurrentPageToService() {
    if (sendingToService) { logSave('送出進行中，略過重複觸發（content 直送軌）', {}); return; }
    sendingToService = true;
    try { return await sendCurrentPageToServiceOnce(); } finally { sendingToService = false; }
  }
  async function sendCurrentPageToServiceOnce() {
    const P = (typeof window !== 'undefined' && window.__JReadPopup) || null;
    const toastId = P ? P.SAVE_PROGRESS_TOAST_ID : 'jread-save';
    const progressMs = P ? P.SAVE_PROGRESS_TOAST_MS : 15000;
    // 進行中訊息共用同一個 toast id（後一則取代前一則，不疊成一排殘影）
    const showProgress = (message) => showToast(message, 'info', { id: toastId, duration: progressMs });
    const showResult = (message, kind) => showToast(message, kind, { id: toastId });
    const startedAt = Date.now();
    const since = () => Date.now() - startedAt;
    // 2026-10-07 review C-18(b)：平台 gate 放進函式自身，不靠呼叫端（floating-icon）
    // 分流。v1.6.26 把 GET_SETTINGS 的憑證裁掉是為了「content 端從不碰憑證」，本直送
    // 軌在 Safari 讀憑證是必要取捨（SW 掛起）——但函式掛在 NS 上，任何未來呼叫端
    // 或 Chrome 上誤觸都會把 token 讀進 content。非 Safari 一律轉 CUSTOM_COMMAND SW
    // 軌（與快速鍵同一條 sendToReadwiseFromCommand），不讀 storage、不碰憑證。
    if (!(NS.isSafariRuntime && NS.isSafariRuntime())) {
      safeSendMessage({ type: NS.MSG.CUSTOM_COMMAND, payload: { command: 'send-to-readwise' } });
      return;
    }
    logSave('觸發送出（content 直送軌）', { url: location.href.slice(0, 200) });
    if (!P) {
      logSave('popup-core 模組未載入', {}, 'error');
      showResult(_t('送出失敗：模組未載入'), 'error');
      return;
    }

    // 1. 確認閱讀模式啟動；未啟動先進入（enterReaderMode 是 async，回傳即代表
    //    cleaner / styler 跑完，不需 SW 軌那種輪詢 GET_READER_STATE）
    // v3.29.0：YouTube 影片頁不進閱讀模式（那裡是影院模式），直接抽影片資料
    if (!NS.state.active && !NS.state.cinemaActive && !isYouTubeSavePage()) {
      const ok = await enterReaderMode();
      if (!ok) return;   // enterReaderMode 失敗時已自行彈「無法偵測主文」toast
    }

    // 1.5 讀設定（服務 / 憑證 / 摘要）。v3.4.2 移到抽取之前：抽取要知道送去哪個服務
    //（影片 iframe 要不要轉縮圖＋圖說，見 buildCleanHtml 步驟 3.45）
    let settings;
    try {
      // v2.6.0：各服務憑證欄位讀 popup-core SERVICE_SETTINGS_DEFAULTS 單一資料源（含 jreader）
      settings = await browser.storage.sync.get(P.saveSettingsQuery()); // v3.13.0：含摘要的 AI 供應商設定
    } catch (_e) {
      showResult(_t('無法讀取設定，請稍後再試'), 'error');
      return;
    }

    // 2. 抽 reader card payload（content 端直接呼叫，不經訊息往返）
    const extracted = await extractPayloadForSave({ service: settings.storageService });
    if (extracted && extracted.ok) {
      const p = extracted.payload || {};
      logSave('抽取完成', {
        htmlLen: (p.html || '').length, textLen: (p.text || '').length,
        imgTags: ((p.html || '').match(/<img\b/gi) || []).length,
        isTranslated: !!p.isTranslated, elapsedMs: since()
      });
    }
    if (!extracted || !extracted.ok) {
      logSave('抽取失敗', { reason: extracted && extracted.reason, elapsedMs: since() }, 'error');
      showResult(extracted && extracted.reason === 'NOT_APPLICABLE_IN_CINEMA'
        ? _t('影院模式無法送出') : _t('閱讀模式未啟動'), 'error');
      return;
    }

    // 3.5 Instapaper 轉 SW 軌：Instapaper 的 OAuth 簽章需要 app 層 consumer key
    // （lib/instapaper-keys.js），該檔刻意只載進擴充自有頁 / background，不注入一般
    // 網頁（見檔頭註解）。content 端沒有金鑰可簽，故 Instapaper 使用者仍走 background
    // ——Safari / Firefox 的 event page（background.html / firefox-build scripts）自本版
    // 起也載 lib/instapaper.js + keys（2026-10-07 review E-1；之前只有 Chrome SW 的
    // importScripts 分支載，event page 醒著也沒 client 可簽、一律回 CONFIG），轉軌後
    // 可送。剩下的失敗面只有「background 沒醒」（iOS 回收），是已知取捨（Readwise
    // 才是直送軌涵蓋的路徑）。2026-10-07 review C-21：舊註解把失敗歸因「SW 掛起」
    // 是錯的事實，已改寫。
    if (settings && settings.storageService === 'instapaper') {
      safeSendMessage({ type: NS.MSG.CUSTOM_COMMAND, payload: { command: 'send-to-readwise' } });
      return;
    }

    // 4. 摘要 + 送出 + 結果訊息（與 SW 軌共用 saveDocumentFlow）
    // v1.8.0：包 try/catch——saveDocumentFlow 內部已對網路層做分類回傳，但模組
    // 缺席 / payload 建構這類例外仍會往上冒，沒接住就等於「送出中…」自己淡掉、
    // 失敗零提示（與 SW 軌 wrapper 同一條理由）
    let toast;
    let result;
    logSave('開始送出', { service: settings.storageService, elapsedMs: since() });
    try {
      ({ toast, result } = await P.saveDocumentFlow({
        settings,
        payload: extracted.payload || {},
        onProgress: (stage) => {
          logSave(`進度：${stage}`, { elapsedMs: since() });
          showProgress(P.SAVE_PROGRESS[stage] || P.SAVE_PROGRESS.sending);
        }
      }));
    } catch (err) {
      const reason = String((err && err.message) || err || '').slice(0, 60);
      logSave('送出流程拋出例外', { reason, elapsedMs: since() }, 'error');
      showResult(_t('送出失敗（{reason}）', { reason: reason || _t('內部錯誤') }), 'error');
      return;
    }
    logSave('送出結果', {
      ok: !!(result && result.ok), status: result && result.status, error: result && result.error,
      toast: toast && toast.message, elapsedMs: since()
    }, (result && result.ok) ? 'info' : 'error');
    showResult(toast.message, toast.kind);
  }
  NS.sendCurrentPageToService = sendCurrentPageToService;

  // v3.2.0：iOS / iPadOS 分享面板「JRead」——分享擴充的前置 JS（JRead Share/preprocess.js）
  // 在頁面裡 dispatch 請求事件，這裡負責「確保閱讀模式 → 抽 payload → 交給分享擴充」，與懸浮
  // 按鈕「送到…」用同一個 extractReaderPayload（清過雜訊、已翻譯、含編輯模式移除的段落）。
  //
  // 兩段式（模擬器實測：Safari 只等前置 JS 約 1～2.5 秒，超過就交出空值；長文光進閱讀模式
  // 就超過）：
  //   1. 收到請求立刻回 ack 事件 → 前置 JS 帶著請求 id 結束（不等內容）
  //   2. 抽完以 runtime 訊息 SHARE_PAYLOAD 交給 background → sendNativeMessage → 原生 handler
  //      寫進 App Group 收件匣（Shared/ShareInbox.swift）→ 分享擴充依 id 取件後送出
  // 送出不在這裡做：頁面事件任何網站 JS 都能偽造，所以本接口不讀憑證、不送出。偽造請求最多
  // 讓頁面閃一下閱讀模式（原本沒開就退回原狀，Jimmy 2026-11-25 裁定）並在收件匣留一個沒人
  // 取的檔（原生端定期清掉），另有冷卻時間。runtime 訊息頁面偽造不了，收件匣只有擴充寫得進去。
  // 協定：請求 detail＝請求 id 字串；ack detail＝JSON 字串（跨 isolated world 只傳字串最保險）
  const SHARE_EXTRACT_REQUEST = 'jread-share-extract-request';
  const SHARE_EXTRACT_RESPONSE = 'jread-share-extract-response';
  const SHARE_EXTRACT_COOLDOWN_MS = 3000;
  const SHARE_REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
  let shareExtractBusy = false;
  let shareExtractLastAt = 0;
  async function extractForShare() {
    const wasActive = !!NS.state.active;
    try {
      // v3.29.0：YouTube 影片頁走影片存法（不進閱讀模式、影院模式開著也能存）
      if (isYouTubeSavePage()) {
        const yt = await NS.youtubeSave.buildPayload({});
        return yt && yt.ok ? { ok: true, payload: yt.payload } : { ok: false, reason: (yt && yt.reason) || 'NO_ARTICLE' };
      }
      if (NS.state.cinemaActive) return { ok: false, reason: 'NOT_APPLICABLE_IN_CINEMA' };
      if (!wasActive) {
        const ok = await enterReaderMode({ silent: true });
        if (!ok) return { ok: false, reason: 'NO_ARTICLE' };
      }
      // v3.4.2：本接口不讀設定（見上方註解：頁面事件可偽造，不碰 storage），送去哪個服務
      // 不明＝service 不給，影片 iframe 一律轉縮圖＋圖說（NS.exportKeepsVideoIframes）。
      // 代價：Readwise 使用者從分享面板送沒翻譯的頁面，拿到縮圖連結而非 Readwise 播放器
      const extracted = extractReaderPayload({ service: undefined });
      if (!wasActive) exitReaderMode();
      if (!extracted || !extracted.ok) return { ok: false, reason: (extracted && extracted.reason) || 'NO_ARTICLE' };
      return { ok: true, payload: extracted.payload };
    } catch (err) {
      if (!wasActive && NS.state.active) exitReaderMode();
      return { ok: false, reason: 'ERROR', detail: String((err && err.message) || err || '').slice(0, 120) };
    }
  }
  async function handleShareExtractRequest(id) {
    const ack = (obj) => {
      try {
        window.dispatchEvent(new CustomEvent(SHARE_EXTRACT_RESPONSE, { detail: JSON.stringify(Object.assign({ id }, obj)) }));
      } catch (_) { /* ack 失敗＝前置 JS 判定這頁沒有 JRead */ }
    };
    const now = Date.now();
    if (shareExtractBusy || now - shareExtractLastAt < SHARE_EXTRACT_COOLDOWN_MS) {
      ack({ stage: 'ack', ok: false, reason: 'BUSY' });
      return;
    }
    shareExtractBusy = true;
    shareExtractLastAt = now;
    ack({ stage: 'ack', ok: true });
    try {
      const result = await extractForShare();
      safeSendMessage({ type: NS.MSG.SHARE_PAYLOAD, payload: { id, result: JSON.stringify(result) } });
    } finally {
      shareExtractBusy = false;
    }
  }
  if (NS.isSafariRuntime && NS.isSafariRuntime() && window === window.top) {
    window.addEventListener(SHARE_EXTRACT_REQUEST, (e) => {
      const id = e && typeof e.detail === 'string' ? e.detail : '';
      if (!SHARE_REQUEST_ID_RE.test(id)) return;
      handleShareExtractRequest(id);
    });
  }

  // v1.5.13：給 floating-icon 長按選單（YouTube watch 專用）用的明確語意 toggle。
  // 不走 dispatchLocalCommand 的快速鍵跨模式重導——選單列的標籤是「啟動/關閉影院模式」
  // 與「啟動/關閉無邊模式」，動作必須與標籤一致，不能被重導成「退出另一個 active 模式」。
  // cinema / borderless 互斥仍由 enterCinemaMode（啟動 cinema 前先退 borderless）與
  // toggleBorderless（willEnter 時先 exitReaderMode 退 cinema）各自的 mutex 處理：
  //   - 影院：toggleReader() 在 YouTube watch 上 enterReaderMode→enterCinemaMode；
  //     cinema active 時（NS.state.active=true）走 exitReaderMode 退出；borderless active 時
  //     NS.state.active=false → 進 cinema，enterCinemaMode mutex 自動退掉 borderless。
  //   - 無邊：toggleBorderless() 已含 mutex，borderless active 直接退、否則先退 cinema 再進。
  NS.toggleYouTubeCinema = () => toggleReader();
  NS.toggleYouTubeBorderless = () => toggleBorderless();

  // v1.0.22：給 reader.html（擴充自有頁）的 reader-app.js 呼叫——自建 container
  // 直接進入閱讀模式，重用 finalizeEnter 全套收尾（styler / positionMemory /
  // keyguard / 模組同步）。
  NS.enterFromContainer = enterFromContainer;

  // v0.7.143：reapply 走 debounce 合併。popup 連點 stepper 字級/版心會觸發多次
  // storage.sync.set → 多次 restore + await getSettings + apply 並發纏繞——
  // originalStyles 可能 snapshot 已套樣式的中間狀態，最後 exit 還原不回原貌。
  // 200ms 對人類連點足夠合併、對「單次調整」無感。
  // v0.8.148：從 storage.onChanged 閉包內搬到模組層——onMessage 的 REAPPLY_SETTINGS
  // handler（iOS onChanged 丟事件的兜底）也要呼叫同一個 scheduleReapply，單一資料源。
  //
  // 2026-11-15 review C-04：頁面恢復（pageshow / 切回分頁）那條路只在「重讀到的
  // 有效設定與上次套用的不同」時才重套。改前每次切回分頁都整套 restore + apply +
  // 翻頁重排，CDP 量到 wiki 15K 節點頁捲動 0.97s、翻頁 1.69s 的主執行緒工作（一般
  // 新聞頁 40–74ms），而桌機絕大多數時候設定根本沒變。
  //   - opts.resume === true 才可能跳過；onChanged / REAPPLY_SETTINGS 不帶 opts，
  //     一律重套。同一個 200ms 視窗內只要有一發不帶 resume，整批就不跳
  //   - iOS 兜底不變：popup 改設定已落 storage、onChanged 被丟 → resume 重讀到的
  //     設定與上次套用的不同 → 照常重套
  //   - 讀不到設定（null）或還沒有套用記錄時不跳
  let reapplyTimer = null;
  let reapplyForced = false;
  let lastAppliedSettingsSig = null;
  function settingsSignature(settings) {
    if (!settings || typeof settings !== 'object') return null;
    try {
      return JSON.stringify(Object.keys(settings).sort().map(k => [k, settings[k]]));
    } catch (_) { return null; }
  }
  // 每次 styler.apply 之前呼叫（進場 finalizeEnter 與下面的重套），apply 前取簽章
  // 以免下游改到 settings 物件
  function noteAppliedSettings(settings) {
    lastAppliedSettingsSig = settingsSignature(settings);
  }
  // v2.5.12：捲動 → 翻頁的設定切換（popup 開翻頁 / ⌥P / 設定檔），D-1 的鏡像。
  // v0.7.227 翻頁模式第一版起，這個方向只做 captureScrollY（那是給「之後關翻頁 / 退出」
  // 用的捲回位置），翻頁模組 install 一律回 lastRatio——第一次開翻頁是 0＝第 1 頁，
  // 開過又關再開則是「上次離開翻頁時的頁」，都跟使用者此刻捲到哪裡無關（probe：合成
  // 長文捲到 50% 開翻頁 → 1 / 59；翻到第 5 頁 → 關翻頁 → 捲到 85% → 再開 → 5 / 59）。
  //
  // 做法：styler.restore **之前**（閱讀版面還在、文件可捲）取捲動進度比例，翻頁模組
  // install 完再 goToPage 到對應頁。比例定義與 position-memory capture() 的捲動模式
  // 相同（scrollTop ÷ 可捲距離），頁碼對映走同一個 resolvePageIndex——「捲動比例 ↔
  // 頁碼」這份事實不另寫一份；切模式前後算出來的閱讀進度比例也因此相同。
  // 比例近似、不是內容錨點：兩種版面的內容分布不完全成比例（圖片、斷頁留白），實測
  // 落點與切換前畫面上的內容差 0–1 頁（切換後才載入的 lazy 圖把頁數撐大時會再偏，
  // 翻頁模組重測只保頁碼）。頁首（0）一定是第 1 頁、頁尾（1）一定是末頁。
  // 第 1 頁也要 goToPage（不能比照 applyEntry 的 n > 0 才跳）——install 可能已經先跳到
  // 舊 lastRatio 的頁。
  // 兩個函式都住在 scheduleReapply 區塊內、自己吞例外：量不到就維持改前行為。
  function capturePagedSwitchOnRatio() {
    try {
      const sc = document.scrollingElement || document.documentElement;
      if (!sc) return null;
      const maxTop = Math.max(0, sc.scrollHeight - window.innerHeight);
      if (!(maxTop > 0)) return 0;
      const r = sc.scrollTop / maxTop;
      return Number.isFinite(r) ? r : null; // 超出 0–1（橡皮筋回彈）由頁碼對映那邊夾
    } catch (_) { return null; }
  }
  function applyPagedSwitchPage(ratio) {
    try {
      const pm = NS.pagedMode;
      if (ratio === null || !pm || !pm.isInstalled() || typeof pm.goToPage !== 'function') return;
      const p = pm.getPosition();
      if (!p || !(p.total >= 1)) return;
      const entry = { mode: 'scroll', ratio };
      const n = (NS.positionMemory && typeof NS.positionMemory.resolvePageIndex === 'function')
        ? NS.positionMemory.resolvePageIndex(entry, p.total)
        : Math.max(0, Math.min(p.total - 1, Math.round(ratio * (p.total - 1))));
      pm.goToPage(n);
    } catch (_) { /* 對映失敗不阻斷 reapply（停在 install 自己回的頁） */ }
  }
  // v3.10.1：等「下一次重套跑完」的人（NS.setPagedSuspended 要等版面換好）。重套被後來的呼叫取消重排時
  // 留著、等真的跑完那次一起通知
  let reapplyWaiters = [];
  function flushReapplyWaiters() {
    const w = reapplyWaiters;
    reapplyWaiters = [];
    for (const f of w) { try { f(); } catch (_) { /* noop */ } }
  }
  // v3.10.1（Jimmy 2026-12-01「翻頁模式下無法編輯文章，請自動切到捲動模式，編輯完畢後再切回來」）：
  // on＝暫時用捲動模式套版面（getSettings 讀到的 pagedMode 蓋成 false），off＝拿掉。設定本身不動——
  // 存檔後重新整理自然回到翻頁。回 Promise：版面換好（重套跑完）才 resolve(true)；沒變化 / 不在閱讀模式 false
  NS.setPagedSuspended = function (on) {
    const v = !!on;
    if (!!NS.state.pagedSuspended === v) return Promise.resolve(false);
    NS.state.pagedSuspended = v;
    if (!NS.state.active || NS.state.cinemaActive || !NS.state.articleEl || !NS.styler) return Promise.resolve(false);
    return new Promise((resolve) => {
      reapplyWaiters.push(() => resolve(true));
      scheduleReapply();
    });
  };

  function scheduleReapply(opts) {
    if (!(opts && opts.resume === true)) reapplyForced = true;
    if (reapplyTimer) clearTimeout(reapplyTimer);
    // v3.10.1：本體包 try / finally——不論從哪個 guard return，跑完都通知 reapplyWaiters
    reapplyTimer = setTimeout(async () => {
      try {
      reapplyTimer = null;
      const forced = reapplyForced;
      reapplyForced = false;
      // v0.7.143：cinema mode active 時 articleEl=null，styler.restore null 無意義
      // 且可能 throw；明確 guard 避免誤觸發。reader mode 中途切到 cinema 不該踩。
      if (!NS.state.active || NS.state.cinemaActive) return;
      if (!NS.state.articleEl || !NS.styler) return;
      // 2026-10-07 review D-1：settings 先讀——翻頁 → 捲動的切換要在 styler.restore
      //（multicol 還在、頁碼 / 欄位幾何有效）**之前**知道「要關翻頁」，才抓得到
      // 目前頁的內容錨點。舊順序是 restore → getSettings，等知道要關翻頁時版面
      // 已經是捲動版面、讀到第幾頁的事實已丟。
      const settings = await getSettings();
      // v0.8.36：await 期間使用者可能已按 ESC 退出 / 切 cinema / SPA 導航
      // 拆卡（exit 是同步的、不被 enterInFlight 擋）——此時 articleEl 已是
      // null，繼續 apply 會注入無主 stylesheet 並在 inactive 狀態下覆寫
      // originalStyles。await 之後必須重跑同一組 guard。
      if (!NS.state.active || NS.state.cinemaActive) return;
      if (!NS.state.articleEl || !NS.styler) return;
      // C-04：resume 路徑、設定與上次套用的相同 → 不重套
      const sig = settingsSignature(settings);
      if (!forced && sig !== null && sig === lastAppliedSettingsSig) return;
      // 2026-10-07 review D-1：翻頁 → 捲動的設定切換（popup 關翻頁 / ⌥P / 設定檔）。
      // 舊版 uninstall 無 opts 路徑用 savedScrollY（進場前**原網頁**的 scrollY，或
      // 中途開翻頁那一刻的 reader scrollY）rAF 捲回——跟使用者翻到第 N 頁完全無關
      //（probe 實證：原頁捲 1200 → 翻頁模式翻到末頁 → 關翻頁後落在第 3 段）。
      // 改比照真退出：restore 前以 captureExitScrollAnchor 取目前頁第一個內容
      // 節點，uninstall 走 deferScrollRestore（不排 rAF、回傳值不用——那是原頁
      // 位置），捲動版面套好後用該節點 rect 捲到 REST 落點（applyExitScrollAnchor
      // 同一份算法）；錨點量不到時退 lastRatio 近似。
      let pagedSwitchAnchor = null;
      let pagedSwitchRatio = 0;
      const pagedWasOn = !!(NS.pagedMode && NS.pagedMode.isInstalled());
      const pagedTurningOff = pagedWasOn && !(settings && settings.pagedMode === true);
      if (pagedTurningOff) {
        try {
          const p = NS.pagedMode.getPosition();
          pagedSwitchRatio = (p && p.total > 1) ? p.idx / (p.total - 1) : 0;
          pagedSwitchAnchor = captureExitScrollAnchor();
        } catch (_) { pagedSwitchAnchor = null; }
      }
      // v2.5.12：反方向（捲動 → 翻頁）——同樣要在 restore 之前取位置（見
      // capturePagedSwitchOnRatio 註解）。只在「這次重套把翻頁打開」時取；翻頁本來就
      // 開著的重套（改字級等）與進場直接是翻頁模式都不經過這裡
      const pagedTurningOn = !pagedWasOn && !!(NS.pagedMode && settings && settings.pagedMode === true);
      const pagedSwitchOnRatio = pagedTurningOn ? capturePagedSwitchOnRatio() : null;
      // 2026-10-07 review C-3：restore → apply 之間**不可有 await**。v1.9.17 以前
      // getSettings 夾在中間，storage IPC 期間瀏覽器會 paint 出原站版型（probe：
      // 8 次切主題有 1–3 次、每次 17–34ms 的 frame 讀不到 reader stylesheet）；
      // D-1 把 getSettings 提到前面後量到 0。forcing：review-1007-b7-c3 spec。
      NS.styler.restore(NS.state.articleEl, NS.state.originalStyles);
      // v0.7.227：styler 重注入前捕捉卷動位置（pagedMode 中途開啟場景：
      // 此刻 CSS 已 restore、文件可卷動且停在使用者讀到的位置）
      if (NS.pagedMode) NS.pagedMode.captureScrollY();
      lastAppliedSettingsSig = sig;
      NS.state.originalStyles = NS.styler.apply(NS.state.articleEl, settings);
      // v0.7.227：reapply 後重同步翻頁模組（pagedMode 切換 / 字級版心調整
      // 都會改頁面切割，模組內部重算頁數並回到原閱讀比例）；spaceScroll
      // 跟著重同步（依 pagedMode installed 狀態讓位或恢復）
      syncPagedModeFromSettings(settings, pagedTurningOff ? { deferScrollRestore: true } : undefined);
      if (pagedTurningOff && NS.pagedMode && !NS.pagedMode.isInstalled()) {
        applyPagedSwitchScroll(pagedSwitchAnchor, pagedSwitchRatio);
      }
      // v2.5.12：翻頁模組剛裝好、頁數已量——跳到切換前捲動位置對應的頁
      if (pagedTurningOn) applyPagedSwitchPage(pagedSwitchOnRatio);
      syncSpaceScrollFromSettings(settings);
      } catch (err) {
        // v3.28.6（review 2026-12-26 R6-03）：重套途中丟例外時 styler.restore 可能已經跑完——
        // 閱讀樣式撤了、state.active 還是 true、簽章也已更新（之後切回分頁的重套會判定「設定沒變」
        // 而不跑），使用者看到半套頁面、再改設定也救不回。進場路徑對同樣的失敗有 rollback，這裡補上：
        // 簽章清掉，再走逐段容錯的退出把頁面還原成原站
        lastAppliedSettingsSig = null;
        try { console.warn('[JRead] 重套失敗，退出閱讀模式還原頁面：', err); } catch (_) { /* noop */ }
        try { if (typeof JLog !== 'undefined') JLog.log('error', 'reader', 'reapply failed', { message: String((err && err.message) || err) }); } catch (_) { /* log 不可影響主流程 */ }
        try { if (NS.state.active) exitReaderModeImpl(); } catch (_) { /* 還原失敗：console 已有訊號 */ }
      } finally { flushReapplyWaiters(); }
    }, 200);
  }

  browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === NS.MSG.TOGGLE_READER_MODE) {
      (async () => {
        // v1.7.39：最後保險 catch——toggle 中途 throw 時 sendResponse 永不被
        // 呼叫，popup 端 callback 懸空（按鈕卡「處理中」）。回報當下真實 state。
        try {
          sendResponse(await toggleReader());
        } catch (err) {
          try { console.warn('[JRead] toggle 失敗：', err); } catch (_) { /* noop */ }
          sendResponse({ active: !!NS.state.active, error: 'TOGGLE_FAILED' });
        }
      })();
      return true;
    }

    // v0.8.148：popup commitSave 後送來的「即時重套」訊息——iOS Safari popup 開啟時
    // 底層頁面被掛起、storage.onChanged 廣播被丟掉（桌機 Chrome 無此問題），靠這條
    // 主動訊息補上即時重套。閱讀模式未啟動 / cinema 下 guard no-op（同 onChanged 路徑）。
    // scheduleReapply 200ms debounce 與 onChanged 合併，桌機不會雙重重套。
    // 2026-10-07 review C-18(a)：debug bridge 動作經 SW development install gate 後
    // 中繼回來才執行（payload 由 SW 端白名單驗過；這裡再驗一次不信任 payload）。
    if (msg.type === NS.MSG.JREAD_DEBUG_ACTION_RELAY) {
      const action = msg.payload && msg.payload.action;
      const engine = msg.payload && msg.payload.engine;
      if (DEBUG_BRIDGE_ACTIONS.includes(action)) {
        try { runDebugBridgeAction(action, typeof engine === 'string' ? engine : undefined); }
        catch (err) { try { console.warn('[JRead] debug bridge action 失敗：', err); } catch (_) { /* noop */ } }
      }
      sendResponse({ ok: true });
      return; // 同步回應
    }

    if (msg.type === NS.MSG.REAPPLY_SETTINGS) {
      if (NS.state.active && !NS.state.cinemaActive && NS.state.articleEl && NS.styler) {
        scheduleReapply();
      }
      sendResponse({ ok: true });
      return; // 同步回應
    }

    // v3.11.4：manifest 快速鍵挑目標分頁——SW 問「這頁現在有沒有鍵盤焦點」
    //（Safari 全螢幕左右分割時「目前視窗」不可靠，見 popup-core pickCommandTab）
    if (msg.type === NS.MSG.QUERY_FOCUS) {
      let focused = false;
      try { focused = document.hasFocus(); } catch (_) { /* 回 false＝交給 SW 退回原判斷 */ }
      sendResponse({ focused });
      return; // 同步回應
    }

    // v0.7.228：SW dispatchCommand 委派（manifest 預設鍵路徑）。command 白名單
    // ——訊息來源雖限 extension 內部，仍防 payload 偽造 / 打錯字眼靜默 no-op。
    if (msg.type === NS.MSG.DISPATCH_COMMAND) {
      const command = msg.payload && msg.payload.command;
      const allowed = ['toggle-reader-mode', 'toggle-youtube-borderless', 'toggle-paged-mode', 'send-to-service'];
      if (!allowed.includes(command)) {
        sendResponse({ ok: false });
        return; // sync
      }
      // v3.28.1：同一次按鍵已由網頁 keydown 那層執行過（custom-shortcuts.js 預設鍵 fallback）
      // → 不再做一次。要回 ok，否則 SW 會當成內容腳本沒注入而重新注入
      const CS = NS.customShortcuts;
      if (CS && typeof CS.claimCommand === 'function' && !CS.claimCommand(command, 'browser')) {
        sendResponse({ ok: true });
        return; // sync
      }
      (async () => {
        sendResponse(await dispatchLocalCommand(command));
      })();
      return true;
    }

    if (msg.type === NS.MSG.GET_READER_STATE) {
      // v0.7.133：siteMode 讓 popup 知道當前頁面型態（'youtube-cinema' /
      // 'article' / null=不適用），用來切換按鈕文字「啟動影院模式」vs
      // 「切換閱讀模式」+ 控制 Readwise 按鈕可見性。
      // 'article' = detector 偵測得到主文；null = 既非 cinema 也偵測不到主文
      // （chrome:// 類禁注入頁面則 sendMessage 直接 reject、popup 走另一路徑）。
      // v0.7.143：改走 NS.detector.probe()（輕量、不 mutate DOM）。
      // 既有 detect() 在 popup 開啟時跑完整 promote / narrow / shadow replica
      // appendChild 流程，光是 probe siteMode flag 就在 page DOM 注入 shadow
      // 替身——副作用 + 效能浪費。probe() 只跑 read-only 4 策略決定 siteMode。
      let siteMode = null;
      if (NS.detector && typeof NS.detector.probe === 'function') {
        try {
          const result = NS.detector.probe();
          siteMode = result && result.siteMode ? result.siteMode : null;
        } catch (_) { /* probe 失敗 = null */ }
      }
      sendResponse({
        active: !!NS.state.active,
        cinemaActive: !!NS.state.cinemaActive,
        // v0.7.134：borderless 跟 reader / cinema 完全獨立，自己一條軸；popup
        // 用此值切「啟動 / 退出無邊模式」按鈕文字。
        borderlessActive: !!(NS.borderless && NS.borderless.isActive && NS.borderless.isActive()),
        // v0.8.108：編輯模式是否啟動——popup 用來切「編輯模式 / 完成編輯」按鈕文字
        editModeActive: !!(NS.editMode && NS.editMode.isActive()),
        // v1.5.1：本頁是否為 reader 自有頁（article feed 閱讀／feed 列表）。popup 用來
        // 隱藏「進入 Reader / 送到 Readwise / 編輯模式」三顆——這些在 Reader 內都是雜訊
        //（已在 Reader、文章本就來自 Readwise、reader 版型無需手動移雜訊）。
        readerHostPage: !!NS.state.readerHostPage,
        siteMode
      });
      return; // sync
    }

    if (msg.type === NS.MSG.EXTRACT_READER_HTML) {
      // v3.29.0：YouTube 影片頁的抽取是非同步的（fetch 影片資料＋等逐字稿面板）
      if (isYouTubeSavePage()) {
        extractPayloadForSave({ service: msg.service })
          .then((r) => sendResponse(r), () => sendResponse({ ok: false, reason: 'ERROR' }));
        return true;
      }
      sendResponse(extractReaderPayload({ service: msg.service }));
      return; // sync
    }

    // v0.8.108：編輯模式 toggle（popup 按鈕觸發）。已啟動 → 退出；未啟動 →
    // 進入（enterEditMode 內 guard 閱讀模式須 active）。
    if (msg.type === NS.MSG.EDIT_MODE_TOGGLE) {
      if (NS.editMode && NS.editMode.isActive()) {
        exitEditMode();
        sendResponse({ ok: true, active: false });
      } else {
        sendResponse(enterEditMode());
      }
      return; // sync
    }

    // v0.7.89：SW（快速鍵觸發送 Readwise）→ content：顯示結果 toast
    if (msg.type === NS.MSG.SHOW_TOAST) {
      const p = msg.payload || {};
      // v1.7.36：id / duration 由發送端決定——快速鍵送出流程用同一個 id 讓
      // 「送出中…→產生摘要中…→結果」三則接替顯示（見 SW sendToReadwiseFromCommand）
      showToast(p.message || '', p.kind || 'info', {
        id: typeof p.id === 'string' ? p.id : '',
        ...(typeof p.duration === 'number' ? { duration: p.duration } : {})
      });
      sendResponse({ ok: true });
      return; // sync
    }

    // v0.7.134：YouTube 無邊模式 toggle（SW 快速鍵 / popup 按鈕觸發）。獨立
    // 於 reader mode / cinema mode 之外——不動 NS.state、不切 icon / badge，
    // 純粹委派給 NS.borderless.toggle()。非 YouTube watch 頁 toggle() 自己
    // no-op，這裡不再 guard 一次。
    if (msg.type === NS.MSG.TOGGLE_YT_BORDERLESS) {
      // v0.7.143 互斥邏輯在 toggleBorderless()（v0.7.228 抽出共用，見上方）
      sendResponse(toggleBorderless());
      return; // sync
    }

  });

  // 設定變更即時套用：popup 的加減/切換動作會寫入 chrome.storage.sync，
  // 這裡監聽變更，若閱讀模式正在開啟就 restore + 重新 apply styler。
  // 走 storage.onChanged 而非訊息，好處是即使同時有多個分頁開啟閱讀模式，
  // 每個 tab 的 content script 都會收到事件、各自更新。
  if (browser.storage && browser.storage.onChanged) {
    // scheduleReapply 已搬到模組層（v0.8.148，與 onMessage REAPPLY_SETTINGS 共用）。
    browser.storage.onChanged.addListener((changes, area) => {
      // v1.9.14：本機設定檔狀態（storage.local profileState）變了＝這台裝置換了
      // 設定檔或調了草稿 → 重套（guard 與 pageshow 兜底同一支）
      // v3.13.2：本機設定（字級；擴充在 local、App / 網頁版在 sync）變了同樣重套
      const PD = window.__JReadProfiles;
      if (PD && typeof PD.deviceChangeOf === 'function' && PD.deviceChangeOf(changes, area)) reapplyFromStorageOnResume(true);
      if (area === 'local') {
        const P = window.__JReadProfiles;
        if (P && P.STATE_KEY in changes) reapplyFromStorageOnResume(true);
        return;
      }
      if (area !== 'sync') return;
      // v1.8.0：除錯記錄開關即時生效（設定頁打開開關後不必重載擴充）。放在
      // active guard 之前——不論當前是否閱讀模式都要同步
      if ('debugLog' in changes && JLog) JLog.setEnabled(!!changes.debugLog.newValue);
      // v1.6.14：linkFollowReader 快取即時更新（click handler 同步讀）。放在 active guard
      // 之前——設定改變時不論當前是否閱讀模式都要更新快取，下次點連結才對。
      if ('linkFollowReader' in changes) {
        _linkFollowReader = changes.linkFollowReader.newValue !== false;
      }
      if (!NS.state.active) return;
      // v0.7.131：blockPageShortcuts 即時切換——options 改 toggle 後立刻生效，
      // 不需 toggle reader mode。獨立處理，不走 styler restore/apply 路徑。
      // v1.6.24：cinema mode 排除——影院模式 active=true 但刻意不裝 keyguard
      //（YouTube 的 j/k/l/space/f/m 是 player 控制必備，見 keyguard 註解），
      // 下方的 cinemaActive early return 在本分支之後、擋不到這條。
      if ('blockPageShortcuts' in changes && !NS.state.cinemaActive) {
        const next = changes.blockPageShortcuts.newValue;
        if (next === false) uninstallKeyguard();
        else installKeyguard();
      }
      // v0.7.216：spaceScrollRatio 即時切換——options 改數值後立刻生效。
      // v1.7.42：cinema mode 排除（比照上方 blockPageShortcuts 分支的 v1.6.24
      // guard）——影院模式 active=true 但 articleEl=null、spaceScroll 刻意不裝，
      // 這裡 sync 會以 null articleEl 誤裝模組。
      if ('spaceScrollRatio' in changes && !NS.state.cinemaActive) {
        syncSpaceScrollFromSettings({ spaceScrollRatio: changes.spaceScrollRatio.newValue });
      }
      // v1.7.62：閒置隱藏游標即時切換——關掉時要立刻讓已藏起來的游標現形
      //（syncIdleCursorFromSettings → uninstall 內含 showCursor），否則使用者
      // 得退出閱讀模式才救得回游標。cinema / 編輯模式的排除在 wrapper 內。
      if ('idleCursorHide' in changes) {
        syncIdleCursorFromSettings({ idleCursorHide: changes.idleCursorHide.newValue });
      }
      // v1.5.4：頁碼指示開關已移除（頁碼一律顯示，是翻頁模式唯一進度載體），原本
      // 的即時切換 listener 連同設定一併刪除。
      // v0.8.40：閱讀位置記憶效期即時切換——改成 0 停止當前追蹤；0 → 正值
      // 下次進入閱讀模式生效（當前 session 不回溯補追蹤）。
      if ('positionMemoryDays' in changes && NS.positionMemory) {
        NS.positionMemory.setDays(changes.positionMemoryDays.newValue);
      }
      // v0.7.143：cinema mode active 時不走 styler reapply 路徑（articleEl=null）
      if (NS.state.cinemaActive) return;
      if (!NS.state.articleEl || !NS.styler) return;
      // v0.7.227：pagedMode 走 reapply 路徑——CSS 注入/移除需要 styler 重建
      // stylesheet，模組 install/uninstall 在 scheduleReapply 尾端同步
      // v1.9.0：補 titleFontSize（設定檔切換只走 onChanged、不再靠 REAPPLY_SETTINGS 補）
      // v1.9.14：補 profiles——套用中的設定檔被「更新」（本機 popup 或另一台裝置）
      // 時快照內容變了，有效版面跟著變；沒套用設定檔時多重套一次是冪等的
      // 2026-11-15 review C-02：版面欄位清單讀 settings-defaults.js PROFILE_KEYS 單一資料源
      //（原本手抄一份、已人工補過三次）；pangu 不屬設定檔但同樣要重套
      const PF = window.__JReadProfiles;
      const relevantKeys = [...((PF && PF.KEYS) || []), 'pangu', 'profiles'];
      const hasRelevant = relevantKeys.some(k => k in changes);
      if (!hasRelevant) return;
      scheduleReapply();
    });
  }

  // v0.8.164：頁面恢復（pageshow / 由隱藏轉可見）重讀 storage 重套設定——iOS
  // 訊息不可靠的結構性兜底，與 browser.* Promise 遷移互補。
  //
  // 根因（memory project_ios_popup_suspends_page_onchanged_dropped）：iOS Safari
  // popup 開啟時底層頁面 JS 被掛起，期間的 storage.onChanged 廣播被「丟掉」（不排隊、
  // 不補送）；popup 內改字級 / 主題其實已持久化到 storage.sync.set，但 content 收不到
  // 變更事件→不重套，使用者要重整網頁才生效（= Jimmy 回報「popup 套設定字體 +/- 沒
  // 反應」的直接根因）。popup commitSave 後主動送的 REAPPLY_SETTINGS（v0.8.148）是第一道
  // 兜底，但 iOS 偶發回收整個擴充訊息層時連那發也會掉。
  //
  // 本層是「不依賴任何訊息送達」的最終兜底：頁面恢復可見時，content 自己重讀 storage
  // （scheduleReapply 內 await getSettings 直讀 browser.storage.sync）重套——只要使用者
  // 在 popup 改過設定（已落 storage），回到頁面就一定看到最新版型。閱讀模式未啟動 /
  // cinema 由 scheduleReapply 內 guard no-op；桌機 Chrome 頁面不掛起、onChanged 照收，
  // 設定沒變時不重套（2026-11-15 review C-04，判定在 scheduleReapply）。
  // 2026-11-15 review C-04：resume 路徑帶 { resume: true }——重讀到的設定與上次套用的
  // 相同就不重套（判定在 scheduleReapply 內）。force 給 storage.local profileState 的
  // onChanged 用（真的有變更事件，一律重套）
  function reapplyFromStorageOnResume(force) {
    if (!NS.state.active || NS.state.cinemaActive || !NS.state.articleEl || !NS.styler) return;
    scheduleReapply(force === true ? undefined : { resume: true });
  }
  // pageshow：bfcache 還原（e.persisted=true）與一般導航顯示都涵蓋；不分 persisted，
  // guard 在 reapplyFromStorageOnResume 內。
  window.addEventListener('pageshow', () => reapplyFromStorageOnResume());
  // visibilitychange → visible：popup 收合 / 切回分頁時底層頁恢復的主訊號（iOS popup
  // 掛起底層頁，收合即觸發 visible）。
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reapplyFromStorageOnResume();
  });

  // Page-world debug bridge：允許 main-world JS（chrome-in-chrome MCP /
  // devtools console）透過 dispatchEvent 觸發 reader mode toggle、reload
  // extension、查詢狀態。content script 在 isolated world、page main world
  // 無法直接呼叫；DOM event 跨 world 廣播，是合法的單向 page→isolated 通道。
  // 用法（page world）：
  //   window.dispatchEvent(new CustomEvent('__jread_debug', { detail: { type: 'toggle' } }));
  //   window.dispatchEvent(new CustomEvent('__jread_debug', { detail: { type: 'enter' } }));
  //   window.dispatchEvent(new CustomEvent('__jread_debug', { detail: { type: 'exit' } }));
  //   window.dispatchEvent(new CustomEvent('__jread_debug', { detail: { type: 'set-theme', theme: 'dark' } }));  // 'light' | 'dark' | 'sepia' | 'gray' | 'night'
  //   window.dispatchEvent(new CustomEvent('__jread_debug', { detail: { type: 'set-paged', paged: true } }));  // v1.9.10：翻頁模式開/關（走 storage.onChanged reapply）
  //   window.dispatchEvent(new CustomEvent('__jread_debug', { detail: { type: 'reload' } }));
  // reload 走 sendMessage('JREAD_RELOAD') → SW handler 呼叫 chrome.runtime.reload()。
  // 不可從 content script 直接呼 chrome.runtime.reload —— 該 API 只 SW / popup /
  // options 可用，content script context 沒此 function，直呼會 TypeError
  // (v0.7.126 修法，v0.7.124-125 曾誤設計成 content script 直呼)。bridge bootstrap
  // 限制：jread 任何 bridge 邏輯改動後仍需先 manual reload 一次讓新 code 生效，
  // 之後 dispatch 'reload' 走 SW 中繼永久零介入。
  // 2026-10-07 review C-18(a)：toggle / enter / exit / translate 四個動作原本由
  // content 直接執行——任意網頁 JS 可在使用者進閱讀模式後每 100ms dispatch `exit`
  // 讓 JRead 在該站形同失效（DoS 級、不外洩），`translate` 讓頁面消耗使用者的
  // Shinkansen API 額度。改與 set-theme / set-paged / send-readwise / reload 同款：
  // content 只送 JREAD_DEBUG_ACTION 給 SW，SW 過 development install gate 後以
  // JREAD_DEBUG_ACTION_RELAY 中繼回本 tab 才執行（runtime.onMessage 只收擴充內部
  // 訊息，頁面偽造不了）。unpacked（harness / cage）照常可用、多一個 SW round-trip
  //（毫秒級），store / 正式安裝 silently reject；translate 的 shinkansen-debug-response
  // 等待方式不變。`isTrusted` 擋不住（cage 也是合成事件）所以不走那條。
  const DEBUG_BRIDGE_ACTIONS = ['toggle', 'enter', 'exit', 'translate'];
  function runDebugBridgeAction(action, engine) {
    if (action === 'toggle') {
      if (NS.state.active) exitReaderMode();
      else enterReaderMode();
    } else if (action === 'enter') {
      if (!NS.state.active) enterReaderMode();
    } else if (action === 'exit') {
      if (NS.state.active) exitReaderMode();
    } else if (action === 'translate') {
      // 觸發 Shinkansen 翻譯（跨 extension debug bridge）。
      // Shinkansen 的 content script 監聽 'shinkansen-debug-request' custom
      // event（isolated world 間 DOM event 共享）。支援 engine 參數：
      //   { type: 'translate' }                     → 預設引擎
      //   { type: 'translate', engine: 'google' }   → Google MT（免 API key）
      const act = engine ? 'TRANSLATE_ENGINE' : 'TRANSLATE';
      const detail = engine ? { action: act, engine } : { action: act };
      window.dispatchEvent(new CustomEvent('shinkansen-debug-request', { detail }));
    }
  }
  NS.runDebugBridgeAction = runDebugBridgeAction;

  window.addEventListener('__jread_debug', (e) => {
    const type = (e && e.detail && e.detail.type) || 'toggle';
    if (DEBUG_BRIDGE_ACTIONS.includes(type)) {
      const engine = e && e.detail && e.detail.engine;
      const payload = { action: type };
      if (typeof engine === 'string' && engine) payload.engine = engine;
      safeSendMessage({ type: NS.MSG.JREAD_DEBUG_ACTION, payload });
    } else if (type === 'set-theme') {
      // Page Rounds 暗色模式驗收用。cage javascript_tool 跑在 main world，
      // 無法存取 chrome.storage.sync；透過 bridge 讓 isolated world 代寫。
      // 寫完後 onChanged listener 自動 scheduleReapply，不需額外觸發。
      // v0.8.36 安全 hardening：改經 SW 中繼 + development install gate（與
      // reload 同款防護）。舊版 content 直寫 storage.sync——任意網頁 JS 可
      // dispatch 本 event 改寫使用者 theme（sync 會同步到所有裝置）。Store /
      // 正式安裝一律拒絕；unpacked（Claude 自主 debug / cage）照常可用。
      const theme = e && e.detail && e.detail.theme;
      // v2.3.0：白名單讀 settings-defaults.js THEME_NAMES 單一資料源
      const themeNames = globalThis.__JReadThemeNames || [];
      if (theme && themeNames.includes(theme)) {
        safeSendMessage({ type: NS.MSG.JREAD_DEBUG_SET_THEME, payload: { theme } });
      }
    } else if (type === 'set-paged') {
      // v1.9.10：cage 驗翻頁模式切換用——{ type: 'set-paged', paged: true|false }。
      // 與 set-theme 同款經 SW 中繼 + development install gate；SW 寫
      // storage.sync.pagedMode 後由本檔 onChanged listener 走 reapply 路徑。
      const paged = e && e.detail && e.detail.paged;
      if (typeof paged === 'boolean') {
        safeSendMessage({ type: NS.MSG.JREAD_DEBUG_SET_PAGED, payload: { paged } });
      }
    } else if (type === 'send-readwise') {
      // v1.7.3：debug bridge 觸發「送到儲存服務」——與快速鍵 send-to-readwise
      // 同一條 SW 軌（sendToReadwiseFromCommand）。設計給 Claude 自主驗匯出
      // pipeline 用（cage 無法點 popup、鍵盤快速鍵被 WPA 吞）。SW 端與 reload
      // 同款 development install gate：store / 正式安裝拒絕，任意網頁 dispatch
      // 本 event 不會把使用者當前頁面偷送進他的 Readwise。
      safeSendMessage({ type: NS.MSG.JREAD_DEBUG_SEND_READWISE });
    } else if (type === 'reload') {
      // v0.7.126：chrome.runtime.reload() 在 content script context 不存在
      // （Uncaught TypeError: chrome.runtime.reload is not a function）——
      // 該 API 僅 SW / popup / options page 可呼叫。改透過 sendMessage 給 SW
      // 中繼觸發 reload。
      // v3.26.12：這裡不先退出閱讀模式——SW 過 development install gate 後才
      // 中繼 exit 回來（商店安裝下任意網頁 dispatch 本 event 不可踢掉閱讀模式）
      safeSendMessage({ type: NS.MSG.JREAD_RELOAD });
    }
  });

  // v0.7.155：auto-enable 網域 — 當前 hostname 命中 settings.autoEnableDomains
  // 時 silent 進閱讀模式（偵測失敗不彈 toast，避免沒主動觸發卻彈錯誤訊息）。
  // 共用判定：document_idle 首次載入 + SPA 路由變化重觸發都走這條（單一資料源）。
  async function autoEnableMatchesCurrentRoute() {
    const helper = window.__JReadDomainMatch;
    if (!helper) return false;
    const settings = await getSettings();
    if (!settings) return false;
    const list = Array.isArray(settings.autoEnableDomains) ? settings.autoEnableDomains : [];
    return !!helper.matchHostname(location.hostname, list);
  }

  // v1.6.14：連結延續閱讀模式。閱讀模式下點文內連結 → 記 link intent 到 storage.local；
  // 目標頁（原分頁 / 新分頁皆落在該 URL）載入時比對命中即 silent 進閱讀模式。
  // 純決策 / list 讀寫在 content/link-follow.js（單一資料源 + forcing spec）；此處只做
  // click 事件綁定 + storage 副作用。setting linkFollowReader 預設開；快取成模組變數供
  // click handler 同步讀（click → 導航之間沒空間 await 設定）。
  let _linkFollowReader = true;
  (async function seedLinkFollowSetting() {
    try {
      const s = await getSettings();
      if (s && typeof s.linkFollowReader === 'boolean') _linkFollowReader = s.linkFollowReader;
    } catch (_) { /* 讀不到：維持預設開 */ }
  })();

  function recordLinkIntent(url) {
    const LF = window.__JReadLinkFollow;
    if (!LF) return;
    try {
      if (!(browser.storage && browser.storage.local)) return;
      // read-modify-write：readerLinkIntent 這個 key 跨分頁共享，必須保留其他分頁的
      // pending intent（naive set 整包覆蓋會洗掉別的分頁剛記的）。同分頁導航非即時
      //（換頁需先抓目標頁 HTML），get→set 來得及；失敗則此頁不延續（安靜降級）。
      browser.storage.local.get({ [LF.STORAGE_KEY]: [] }).then((v) => {
        const cur = v && Array.isArray(v[LF.STORAGE_KEY]) ? v[LF.STORAGE_KEY] : [];
        const next = LF.addIntent(cur, url, Date.now());
        const p = browser.storage.local.set({ [LF.STORAGE_KEY]: next });
        if (p && p.catch) p.catch(() => {});
      }).catch(() => {});
    } catch (_) { /* context invalidated 等：略過 */ }
  }

  function onReaderLinkClick(e) {
    if (!NS.state.active) return;    // 只在閱讀模式下延續
    if (!_linkFollowReader) return;  // 設定關閉
    const LF = window.__JReadLinkFollow;
    if (!LF) return;
    const t = e.target;
    const a = t && t.closest ? t.closest('a[href]') : null;
    if (!a) return;
    const decision = LF.shouldRecord({
      button: e.button,
      altKey: e.altKey,
      defaultPrevented: e.defaultPrevented,
      href: a.href,
      currentHref: location.href,
      hasDownload: a.hasAttribute('download')
    });
    if (!decision.record) return;
    recordLinkIntent(decision.url);
  }

  // v1.9.2：閱讀模式下內容圖連結（站方 lightbox 觸發器）點擊吞掉。決策在 link-follow.js
  // shouldSwallowImageLinkClick（含根因與範圍說明）；此處只收集 DOM 事實 + 攔事件。
  // window capture：早於站方 React / 委派 root handler，stopImmediatePropagation 才擋得住
  // lightbox portal 的掛載；preventDefault 擋原生導航到圖檔。
  function onReaderImageLinkClick(e) {
    if (!NS.state.active || !NS.state.articleEl) return;
    // v2.5.27：圖片預覽。決策與 DOM 事實收集在 image-viewer.js（decideClick /
    // handleClick）；開了預覽就不交給站方、也不導航（連到圖檔的圖片連結由「吞掉」
    // 改成「開預覽」）。沒開（小圖、連到文章的圖片連結、帶修飾鍵…）往下走原本的判定。
    if (NS.imageViewer && NS.imageViewer.handleClick(e, NS.state.articleEl)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const LF = window.__JReadLinkFollow;
    if (!LF || !LF.shouldSwallowImageLinkClick) return;
    const t = e.target;
    const a = t && t.closest ? t.closest('a[href]') : null;
    if (!a) return;
    const swallow = LF.shouldSwallowImageLinkClick({
      button: e.button,
      metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey,
      href: a.href,
      inArticle: NS.state.articleEl.contains(a),
      wrapsMedia: !!a.querySelector('img, picture')
    });
    if (!swallow) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  (function installReaderLinkFollow() {
    if (window.top !== window.self) return; // 導航延續只對主框架有意義
    window.addEventListener('click', onReaderImageLinkClick, true);
    // bubble phase（capture:false）：站點 SPA router 的 preventDefault 已在此前發生，
    // 才讀得到 e.defaultPrevented=true（capture phase 早於站點 handler、永遠讀到 false）。
    document.addEventListener('click', onReaderLinkClick, false);
    // 中鍵開新分頁多數瀏覽器發 auxclick（button 1）而非 click——同款處理。
    document.addEventListener('auxclick', onReaderLinkClick, false);
  })();

  // 目標頁載入時消費 link intent：命中回 true（呼叫端 silent 進閱讀模式）。
  // 設定關 / 無命中回 false。一律讀寫（即使命中也剪過期、寫回消費後 list）。
  async function consumeLinkIntentForCurrentRoute() {
    const LF = window.__JReadLinkFollow;
    if (!LF || !(browser.storage && browser.storage.local)) return false;
    const s = await getSettings();
    if (!s || s.linkFollowReader === false) return false;
    try {
      const v = await browser.storage.local.get({ [LF.STORAGE_KEY]: [] });
      const cur = v && Array.isArray(v[LF.STORAGE_KEY]) ? v[LF.STORAGE_KEY] : [];
      const { matched, nextList } = LF.consumeMatch(cur, location.href, Date.now());
      if (matched || nextList.length !== cur.length) {
        const p = browser.storage.local.set({ [LF.STORAGE_KEY]: nextList });
        if (p && p.catch) p.catch(() => {});
      }
      return matched;
    } catch (_) { return false; }
  }

  (async function tryAutoEnableOnLoad() {
    try {
      if (window.top !== window.self) return;
      const auto = await autoEnableMatchesCurrentRoute();
      // link intent 一律檢查（即使 auto 已 true 也消費 token、避免殘留）
      const link = await consumeLinkIntentForCurrentRoute();
      if (!auto && !link) return;
      if (NS.state.active) return;
      await enterReaderMode({ silent: true });
    } catch (_) { /* getSettings/detector 失敗：保持原頁面、不打擾 */ }
  })();

  // v0.8.21 C1：SPA 導航偵測。
  //
  // 動機：SPA 站（Next.js / React Router / Vue Router 等）路由切換**不重載
  // content script**——舊版只在 document_idle 注入時跑一次 auto-enable，且
  // reader card 綁的是「舊路由」的 DOM。使用者在 SPA 站 reader mode 下點到
  // 下一篇文章時：(a) 舊 reader card 殘留、新內容被它蓋住；(b) auto-enable
  // 網域不會對新路由重觸發。
  //
  // 對策：偵測路由變化 → 先 exitReaderMode（拆掉綁舊 DOM 的 reader card）→
  // 視情況重觸發（使用者原本就在 reader mode、或新路由命中 auto-enable 網域
  // → 等新內容渲染後 silent 重進）。
  //
  // 為何不 monkey-patch history.pushState / replaceState（review 原始建議）：
  // content script 跑在 **isolated world**，`window.history` 是與頁面 main
  // world 分離的 wrapper——在 isolated world 改寫 history.pushState **攔不到
  // 頁面自己呼叫的 pushState**（頁面看到的是 main world 的原版）。要真正攔
  // 需注入 main-world script（web_accessible_resource），代價與 CSP 風險高。
  // 改用 content script 可靠的三個訊號：
  //   1. popstate（back / forward / hash 路由，window 事件兩個 world 都收得到）
  //   2. <title> childList MutationObserver（SPA 換頁幾乎都更新 document.title，
  //      DOM 共享、content script 收得到）
  //   3. location.href 輪詢（catch-all：少數換頁不動 title 也不發 popstate 的
  //      pushState 路由；800ms 輕量輪詢，成本可忽略）
  // 三者都收斂到 onRouteChange()，以 location.href 是否真的變化為準（去重：
  // title 因未讀數「(1) …」變動但 href 沒變則不誤判為導航）。
  // v0.8.35：路由比對 key 必須剝掉「錨點型 hash」——閱讀模式刻意保留 <a>（硬教訓
  // 九），點文內註腳 / TOC 錨點（href="#fn1"）會讓 location.href 變化，舊版以完整
  // href 比對 → 800ms 輪詢誤判為換頁 → 強制退出再 silent 重進，頁面閃回原站、
  // 捲動位置全失。例外：hash-router SPA（`#/path`、`#!/path`）的 hash 是真路由，
  // 保留進比對 key（剝掉會讓 hash-router 站換頁後 reader card 綁舊內容）。
  // 判別是結構性的：錨點 fragment 不會以 `/` 或 `!` 開頭，router hash 慣例以
  // `#/` 或 `#!` 開頭。
  // 擴充自有頁的 origin 是揮發性的：iOS Safari 的 `safari-web-extension://<UUID>/`
  // host 每次 Safari 重啟換一組新 UUID（2026-06-28 模擬器實證：terminate→relaunch
  // base URL 由 2F7E8BA1… 變 F78F88DC…；磁碟上 readingPositions 的 Article View
  // 記錄散落在多組死 UUID host 下）。位置記憶 key 若含這段 origin，重啟後同一篇
  // JReader Article View（reader/article.html?id=<docId>）就變成新 key、上次存的
  // 記錄變孤兒 → 強制關閉 Safari 後回不到上次頁碼（options 診斷顯示 found=否、但
  // 磁碟筆數沒少＝資料在、key 對不上）。對擴充自有頁改用「path+search(+hash)」當
  // 穩定身分（docId 在 search、跨 UUID 不變）；http(s) 一般網頁 origin 有意義（區
  // 分站點）必須保留。結構性通則（描述 URL scheme 結構、非站點特判）。
  //
  // v2.4.11（2026-11-15 review D-02）：JReader Article View 的 key 只留文件身分
  //（`?id=`）。v1.5.11 定「path+search」時 search 只有 `?id=<docId>`；之後多了
  // `&meta=`（v1.6.0，標題 / 作者 / 來源等 feed metadata）與 `&tab=`（v2.2.10，來源
  // 分頁）——同一篇文章換分頁進來（v2.4.0 右滑到 Later 後從 Later 打開）或 Readwise
  // 補抓到作者，key 就不同、上次存的位置變孤兒。App 內的 jread-app:// origin 固定但
  // search 同樣帶這兩個參數，一併收斂成同一把 key（與擴充頁同形，不含 origin）。
  // 升級前存下的舊 key（帶 &meta / &tab）由 position-memory 的 legacyKeyMatch 接手。
  function stripVolatileExtensionOrigin(href) {
    try {
      const u = new URL(href);
      const own = ['safari-web-extension:', 'chrome-extension:', 'moz-extension:', 'jread-app:'];
      if (own.includes(u.protocol)) {
        if (/\/reader\/article\.html$/.test(u.pathname) && u.searchParams.has('id')) {
          return u.pathname + '?id=' + encodeURIComponent(u.searchParams.get('id'));
        }
        // jread-app:// 的其他頁維持原 href（origin 固定、沒有揮發問題）
        if (u.protocol === 'jread-app:') return href;
        return u.pathname + u.search + u.hash;
      }
    } catch (_) {}
    return href;
  }

  function spaRouteKey(href) {
    href = stripVolatileExtensionOrigin(href);
    const i = href.indexOf('#');
    if (i === -1) return href;
    const hash = href.slice(i);
    if (hash.startsWith('#/') || hash.startsWith('#!')) return href; // hash-router
    return href.slice(0, i); // 錨點型 hash：不算導航
  }

  let _spaLastUrl = spaRouteKey(location.href);
  let _spaReenterTimer = null;
  let _spaInstalled = false;

  function onSpaRouteChange() {
    const url = spaRouteKey(location.href);
    if (url === _spaLastUrl) return; // 路由 key 沒變 = 非真導航（title 雜訊 / 錨點跳轉等）
    _spaLastUrl = url;
    // v0.8.45：URL 變了 ≠ 真導航——先驗 DOM 事實。無限捲動站（thenewslens
    // 實證）preload 下一篇 + 依「視口目前在哪篇」replaceState 切 URL 與
    // title；進入 reader mode 的瞬間 cleaner / styler 讓頁面高度劇變，站方
    // 視口判定被觸發、URL 被切到下一篇 → 舊版把這當真導航 exit → 還原原頁
    // → 站方又把 URL 切回 → 再觸發本 handler……reader mode 永遠掛不穩
    // （cage instrument 抓到 exit stack 源頭就是本 handler、當時 href 已是
    // 下一篇）。判別是結構性的：真 SPA 導航會把舊路由的 DOM 拆掉重建——
    // articleEl 必然 disconnected；無限捲動的 URL 同步不動原文章 DOM——
    // articleEl 仍連在文件上。還連著就保持 reader mode、只更新 _spaLastUrl。
    // cinema 模式 articleEl 為 null，自然走原 exit 路徑（YouTube SPA 導航
    // 行為不變）。
    // 2026-10-07 review C-2：合成容器（x-thread / fb-post clone、shadow 替身）是
    // JRead 自己掛在 body 的，站方路由切換不會拆它——isConnected 永遠 true、上面
    // 的豁免會把真導航也當無限捲動（x.com 上一頁後 reader 卡在舊推文串，cage
    // 實證）。這類容器一律視為「舊路由的 DOM」走 exit + silent 重進；原站 DOM
    // 容器維持 isConnected 判定（無限捲動站行為不變）。
    if (NS.state.active && NS.state.articleEl && NS.state.articleEl.isConnected &&
        !NS.isSyntheticReaderContainer(NS.state.articleEl)) return;
    // 路由變化：reader card 綁的是舊路由 DOM，先同步退出
    const wasActive = NS.state.active && !NS.state.cinemaActive;
    if (NS.state.active) {
      try { exitReaderMode(); } catch (_) { /* 退出失敗不阻斷後續 */ }
    }
    // 視情況重觸發：等新內容渲染後評估。debounce 合併連續路由跳轉。
    if (_spaReenterTimer) clearTimeout(_spaReenterTimer);
    _spaReenterTimer = setTimeout(async () => {
      _spaReenterTimer = null;
      try {
        if (NS.state.active) return; // 期間使用者已手動進入
        // wasActive（保留使用者閱讀意圖跨路由）或新路由命中 auto-enable 網域
        // → silent 重進（偵測失敗 no-op，不彈 toast）。
        const autoMatch = await autoEnableMatchesCurrentRoute();
        if (!wasActive && !autoMatch) return;
        if (NS.state.active) return;
        await enterReaderMode({ silent: true });
      } catch (_) { /* 重觸發失敗：保持原頁面 */ }
    }, 400);
  }

  // v3.21.0：自己人換了網址（JReader 文章頁把 article.html?id=…&meta=…&tab=… 收短成只剩 id，reader-cache
  // shortenArticleUrl）不是換頁——把「上次看到的路由」對齊現在的網址，下面的偵測才不會當成 SPA 導航去退出 / 重進
  NS.syncSpaRouteKey = function () { _spaLastUrl = spaRouteKey(location.href); };

  // v3.28.6（review 2026-12-26 R7-04）：頁內錨點導航後重送工具列圖示狀態。Chrome 對片段導航
  //（點註腳、目錄的 #anchor）也會發 tabs.onUpdated 的 status:'loading'，背景程式看到就把圖示與 ✓
  // 清掉（那是為了整頁導航後不殘留上一頁的狀態）——但片段導航不換文件，閱讀模式還開著，圖示卻
  // 像是關了（真 Chromium 實測：維基頁點註腳後 badge 從 "✓" 變 ""、data-jread-active 仍在）。
  // 背景那邊分不出兩種導航（沒有前一個網址可比），由這邊在 hashchange 時補送；隔 400ms 再送一次，
  // 蓋掉「訊息比 loading 事件先到」的順序
  window.addEventListener('hashchange', () => {
    if (!NS.state.active) return;
    const resend = () => { if (NS.state.active) safeSendMessage({ type: NS.MSG.SET_ACTIVE_ICON, payload: { active: true } }); };
    resend();
    setTimeout(resend, 400);
  });

  function installSpaNavigationWatch() {
    if (_spaInstalled) return;
    if (window.top !== window.self) return; // top-level frame 才偵測
    _spaInstalled = true;
    window.addEventListener('popstate', onSpaRouteChange);
    try {
      const titleEl = document.querySelector('title');
      if (titleEl) {
        new MutationObserver(onSpaRouteChange).observe(titleEl, { childList: true });
      }
    } catch (_) { /* 無 <title> / observer 不可用：靠 popstate + 輪詢 */ }
    try {
      setInterval(onSpaRouteChange, 800);
    } catch (_) { /* setInterval 不可用：靠事件 */ }
  }

  installSpaNavigationWatch();

  // v1.5.27：列印防護（print guard）。JRead 注入頁面的常駐 / 浮動 UI（懸浮按鈕、
  // 閱讀進度條、翻頁頁碼、toast、編輯工具列等）都是 position:fixed / absolute 的
  // 高 z-index 元素，掛在 documentElement。使用者按 Ctrl+P（或站點自身的列印，如
  // Google Docs）時瀏覽器會把這些浮動 UI 一起印進去（Jimmy 2026-07-01 回報，
  // 姊妹專案 Shinkansen 同款 bug）。修法：注入一條 @media print 規則把所有 JRead
  // 注入 UI 的 host id 隱藏。這些 host 本身在 light DOM，用 id 選取即隱藏整顆
  // （含 Shadow DOM 內容）。結構性通則（列舉 JRead 自有 id、非站點特判），且
  // 與閱讀模式開關無關——懸浮按鈕在非閱讀模式也常駐，故獨立注入、不綁 styler。
  // 走 NS.injectCssText 沿用 CSP-safe fallback（嚴格 style-src 站在 WebKit 退
  // adoptedStyleSheets）。只在 top frame 注入一次（浮動 UI 皆在 top frame）。
  (function injectPrintGuard() {
    try {
      if (window.top !== window.self) return;
      if (!NS.injectCssText) return;
      // review 2026-12-03 C-01：改用前綴（與 NS.isInjectedUiTarget 同一個判準）。原本逐一列 id，之後新增的
      // 圖片預覽、搜尋列、文章資訊面板等都沒補進來，開著列印會印在每一頁上
      NS.injectCssText('__jread-print-guard', `@media print {
  [id^="__jread-"] { display: none !important; }
}`);
    } catch (_) { /* 注入失敗不阻斷其他功能 */ }
  })();
})();
