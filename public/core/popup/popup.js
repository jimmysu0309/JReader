// JRead — Popup entry
// 綁 DOM 事件、呼叫 chrome API、委派核心邏輯給 popup-core.js。
// 狀態提示主要走頁面 toast（content script 負責渲染）；popup 本身僅在
// toast 進不去的禁止注入頁面（例如 chrome://）顯示錯誤。
// 頁面設定直接寫入 browser.storage.sync，content script 透過
// browser.storage.onChanged 即時套用（不需要額外訊息協定）。

// v3.16.0：介面多語系（lib/i18n.js；沒載入時退回繁中）。靜態文字由 i18n.js 自動換，這裡只管 JS 寫入的字
function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }

const versionEl = document.getElementById('version');
const statusEl = document.getElementById('status');
const toggleBtn = document.getElementById('toggle-btn');
const borderlessBtn = document.getElementById('borderless-btn');
const readerBtn = document.getElementById('reader-btn');
const readwiseBtn = document.getElementById('readwise-btn');
const editBtn = document.getElementById('edit-btn');
const readwiseStatusEl = document.getElementById('readwise-status');
const openOptionsLink = document.getElementById('open-options');
const shortcutEl = document.getElementById('shortcut-hint');
const fontSizeValEl = document.getElementById('font-size-val');
const fontAutoBtn = document.getElementById('font-auto-btn');
const titleFontSizeValEl = document.getElementById('title-font-size-val');
const titleFontAutoBtn = document.getElementById('title-font-auto-btn');
const lineHeightValEl = document.getElementById('line-height-val');
const lineHeightAutoBtn = document.getElementById('line-height-auto-btn');
const paragraphSpacingValEl = document.getElementById('paragraph-spacing-val');
const paragraphSpacingAutoBtn = document.getElementById('paragraph-spacing-auto-btn');
const contentWidthValEl = document.getElementById('content-width-val');
const fontFamilySelect = document.getElementById('font-family-select');
const latinFontSelect = document.getElementById('latin-font-select');
const latinFontRow = document.getElementById('latin-font-row');
const fontWeightBtns = document.querySelectorAll('[data-weight]');
// v2.3.0：左右對齊三段（off / cjk / all）
const textJustifyBtns = document.querySelectorAll('[data-justify]');
// v2.3.0：限定 [data-theme]——字重 / 左右對齊組也共用 .theme-btn 外觀，不能被當主題鈕綁 click
const themeBtns = document.querySelectorAll('.theme-btn[data-theme]');
const autoDomainRow = document.getElementById('auto-domain-row');
const autoDomainCb = document.getElementById('auto-domain-cb');
const autoDomainHostEl = document.getElementById('auto-domain-host');
const pagedModeCb = document.getElementById('paged-mode-cb');
// v3.5.3：滑鼠移動浮現按鈕（顯示條件見 IS_WEB 之後）
const mouseRevealCb = document.getElementById('mouse-reveal-cb');
const mouseRevealRow = document.getElementById('mouse-reveal-row');
// v3.7.0：文章列表卡片文字（只在從列表頁打開的功能選單顯示）
const feedTextGroup = document.getElementById('feed-text-group');
const feedScaleValEl = document.getElementById('feed-scale-val');
const feedTitleBtns = document.querySelectorAll('[data-feed-title]');
const feedProgressCb = document.getElementById('feed-progress-cb'); // v3.20.0
const feedSummaryBtns = document.querySelectorAll('[data-feed-summary]');
// v1.9.0：設定檔列
const profileSelect = document.getElementById('profile-select');
const profileSaveBtn = document.getElementById('profile-save-btn');
const profileDeleteBtn = document.getElementById('profile-delete-btn');
const profileNameInput = document.getElementById('profile-name-input');

// ---- 頁內浮層模式（v0.8.162，?panel=1）-------------------------------------
// 懸浮按鈕長按選單的「功能選單」在非 Safari 把本 popup 以 iframe 嵌進網頁當頁內
// 浮層（src 帶 ?panel=1，floating-icon.js openFeaturePanelIframe）。嵌入頁無法
// 自關（window.close 無效）→ 改 postMessage 通知外層 content script 收掉浮層；
// 並回報內容高/寬讓外層 iframe 收緊到內容尺寸（不留白）。非 panel（原生工具列
// popup）一律 no-op，維持原本行為。
const IS_PANEL = (() => {
  try { return new URLSearchParams(location.search).get('panel') === '1'; }
  catch (_e) { return false; }
})();
// ---- 深色介面（v3.30.0）-----------------------------------------------------
// <html data-ui="dark|light">，popup.html 的深色變數吃這個屬性。
// 工具列圖示選單：跟系統外觀。頁內浮層（?panel=1）：疊在閱讀主題的頁面上，跟閱讀主題
// （dark / night＝深色），設定讀到之前先用系統外觀（浮層 iframe 此時還沒顯示）
const DARK_READING_THEMES = ['dark', 'night'];
function uiSchemeFor(isPanel, theme, systemDark) {
  if (isPanel && theme) return DARK_READING_THEMES.includes(theme) ? 'dark' : 'light';
  return systemDark ? 'dark' : 'light';
}
const PANEL_TINT_THEMES = ['sepia', 'gray', 'night'];
function uiThemeFor(isPanel, theme) {
  return isPanel && PANEL_TINT_THEMES.includes(theme) ? theme : '';
}
const uiSchemeMq = (typeof window.matchMedia === 'function') ? window.matchMedia('(prefers-color-scheme: dark)') : null;
let uiSchemeTheme = null;
function applyUiScheme(theme) {
  if (theme !== undefined) uiSchemeTheme = theme;
  document.documentElement.dataset.ui = uiSchemeFor(IS_PANEL, uiSchemeTheme, !!(uiSchemeMq && uiSchemeMq.matches));
  // v3.31.0：頁內浮層的底色跟著五個閱讀主題（米色配米色、灰配灰、夜配夜藍；popup.html `data-ui-theme`）。
  // 工具列圖示選單不疊在閱讀頁上，不設
  const t = uiThemeFor(IS_PANEL, uiSchemeTheme);
  if (t) document.documentElement.dataset.uiTheme = t; else delete document.documentElement.dataset.uiTheme;
}
applyUiScheme();
if (uiSchemeMq && typeof uiSchemeMq.addEventListener === 'function') uiSchemeMq.addEventListener('change', () => applyUiScheme());

function closePanel() {
  if (!IS_PANEL) return;
  try { window.parent.postMessage({ type: 'jread-close-panel' }, '*'); } catch (_e) {}
}
if (IS_PANEL) {
  // v3.28.6（review 2026-12-26 R7b-02）：浮層模式自己接 Esc。浮層是擴充來源的 iframe，點過裡面任何
  // 控制項之後焦點在 iframe 內，按鍵不會傳到外層頁面（外層那支 Esc 處理收不到）——剛打開時 Esc 有效、
  // 點過之後無效。設定檔命名輸入框自己處理 Esc 並 stopPropagation，不會走到這裡
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.repeat) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    closePanel();
  });
  document.body.classList.add('panel-mode');
  const postPanelSize = () => {
    try {
      const rect = document.body.getBoundingClientRect();
      window.parent.postMessage({
        type: 'jread-panel-size',
        height: Math.ceil(rect.height),
        width: Math.ceil(rect.width)
      }, '*');
    } catch (_e) {}
  };
  window.addEventListener('load', postPanelSize);
  if (window.ResizeObserver) {
    try { new ResizeObserver(postPanelSize).observe(document.body); } catch (_e) {}
  }
  setTimeout(postPanelSize, 0);
}

// v1.7.44（X2）：panel 模式 clickjacking 防線——popup.html 對 <all_urls>
// web-accessible，任意網站可自行 iframe 嵌入 ?panel=1 蓋在誘餌 UI 上騙點擊。
// 載入時向 SW 驗證「本 tab 剛由 floating-icon 合法開啟浮層」（PANEL_OPENED
// 登記憑 sender.tab、頁面 JS 無法偽造；單次有效）。驗證通過前 capture 層
// 攔下 click / change，所有控制項互動 no-op。非 panel（原生工具列 popup /
// 新分頁開啟）不嵌在網頁內、無此攻擊面，不送握手。
// v2.2.5：iOS App 內建 JReader（jread-app://，擴充 API 由 App 的 shim 替身）沒有 background、
// 握手永遠失敗 → 浮層所有控制項被攔、設定改不了（Jimmy 2026-10-28 回報）。App 內也沒有
// 這個攻擊面：WKWebView 只載 App bundle 裡的擴充頁，外部連結一律交給 Safari 開
// （ViewController decidePolicyFor），沒有第三方網頁能嵌入本頁 → 直接視為已驗證。
// 判定訊號與 NS.isAppRuntime 相同（getURL scheme）——2026-11-15 review E-08 起兩邊都讀
// settings-defaults.js 的 __JReadPlatform.runtimeKindOf（popup 沒載 namespace.js）
const PLATFORM = window.__JReadPlatform;
const IS_APP = (() => {
  try { return PLATFORM.runtimeKindOf(browser.runtime.getURL('')) === 'app'; }
  catch (_e) { return false; }
})();
// v2.6.0：網頁版（JReader web host，lib/web-host-shim.js 替身）同樣沒有 background 可握手。
// 判定讀 web shim 的宣告（__jreadHost，見 settings-defaults runtimeKindOf）。網頁版的嵌入
// 防線在 host 端（Host 合約要求 frame-ancestors 'self'），這裡視為已驗證——握手照樣送
// 一次（shim 的 sendMessage 回 undefined，no-op），不另開分支
const IS_WEB = (() => {
  try { return PLATFORM.runtimeKindOf(browser.runtime.getURL(''), window.__jreadHost) === 'web'; }
  catch (_e) { return false; }
})();
// 沒有 background 的 host（App / 網頁版）：動作鈕與 footer 收掉、只留設定
const IS_HOSTED = IS_APP || IS_WEB;
// v3.5.3：「滑鼠移動浮現按鈕」這列只在 JReader 網頁版、有滑鼠的裝置顯示。網頁版沒有進階設定頁可去
//（擴充使用者在進階設定頁「游標」旁邊設）；擴充工具列 popup 全展開已貼著 590px 上限
//（popup-height-fits.spec），再多一列會出捲軸。觸控裝置（手機、平板、App）設定不生效（floating-icon.js）
if (mouseRevealRow) {
  let fine = false;
  try { fine = !!(window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches); } catch (_e) { fine = false; }
  mouseRevealRow.hidden = !(IS_WEB && fine);
}
// v3.7.0：列表卡片文字這組只在「從列表頁打開的功能選單」（floating-icon 帶 ?page=feed）顯示——文章頁與工具列 popup 沒有卡片可調
const FROM_FEED = (() => {
  try { return new URLSearchParams(location.search).get('page') === 'feed'; } catch (_e) { return false; }
})();
if (feedTextGroup) feedTextGroup.hidden = !(IS_PANEL && FROM_FEED);
const FEED_SCALE = { min: 80, max: 150, step: 10 };
// v3.26.12：補「被嵌入但沒帶 ?panel=1」的缺口。原本非 panel 一律視為已驗證，
// 惡意網站直接 iframe `chrome-extension://<id>/popup/popup.html`（不帶參數）就落在
// 這個分支、控制項全部可點。合法的嵌入只有 floating-icon 的浮層（一定帶 ?panel=1）；
// 工具列 popup 與新分頁開啟都是頂層文件。被嵌入又不是 panel＝永遠不驗證、互動全攔。
// 讀不到 window.top（跨來源例外）也當作被嵌入。App / 網頁版另有各自的防線（見上）。
// Safari 不套：擴充頁網址是每次啟動都換的隨機 UUID（網頁猜不到、嵌不了），而且這條
// 一旦誤判，工具列選單就整個點不動——沒有攻擊面的平台不冒這個險。
const IS_FRAMED = (() => {
  try {
    if (PLATFORM.runtimeKindOf(browser.runtime.getURL('')) === 'safari') return false;
  } catch (_e) { /* 判不出平台就照一般擴充處理 */ }
  try { return window.top !== window; } catch (_e) { return true; }
})();
let panelVerified = (!IS_PANEL && !IS_FRAMED) || IS_APP;
if (IS_WEB) panelVerified = true;
if ((IS_PANEL || IS_FRAMED) && !IS_APP) {
  const blockUnverified = (e) => {
    if (!panelVerified) { e.stopPropagation(); e.preventDefault(); }
  };
  document.addEventListener('click', blockUnverified, true);
  document.addEventListener('change', blockUnverified, true);
  const verifyPanel = () => {
    try {
      return browser.runtime.sendMessage({ type: 'PANEL_HANDSHAKE' })
        .then((r) => { if (r && r.ok) panelVerified = true; })
        .catch(() => {});
    } catch (_e) { return Promise.resolve(); }
  };
  // SW 冷啟動可能吃掉第一發（登記與握手間 SW 被回收）→ 300ms 後重試一次
  // 只有 panel 才握手：被嵌入又不是 panel 的不送（不讓它消耗同分頁合法浮層的登記）
  if (IS_PANEL) verifyPanel().then(() => { if (!panelVerified) setTimeout(verifyPanel, 300); });
}

