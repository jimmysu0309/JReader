// lib/frame-guard.js — 擴充頁防嵌入（v3.26.12）
//
// reader/reader.html 與 reader/article.html 列在 manifest 的 web_accessible_resources
//（content script 要能用 location.href 導過去），所以任何網站都能把它們放進 <iframe>、
// 蓋在誘餌介面上騙使用者點擊（封存、刪除、送出）。JRead 自己從不把這兩頁放進 iframe，
// 所以規則很單純：在擴充 scheme 底下、又不是頂層文件，就把整頁藏起來。
//
// 必須排在會畫東西的模組之前（logger / i18n 之後即可，那兩支不畫）：先藏、後面的模組
// 才開始畫。藏起來的文件點不到，後續模組照跑也無妨（不用為了擋住它們改每一支的進入點）。
//
// 不套用的環境：
//   - iOS App（jread-app://）與 JReader 網頁版（https://）：scheme 不是擴充，直接略過。
//     App 只載 bundle 內的頁面；網頁版的嵌入防線在 host 端（Host 合約 frame-ancestors）。
//   - popup.html：合法嵌入（懸浮按鈕的浮層）走 popup.js 的 PANEL_HANDSHAKE，不載本檔。
(function (global) {
  'use strict';
  var EXT_SCHEME_RE = /^(chrome|moz|safari-web)-extension:$/;
  // 純決策：給 scheme 與「是不是頂層」，回要不要藏。測試直接呼叫
  function shouldBlock(protocol, isTop) {
    return EXT_SCHEME_RE.test(String(protocol || '')) && !isTop;
  }
  function isTopWindow(win) {
    try { return win.top === win; } catch (_e) { return false; }   // 讀不到＝跨來源嵌入
  }
  var blocked = false;
  try {
    blocked = shouldBlock(global.location && global.location.protocol, isTopWindow(global));
    if (blocked) {
      global.document.documentElement.style.setProperty('display', 'none', 'important');
    }
  } catch (_e) { /* 判不出來就不動（寧可不擋，也不要把正常頁面藏掉） */ }
  global.__JReadFrameGuard = { shouldBlock: shouldBlock, blocked: blocked };
})(typeof window !== 'undefined' ? window : this);
