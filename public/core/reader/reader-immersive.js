// JRead — Article View 沉浸閱讀：齒輪預設隱藏、點一下畫面切換（v3.5.0）
//
// 原本是 iOS App 專屬（v2.2.2，App shim installImmersive）：進文章時狀態列與 J 圖示一起藏，
// 點一下畫面兩者一起出現、再點一下一起藏。v3.5.0（Jimmy 2026-11-26「文章頁用齒輪代替 J，行為一樣」
//「網頁版和擴充也一起改」）搬到這裡，三種環境（App、網頁版、擴充的 Reader）共用同一份判定：
//   - 本模組：判定「乾淨的點一下」→ 切換 <html data-jread-chrome="shown|hidden">，樣式把懸浮按鈕
//     （floating-icon 的齒輪）藏起來，並在 window 發 'jread:chrome' 事件（detail.shown）
//   - App shim（safari-app/JRead-iOS/shim-src/app-backend.js）只聽事件、轉給原生藏 / 顯示狀態列
//
// 什麼算「點一下」：
//   - 觸控：單指、沒拖移（TAP_SLOP_PX）、沒長按（TAP_MAX_MS）、起手前沒有選取（畫重點中）。
//     v3.2.6：切換等 click 送出之後才做（touch 只負責判定）。在 touchend 當下切換的話，齒輪從透明
//     變可見，WebKit 把「點擊瞬間頁面有東西出現」當成 hover、不送 click——點圖片 / 連結要點兩次
//     （Jimmy 2026-11-25 回報，模擬器重現）。等 click 還有一個好處：click 的 target 是 WebKit
//     吸附後的元素，手指點偏到連結旁邊也判得出是點連結
//   - 滑鼠 / 觸控筆（v3.5.0 新增，電腦版）：pointerdown 到 click 之間沒拖移、按下前與 click 當下都沒有
//     選取（拖曳選字、雙擊選詞不切換）
//   - 點到連結、表單、頁碼指示器、自有 UI（懸浮按鈕、面板、重點工具列…）交給它們，不切換；
//     click 在 window 冒泡階段收：圖片預覽等自己處理掉（preventDefault / stopPropagation）的點擊不切換
//
// 左緣返回（App installEdgeBack）在 document-start 先掛、會 stopImmediatePropagation，同一段觸控不會再切換。
//
// v3.5.3 滑鼠移動浮現（設定 mouseRevealButtons，Jimmy 2026-11-26「在設定中加入選項：滑鼠移動浮現按鈕」）：
//   開著時，滑鼠移動 ≥ MOUSE_MOVE_MIN_PX 就顯示、停 MOUSE_IDLE_MS 收起（同 v3.4.4「← 列表」鈕與 idle-cursor
//   的 2 秒）；游標停在按鈕上或選單開著不收。滑鼠點一下畫面不再切換（剛浮現就被點擊收掉會很怪），觸控點按照舊
//   切換。設定值由 floating-icon.js 讀 storage 後交給 setMouseReveal（本模組不碰 storage）
//
// v3.26.5 點出來後自動收起（Jimmy 2026-12-08「點螢幕顯示按鈕後，十秒鐘沒有動作自動隱藏」）：
//   點一下（或 setShown(true)）顯示之後，TAP_IDLE_MS 內沒有任何操作就自己收起。操作＝觸控、按下滑鼠、
//   按鍵、滾輪、捲動，每次操作重新計時；游標停在按鈕上或選單開著不收（到期後再等一輪）。
//   滑鼠移動浮現那條有自己的 2 秒計時，不經過這裡。App 的狀態列聽同一個 jread:chrome 事件，一起收
//
// dual export：module.exports 給 jsdom spec、window.__JReadImmersive 給頁面。頁面載入時自己裝
//（只在 top frame；v3.5.1 起公開分享頁也有齒輪，一樣裝）
(function (global) {
  'use strict';

  const CHROME_ATTR = 'data-jread-chrome';
  const EVENT = 'jread:chrome';
  const TAP_SLOP_PX = 10;
  const TAP_MAX_MS = 350;
  // touchend / pointerup 之後等 click 的上限（單指點按 click 通常在幾十毫秒內送出）
  const TAP_CLICK_WAIT_MS = 1000;
  // JRead 注入的 UI 一律是 `__jread-` 開頭的 id（review 2026-12-03 E-13：原本逐一手抄 host id，漏了編輯
  // 工具列、確認框、快速鍵說明——shadow 內的點擊 target 會被改成 host，對不到 button，點「儲存／取消」
  // 順便切換了齒輪顯示）。`__jread-style` 這類 <style> 不會是點擊目標，前綴規則不會誤擋
  const TAP_SKIP = 'a, button, input, textarea, select, label, summary, video, audio, iframe, [contenteditable], ' +
    '[id^="__jread-"]';
  const TAP_IDLE_MS = 10000;      // 點出來後沒有操作多久自動收起（v3.26.5）
  const MOUSE_IDLE_MS = 2000;     // = idle-cursor.js IDLE_DELAY_MS
  const MOUSE_MOVE_MIN_PX = 2;    // = idle-cursor.js MOVE_THRESHOLD_PX（捲動觸發的原地 mousemove 不算）
  const KEEP_SHOWN = '#__jread-floating-host:hover';
  const HIDE_CSS = 'html[' + CHROME_ATTR + '="hidden"] #__jread-floating-host' +
    ' { opacity: 0 !important; pointer-events: none !important; }';

  function hasSelection(win) {
    const sel = win.getSelection && win.getSelection();
    return !!(sel && !sel.isCollapsed);
  }

  function install(win) {
    const doc = win.document;
    if (!doc || !doc.documentElement || doc.documentElement.hasAttribute(CHROME_ATTR)) return null;
    let shown = false;
    const apply = () => {
      doc.documentElement.setAttribute(CHROME_ATTR, shown ? 'shown' : 'hidden');
      try { win.dispatchEvent(new win.CustomEvent(EVENT, { detail: { shown } })); } catch (_e) { /* */ }
    };
    const style = doc.createElement('style');
    style.id = '__jread-immersive-style';
    style.textContent = HIDE_CSS;
    doc.documentElement.appendChild(style);

    let tap = null;
    let tapAt = 0;   // 乾淨點按結束的時刻；等對應的 click 來才切換
    let lastTapMouse = false;   // 那次點按來自滑鼠 / 觸控筆（v3.5.3 滑鼠移動浮現用）
    const far = (x, y) => !tap || Math.abs(x - tap.x) > TAP_SLOP_PX || Math.abs(y - tap.y) > TAP_SLOP_PX;

    // ---- 觸控（v3.2.6 的判定原樣搬過來）----
    win.addEventListener('touchstart', (e) => {
      tap = null;
      tapAt = 0;
      if (!e.touches || e.touches.length !== 1) return;
      if (hasSelection(win)) return;
      const t = e.touches[0];
      tap = { x: t.clientX, y: t.clientY, at: Date.now(), touch: true };
    }, { capture: true, passive: true });
    win.addEventListener('touchmove', (e) => {
      if (!tap) return;
      const t = e.touches && e.touches[0];
      if (!t || far(t.clientX, t.clientY)) tap = null;
    }, { capture: true, passive: true });
    win.addEventListener('touchend', (e) => {
      const start = tap;
      if (!start || !start.touch || (e.touches && e.touches.length)) { tap = null; return; }
      const t = e.changedTouches && e.changedTouches[0];
      const bad = !t || far(t.clientX, t.clientY) || Date.now() - start.at > TAP_MAX_MS;
      tap = null;
      if (!bad) { tapAt = Date.now(); lastTapMouse = false; }
    }, { capture: true, passive: true });
    win.addEventListener('touchcancel', () => { tap = null; tapAt = 0; }, { capture: true, passive: true });

    // ---- 滑鼠 / 觸控筆（觸控的 pointer 事件交給上面那套，不重複判定）----
    win.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch') return;
      tap = null;
      tapAt = 0;
      if (e.button != null && e.button !== 0) return;
      if (hasSelection(win)) return;
      tap = { x: e.clientX, y: e.clientY, at: Date.now(), touch: false };
    }, { capture: true, passive: true });
    win.addEventListener('pointerup', (e) => {
      if (e.pointerType === 'touch') return;
      const start = tap;
      if (!start || start.touch) return;
      const bad = far(e.clientX, e.clientY);
      tap = null;
      if (!bad) { tapAt = Date.now(); lastTapMouse = true; }
    }, { capture: true, passive: true });

    // ---- 滑鼠移動浮現（v3.5.3）----
    let mouseReveal = false;
    let idleTimer = null;
    let mx = null;
    let my = null;
    const menuOpen = () => {
      const F = win.__JRead && win.__JRead.floating;
      return !!(F && typeof F.isMenuOpen === 'function' && F.isMenuOpen());
    };
    const keepShown = () => {
      let hover = false;
      try { hover = !!doc.querySelector(KEEP_SHOWN); } catch (_e) { /* */ }
      return hover || menuOpen();
    };
    const idleHide = () => {
      idleTimer = null;
      if (keepShown()) { idleTimer = win.setTimeout(idleHide, MOUSE_IDLE_MS); return; }
      if (shown) { shown = false; apply(); }
    };

    // ---- 點出來後沒有操作自動收起（v3.26.5）----
    let tapIdleTimer = null;
    const tapIdleHide = () => {
      tapIdleTimer = null;
      if (!shown) return;
      if (keepShown()) { tapIdleTimer = win.setTimeout(tapIdleHide, TAP_IDLE_MS); return; }
      shown = false;
      apply();
    };
    // 顯示中就（重新）計時，已收起就取消
    const armTapIdle = () => {
      if (tapIdleTimer) { win.clearTimeout(tapIdleTimer); tapIdleTimer = null; }
      if (shown) tapIdleTimer = win.setTimeout(tapIdleHide, TAP_IDLE_MS);
    };
    // 任何操作都重新計時（只在計時中才動，平常零成本）
    const onActivity = () => { if (tapIdleTimer) armTapIdle(); };
    for (const type of ['touchstart', 'pointerdown', 'keydown', 'wheel', 'scroll']) {
      win.addEventListener(type, onActivity, { capture: true, passive: true });
    }
    win.addEventListener('mousemove', (e) => {
      if (!mouseReveal) return;
      if (mx !== null && Math.abs(e.clientX - mx) < MOUSE_MOVE_MIN_PX && Math.abs(e.clientY - my) < MOUSE_MOVE_MIN_PX) return;
      mx = e.clientX;
      my = e.clientY;
      if (!shown) { shown = true; apply(); }
      if (idleTimer) win.clearTimeout(idleTimer);
      idleTimer = win.setTimeout(idleHide, MOUSE_IDLE_MS);
    }, { capture: true, passive: true });

    win.addEventListener('click', (e) => {
      const at = tapAt;
      tapAt = 0;
      if (!at || Date.now() - at > TAP_CLICK_WAIT_MS || e.defaultPrevented) return;
      if (mouseReveal && lastTapMouse) return;   // v3.5.3：滑鼠移動浮現開著時，滑鼠點擊不切換
      if (hasSelection(win)) return;   // 滑鼠拖曳選字 / 雙擊選詞
      const tg = e.target;
      const el = tg && tg.nodeType === 1 ? tg : (tg && tg.parentElement);
      if (el && el.closest && el.closest(TAP_SKIP)) return;
      shown = !shown;
      apply();
      armTapIdle();
    });
    // bfcache 回來（從外部 / 列表再前進）原生狀態列可能已被別頁改過，重報一次
    win.addEventListener('pageshow', apply);
    apply();
    return {
      isShown: () => shown,
      setShown: (v) => { shown = !!v; apply(); armTapIdle(); },
      // v3.5.3：開 / 關滑鼠移動浮現。關掉時收掉計時器（已顯示的留著，之後照點一下切換）
      setMouseReveal: (v) => {
        mouseReveal = !!v;
        mx = null;
        my = null;
        if (!mouseReveal && idleTimer) { win.clearTimeout(idleTimer); idleTimer = null; }
      },
      isMouseReveal: () => mouseReveal
    };
  }

  const api = { install, CHROME_ATTR, EVENT, TAP_SKIP, TAP_SLOP_PX, TAP_MAX_MS, HIDE_CSS, TAP_IDLE_MS, MOUSE_IDLE_MS, MOUSE_MOVE_MIN_PX };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined' && global === window) {
    window.__JReadImmersive = api;
    // v3.5.1：公開分享頁也裝（分享頁有齒輪了，同樣平常藏、點一下出現）
    if (window === window.top) {
      api.instance = install(window);
      // v3.5.3：floating-icon 先載入、可能已讀到「滑鼠移動浮現」設定
      const F = window.__JRead && window.__JRead.floating;
      if (api.instance && F && typeof F.mouseRevealPref === 'function') api.instance.setMouseReveal(F.mouseRevealPref());
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