// v0.8.163：iPad 工具列 popover 高度受限，全展開內容（zoom 1.35 下 ~845px）底部被
// 截斷（Jimmy iPad 截圖）。CSS 的 pointer:coarse 媒體查詢分不出 iPad（popover）與
// iPhone（底部 sheet，空間較足）——兩者 popup viewport 寬度相近。改用 screen 短邊
// 判別（iPad mini 短邊 744、最大 iPhone Pro Max 約 430，門檻 600 乾淨分離；Mac 上
// 跑 iOS build 時 maxTouchPoints=0 排除）標記 body.device-ipad，CSS 對 iPad 降 zoom
// + 壓縮間距。screen 回的是裝置螢幕（非 popover viewport），popover 內仍可靠。
(function markIpad() {
  try {
    const shortEdge = Math.min(screen.width || 0, screen.height || 0);
    if (PLATFORM.supportsThreeFingerTap(navigator.maxTouchPoints) && shortEdge >= 600) {
      document.body.classList.add('device-ipad');
    }
  } catch (_e) { /* screen 缺席等罕見環境：不標記，維持 1.35 */ }
})();

// ---- 設定範圍常數（對齊 SPEC 預設值）----------------------------------
// fontSize 特殊值 0 = "Auto / 原站字級"（styler 不注入任何 font-size override）
// v3.28.4（review 2026-12-26 R10-02）：min / max 讀 settings-defaults.js 的 SETTING_RANGES（匯入設定與設定橋
// 也用同一張），不在這裡另寫一份
const RANGES = window.__JReadSettingRanges;
const FONT_SIZE = { min: RANGES.fontSize.min, max: RANGES.fontSize.max, step: 1, default: 17, auto: 0 };
// v0.8.158：標題字級（h1）從 options 移來。0 = Auto（保留原站標題大小）；stepper
// 範圍 [16, 96] step 2、default 32；styler clamp [8, 200] 為最終防線。
const TITLE_FONT_SIZE = { min: RANGES.titleFontSize.min, max: RANGES.titleFontSize.max, step: 2, default: 32, auto: 0 };
// v0.7.237：上限 1200 → 1600。寬視窗（iPad 橫向 / 桌面寬螢幕）下版心可調更
// 寬；styler 端 clamp [300, 2000] 仍是最終防線（1600 < 2000 安全）。窄視窗
// （手機）下 card 受 viewport clamp，上限拉高不影響——viewport < contentWidth
// 時 max-width cap 無效、實際寬 = viewport（這是「手機調版心無感」的本質）。
const CONTENT_WIDTH = { min: RANGES.contentWidth.min, max: RANGES.contentWidth.max, step: 40, default: 720 };
// 行距：unitless ratio，clamp 對齊 styler [1.0, 3.0]；auto = 0 sentinel（不注入
// line-height，保留原站行距）。step 0.1 配合人眼舒適區間細調。
const LINE_HEIGHT = { min: RANGES.lineHeight.min, max: RANGES.lineHeight.max, step: 0.1, default: 1.5, auto: 0 };
// 段落間距：em 為單位，clamp [0, 3.0]；auto = -1 sentinel（不注入 p/ul/ol/
// blockquote margin-bottom 規則，保留原站 typography）。0 是合法值（段落貼緊）
// 所以不能拿來當 sentinel，改用 -1。step 0.25 給「半段、一段、兩段」這類常見
// 間距選擇。
const PARAGRAPH_SPACING = { min: RANGES.paragraphSpacing.min, max: RANGES.paragraphSpacing.max, step: 0.25, default: 1.0, auto: -1 };

// 浮點誤差校正：1.7 + 0.1 = 1.7999999999999998；統一 round 到 2 位小數後再
// 用 String() 印出（會自動省略尾端 0，例如 1 而不是 1.00）。
function roundStep(v) { return Math.round(v * 100) / 100; }
// v0.7.140：popup 字型 select 的 4 個內建 stack。預設 'system-ui' 對齊 styler
// DEFAULTS.fontFamily —— 選「系統預設」== 不注入 font-family override，保留各
// 站原本字體。其他三組故意把 generic family（serif / sans-serif / monospace）
// 放在 stack 末尾，確保即使 stack 內具名字型都沒裝，瀏覽器仍能 fall back 到
// 一個合理的通用 family。styler 注入時會再串接自己的 fallback chain，重複沒關
// 係（CSS 解析正確、第一個能命中的字型即勝出）。HTML 內 option value 必須與
// 此處字面值逐字一致（forcing function spec 會校對）。
// v0.8.16：font stacks 與 DEFAULT_SETTINGS 改讀 settings-defaults.js 單一資料源
//（由 popup.html `<script src="../content/settings-defaults.js">` 在 popup.js
// 之前載入）。原本 popup 各自宣告一份完整字面值、靠 forcing spec 人工校對防
// drift（CLAUDE.md 工作流原則 5 點名）。UI 常數（FONT_SIZE / CONTENT_WIDTH /
// LINE_HEIGHT / PARAGRAPH_SPACING）仍是 popup 專用（slider 邊界 + Auto sentinel），
// 不在此整併。注意：popup.html 的 fontFamily <option value> 是靜態 HTML 拷貝，
// 由 serif-font-stack spec 校對與 FONT_STACKS 一致。
const FONT_STACKS = window.__JReadFontStacks;
const DEFAULT_SETTINGS = window.__JReadSettingsDefaults;

versionEl.textContent = browser.runtime.getManifest().version;

// ---- 快速鍵提示 --------------------------------------------------------
// v0.7.220：優先顯示 options 錄的自訂快速鍵（storage.sync.customShortcuts，
// Jimmy 回報：已自訂仍顯示「未設定請到 chrome://extensions/shortcuts」——
// 舊版只看 commands.getAll 的 browser 層指派，不知道自訂鍵存在）。
// 順位：觸控手勢（v0.7.232）→ 自訂鍵 → browser 層指派（commands.getAll）→
// 未設定提示（指向進階設定的 recorder，不再指 chrome://extensions/shortcuts
// ——Safari 沒有那頁）→ commands API 缺席且無自訂才整列隱藏。
// v0.7.217 iOS Safari guard 保留：browser.commands 可能缺席，top-level 直呼
// 會 TypeError 中斷整個 popup。
browser.storage.sync.get({ customShortcuts: DEFAULT_SETTINGS.customShortcuts }).then((v) => {
  if (!shortcutEl) return;
  // v0.7.232：觸控裝置（maxTouchPoints >= 3，門檻與 touch-gestures.js 安裝
  // 條件一致）的主 toggle 通道是 3 指輕點、不是鍵盤——footer 提示改顯示
  // 手勢，優先於自訂鍵 / browser 指派（觸控恆可用，外接鍵盤未必在）。
  if (PLATFORM.supportsThreeFingerTap(navigator.maxTouchPoints)) {
    shortcutEl.textContent = _t('三指輕點：切換純閱讀');
    return;
  }
  const SCU = window.__JReadShortcuts;
  const table = SCU.sanitizeTable(v && v.customShortcuts);
  const custom = table['toggle-reader-mode'];
  if (custom) {
    shortcutEl.textContent = _t('快速鍵：{key}', { key: SCU.format(custom) });
    return;
  }
  // v0.8.164：browser.commands.getAll 原生 Promise（reject → 隱藏整列）。
  if (browser.commands && browser.commands.getAll) {
    browser.commands.getAll().then((commands) => {
      const cmd = (commands || []).find(c => c.name === 'toggle-reader-mode');
      const shortcut = cmd && cmd.shortcut;
      shortcutEl.textContent = shortcut
        ? _t('快速鍵：{key}', { key: shortcut })
        : _t('快速鍵未設定——可在進階設定錄製');
    }).catch(() => { shortcutEl.hidden = true; });
  } else {
    shortcutEl.hidden = true;
  }
}).catch(() => {});

// ---- 設定面板 ----------------------------------------------------------
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function render(settings) {
  const isAuto = settings.fontSize === FONT_SIZE.auto;
  fontSizeValEl.textContent = isAuto ? 'Auto' : String(settings.fontSize);
  // 標題字級：Auto sentinel = 0
  const isTitleAuto = settings.titleFontSize === TITLE_FONT_SIZE.auto;
  if (titleFontSizeValEl) {
    titleFontSizeValEl.textContent = isTitleAuto ? 'Auto' : String(settings.titleFontSize);
  }
  contentWidthValEl.textContent = String(settings.contentWidth);
  // 行距：Auto sentinel = 0；其他顯示 roundStep 後的數字（避免浮點 trailing 9）
  const isLhAuto = settings.lineHeight === LINE_HEIGHT.auto;
  if (lineHeightValEl) {
    lineHeightValEl.textContent = isLhAuto ? 'Auto' : String(roundStep(settings.lineHeight));
  }
  // 段落間距：Auto sentinel = -1；非 Auto 顯示數字（0 / 1 / 1.25 / 2 etc.）
  const isPsAuto = settings.paragraphSpacing === PARAGRAPH_SPACING.auto;
  if (paragraphSpacingValEl) {
    paragraphSpacingValEl.textContent = isPsAuto ? 'Auto' : String(roundStep(settings.paragraphSpacing));
  }
  for (const btn of themeBtns) {
    btn.classList.toggle('active', btn.dataset.theme === settings.theme);
  }
  applyUiScheme(settings.theme);
  // v3.7.0 列表卡片文字（值的正規化與 reader-feed.js feedTextVars 同一套範圍）
  if (feedScaleValEl) {
    const sc = Math.max(FEED_SCALE.min, Math.min(FEED_SCALE.max, Number(settings.feedFontScale) || 100));
    feedScaleValEl.textContent = sc + '%';
    const dec = document.querySelector('[data-action="feed-scale-dec"]');
    const inc = document.querySelector('[data-action="feed-scale-inc"]');
    if (dec) dec.disabled = sc <= FEED_SCALE.min;
    if (inc) inc.disabled = sc >= FEED_SCALE.max;
  }
  for (const btn of feedTitleBtns) btn.classList.toggle('active', btn.dataset.feedTitle === String(settings.feedTitleLines || 2));
  for (const btn of feedSummaryBtns) btn.classList.toggle('active', btn.dataset.feedSummary === String(settings.feedSummaryLines == null ? 2 : settings.feedSummaryLines));
  if (feedProgressCb) feedProgressCb.checked = settings.feedShowProgress !== false; // v3.20.0：預設開
  // 邊界 disable
  // 字級 Auto 模式下 - 按鈕 disable、+ 按鈕從 Auto 跳到 DEFAULT
  document.querySelector('[data-action="font-dec"]').disabled =
    isAuto || settings.fontSize <= FONT_SIZE.min;
  document.querySelector('[data-action="font-inc"]').disabled =
    !isAuto && settings.fontSize >= FONT_SIZE.max;
  // 標題字級邊界 disable（Auto 模式下 - disable、+ 從 Auto 跳到 default）
  const tfDec = document.querySelector('[data-action="title-font-dec"]');
  const tfInc = document.querySelector('[data-action="title-font-inc"]');
  if (tfDec) tfDec.disabled = isTitleAuto || settings.titleFontSize <= TITLE_FONT_SIZE.min;
  if (tfInc) tfInc.disabled = !isTitleAuto && settings.titleFontSize >= TITLE_FONT_SIZE.max;
  // 行距 / 段落間距同 Auto 處理邏輯
  const lhDec = document.querySelector('[data-action="line-height-dec"]');
  const lhInc = document.querySelector('[data-action="line-height-inc"]');
  if (lhDec) lhDec.disabled = isLhAuto || settings.lineHeight <= LINE_HEIGHT.min;
  if (lhInc) lhInc.disabled = !isLhAuto && settings.lineHeight >= LINE_HEIGHT.max;
  const psDec = document.querySelector('[data-action="paragraph-spacing-dec"]');
  const psInc = document.querySelector('[data-action="paragraph-spacing-inc"]');
  if (psDec) psDec.disabled = isPsAuto || settings.paragraphSpacing <= PARAGRAPH_SPACING.min;
  if (psInc) psInc.disabled = !isPsAuto && settings.paragraphSpacing >= PARAGRAPH_SPACING.max;
  document.querySelector('[data-action="width-dec"]').disabled = settings.contentWidth <= CONTENT_WIDTH.min;
  document.querySelector('[data-action="width-inc"]').disabled = settings.contentWidth >= CONTENT_WIDTH.max;
  // Auto 按鈕 active 狀態
  if (fontAutoBtn) fontAutoBtn.classList.toggle('active', isAuto);
  if (titleFontAutoBtn) titleFontAutoBtn.classList.toggle('active', isTitleAuto);
  if (lineHeightAutoBtn) lineHeightAutoBtn.classList.toggle('active', isLhAuto);
  if (paragraphSpacingAutoBtn) paragraphSpacingAutoBtn.classList.toggle('active', isPsAuto);
  // 字重 segmented（細 300 / 中 400 / 粗 600）
  for (const btn of fontWeightBtns) {
    btn.classList.toggle('active', String(settings.fontWeight) === btn.dataset.weight);
  }
  // 左右對齊 segmented（未知值 / 舊資料無此 key → 顯示預設值，不寫回）。v3.28.4（review 2026-12-26 R6b-04）：
  // 原本寫死回退 'cjk'，v2.5.45 預設改成 'off' 時沒跟到——styler 實際套用的是預設值，按鈕卻亮「中文」
  {
    const modes = window.__JReadTextJustifyModes || ['off', 'cjk', 'all'];
    const tj = modes.indexOf(settings.textJustify) >= 0 ? settings.textJustify : DEFAULT_SETTINGS.textJustify;
    for (const btn of textJustifyBtns) {
      btn.classList.toggle('active', btn.dataset.justify === tj);
    }
  }
  // 字型 select：value 對 4 個 option match 不到（例如外部直接 storage.set
  // 自訂 stack）時 fall back 顯示「系統預設」但不寫回 storage，避免默默改動
  // 使用者外部設定。
  if (fontFamilySelect) {
    fontFamilySelect.value = settings.fontFamily;
    if (fontFamilySelect.value === '') fontFamilySelect.value = FONT_STACKS.system;
  }
  // v0.8.144：英文（拉丁）fallback 字型 row——襯線 / 無襯線時可自訂，各自載入記住
  // 的選擇（latinSerif / latinSans）。
  // v0.8.147：row 改為**永遠顯示**（不跳版）；系統預設 / 等寬 / 外部自訂 stack 時
  // 英文無 base stack 可前接、不可自訂，select 設 disabled 並顯示「跟隨中文字型」
  // 狀態（__follow sentinel，文字隨中文字型 = 系統預設 / 等寬 動態切換）。
  if (latinFontSelect && latinFontRow) {
    const ff = settings.fontFamily;
    latinFontRow.hidden = false;
    if (ff === FONT_STACKS.serif) {
      latinFontSelect.disabled = false;
      latinFontSelect.value = resolveLatinKey(settings.latinSerif) || 'auto';
    } else if (ff === FONT_STACKS.sans) {
      latinFontSelect.disabled = false;
      latinFontSelect.value = resolveLatinKey(settings.latinSans) || 'auto';
    } else {
      // 不可自訂：顯示跟隨中文字型的狀態（系統預設 / 等寬）
      latinFontSelect.disabled = true;
      const followOpt = latinFontSelect.querySelector('option[value="__follow"]');
      if (followOpt) followOpt.textContent = ff === FONT_STACKS.mono ? _t('等寬') : _t('系統預設');
      latinFontSelect.value = '__follow';
    }
    // value 對不到 option（外部寫入怪值）時 fall back 顯示「自動」
    if (latinFontSelect.value === '') latinFontSelect.value = 'auto';
    // v0.8.147：把 select 顯示值用「選定字型」本身渲染（預覽）
    applyLatinPreview();
  }
  // v0.7.227：翻頁模式 checkbox（嚴格 === true，外部寫入非 boolean 當關）
  if (pagedModeCb) pagedModeCb.checked = settings.pagedMode === true;
  if (mouseRevealCb) mouseRevealCb.checked = settings.mouseRevealButtons !== false;   // v3.25.2 預設開
  // v1.9.0：設定檔 select / 按鈕狀態（命名中不重建，免得蓋掉輸入框）
  if (!profileNaming) renderProfiles(settings);
}

let current = { ...DEFAULT_SETTINGS };

// v1.7.42：storage.sync.get resolve 前 current 仍是 DEFAULT_SETTINGS——stepper /
// Auto 切換這類「以 current 為基準的相對操作」此時點擊會以預設值算出絕對值寫回
//（實際 fontSize 24 時按 + 卻寫回 20 = 倒退）。gate 到設定載回為止；絕對值操作
//（theme / checkbox / 字重）寫入不依賴 current、不 gate。get 極快（<50ms），忽略
// 這瞬間的點擊無感；v0.8.36 的 pendingPatch merge 保護的是「resolve 前的絕對值
// 寫入不被舊值蓋回 UI」，救不了相對操作以錯誤基準計算，兩者互補。
let settingsReady = false;

// v1.9.14：設定檔的本機狀態（資料模型見 settings-defaults 設定檔區塊）。current
// 是「有效版面」= flatLayout ⊕ 套用中設定檔快照 ⊕ 草稿，render 只看 current。
let syncDeviceBase = {}; // storage.sync 的版面欄位（沒疊這台的本機設定）
let flatLayout = {};    // storage.sync 的 flat 版面欄位＝「自訂」那一組
let localState = null;  // storage.local profileState：null = 自訂；{ name, draft } = 套用中
let pendingLocal;       // 待寫入 storage.local 的 profileState（undefined = 沒有待寫）
// v3.13.2：本機設定（字級；PROFILES.DEVICE_KEYS）——沒套用設定檔時字級寫這裡、不進 sync。
// flatLayout 是「這台的自訂組」＝sync flat ⊕ 本機設定
let pendingDevice = {};

// v0.7.143：debounce storage.sync.set 防 browser.storage.sync quota 踩線。
// 連點 stepper（fontSize 12-32 跨 20 step、contentWidth 480-1200 跨 18 step）
// 每 click 觸發一次 set，加上 storage.onChanged broadcast 到所有 tab 的 content
// script、各自跑 styler restore+apply，連環 cost。browser.storage.sync quota：
// MAX_WRITE_OPERATIONS_PER_MINUTE = 120、MAX_WRITE_OPERATIONS_PER_HOUR = 1800。
// 200ms debounce 對人類連點足夠合併、單次調整無感。
//
// 設計：render 在 click 同步跑（UI 立刻反映、popup 內按鈕狀態跟著刷新），但
// storage.sync.set 透過 debounce 合併。pendingPatch 累積所有未 commit 的欄位。
let saveTimer = null;
let pendingPatch = {};
function commitSave() {
  const hasSync = Object.keys(pendingPatch).length > 0;
  const hasLocal = pendingLocal !== undefined;
  const hasDevice = Object.keys(pendingDevice).length > 0;
  if (!hasSync && !hasLocal && !hasDevice) return;
  // v1.9.22（review E-5）：storage.sync.get 還沒 resolve 時不知道這台裝置有沒有套用
  // 設定檔，pendingPatch 裡的版面欄位還沒分流——此時 commit 會繞過 routeLayoutPatch
  // 直寫 sync flat（套用中設定檔的裝置：content 端 effective 被快照蓋住「等於沒反應」，
  // 另一台的「自訂」組被默默改掉）。只有 get 慢於 200ms debounce（iOS 冷啟）才會走到；
  // 留著 pendingPatch 不清，載入完成那段 `save(early)` 會整批重新分流再 commit
  if (!settingsReady) { saveTimer = null; return; }
  const patch = pendingPatch;
  const local = pendingLocal;
  const device = pendingDevice;
  pendingPatch = {};
  pendingLocal = undefined;
  pendingDevice = {};
  saveTimer = null;
  try {
    // v0.8.35：MV3 promise 模式下 set() 失敗（QuotaExceeded / 寫入頻率超限）是
    // promise rejection，同步 try/catch 接不到——必須 .catch 吞掉，否則 unhandled
    // rejection。current 已有最新值，下次 popup 開啟仍會走 storage.get。
    if (hasSync) {
      const p = browser.storage.sync.set(patch);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
    // v1.9.14：本機套用狀態（哪一組 + 草稿）寫 storage.local，不進 sync
    if (hasLocal && browser.storage.local) {
      const p = browser.storage.local.set({ [PROFILES.STATE_KEY]: local });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
    if (hasDevice && PROFILES) {
      const p = PROFILES.writeDevice(device);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch (_) { /* callback 模式（無 promise 回傳）的同步 throw 兜底 */ }
  notifyContentReapply();
}

// v0.8.148：主動叫 content script 即時重套設定。為什麼需要：iOS Safari popup 開啟時
// 底層頁面被掛起，content 的 storage.onChanged 廣播被丟掉（桌機 Chrome 頁面在 popup
// 後仍存活故照收）→ 改主題 / 字級閱讀模式不即時生效、要重整。runtime 訊息在 iOS 仍
// 會送達（toggle 走同路徑可用為證），故額外送 REAPPLY_SETTINGS 補上。fire-and-forget：
// 非注入頁 / 連不上 / 非閱讀模式都會被 content 端 guard 或 reject 吞掉；桌機與
// onChanged 經 content 端 200ms debounce 合併、不雙重重套。
function notifyContentReapply() {
  getActiveTabId().then((tabId) => {
    if (typeof tabId !== 'number') return;
    const p = browser.tabs.sendMessage(tabId, { type: 'REAPPLY_SETTINGS' });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  }).catch(() => {});
}

function save(patch) {
  Object.assign(current, patch);
  // v1.9.14：寫入落點依「這台裝置有沒有套用設定檔」分流——套用中 → 版面欄位只進
  // storage.local 草稿（設定檔本身不動、select 停在該組顯示「已修改」，按「更新」
  // 才存回）；自訂 → 照舊寫 storage.sync flat。settingsReady 前不知道狀態，先照
  // 舊路徑累積在 pendingPatch，載入完成時整批重新分流（見下方載入段）。
  const st = settingsReady && PROFILES ? profileState() : null;
  if (st && st.profile) {
    const r = PROFILES.routePatch(patch, { profiles: current.profiles }, localState);
    localState = r.local[PROFILES.STATE_KEY];
    pendingLocal = localState;
    if (r.sync) Object.assign(pendingPatch, r.sync);
    if (r.device) Object.assign(pendingDevice, r.device);
  } else if (st && PROFILES) {
    // 自訂：字級等本機項目進本機設定，其餘照舊寫 sync flat
    Object.assign(flatLayout, PROFILES.snapshot(patch));
    const sp = PROFILES.splitDevice(patch);
    Object.assign(pendingPatch, sp.rest);
    Object.assign(pendingDevice, sp.device);
  } else {
    // 設定還沒載回（不知道有沒有套用設定檔）：先整包累積，載入完成時 save(early) 重新分流
    if (PROFILES) Object.assign(flatLayout, PROFILES.snapshot(patch));
    Object.assign(pendingPatch, patch);
  }
  scheduleCommit();
  // content script 透過 storage.onChanged 即時重新套用（若閱讀模式開啟）
}

function scheduleCommit() {
  render(current);
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(commitSave, 200);
}

// popup 即將關閉時強制 flush pending patch（不然連點後立刻關 popup 會丟失最後幾次變更）。
// v0.8.35：改聽 pagehide + visibilitychange——Chrome action popup 關閉不走一般
// navigation path，beforeunload 長期不可靠；iOS Safari 則完全不支援 beforeunload
// （popup sheet 收合同樣丟事件）。pagehide 與 visibilitychange(hidden) 兩者在
// 桌面 Chrome / iOS Safari 都會觸發，雙掛保險（flushPendingSave 冪等，重複呼叫無害）。
function flushPendingSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  // v1.9.22（E-5）：popup 在 settings 載回前就被關掉（點完立刻關、iOS 冷啟 get 慢）——
  // commitSave 此時只會 return，pendingPatch 會跟著 popup 一起消失。改走
  // PROFILES.writeLayout：它自己讀 sync + local 決定落點（套用中 → local 草稿、自訂 →
  // sync flat），與載入完成後 save(early) 的分流結果一致；pendingLocal 此時必為空
  //（settingsReady 前 save() 不走 routePatch 分支）
  if (!settingsReady) {
    if (PROFILES && Object.keys(pendingPatch).length) {
      const patch = pendingPatch;
      pendingPatch = {};
      try {
        const p = PROFILES.writeLayout(patch);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) { /* storage 失效 → 與既有 commitSave 失敗同一取捨 */ }
    }
    return;
  }
  commitSave();
}
window.addEventListener('pagehide', flushPendingSave);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPendingSave();
});

Promise.all([
  browser.storage.sync.get(DEFAULT_SETTINGS),
  window.__JReadProfiles ? window.__JReadProfiles.readLocalState() : Promise.resolve(undefined),
  window.__JReadProfiles ? window.__JReadProfiles.readDevice() : Promise.resolve(undefined)
]).then(([values, rawLocal, rawDevice]) => {
  // v0.8.36：popup 開啟瞬間使用者已點擊的變更（Promise resolve 前累積在
  // pendingPatch、尚未 commit）不可被 storage 舊值蓋回 UI。v1.9.14：改成載入後
  // 重跑一次 save()——那批變更是在不知道套用狀態下累積的，要重新分流落點。
  const early = pendingPatch;
  pendingPatch = {};
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  // v3.13.2：疊上這台的本機設定（字級）——「自訂」組在這台看到的就是 sync ⊕ 本機
  const synced = PROFILES ? PROFILES.overlayDevice({ ...DEFAULT_SETTINGS, ...values }, rawDevice) : { ...DEFAULT_SETTINGS, ...values };
  if (PROFILES) {
    // rawLocal === undefined（本機從未選過）時 resolveState 退回舊欄位
    // sync.activeProfile，升級當下 select 與版面都不變
    const st = PROFILES.resolveState(synced, rawLocal);
    flatLayout = PROFILES.snapshot(synced);
    syncDeviceBase = PROFILES.snapshot({ ...DEFAULT_SETTINGS, ...values }); // 沒疊本機設定的共用值（F-09）
    localState = st.profile ? { name: st.name, draft: st.draft } : null;
    current = PROFILES.effective(synced, rawLocal);
  } else {
    current = synced;
  }
  settingsReady = true;
  if (Object.keys(early).length) save(early);
  else render(current);
}).catch(() => {
  // get 失敗（storage 失效等罕見場景）也要解鎖——此時 current = 預設值，
  // 相對操作以預設為基準是唯一可行 fallback，不可讓 stepper 永久卡死
  settingsReady = true;
  // v1.9.22（E-5）：ready 前被 commitSave 擋下的 pendingPatch 要重新排程，否則會卡到 pagehide
  if (Object.keys(pendingPatch).length || pendingLocal !== undefined || Object.keys(pendingDevice).length) scheduleCommit();
});

for (const btn of themeBtns) {
  btn.addEventListener('click', () => save({ theme: btn.dataset.theme }));
}

// v0.7.227：翻頁模式 toggle。寫入後 content script 走 storage.onChanged →
// scheduleReapply 即時切換（閱讀模式開啟中也能直接生效）。
if (pagedModeCb) {
  pagedModeCb.addEventListener('change', () => {
    save({ pagedMode: pagedModeCb.checked });
  });
}
if (mouseRevealCb) {
  mouseRevealCb.addEventListener('change', () => {
    save({ mouseRevealButtons: mouseRevealCb.checked });
  });
}

// v3.7.0 列表卡片文字
{
  const scaleNow = () => Math.max(FEED_SCALE.min, Math.min(FEED_SCALE.max, Number(current.feedFontScale) || 100));
  const fd = document.querySelector('[data-action="feed-scale-dec"]');
  const fi = document.querySelector('[data-action="feed-scale-inc"]');
  if (fd) fd.addEventListener('click', () => { if (settingsReady) save({ feedFontScale: Math.max(FEED_SCALE.min, scaleNow() - FEED_SCALE.step) }); });
  if (fi) fi.addEventListener('click', () => { if (settingsReady) save({ feedFontScale: Math.min(FEED_SCALE.max, scaleNow() + FEED_SCALE.step) }); });
  for (const btn of feedTitleBtns) btn.addEventListener('click', () => { if (settingsReady) save({ feedTitleLines: Number(btn.dataset.feedTitle) }); });
  for (const btn of feedSummaryBtns) btn.addEventListener('click', () => {
    if (!settingsReady) return;
    const v = btn.dataset.feedSummary;
    save({ feedSummaryLines: v === 'all' ? 'all' : Number(v) });
  });
  if (feedProgressCb) feedProgressCb.addEventListener('change', () => { if (settingsReady) save({ feedShowProgress: feedProgressCb.checked }); });
}
document.querySelector('[data-action="font-dec"]').addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard（見 settingsReady 註解）
  // Auto 模式下 - 不做事（按鈕 disabled，這裡只是 fallback）
  if (current.fontSize === FONT_SIZE.auto) return;
  save({ fontSize: clamp(current.fontSize - FONT_SIZE.step, FONT_SIZE.min, FONT_SIZE.max) });
});
document.querySelector('[data-action="font-inc"]').addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  // 從 Auto 按 + 直接跳到 DEFAULT（使用者從「保留原站」想回到手動控制）
  if (current.fontSize === FONT_SIZE.auto) {
    save({ fontSize: FONT_SIZE.default });
    return;
  }
  save({ fontSize: clamp(current.fontSize + FONT_SIZE.step, FONT_SIZE.min, FONT_SIZE.max) });
});
if (fontAutoBtn) {
  fontAutoBtn.addEventListener('click', () => {
    if (!settingsReady) return; // v1.7.42 R3 guard
    // toggle：Auto ↔ DEFAULT。按 "自動" 切到 Auto（0）；已在 Auto 再按切回 DEFAULT
    const next = current.fontSize === FONT_SIZE.auto
      ? FONT_SIZE.default
      : FONT_SIZE.auto;
    save({ fontSize: next });
  });
}

// 標題字級：與字級同 Auto + stepper 模式（v0.8.158 從 options 移來）
const tfDecBtn = document.querySelector('[data-action="title-font-dec"]');
const tfIncBtn = document.querySelector('[data-action="title-font-inc"]');
if (tfDecBtn) tfDecBtn.addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  if (current.titleFontSize === TITLE_FONT_SIZE.auto) return;
  save({ titleFontSize: clamp(current.titleFontSize - TITLE_FONT_SIZE.step, TITLE_FONT_SIZE.min, TITLE_FONT_SIZE.max) });
});
if (tfIncBtn) tfIncBtn.addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  if (current.titleFontSize === TITLE_FONT_SIZE.auto) {
    save({ titleFontSize: TITLE_FONT_SIZE.default });
    return;
  }
  save({ titleFontSize: clamp(current.titleFontSize + TITLE_FONT_SIZE.step, TITLE_FONT_SIZE.min, TITLE_FONT_SIZE.max) });
});
if (titleFontAutoBtn) {
  titleFontAutoBtn.addEventListener('click', () => {
    if (!settingsReady) return; // v1.7.42 R3 guard
    const next = current.titleFontSize === TITLE_FONT_SIZE.auto ? TITLE_FONT_SIZE.default : TITLE_FONT_SIZE.auto;
    save({ titleFontSize: next });
  });
}

// 行距：與字級同 Auto + stepper 模式
const lhDecBtn = document.querySelector('[data-action="line-height-dec"]');
const lhIncBtn = document.querySelector('[data-action="line-height-inc"]');
if (lhDecBtn) lhDecBtn.addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  if (current.lineHeight === LINE_HEIGHT.auto) return;
  save({ lineHeight: roundStep(clamp(current.lineHeight - LINE_HEIGHT.step, LINE_HEIGHT.min, LINE_HEIGHT.max)) });
});
if (lhIncBtn) lhIncBtn.addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  if (current.lineHeight === LINE_HEIGHT.auto) {
    save({ lineHeight: LINE_HEIGHT.default });
    return;
  }
  save({ lineHeight: roundStep(clamp(current.lineHeight + LINE_HEIGHT.step, LINE_HEIGHT.min, LINE_HEIGHT.max)) });
});
if (lineHeightAutoBtn) {
  lineHeightAutoBtn.addEventListener('click', () => {
    if (!settingsReady) return; // v1.7.42 R3 guard
    const next = current.lineHeight === LINE_HEIGHT.auto ? LINE_HEIGHT.default : LINE_HEIGHT.auto;
    save({ lineHeight: next });
  });
}

// 段落間距：與字級同 Auto + stepper 模式（Auto sentinel = -1，因為 0 是合法值）
const psDecBtn = document.querySelector('[data-action="paragraph-spacing-dec"]');
const psIncBtn = document.querySelector('[data-action="paragraph-spacing-inc"]');
if (psDecBtn) psDecBtn.addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  if (current.paragraphSpacing === PARAGRAPH_SPACING.auto) return;
  save({ paragraphSpacing: roundStep(clamp(current.paragraphSpacing - PARAGRAPH_SPACING.step, PARAGRAPH_SPACING.min, PARAGRAPH_SPACING.max)) });
});
if (psIncBtn) psIncBtn.addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  if (current.paragraphSpacing === PARAGRAPH_SPACING.auto) {
    save({ paragraphSpacing: PARAGRAPH_SPACING.default });
    return;
  }
  save({ paragraphSpacing: roundStep(clamp(current.paragraphSpacing + PARAGRAPH_SPACING.step, PARAGRAPH_SPACING.min, PARAGRAPH_SPACING.max)) });
});
if (paragraphSpacingAutoBtn) {
  paragraphSpacingAutoBtn.addEventListener('click', () => {
    if (!settingsReady) return; // v1.7.42 R3 guard
    const next = current.paragraphSpacing === PARAGRAPH_SPACING.auto ? PARAGRAPH_SPACING.default : PARAGRAPH_SPACING.auto;
    save({ paragraphSpacing: next });
  });
}
document.querySelector('[data-action="width-dec"]').addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  save({ contentWidth: clamp(current.contentWidth - CONTENT_WIDTH.step, CONTENT_WIDTH.min, CONTENT_WIDTH.max) });
});
document.querySelector('[data-action="width-inc"]').addEventListener('click', () => {
  if (!settingsReady) return; // v1.7.42 R3 guard
  save({ contentWidth: clamp(current.contentWidth + CONTENT_WIDTH.step, CONTENT_WIDTH.min, CONTENT_WIDTH.max) });
});
if (fontFamilySelect) {
  fontFamilySelect.addEventListener('change', (e) => {
    save({ fontFamily: e.target.value });
  });
}

// v0.8.147：把「英文字型」select 的顯示值用**選定字型本身**渲染（所見即所得預覽）。
// iOS Safari 對 <select> 自身的 font-family 有效（顯示值會換字型）；但展開後的原生
// 滾輪清單 iOS 仍以系統字渲染、無法逐項預覽（平台限制，桌機 Chrome 下拉清單才逐項）。
// 具名字型（含內嵌 woff2 family）取 LATIN_FONTS 值；auto / __follow / 未知 → 清掉
// inline、回到 popup 預設 UI 字型（顯示中文「自動 / 系統預設 / 等寬」用預設字即可）。
// v2.5.31：舊 key（palatino / arial）對到改名後的 key（iowan / seravek），單一資料源在
// settings-defaults.js 的 resolveLatinFontKey
function resolveLatinKey(k) {
  const fn = (typeof window !== 'undefined' && window.__JReadResolveLatinFontKey) || null;
  return fn ? fn(k) : k;
}

function applyLatinPreview() {
  if (!latinFontSelect) return;
  const v = latinFontSelect.value;
  const LATIN = (typeof window !== 'undefined' && window.__JReadLatinFonts) || {};
  latinFontSelect.style.fontFamily =
    (v && v !== 'auto' && v !== '__follow' && LATIN[v]) ? LATIN[v] : '';
}

// v0.8.144：英文（拉丁）fallback 字型——寫進當前字型對應的 key（襯線 → latinSerif、
// 無襯線 → latinSans）。兩者各自記，切回另一個字型時載回各自的選擇。
if (latinFontSelect) {
  latinFontSelect.addEventListener('change', (e) => {
    if (!settingsReady) return; // v1.7.42 R3 guard（寫入哪個 key 依 current.fontFamily 判定）
    if (current.fontFamily === FONT_STACKS.serif) save({ latinSerif: e.target.value });
    else if (current.fontFamily === FONT_STACKS.sans) save({ latinSans: e.target.value });
    applyLatinPreview();   // v0.8.147：即時更新預覽字型
  });
}

// 字重 segmented（細 300 / 中 400 / 粗 600）
for (const btn of fontWeightBtns) {
  btn.addEventListener('click', () => {
    save({ fontWeight: Number(btn.dataset.weight) });
  });
}

// 左右對齊 segmented（關 off / 中文 cjk / 全部 all）
for (const btn of textJustifyBtns) {
  btn.addEventListener('click', () => {
    save({ textJustify: btn.dataset.justify });
  });
}

// ---- 設定檔（v1.9.0；v1.9.14 改每台裝置各自套用）------------------------
// 把 PROFILE_KEYS 那組版面設定存成具名快照（storage.sync.profiles，上限
// PROFILES.MAX 組）、select 一鍵切換。「這台裝置套用哪一組」與套用後的調整住
// storage.local（localState = { name, draft }）——套用 / 切回自訂只寫 local，
// 另一台裝置不受影響；清單與快照內容仍走 sync 共用。content 端由 onChanged
//（local profileState / sync profiles）→ scheduleReapply 重套，零新訊息協定。
// 純函式（snapshot / upsert / remove / sanitize / resolveState / effective /
// routePatch）住 settings-defaults，與懸浮按鈕長按選單共用。
const PROFILES = window.__JReadProfiles;
const PROFILE_CUSTOM = '__custom';
const PROFILE_MODIFIED = '__modified';
let profileNaming = false;         // inline 命名框開著（select 暫時隱藏）
let profileDeleteConfirmTimer = null;

// 這台裝置目前套用哪一組：{ name, profile, draft, modified }（自訂時 profile = null）
function profileState() {
  return PROFILES.resolveState({ profiles: current.profiles }, localState);
}

// 版面欄位依目前狀態重算：flat ⊕ 套用中設定檔快照 ⊕ 草稿
function recomputeLayout() {
  Object.assign(current, PROFILES.effective({ ...flatLayout, profiles: current.profiles }, localState));
}

// 設定檔清單（sync）與本機套用狀態（local）的變更排進同一次 commit。
// profiles 傳 null = 清單不變。
function commitProfileChange(profiles, state) {
  if (profiles) {
    current.profiles = profiles;
    pendingPatch.profiles = profiles;
  }
  localState = state;
  pendingLocal = state;
  recomputeLayout();
  scheduleCommit();
}

function renderProfiles(settings) {
  if (!PROFILES || !profileSelect) return;
  const list = PROFILES.sanitize(settings.profiles);
  const st = PROFILES.resolveState({ profiles: list }, localState);
  // 重建 option（index 0 的 sentinel 保留）
  while (profileSelect.options.length > 1) profileSelect.remove(1);
  for (const p of list) {
    if (st.modified && p.name === st.name) {
      // 套用中且有未存回的調整：多一列「<名>（已修改）」當目前值；緊接著的原名
      // 那列仍在——選它 = 放棄調整、回到已儲存的那組
      const mod = document.createElement('option');
      mod.value = PROFILE_MODIFIED;
      mod.textContent = _t('{name}（已修改）', { name: p.name });
      profileSelect.appendChild(mod);
    }
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = p.name;
    profileSelect.appendChild(opt);
  }
  profileSelect.value = st.modified ? PROFILE_MODIFIED : (st.name || PROFILE_CUSTOM);
  if (profileSelect.value === '') profileSelect.value = PROFILE_CUSTOM;
  if (profileDeleteBtn) {
    profileDeleteBtn.disabled = !st.profile;
    profileDeleteBtn.textContent = _t('刪除');
  }
  if (profileSaveBtn) {
    // 有未存回的調整 → 「更新」（一鍵存回原設定檔）；其餘 → 「儲存」（命名存新的一組）
    const full = !st.modified && list.length >= PROFILES.MAX;
    profileSaveBtn.disabled = full;
    profileSaveBtn.textContent = st.modified ? _t('更新') : _t('儲存');
    profileSaveBtn.title = full
      ? _t('最多 {max} 組，請先刪除一組', { max: PROFILES.MAX })
      : st.modified
        ? _t('用目前的調整更新「{name}」', { name: st.name })
        : _t('把目前這組版面設定存成新的設定檔');
  }
}

function exitProfileDeleteConfirm() {
  if (profileDeleteConfirmTimer) { clearTimeout(profileDeleteConfirmTimer); profileDeleteConfirmTimer = null; }
  if (profileDeleteBtn && profileDeleteBtn.classList.contains('confirming')) {
    profileDeleteBtn.classList.remove('confirming');
    profileDeleteBtn.textContent = _t('刪除');
  }
}

// 套用 = 只寫本機狀態（草稿清空）；不把快照攤平寫進 sync
function applyProfile(name) {
  const p = PROFILES.find(current.profiles, name);
  commitProfileChange(null, p ? { name: p.name, draft: {} } : null);
}

function beginProfileNaming() {
  profileNaming = true;
  exitProfileDeleteConfirm();
  profileSelect.hidden = true;
  profileNameInput.hidden = false;
  profileNameInput.value = '';
  profileSaveBtn.textContent = _t('確定');
  profileSaveBtn.title = _t('以這個名稱儲存');
  profileDeleteBtn.disabled = false;
  profileDeleteBtn.textContent = _t('取消');
  profileNameInput.focus();
}

function endProfileNaming() {
  profileNaming = false;
  profileNameInput.hidden = true;
  profileSelect.hidden = false;
  renderProfiles(current);
}

function commitProfileNaming() {
  const name = PROFILES.normalizeName(profileNameInput.value);
  if (!name) { profileNameInput.focus(); return; }
  const next = PROFILES.upsert(current.profiles, name, current);
  endProfileNaming();
  if (!next) return;   // 超過上限（儲存鈕本就 disabled，兜底）
  commitProfileChange(next, { name, draft: {} });
}

if (PROFILES && profileSelect && profileSaveBtn && profileDeleteBtn && profileNameInput) {
  profileSelect.addEventListener('change', () => {
    exitProfileDeleteConfirm();
    if (!settingsReady) { renderProfiles(current); return; } // v1.7.42 R3 guard（套用以 current.profiles 為準）
    const v = profileSelect.value;
    if (v === PROFILE_MODIFIED) return;
    if (v === PROFILE_CUSTOM) { commitProfileChange(null, null); return; }
    applyProfile(v);
  });

  profileSaveBtn.addEventListener('click', () => {
    if (!settingsReady) return;
    if (profileNaming) { commitProfileNaming(); return; }
    exitProfileDeleteConfirm();
    const st = profileState();
    if (st.modified) {
      // 「更新」：把目前的調整存回套用中的設定檔（名稱與順序不變）、草稿清空
      const next = PROFILES.upsert(current.profiles, st.name, current);
      if (next) commitProfileChange(next, { name: st.name, draft: {} });
      return;
    }
    beginProfileNaming();
  });

  // 刪除走兩段確認（第一下變「確定？」、3s 內再按才刪），比照 options「回復預設」
  profileDeleteBtn.addEventListener('click', () => {
    if (profileNaming) { endProfileNaming(); return; }
    if (!settingsReady) return;
    const st = profileState();
    if (!st.profile) return;
    if (!profileDeleteBtn.classList.contains('confirming')) {
      profileDeleteBtn.classList.add('confirming');
      profileDeleteBtn.textContent = _t('確定？');
      profileDeleteConfirmTimer = setTimeout(exitProfileDeleteConfirm, 3000);
      return;
    }
    exitProfileDeleteConfirm();
    commitProfileChange(PROFILES.remove(current.profiles, st.name), null);
  });

  profileNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitProfileNaming(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endProfileNaming(); }
  });

  // 跨 context 同步：懸浮按鈕長按選單切換設定檔（浮層開著時，寫 local）/ 另一個
  // popup 實例或另一台裝置改了清單（sync）→ 本 popup 立刻反映。自己的寫入還在
  // pending 時以本地為準。
  if (browser.storage && browser.storage.onChanged) {
    browser.storage.onChanged.addListener((changes, area) => {
      let touched = false;
      if (area === 'sync' && 'profiles' in changes && !('profiles' in pendingPatch)) {
        current.profiles = PROFILES.sanitize(changes.profiles.newValue);
        touched = true;
      }
      // v3.28.8（review 2026-12-26 R10-04）：其他版面欄位（主題、翻頁、寬度、行距…）被別處改了也要跟上。
      // 原本只同步設定檔清單：選單開著時用快速鍵切翻頁、或另一台同步進來新主題，選單上的勾選與
      // 「（已修改）」判定停在舊值，之後按「儲存／更新設定檔」會把手上的舊值存進設定檔。
      // 自己還沒送出的欄位（pendingPatch）以本地為準；這台有本機設定蓋著的欄位（字級）只更新共用值
      if (area === 'sync' && settingsReady) {
        const patch = {};
        for (const k of Object.keys(changes)) {
          if (k === 'profiles' || k in pendingPatch || !(k in syncDeviceBase)) continue;
          const nv = changes[k].newValue;
          patch[k] = nv === undefined ? DEFAULT_SETTINGS[k] : nv;
        }
        const keys = Object.keys(patch);
        if (keys.length) {
          const snap = PROFILES.snapshot({ ...syncDeviceBase, ...patch });
          for (const k of keys) {
            const overridden = PROFILES.DEVICE_KEYS.indexOf(k) !== -1 && flatLayout[k] !== syncDeviceBase[k];
            if (snap[k] === syncDeviceBase[k] && (overridden || flatLayout[k] === snap[k])) continue;
            syncDeviceBase[k] = snap[k];
            if (!overridden) flatLayout[k] = snap[k];
            touched = true;
          }
        }
      }
      if (area === 'local' && PROFILES.STATE_KEY in changes && pendingLocal === undefined) {
        const raw = changes[PROFILES.STATE_KEY].newValue;
        localState = raw && typeof raw === 'object' ? raw : null;
        touched = true;
      }
      // v3.13.2：本機設定被別的 context 改了（設定頁、網頁版 / App 經橋寫進來）→ 自訂組跟著更新
      const dc = PROFILES.deviceChangeOf(changes, area);
      if (dc && !Object.keys(pendingDevice).length) {
        // review 2026-12-03 F-09：先退回共用值再疊新的本機設定。原本只往上疊——本機設定整個被清掉
        //（設定頁回復預設／匯入）時舊的本機字級還留著，接著按一下 ＋ 又把它寫回去
        for (const k of PROFILES.DEVICE_KEYS) if (k in flatLayout && k in syncDeviceBase) flatLayout[k] = syncDeviceBase[k];
        Object.assign(flatLayout, PROFILES.sanitizeDevice(dc.value));
        touched = true;
      }
      if (!touched || !settingsReady) return;
      recomputeLayout();
      render(current);
    });
  }
}

// ---- 切換閱讀模式 ------------------------------------------------------
async function getActiveTabId() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  // tab.id 理論上一定是 number，但 DevTools / 特殊頁可能回 TAB_ID_NONE(-1)
  // 或缺值；統一正規化成「number 或 null」，呼叫端一律用 typeof 判定，
  // 避免 `if (!tabId)` 把合法的 tab.id===0 誤判為失敗（v0.8.15）。
  return tab && typeof tab.id === 'number' ? tab.id : null;
}

toggleBtn.addEventListener('click', async () => {
  const tabId = await getActiveTabId();
  if (typeof tabId !== 'number') {
    statusEl.textContent = _t('無法取得當前分頁');
    statusEl.hidden = false;
    return;
  }

  const { toggleWithInjectionFallback } = window.__JReadPopup;
  const result = await toggleWithInjectionFallback(tabId, {
    sendMessage: (id, msg) => browser.tabs.sendMessage(id, msg),
    executeScript: (opts) => browser.scripting.executeScript(opts)
  });

  if (result.ok) {
    closePanel(); // v1.7.41（R2）：panel 模式自關無效（iframe 內），要 postMessage 收浮層；非 panel 時 closePanel 自身 no-op
    flushPendingSave(); // 自家 close 路徑明確 flush，不賭 pagehide 時序
    window.close();
  } else {
    // v0.8.115：區分「真的不支援的頁面」vs「可注入頁但連不上」。後者多半是 iOS
    // Safari 偶發把擴充訊息層回收（Apple Forums 758346）——此頁仍能閱讀、三指
    // 手勢仍可切換，誤報「此頁無法啟動」會害使用者以為頁面壞掉。injectable 判定
    // 複用 getActiveTabUrlInfo（只認 http(s)）；三指提示 gate 在 popup 自身觸控能力。
    const urlInfo = await getActiveTabUrlInfo();
    statusEl.textContent = window.__JReadPopup.toggleFailureMessage({
      injectable: !!urlInfo,
      touch: PLATFORM.supportsThreeFingerTap(navigator.maxTouchPoints)
    });
    statusEl.hidden = false;
  }
});

// v2.2.5：App 內 JReader 沒有設定頁可開（openOptionsPage 是 no-op）、也沒有快速鍵 /
// 三指切換閱讀模式 → 整條 footer 收掉（進階設定在 Safari 擴充改，經 App Group 同步過來）
// v3.1.0：網頁版接上了擴充設定橋（裝了 JRead 擴充、在自己的 JReader 網址）→ 保留「進階設定」，
// 點了打開擴充的進階設定頁（shim 的 openOptionsPage 經橋轉給擴充）。快速鍵提示照樣收掉
// v3.1.3：接上與否會變（首訪時擴充的 snapshot 比浮層晚到、擴充被移除後旗標清掉——審核 C-5），
// 訂閱 onBridgedChange 跟著改，不只看載入那一刻
function applyWebBridged(bridged) {
  if (!IS_HOSTED) return;
  const footer = openOptionsLink.closest('.footer');
  // .footer 有 display:flex（author origin）會蓋過 [hidden]，直接寫 inline
  if (footer) footer.style.display = bridged ? '' : 'none';
  const hint = document.getElementById('shortcut-hint');
  if (hint) hint.style.display = bridged ? 'none' : '';
}
const WEB_BRIDGED = IS_WEB && (() => {
  try { return !!(window.__jreadWeb && window.__jreadWeb.isBridged && window.__jreadWeb.isBridged()); }
  catch (_e) { return false; }
})();
applyWebBridged(WEB_BRIDGED);
if (IS_WEB && window.__jreadWeb && typeof window.__jreadWeb.onBridgedChange === 'function') {
  window.__jreadWeb.onBridgedChange(applyWebBridged);
}

openOptionsLink.addEventListener('click', (e) => {
  e.preventDefault();
  browser.runtime.openOptionsPage();
  // panel 浮層模式：設定頁在新分頁開啟後收掉頁內浮層（避免覆蓋在底層頁上殘留）
  closePanel();
});

// ---- v1.0.22：進入 Reader（Readwise 收件匣 feed）-----------------------------
// 開新分頁載 reader/reader.html（擴充自有頁），列 Readwise inbox 最新十篇。全域
// 入口，與當前分頁閱讀狀態無關；僅在已設 readwiseToken 時顯示（沒 token 進去也
// 只會看到「請填 token」訊息，按鈕露出只是雜訊，比照 readwise-btn 的 token gate）。
// v3.1.0：作用中分頁是不是 JRead 網頁版（JReader）。擴充在那種頁面讓位，只剩 host-bridge.js 回答
// GET_READER_STATE（jreadWebHost: true）。refreshReaderButton 與 refreshPopupForActiveTab 共用同一次
// 查詢（兩段同時跑，各問一次會有一邊晚到把按鈕又打開）
let jreadWebHostTabPromise = null;
function isJReadWebHostTab() {
  if (!jreadWebHostTabPromise) {
    jreadWebHostTabPromise = (async () => {
      try {
        const tabId = await getActiveTabId();
        if (typeof tabId !== 'number') return false;
        const res = await browser.tabs.sendMessage(tabId, { type: 'GET_READER_STATE' });
        return !!(res && res.jreadWebHost);
      } catch (_) { return false; }
    })();
  }
  return jreadWebHostTabPromise;
}

async function refreshReaderButton() {
  // v1.5.1：在 reader 自有頁（reader/ 下的 feed／article）本就「已在 Reader」，
  // 這顆全域入口是雜訊——直接隱藏（與 refreshPopupForActiveTab 的 readerHostPage
  // 隱藏一致，URL 前綴判定不依賴 GET_READER_STATE round-trip，無 async 競態）。
  // v2.2.5：App 內 JReader 本身就是 Reader（同 refreshPopupForActiveTab 的 IS_APP 分支）
  if (IS_HOSTED) { readerBtn.hidden = true; return; }
  try {
    if (await isReaderHostTab()) { readerBtn.hidden = true; return; }
  } catch (_) { /* 判定失敗則回退到 token gate */ }
  // v3.1.0：在 JRead 網頁版上本來就在 Reader 裡
  if (await isJReadWebHostTab()) { readerBtn.hidden = true; return; }
  // v3.1.0：JReader 使用者不顯示（改用 JReader 網頁版，popup-core.supportsExtensionReader）
  try {
    const [ok, service] = await Promise.all([hasActiveServiceCredentials(), getStorageService()]);
    readerBtn.hidden = !ok || !window.__JReadPopup.supportsExtensionReader(service);
  } catch (_) { readerBtn.hidden = true; }
}

// 當前作用分頁是否為 reader 自有頁（chrome-extension://<id>/reader/…）。
async function isReaderHostTab() {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return false;
    return tab.url.startsWith(browser.runtime.getURL('reader/'));
  } catch (_) { return false; }
}

// v1.5.4：當前作用分頁是否為 reader feed 列表頁（reader/reader.html）。feed 是
// 文章清單、不是內容頁，「啟動閱讀模式」在此無意義（沒有主文可進閱讀模式）→ 隱藏
// toggle。article.html（reader/article.html）不在此列——它的 toggle = 退出閱讀模式。
async function isReaderFeedTab() {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return false;
    return tab.url.startsWith(browser.runtime.getURL('reader/reader.html'));
  } catch (_) { return false; }
}
readerBtn.addEventListener('click', async () => {
  try {
    await browser.tabs.create({ url: browser.runtime.getURL('reader/reader.html') });
  } catch (_) { /* tabs.create 失敗（極罕見）靜默吞掉 */ }
  closePanel(); // v1.7.41（R2）：panel 模式自關無效（iframe 內），要 postMessage 收浮層；非 panel 時 closePanel 自身 no-op
  flushPendingSave(); // 自家 close 路徑明確 flush，不賭 pagehide 時序
  window.close();
});
refreshReaderButton();

// ---- Readwise Reader 整合 ----------------------------------------------
// popup 開啟時查 reader mode 是否啟動，沒啟動就把按鈕 disable。
// 沒注入 content script 的頁面（chrome://、Web Store 等）sendMessage 會 reject，
// 同樣 disable。
function setReadwiseStatus(text, kind) {
  if (!text) {
    readwiseStatusEl.hidden = true;
    readwiseStatusEl.textContent = '';
    readwiseStatusEl.className = '';
    return;
  }
  readwiseStatusEl.hidden = false;
  readwiseStatusEl.textContent = text;
  readwiseStatusEl.className = kind || 'info';
}

// v0.7.130：非閱讀模式時整顆按鈕隱藏（不只 disabled）。 reader mode 才是
// 「送到 Readwise」有意義的入口；非閱讀模式露出灰色 disabled 按鈕只是雜訊。
// 用 `hidden` 屬性（瀏覽器原生 display:none），保留 `disabled` 給「送出中
// 防連點」用——hidden 與 disabled 是兩個獨立軸：hidden=「現在不該看到」、
// disabled=「看得到但暫時不能按」。
//
// v0.7.133：擴增為 refreshPopupForActiveTab，同時依 siteMode 切換 toggle 按鈕
// 文字（YouTube watch → 影院模式）。Readwise 按鈕在 cinema mode 下強制 hidden
// （cinema mode 沒主文 outerHTML 可送，按鈕露出無意義）。
//
// v0.8.50：未設定 readwiseToken 時按鈕也整顆 hidden（Jimmy 2026-06-12）——
// 沒 token 按下去必然走到「尚未設定 token」錯誤，按鈕露出只是雜訊。token
// 在 popup 開啟期間於 options 填入的情境不需即時反映（開 options 時 popup
// 已關閉，下次開啟重新讀取）。
// v1.6.0：儲存服務二擇一——依 storageService 判斷當前服務的憑證是否齊備
//（readwise：readwiseToken；instapaper：instapaperToken + instapaperTokenSecret）。
// 憑證解析單一資料源在 popup-core.resolveServiceCredentials（reader / SW 共用）。
// 沿用 hasReadwiseToken 舊語意（沒憑證 → 送出 / 進 Reader 按鈕整顆隱藏）。
function hasActiveServiceCredentials() {
  try {
    // v2.6.0：三個服務的憑證欄位讀 popup-core SERVICE_SETTINGS_DEFAULTS 單一資料源
    return browser.storage.sync.get(window.__JReadPopup.serviceSettingsQuery()).then((v) => {
      const r = window.__JReadPopup.resolveServiceCredentials(v || {});
      return !!(r && r.ok);
    }).catch(() => false);
  } catch (_) { return Promise.resolve(false); }
}

// 當前儲存服務（'readwise' | 'instapaper' | 'jreader'），供送出按鈕 label 用。
function getStorageService() {
  try {
    const DEF = window.__JReadSettingsDefaults || {};
    const fallback = window.__JReadPopup.DEFAULT_STORAGE_SERVICE || 'jreader';
    return browser.storage.sync.get({ storageService: DEF.storageService || fallback })
      .then((v) => window.__JReadPopup.normalizeStorageService(v && v.storageService))
      .catch(() => fallback);
  } catch (_) { return Promise.resolve('jreader'); }
}

// 送出按鈕文字 + tooltip 依當前儲存服務切換。
async function updateSendButtonLabel() {
  try {
    const service = await getStorageService();
    const label = window.__JReadPopup.serviceLabel(service);
    readwiseBtn.textContent = _t('送到 {label}', { label });
    readwiseBtn.title = _t('把當前 reader card 內容送到 {label}', { label });
  } catch (_) { /* 讀取失敗保留 HTML 預設文字 */ }
}

// v0.8.109：編輯模式按鈕受 options「編輯模式」開關控制。預設 true（!== false）
// ——關閉後 popup 不顯示「編輯模式：移除雜訊」按鈕。
function isEditModeEnabled() {
  // v0.8.164：browser.storage.sync.get 原生 Promise（reject / throw → 預設 true）。
  try {
    return browser.storage.sync.get({ editModeEnabled: true })
      .then((v) => !v || v.editModeEnabled !== false)
      .catch(() => true);
  } catch (_) { return Promise.resolve(true); }
}

// v3.4.9：開 popup 當下這個分頁是否已在閱讀模式（送出鈕走哪條路，見 sendCurrentPageFromPopup）
let readerActiveForSend = false;

async function refreshPopupForActiveTab() {
  // v1.5.4：reader feed 列表頁（reader/reader.html）——「啟動閱讀模式」沒有意義
  // （feed 是文章清單、非內容頁），整顆 toggle + 次級按鈕全隱藏，只留設定（主題 /
  // 字型…影響點進文章後的閱讀體驗）。article.html 不在此列（toggle = 退出閱讀模式）。
  // v2.2.5：App 內 JReader 沒有分頁 / background，這排動作鈕全靠它們 → 一律隱藏，只留設定
  if (IS_HOSTED) {
    toggleBtn.hidden = true;
    readerBtn.hidden = true;
    readwiseBtn.hidden = true;
    editBtn.hidden = true;
    borderlessBtn.hidden = true;
    return;
  }
  try {
    if (await isReaderFeedTab()) {
      toggleBtn.hidden = true;
      readerBtn.hidden = true;
      readwiseBtn.hidden = true;
      editBtn.hidden = true;
      borderlessBtn.hidden = true;
      return;
    }
  } catch (_) { /* 判定失敗則照常跑下方一般邏輯 */ }
  const tabId = await getActiveTabId();
  if (typeof tabId !== 'number') {
    // 無有效分頁 = 沒有可啟動的閱讀模式，toggle 文字回到「啟動」態（off）。
    toggleBtn.textContent = _t('啟動閱讀模式');
    readwiseBtn.hidden = true;
    editBtn.hidden = true;
    borderlessBtn.hidden = true;
    return;
  }
  try {
    const res = await browser.tabs.sendMessage(tabId, { type: 'GET_READER_STATE' });
    const siteMode = res && res.siteMode;
    const active = !!(res && res.active);
    const cinemaActive = !!(res && res.cinemaActive);
    const borderlessActive = !!(res && res.borderlessActive);
    const editModeActive = !!(res && res.editModeActive);
    // v3.1.0：JRead 網頁版（JReader）——頁面本身就是 JRead 閱讀版型，「啟動閱讀模式 / 進入 Reader /
    // 送到… / 編輯 / 無邊」都沒有對象（擴充在這頁讓位，答話的是 host-bridge.js），整排藏起來只留設定
    //（接上設定橋時，這裡改的設定直接作用到網頁版）
    if (res && res.jreadWebHost) {
      toggleBtn.hidden = true;
      readerBtn.hidden = true;
      readwiseBtn.hidden = true;
      editBtn.hidden = true;
      borderlessBtn.hidden = true;
      return;
    }
    // v1.5.1：reader 自有頁（article feed 閱讀／feed 列表）——「進入 Reader /
    // 送到 Readwise / 編輯模式」三顆在此情境都是雜訊（已在 Reader、文章本就來自
    // Readwise、reader 版型不需手動移雜訊），整批隱藏並提前 return，不跑下方一般邏輯。
    const readerHostPage = !!(res && res.readerHostPage);
    if (readerHostPage) {
      if (siteMode === 'youtube-cinema') {
        toggleBtn.textContent = cinemaActive ? _t('退出影院模式') : _t('啟動影院模式');
      } else {
        toggleBtn.textContent = active ? _t('退出閱讀模式') : _t('啟動閱讀模式');
      }
      readerBtn.hidden = true;
      readwiseBtn.hidden = true;
      editBtn.hidden = true;
      borderlessBtn.hidden = true;
      return;
    }
    // YouTube watch 頁：toggle 按鈕文字改「啟動 / 退出影院模式」。
    // v0.8.104：其他站不再固定顯示「切換閱讀模式」，改為反映 reader mode 狀態
    //（已啟動 → 「退出閱讀模式」、未啟動 → 「啟動閱讀模式」），與影院模式按鈕
    // 同一套狀態化詞彙——使用者一眼看出按下去會進還是出。
    if (siteMode === 'youtube-cinema') {
      toggleBtn.textContent = cinemaActive ? _t('退出影院模式') : _t('啟動影院模式');
    } else {
      toggleBtn.textContent = active ? _t('退出閱讀模式') : _t('啟動閱讀模式');
    }
    // v0.7.134：無邊模式按鈕——YouTube watch 頁才露出（與 cinema 完全獨立、
    // 兩者可同時 toggle）。按鈕文字依 borderless 自己的 active 狀態切換。
    if (siteMode === 'youtube-cinema') {
      borderlessBtn.hidden = false;
      borderlessBtn.textContent = borderlessActive ? _t('退出無邊模式') : _t('啟動無邊模式');
    } else {
      borderlessBtn.hidden = true;
    }
    // v0.8.108：編輯模式按鈕——閱讀模式啟動且非 cinema 才露出（cinema 無主文
    // 可編輯）。文字依編輯模式自身狀態切換：未啟動「編輯模式：移除雜訊」、
    // 已啟動「完成編輯」。v0.8.109：另受 options editModeEnabled 開關 gate。
    if (active && !cinemaActive && await isEditModeEnabled()) {
      editBtn.hidden = false;
      editBtn.textContent = editModeActive ? _t('完成編輯') : _t('編輯模式：移除雜訊');
    } else {
      editBtn.hidden = true;
    }
    // 送出按鈕：非 cinema 且 當前服務憑證齊備才露出
    // （cinema 沒主文可送；沒憑證按了必失敗，v0.8.50 整顆隱藏）。v1.6.0：label
    // 依儲存服務動態切換（送到 Readwise Reader / 送到 Instapaper）。
    // v3.4.9：沒開閱讀模式也露出（Jimmy 2026-11-25「將送到稍後閱讀的按鈕加入工具列選單」——
    // 原本只在閱讀模式中出現）；沒開時按下去交給頁面那條送出流程（自己進閱讀模式再送）
    readerActiveForSend = active;
    readwiseBtn.hidden = !(await hasActiveServiceCredentials());
    if (!readwiseBtn.hidden) await updateSendButtonLabel();
  } catch (_) {
    // content script 未注入（禁注入頁 / 尚未載入）= reader mode 必為 off，
    // toggle 文字回到「啟動」態（按下去會走 inject fallback 嘗試進入）。
    toggleBtn.textContent = _t('啟動閱讀模式');
    // v3.4.9：http(s) 頁（只是 content script 還沒注入）照樣露出送出鈕，按下去重注入後送
    readerActiveForSend = false;
    readwiseBtn.hidden = !(await getActiveTabUrlInfo()) || !(await hasActiveServiceCredentials());
    if (!readwiseBtn.hidden) await updateSendButtonLabel();
    editBtn.hidden = true;
    borderlessBtn.hidden = true;
  }
}

// v0.7.134：點按鈕 → sendMessage TOGGLE_YT_BORDERLESS。content script 端
// 委派給 NS.borderless.toggle()；無 inject fallback（YouTube watch 頁本身
// 一定載過 jread content script，不會發生 receiving end does not exist）。
borderlessBtn.addEventListener('click', async () => {
  const tabId = await getActiveTabId();
  if (typeof tabId !== 'number') return;
  try {
    await browser.tabs.sendMessage(tabId, { type: 'TOGGLE_YT_BORDERLESS' });
  } catch (_) { /* content script 沒注入時 silently fail */ }
  closePanel(); // v1.7.41（R2）：panel 模式自關無效（iframe 內），要 postMessage 收浮層；非 panel 時 closePanel 自身 no-op
  flushPendingSave(); // 自家 close 路徑明確 flush，不賭 pagehide 時序
  window.close();
});

// v0.8.108：編輯模式 toggle。送 EDIT_MODE_TOGGLE 給 content script 後關閉
// popup——編輯互動在頁面內進行（hover 標亮 + 點擊移除 + 頁內 toolbar），popup
// 留著沒意義。content 端 enterEditMode 內 guard 閱讀模式須 active。
editBtn.addEventListener('click', async () => {
  const tabId = await getActiveTabId();
  if (typeof tabId !== 'number') return;
  try {
    await browser.tabs.sendMessage(tabId, { type: 'EDIT_MODE_TOGGLE' });
  } catch (_) { /* content script 沒注入時 silently fail */ }
  closePanel(); // v1.7.41（R2）：panel 模式自關無效（iframe 內），要 postMessage 收浮層；非 panel 時 closePanel 自身 no-op
  flushPendingSave(); // 自家 close 路徑明確 flush，不賭 pagehide 時序
  window.close();
});

// v1.9.20（review E-2）：popup 軌的送出流程改走 popup-core.saveDocumentFlow——
// 憑證解析 → 選用 Gemini 摘要 → 送出 → 結果訊息這一整段與 SW 快速鍵軌、content
// 直送軌（懸浮按鈕長按選單）共用同一個函式。popup 原本是第三份手抄流程、已 drift：
// 沒接 onProgress（v1.8.0 的 sendingLarge「內容較大」在 popup 永遠不出現）、Gemini
// 摘要沒進除錯記錄、sendDocument 沒包 try/catch（例外冒出＝按鈕永久 disabled、狀態
// 列停在「送出中…」）。popup 自己只留：tab / EXTRACT 前置、讀設定、狀態列的
// kind 轉換（success/error → ok/err）。fetch 仍在 popup（extension 頁）執行、不繞
// background（iOS Safari 背景頁掛起會 silently 失敗，見 popup-core 註解）。
const IS_SAFARI_EXT = (() => {
  try { return PLATFORM.runtimeKindOf(browser.runtime.getURL('')) === 'safari'; }
  catch (_e) { return false; }
})();
// 這次送出要不要留在選單這份文件裡做（true）還是交給頁面（false）
function sendFromPopupOnly(readerActive, isSafariExt, storageService) {
  const P = window.__JReadPopup;
  const service = P && typeof P.normalizeStorageService === 'function' ? P.normalizeStorageService(storageService) : storageService;
  return !!(readerActive && isSafariExt && service === 'instapaper');
}
async function sendCurrentPageFromPopup() {
  const P = window.__JReadPopup;
  const tabId = await getActiveTabId();
  if (typeof tabId !== 'number') {
    setReadwiseStatus(_t('無法取得當前分頁'), 'err');
    return;
  }

  // v1.6.0：讀儲存服務設定 + 各服務憑證 + 摘要開關（v2.6.0 起欄位讀 popup-core 單一資料源）。
  // v3.4.2 移到抽取之前：抽取要知道送去哪個服務（影片 iframe 要不要轉縮圖＋圖說）
  // v3.4.9：還沒進閱讀模式 → 交給頁面的送出流程（content NS.sendCurrentPageToService：
  // 先進閱讀模式再抽取送出，進度與結果顯示在頁面 toast；與懸浮按鈕「送到 …」同一條）。
  // popup 收起來，使用者才看得到頁面上的 toast
  // review 2026-12-03 F2-01：已在閱讀模式也交給頁面送。原本這種情況摘要與送出的 fetch 都在選單這份文件裡跑，
  // 選單一關（工具列 popup 失焦、頁內選單點外面）進行中的請求跟著被取消——文章沒送出、頁面沒有任何提示。
  // 唯一留在選單裡送的是「Safari＋Instapaper」：頁面沒有簽章金鑰、iOS 背景頁不可靠（sendFromPopupOnly）
  const cfg = await browser.storage.sync.get(P.saveSettingsQuery()).then((v) => v || {}).catch(() => ({})); // v3.13.0：含 AI 供應商設定
  if (!sendFromPopupOnly(readerActiveForSend, IS_SAFARI_EXT, cfg.storageService)) {
    const r = await P.sendWithInjectionFallback(tabId, {
      type: 'DISPATCH_COMMAND', payload: { command: 'send-to-service' }
    }, {
      sendMessage: (id, msg) => browser.tabs.sendMessage(id, msg),
      executeScript: (opts) => browser.scripting.executeScript(opts)
    });
    if (!r.ok || !(r.res && r.res.ok)) {
      setReadwiseStatus(_t('無法取得頁面內容（請重新整理頁面）'), 'err');
      return;
    }
    closePanel();
    flushPendingSave();
    window.close();
    return;
  }

  let extracted;
  try {
    extracted = await browser.tabs.sendMessage(tabId, { type: 'EXTRACT_READER_HTML', service: cfg.storageService });
  } catch (e) {
    // popup 軌不會替使用者進閱讀模式（SW 軌會），content script 沒注入 / 沒回應時
    // 給的提示是「重新啟動閱讀模式」——這句是 popup 前置、不在 saveDocumentFlow 內
    setReadwiseStatus(_t('無法取得頁面內容（請重新啟動閱讀模式）'), 'err');
    return;
  }
  if (!extracted || !extracted.ok) {
    setReadwiseStatus(_t('閱讀模式未啟動'), 'err');
    return;
  }

  // credsPlace 指向 popup 自己的「進階設定」footer 連結；進度文字由 SAVE_PROGRESS
  // 單一資料源提供，stage 未知時退回「送出中…」（與 SW / content 軌同式）
  const { toast } = await P.saveDocumentFlow({
    settings: cfg,
    payload: extracted.payload || {},
    credsPlace: '「進階設定」', // i18n-ignore：saveResultToast 內才翻（鍵在 en-popup.json）
    onProgress: (stage) => setReadwiseStatus(P.SAVE_PROGRESS[stage] || P.SAVE_PROGRESS.sending, 'info')
  });
  setReadwiseStatus(toast.message, toast.kind === 'success' ? 'ok' : 'err');
}

readwiseBtn.addEventListener('click', async () => {
  readwiseBtn.disabled = true;
  setReadwiseStatus(window.__JReadPopup.SAVE_PROGRESS.sending, 'info');
  try {
    await sendCurrentPageFromPopup();
  } catch (err) {
    // saveDocumentFlow 內部已對網路層分類回傳；這裡接的是模組缺席 / payload 建構
    // 這類例外（與 content 直送軌 wrapper 同一條理由）——沒接住就是零提示 + 按鈕卡死
    const reason = String((err && err.message) || err || '').slice(0, 60);
    setReadwiseStatus(_t('送出失敗（{reason}）', { reason: reason || _t('內部錯誤') }), 'err');
  } finally {
    readwiseBtn.disabled = false;
  }
});

refreshPopupForActiveTab();

// ---- v0.7.155：此網域自動啟動 toggle ----------------------------------------
// 在 popup 開啟時拉當前 tab 的 hostname + 從 storage 讀 autoEnableDomains，
// 反映 checkbox 狀態。chrome:// / file:// / about: / 無 host 的 URL 整 row hidden。
// Toggle ON：把當前 hostname 加進清單（若尚未被 match）。
// Toggle OFF：移除清單中**所有**符合此 hostname 的 entry（含更寬的 pattern，
//   如 'abc.com'）——確保使用者按關閉後，此頁面真的不會再 auto-enter。
//   tooltip 已說明此語意。
async function getActiveTabUrlInfo() {
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) return null;
    const u = new URL(tab.url);
    // 只認 http/https；其他 scheme（chrome://、about:、file://、chrome-extension://）
    // 沒 meaningful hostname、auto-enable 也不會生效，整 row 隱藏比較乾淨。
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return { hostname: (u.hostname || '').toLowerCase() };
  } catch (_) { return null; }
}

let currentHostname = '';

async function refreshAutoDomainRow() {
  const info = await getActiveTabUrlInfo();
  const helper = window.__JReadDomainMatch;
  if (!info || !info.hostname || !helper) {
    autoDomainRow.hidden = true;
    return;
  }
  currentHostname = info.hostname;
  autoDomainHostEl.textContent = info.hostname;
  autoDomainRow.hidden = false;
  browser.storage.sync.get({ autoEnableDomains: [] }).then((values) => {
    const list = Array.isArray(values.autoEnableDomains) ? values.autoEnableDomains : [];
    autoDomainCb.checked = helper.matchHostname(currentHostname, list);
  }).catch(() => {});
}

// v1.7.42：寫入失敗不可靜默——還原 checkbox 並提示，與 options 同欄位的
// 「儲存失敗」行為一致。autoEnableDomains 是唯一無上限成長的 sync 欄位，
// QUOTA_BYTES_PER_ITEM 8KB 配額數百網域即踩線，失敗是真實可達路徑；靜默吞掉
// 會讓使用者以為已加入、下次進站卻沒 auto-enter。
function revertAutoDomainCb(wantOn) {
  autoDomainCb.checked = !wantOn;
  statusEl.textContent = _t('自動啟動設定儲存失敗，請稍後再試');
  statusEl.hidden = false;
}

autoDomainCb.addEventListener('change', () => {
  const helper = window.__JReadDomainMatch;
  if (!helper || !currentHostname) return;
  const wantOn = autoDomainCb.checked;
  browser.storage.sync.get({ autoEnableDomains: [] }).then((values) => {
    const list = Array.isArray(values.autoEnableDomains) ? values.autoEnableDomains.slice() : [];
    let next;
    if (wantOn) {
      // 已 match 則不重複加（例如清單中已有 abc.com、目前 hostname=www.abc.com）
      next = helper.matchHostname(currentHostname, list)
        ? list
        : list.concat([currentHostname]);
    } else {
      next = helper.removeMatching(currentHostname, list);
    }
    const p = browser.storage.sync.set({ autoEnableDomains: helper.parseList(next.join('\n')) });
    if (p && typeof p.catch === 'function') p.catch(() => revertAutoDomainCb(wantOn));
  }).catch(() => revertAutoDomainCb(wantOn));
});

// 跨 tab / options 同步：清單在他處變動時，popup checkbox 立刻反映
if (browser.storage && browser.storage.onChanged) {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !('autoEnableDomains' in changes)) return;
    const helper = window.__JReadDomainMatch;
    if (!helper || !currentHostname) return;
    const list = Array.isArray(changes.autoEnableDomains.newValue) ? changes.autoEnableDomains.newValue : [];
    autoDomainCb.checked = helper.matchHostname(currentHostname, list);
  });
}

refreshAutoDomainRow();
