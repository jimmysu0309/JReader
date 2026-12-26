// JRead — DEFAULT_SETTINGS 單一資料源（v0.7.235）
//
// ─── 跨瀏覽器 API shim（v0.8.164）───────────────────────────────────────────
// 本檔是 popup.html / options.html 的第一個 <script>，也是 SW（Chrome
// importScripts 在 service-worker.js 頂端 / Safari·Firefox event page 的
// background.scripts 第三筆（v1.8.0 起 lib/logger.js 排第一），皆早於
// service-worker.js）的早期載入檔——三個
// context 共用此處設好的全域 `browser`。Chrome：退回 chrome（MV3 回 Promise，
// 行為零變化）；Safari / Firefox：原生 browser.*（Promise，iOS 訊息可靠度修法）。
// content script 軌另有一份同款 shim 在 content/namespace.js 頂端（content_scripts
// 第一個檔）；兩處單一語意、互為鏡像（CLAUDE.md 硬規則 5 的受控雙寫，改一處要同步）。
globalThis.browser = globalThis.browser ?? globalThis.chrome;
//
// 四個 context 共用同一份預設值：
//   1. content script（manifest content_scripts；main.js getSettings 直讀
//      chrome.storage.sync 時的 merge defaults）
//   2. Chrome MV3 service worker（importScripts('/content/settings-defaults.js')）
//   3. Safari event page（patch-safari-manifest.sh 把本檔列進
//      background.scripts 預載——event page 沒有 importScripts，v0.7.229 教訓）
//   4. Firefox event page（tools/firefox-build.sh 同列同序）
//
// 歷史（為什麼從 service-worker.js 搬出來）：v0.7.235 之前 DEFAULT_SETTINGS
// 只住在 SW，content 端透過 GET_SETTINGS round-trip 拿 merge 結果。iOS Safari
// 的 background 訊息會無聲掉包（service worker 被回收後不再喚醒，Apple
// Developer Forums thread 758346；iOS 18.4+ 另有 sendMessage 掉包 regression
// thread 787958），掉包時 content 拿到 undefined → 所有設定 fallback 預設值：
// theme / fontSize / autoEnableDomains 靜默退化（接近預設值所以難察覺）、
// pagedMode 永遠 false（= Jimmy 2026-06-07 回報「翻頁模式 iOS 沒功能」根因，
// iOS simulator instrument 實證：SW round-trip 回 undefined、content 直讀
// storage.sync 正常回 pagedMode=true）。修法：getSettings 直讀 storage、
// defaults 由本檔提供，徹底去除 background 依賴。
//
// v0.8.16 起 popup / options / SW 都直接 reference 本檔的 global（popup.js 讀
// window.__JReadSettingsDefaults、SW 讀 globalThis.__JReadSettingsDefaults），
// 預設值單一資料源已收斂（v0.8.37 勘誤：上一版註解仍寫 popup 有自己一份
// literal，已過時）；styler.js 的 DEFAULTS literal 是唯一受控第二份（讓 jsdom
// spec 可獨立載 styler 的取捨），由 defaults-sync.spec.js 逐欄字面值校對防 drift。
(function (global) {
  'use strict';

  // v0.8.16：字型 stack 單一資料源。原本 SW（service-worker.js）與 popup
  //（popup.js FONT_STACKS）各寫一份完整字面值、靠 serif-font-stack spec 人工
  // 校對防 drift（CLAUDE.md 工作流原則 5 點名）。現在收斂到本檔，兩邊都讀同
  // 一份。注意：popup.html 的 <option value> 是第三份**靜態 HTML 拷貝**（HTML
  // 無法引用 JS 常數），仍由 serif-font-stack spec 校對 HTML↔JS 一致。
  // v1.7.33：宣告位置移到 DEFAULT_SETTINGS 之前——預設字型改為無襯線 stack，
  // DEFAULT_SETTINGS.fontFamily 直接引用 FONT_STACKS.sans（const TDZ 需先宣告）。
  //
  // serif：v0.8.25 起西文襯線（Georgia / Times）排在 CJK 字體之前——CSS 逐字
  // fallback 下英文/數字命中 Georgia（西文襯線比 Noto Serif TC 拉丁字形更適合
  // 螢幕閱讀），中文穿到後面的內嵌 "Noto Serif TC"（zero 缺字保證不變）。CJK
  // 字體（內嵌 Noto Serif TC + macOS Songti + iOS Hiragino Mincho）仍放在泛型
  // serif 之前——iOS WebKit 對清單中段泛型 serif 只解析拉丁字型，CJK 會 fallback
  // 到後綴 sans，需明寫才不會襯線/無襯線看起來一樣。
  // sans：系統 CJK 字型優先（-apple-system / PingFang TC / JhengHei），繞過部分
  // 站點對「Noto Sans TC」family 名的 @font-face 劫持（weight→檔案對映壞掉導致
  // 字重失效）；Noto Sans TC 留作末段 fallback。詳見各 stack 的演進註解歷史。
  const FONT_STACKS = {
    system: 'system-ui',
    serif: 'Georgia, "Times New Roman", "Noto Serif TC", "Songti TC", "Songti SC", "Hiragino Mincho ProN", serif',
    sans: '-apple-system, "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", "Helvetica Neue", sans-serif',
    mono: 'ui-monospace, Menlo, Consolas, monospace'
  };

  // v1.7.33（Jimmy 2026-08-03）：預設值改為 Jimmy 慣用組合——theme gray、
  // fontSize 17、titleFontSize 32、lineHeight 1.5、中文字型無襯線 + 英文
  // Source Serif。「預設 = 不注入」的 sentinel 自此與預設值脫鉤：不注入的
  // 明確訊號是 fontSize/titleFontSize 0、lineHeight 0、paragraphSpacing -1、
  // fontFamily 'system-ui'（見 styler.js overrides 計算）。
  const DEFAULT_SETTINGS = {
    theme: 'gray',
    fontSize: 17,
    contentWidth: 720,
    fontFamily: FONT_STACKS.sans,
    // v0.8.144：英文（拉丁）fallback 字型。襯線 / 無襯線各自記一個英文字型選擇
    //（latinSerif / latinSans）；'auto' = 沿用該 stack 內建的西文字型（襯線 = Georgia、
    // 無襯線 = -apple-system）。只在 fontFamily 為襯線 / 無襯線 stack 時生效——
    // 系統預設（不覆寫）與等寬無此維度。實際組合（前接到 base stack 前面）由
    // composeFontStack() 在讀取邊界（main.js getSettings）執行，fontFamily 仍存
    // base stack 字面值不變（既有契約不動、不需遷移既有使用者）。
    // v0.8.158（Jimmy 2026-06-22）：預設改用內嵌可變字型 Source Serif / Source Sans
    //（取代原本 'auto'）——選襯線 / 無襯線時英文 / 數字直接走自帶 woff2、iOS 也生效。
    // v1.7.33：latinSans 預設改 sourceserif（Jimmy 慣用：中文無襯線 + 英文襯線混排）。
    // v2.5.45（Jimmy 2026-11-23）：latinSans 預設改 seravek（系統無襯線，Apple 平台才有；
    // 其他平台 CSS 逐字 fallback 到無襯線 stack 本身）。latinSerif 維持 sourceserif。
    // 只影響新安裝：SW onInstalled 會把缺的 key 寫進 storage.sync，既有安裝已存著舊值
    latinSerif: 'sourceserif',
    latinSans: 'seravek',
    // v0.7.254：字重三段。300 = 細 / 400 = 中（預設）/ 600 = 粗（Semibold）。用真正的
    // font-weight 全平台生效，取代 v0.7.157 boldText（-webkit-font-smoothing 只在
    // macOS 有差異）。三段一律注入（含 400，避免原站內文非 400 時中退回原站與細撞色）。
    // 舊 boldText 由 SW onInstalled 一次性遷移（boldText:true → 600）。詳見 styler.js。
    fontWeight: 400,
    lineHeight: 1.5,
    // v0.7.162：段落間距（em）。1.0 對應 v0.7.102 baseline。
    paragraphSpacing: 1.0,
    // v2.3.0：左右對齊（justify）三段（Jimmy 2026-11-07 需求）。
    //   'off' = 內文段落一律靠左（Jimmy 裁定：關 = 全部靠左，不保留原站對齊；
    //           iOS 中文段落「第二段起變窄」的 WebKit 行為會回來——那是 v1.6.12
    //           改用 justify 的原因，使用者自選）
    //   'cjk' = 只對中文為主的段落左右對齊（v1.6.12 起的既有行為；v2.5.44 以前的預設）
    //   'all' = 英文段落也左右對齊，並開自動斷字（hyphens: auto）壓字間空隙
    // 合法值白名單見下方 TEXT_JUSTIFY_MODES；styler.js markCjkParagraphs 依此標記。
    // v2.5.45（Jimmy 2026-11-23）：預設改 'off'。只影響新安裝（同上 latinSans 註解）
    textJustify: 'off',
    autoEnableDomains: [],
    // v1.6.0：儲存服務二擇一——'readwise'（預設，維持既有行為）| 'instapaper'。
    // 決定「送出儲存」與「讀入 feed/文章」走哪個服務的憑證與 API。摘要（readwiseSummary
    // + AI 供應商設定）各服務共用。
    // v3.4.0（Jimmy 2026-11-25）：預設改 'jreader'（設定頁選項也排第一）。只影響新安裝——
    // SW onInstalled 只補缺漏 key，既有使用者早已存過明確值；極舊版本直升、從沒存過這欄的
    // 由 onInstalled 依手上的憑證補回原服務（resolveLegacyStorageService）
    storageService: 'jreader',
    // Readwise Reader integration（v0.7.33）。空字串 = 未設定。
    readwiseToken: '',
    // v1.6.0：Instapaper Full API 憑證（xAuth 換得的 OAuth token + secret）。空字串
    // = 未連結。username 僅供 options UI 顯示「已連結：<帳號>」，密碼用完即丟不存。
    instapaperToken: '',
    instapaperTokenSecret: '',
    instapaperUsername: '',
    // v2.6.0：第三個儲存服務 JReader（自架的 Readwise 相容後端）。jreaderUrl＝後端網址
    //（https://…，不含 /api），jreaderToken＝API token。空字串 = 未設定。
    // 正規化與憑證解析住 popup-core（normalizeApiBase / resolveServiceCredentials）
    jreaderUrl: '',
    jreaderToken: '',
    // v0.8.72：送 Readwise 時用 Gemini Flash Lite 先產生摘要（繁中三句）一起送出，
    // 取代 Readwise server 端自動生成的英文摘要。預設 false = 不產生（仍可送，由
    // Readwise 自動處理）。需同時設 geminiApiKey 才會實際呼叫。
    readwiseSummary: false,
    // v0.8.72：Gemini API key（從 Google AI Studio 取得）。空字串 = 未設定 = 即使
    // readwiseSummary 開著也不產生摘要。僅存本機 storage.sync，不上傳 JRead 伺服器。
    geminiApiKey: '',
    // v3.13.0（Jimmy 2026-12-01「AI 搜尋：加入支援 Claude & openAI 及相容模型的搜尋能力」，摘要也一起改）：
    // 摘要與 JReader AI 搜尋用哪家 AI——'gemini'（預設，維持既有行為）| 'claude' | 'openai' | 'compatible'
    //（OpenAI 相容服務，要填 compatBaseUrl＋compatModel）。各家各存一把 key；模型名空白＝popup-core AI_PROVIDERS
    // 的 defaultModel（使用者可直接貼新模型名）。解析單一資料源：popup-core resolveAiConfig；
    // 欄位與預設值同 popup-core AI_SETTINGS_DEFAULTS
    aiProvider: 'gemini',
    geminiModel: '',
    claudeApiKey: '',
    claudeModel: '',
    openaiApiKey: '',
    openaiModel: '',
    compatApiKey: '',
    compatModel: '',
    compatBaseUrl: '',
    // v0.7.131：閱讀模式啟動時攔截原站快速鍵。
    blockPageShortcuts: true,
    // 中英文字之間自動補空白（盤古之白）。
    pangu: true,
    // v1.6.14：閱讀模式下點文內連結時，目標頁（原分頁 / 新分頁）自動延續閱讀模式。
    // 預設 true = 開；false = 只有原頁進閱讀模式、點連結後的目標頁維持原站。判定與
    // intent list 讀寫在 content/link-follow.js，只認 http(s) 整頁導航（SPA 內部路由由
    // main.js wasActive 路徑處理、不重複）。
    linkFollowReader: true,
    // v0.8.109：編輯模式（閱讀模式下手動點掉雜訊段落）。預設 true = popup 顯示
    // 「編輯模式：移除雜訊」按鈕；false = 整顆隱藏（不需要此功能者可關掉）。
    editModeEnabled: true,
    // v1.7.33：預設 32（原 0 = Auto 保留原站標題大小；0 仍是合法 sentinel，
    // popup 自動鈕可切回）。
    titleFontSize: 32,
    // v0.7.215：Space 平滑卷動比例（% of viewport）；0 = 停用。
    spaceScrollRatio: 50,
    // v1.7.62（Jimmy 2026-08-08）：閱讀模式下滑鼠停著不動 2 秒就隱藏游標，
    // 移動 / 點擊立刻回來。預設 true。捲動刻意不算「動了」（閱讀中最常做的
    // 動作，算進去等於功能失效）。只在有真實指標裝置時生效——觸控裝置沒有
    // 游標可藏，content/idle-cursor.js 的 hasFinePointer 直接不掛 listener。
    idleCursorHide: true,
    // v0.8.157：3 指輕點切換閱讀模式。預設 false = 停用（Jimmy 2026-06-22 改預設關
    // ——三指輕點易誤觸、且懸浮 icon 已是觸控主入口）；true = 啟用辨識器。觸控裝置
    // 才有意義（桌面滑鼠 maxTouchPoints < 3 自然不裝）。
    threeFingerTap: false,
    // v0.8.154：懸浮按鈕（頁面邊緣常駐按鈕）的透明度（0.1–1.0）。
    // floatingIcon 啟用旗標本身是三態（未設過一律預設開，v0.8.158），由
    // __JReadResolveFloatingIconEnabled 在讀取邊界解析，不放此固定值；
    // 位置 floatingIconPos 為 runtime 拖移狀態，由 floating-icon.js 直讀 storage（v3.13.2 起 J 的位置
    // floatingIconY 存本機設定 deviceSettings，見 DEVICE_SETTINGS_KEY）。
    floatingIconOpacity: 0.7,
    // v0.8.156：懸浮按鈕尺寸。'small' = 視覺 16px / footprint 32px；'medium' = 視覺
    // 24px / footprint 40px（v0.8.166 新增、並改為**預設**，Jimmy 2026-06-23——原 small
    // 部分使用者覺得太小）；'large' = 視覺 32px / footprint 48px。content 端
    // floating-icon.js applySize 的 fallback 與此預設一致（未設過 / 損壞 → medium）。
    floatingIconSize: 'medium',
    // v1.8.0：除錯記錄開關。關閉（預設）時仍記錄 save / system 分類與所有
    // warn·error（低頻、真機 bug 回查的主要證據），但不印 console、也不記錄
    // detect / clean / style / paged 這類高頻分類。開啟後全分類都記並印 console，
    // 供偏好設定頁「除錯記錄」逐筆檢視（見 lib/logger.js 檔頭的記錄策略）
    debugLog: false,
    // v3.16.0：介面語言（Jimmy 2026-12-02「app 和 UI 改為多語言適用，先導入繁中和英文」）。
    // 'auto'＝跟隨瀏覽器 / 系統第一個偏好語言（中文系→繁中、其他→英文）；'zh-TW' / 'en'＝手動指定。
    // 判定與字典在 lib/i18n.js（它自己讀這個鍵、跟著 storage.onChanged 變）
    uiLanguage: 'auto',
    // v0.7.227：翻頁模式（電子書式水平翻頁）。預設 false = 垂直卷動。
    pagedMode: false,
    // v3.5.3：JRead 閱讀頁（文章頁）的圓鈕（齒輪、文章資訊、回到列表）滑鼠一動就浮現、停 2 秒收起
    //（Jimmy 2026-11-26「在設定中加入選項：滑鼠移動浮現按鈕」）。v3.25.2 起預設 true（Jimmy 2026-12-07
    //「改為預設開啟」）；關掉＝v3.5.0 的行為：點一下畫面才出現。沒設過的人跟著變成開、明確關過的維持關。
    // 只對有滑鼠的裝置有意義（popup 在觸控裝置不顯示這列）；邏輯在 reader/reader-immersive.js
    mouseRevealButtons: true,
    // v3.5.6：JRead 文章頁標題下的「摘要」折疊是否展開（Jimmy 2026-11-26：記憶折疊或展開，所有文章共用）。
    // 點「摘要」切換時寫回；邏輯在 reader/reader-article.js attachSummaryToggle
    readerSummaryOpen: false,
    // v3.7.0：文章列表卡片文字（Jimmy 2026-11-26「規劃能調整文章列表卡片文字的方法」→ 整體縮放、標題與摘要行數、
    // 字型跟文章）。feedFontScale＝百分比（80–150、步進 10），標題 16 / 資訊列 12.5 / 摘要 13px 一起乘；
    // feedTitleLines 1–3；feedSummaryLines 0（不顯示）/ 1–3 / 'all'。套用在 reader/reader-feed.js applyFeedText
    feedFontScale: 100,
    feedTitleLines: 2,
    feedSummaryLines: 2,
    // v3.20.0：文章列表卡片顯示閱讀進度（Jimmy 2026-12-06）。沒讀完＝卡片底緣細線、讀完＝副標最後面的 ✓；
    // false＝都不顯示。套用在 reader/reader-feed.js applyFeedText（<html> 的 class jr-hide-progress）
    feedShowProgress: true,
    // v1.5.4：原 showPageNumber 開關已移除——翻頁模式底部頁碼指示（「3 / 43」）
    // 一律顯示（拿掉頂端進度條後它是唯一進度載體）。
    // v0.8.40：閱讀位置記憶效期（天）。文章看到一半離開時記住閱讀位置
    //（捲動模式記段落、翻頁模式記頁數，存 storage.local），效期內重進
    // 閱讀模式自動回到上次位置。0 = 停用、上限 7（position-memory.js clamp）。
    positionMemoryDays: 3,
    // v1.0.21：退出閱讀模式時把原網頁捲到「剛剛讀到的段落」。預設 true。
    // v1.6.9：options 開關已移除，此行為固定啟用（保留 default 供 content 端讀取，
    // 舊 storage 若殘留 false 仍尊重，但不再有 UI 可切換）。
    // 捲動模式下主文 card 留在原文件流、雜訊只是被隱藏；退出還原雜訊後版面整個
    // 變高，原本的 scrollTop 對到的內容偏移（看起來像回到開頭）。開啟時退出前
    // 抓目前閱讀段落的真實 DOM 節點（NS.spaceScroll.currentAnchor，與閱讀位置
    // 記憶同一份「正在讀哪段」事實），還原後捲回該節點。只作用於捲動模式（翻頁
    // 模式退出仍還原進場前的文件位置，見 paged-mode.js savedScrollY）。
    syncScrollOnExit: true,
    // v1.7.37：頂端閱讀進度條的樣式。
    //   'gradient'（v1.7.53 起的預設）3px 亮青 → 深靛的漸層條
    //   'hairline' 3px 純色實心條，無描邊無軌道（v1.7.52 以前的預設 = 歷代行為）
    //   'outline'  3px + 雙通道描邊（下緣半透明黑 + 再下一層半透明白）
    //   'track'    outline 再加一條常駐軌道（未讀段也有底色）
    //   'thick'    5px + 右端圓角 + drop-shadow
    // 為什麼需要這個維度：進度條是 position: fixed; top: 0 且 z-index 拉到最高，
    // 底下的背景**不是主題色**，是當下捲到畫面頂端的任何內容（hero 大圖、深色引言
    // 區、程式碼黑塊）。所以「把 theme.progressBar 調成更好的顏色」救不了——任何
    // 單一顏色都會在某段背景上被吃掉（Jimmy 2026-08-04 回報：深色背景旁難辨識）。
    // 三種背景無關機制，各有代價：outline / track 靠「深底靠白邊、淺底靠黑邊」的
    // 雙通道描邊；gradient 靠「條子自己同時含亮端與暗端」——任何底色都吃不掉整條，
    // 且不需要在細條旁再加兩圈輪廓（見 styler PROGRESS_GRADIENT 註解的量測）。
    // v1.7.53 預設改 gradient（Jimmy 2026-08-06 裁定，參考 Readwise Reader）——
    // 這會改變既有使用者升級後的外觀，要回舊樣式選 'hairline'。
    // 只作用於捲動模式：翻頁模式沒有頂端進度條，進度載體是底部頁碼（見 v1.5.4）。
    progressBarStyle: 'gradient',
    // v2.2.13：iOS / iPadOS JRead App 的主畫面圖示（Jimmy 2026-10-28 需求）。
    // 'default' = 藍底白 J（主圖示 AppIcon）、'white' = 白底黑 J（替代圖示 AppIcon-White）。
    // 設定頁寫入 storage.sync → lib/app-sync.js 推進 App Group 鏡像 → App 回前景時
    // 讀鏡像套用（ViewController.swift AppIconSync）。iOS 只允許 App 本體換圖示、
    // 擴充做不到，所以要等下次開 App 才生效。
    appIcon: 'default',
    // v1.9.0：設定檔（profile）——把 popup 那組外觀設定（PROFILE_KEYS）存成具名
    // 快照，一鍵切換。profiles 為陣列（建立順序即 popup select / 長按選單的排列
    // 順序）：[{ name, fields }]，fields 只含 PROFILE_KEYS 白名單欄位、上限
    // MAX_PROFILES 組，住 storage.sync（清單與內容跨裝置共用）；options「回復
    // 預設」會一併清空（v1.9.24，review E-8 裁定；v1.9.0–v1.9.23 為豁免）。
    // v1.9.14：「這台裝置套用哪一組」改住 storage.local（PROFILE_STATE_KEY，見
    // 下方設定檔區塊）——每台裝置各選各的。這裡的 activeProfile 是 v1.9.0–v1.9.13
    // 的舊欄位，新版**只讀不寫**：本機從未選過設定檔時拿它當初值（升級當下畫面
    // 不變），之後一律以 storage.local 為準。
    profiles: [],
    activeProfile: null,
    // v0.7.218：自訂快速鍵。null = 未自訂。
    customShortcuts: {
      'toggle-reader-mode': null,
      'send-to-readwise': null,
      'toggle-youtube-borderless': null,
      'toggle-paged-mode': null
    }
  };

  // v1.7.37：progressBarStyle 合法值白名單（單一資料源）。styler.js opts 驗證與
  // options.js 讀 DOM 的回退共用同一份——兩端各自手寫清單是已知的 drift 型態。
  // 順序即 options UI 的排列順序（漸層 → 細線 → 描邊 → 描邊＋軌道 → 加高）。
  // v2.2.13：appIcon 合法值（白名單單一資料源；Swift 端 AppIconSync 的對照表要同步）
  const APP_ICONS = ['default', 'white'];
  // v2.3.0：主題合法值（白名單單一資料源）。styler.js THEMES 的 key、SW / main.js
  // debug bridge set-theme 驗證、popup 主題鈕共用；順序即 popup 主題列排列順序。
  // 'night' = 夜藍（深藍黑底＋淺藍灰字，Jimmy 2026-11-07 截圖取樣）。
  const THEME_NAMES = ['light', 'dark', 'sepia', 'gray', 'night'];
  // v2.3.0：textJustify 合法值（見 DEFAULT_SETTINGS.textJustify 註解）
  const TEXT_JUSTIFY_MODES = ['off', 'cjk', 'all'];
  const PROGRESS_BAR_STYLES = ['gradient', 'hairline', 'outline', 'track', 'thick'];

  // 舊 stack 字面值（onInstalled 精準替換遷移用）。fontFamily 以整串字面值存進
  // storage，改 FONT_STACKS 常數不會自動更新既有使用者的存值——SW onInstalled
  // 比對舊值精準替換成新值。
  // serif 為**陣列**（歷代舊值各一筆，命中任一即遷移到新值）：
  //   [0] v0.7.220 以前（無明寫 CJK 字體）
  //   [1] v0.7.221–v0.8.24（Noto Serif TC 領頭，英文吃 Noto 拉丁字形）
  // sans 為單一字面值（v0.7.253 以前）。
  const LEGACY_FONT_STACKS = {
    serif: [
      '"Noto Serif TC", Georgia, "Times New Roman", serif',
      '"Noto Serif TC", Georgia, "Times New Roman", "Songti TC", "Songti SC", "Hiragino Mincho ProN", serif'
    ],
    sans: '"Noto Sans TC", -apple-system, "Helvetica Neue", sans-serif'
  };

  // v0.8.144：英文（拉丁）fallback 字型可選清單。value（key）存進 latinSerif /
  // latinSans，composeFontStack() 把對應字面值「前接」到 fontFamily base stack 前面
  //——CSS 逐字 fallback 下英文 / 數字先命中前接的拉丁字型，中文穿到 base stack 後段
  // 的 CJK 字體。前接值只放**具名**字型（不含泛型 serif / sans-serif）：泛型放中段
  // 會被 iOS WebKit 當「只解析拉丁」攔截、CJK 反而 fallback 到後綴 sans（詳見上方
  // FONT_STACKS 註解）；具名字型缺字時自然往後落到 base stack 原有的 Georgia /
  // -apple-system / 泛型，安全。'auto' = 不前接（沿用 base stack 內建西文字型）。
  // v0.8.146：內嵌拉丁可變字型（Source Serif / Piazzolla 襯線、Public Sans /
  // Source Sans 無襯線）——family 名對齊 styler 的 BUNDLED_LATIN_FACES @font-face。
  // 為什麼要自帶：Palatino 等是系統字、iOS 仍可點名，但這幾支非系統字必須內嵌
  // woff2 才能在 iOS Safari 網頁路徑生效（同 Noto Serif TC 內嵌理由）。
  // v0.8.158（Jimmy 2026-06-22）：移除 charter / literata 兩支字型選項。
  // v2.5.31（Jimmy 2026-11-20）：Palatino → Iowan Old Style、Arial → Seravek。兩支都是
  // macOS / iOS 內建系統字（不用內嵌）；Windows 沒有 → 自然落到 base stack 的 Georgia /
  // 系統無襯線。舊 key 由 LATIN_FONT_RENAMED 對到新 key（不做 storage 遷移：讀取端一律
  // 經 resolveLatinFontKey，使用者下次改選才寫入新 key）
  const LATIN_FONTS = {
    auto: '',
    georgia: 'Georgia',
    iowan: '"Iowan Old Style"',
    sourceserif: '"Source Serif"',
    piazzolla: '"Piazzolla"',
    helvetica: '"Helvetica Neue"',
    // v2.5.45：Seravek 只有 Apple 平台內建、JRead 沒內附；Windows / Linux 備援內附的
    // Source Sans（同為人文主義無襯線）。Apple 裝置本機命中 Seravek，不會下載 woff2
    seravek: 'Seravek, "Source Sans"',
    verdana: 'Verdana',
    publicsans: '"Public Sans"',
    sourcesans: '"Source Sans"',
    sfmono: '"SF Mono"',
    consolas: 'Consolas'
  };

  // settings → 最終 font-family stack 字面值。base stack（fontFamily）維持不變，
  // 依 latinSerif / latinSans 在前面接上選定的拉丁字型。fontFamily 仍存 base stack
  // 字面值（system-ui / 襯線 / 無襯線 / 等寬整串）——既有儲存契約不變，無需遷移。
  // 只有襯線 / 無襯線兩個 base stack 開放自訂英文字型（Jimmy：跟著襯線 / 無襯線各自選）。
  const LATIN_FONT_RENAMED = { palatino: 'iowan', arial: 'seravek' };
  function resolveLatinFontKey(k) {
    return (k && LATIN_FONT_RENAMED[k]) || k;
  }

  function composeFontStack(s) {
    if (!s || !s.fontFamily) return s ? s.fontFamily : undefined;
    const base = s.fontFamily;
    let choice = null;
    if (base === FONT_STACKS.serif) choice = resolveLatinFontKey(s.latinSerif);
    else if (base === FONT_STACKS.sans) choice = resolveLatinFontKey(s.latinSans);
    if (choice && choice !== 'auto' && LATIN_FONTS[choice]) {
      return LATIN_FONTS[choice] + ', ' + base;
    }
    return base;
  }

  // v0.8.154：懸浮按鈕啟用旗標的解析（單一資料源，content floating-icon.js +
  // options.js 共用）。floatingIcon 存進 storage.sync 的是三態：boolean（使用者
  // 在 options 明確設過）或 undefined（未設過）。
  // v0.8.158（Jimmy 2026-06-22）：未設過時一律預設開——原本平台分流（Safari 開、
  // 桌面關）取消，懸浮按鈕在所有平台都是預設入口；使用者明確設 false 仍尊重關閉。
  function resolveFloatingIconEnabled(raw) {
    return typeof raw === 'boolean' ? raw : true;
  }

  // v1.6.26：憑證欄位清單 + 裁剪（最小知情原則）。SW 的 GET_SETTINGS 是
  // content script 直讀 storage 失效時的 fallback 通道，content 端只需要 UI
  // 偏好欄位、從不使用任何憑證（grep 實證零呼叫端）——回應前把憑證欄位剔除，
  // 敏感資料不流經用不到的路徑。isolated world 下頁面 JS 本就摸不到（非漏洞
  // 修補），純防禦深度。popup / options / SW 內部送出流程自己直讀 storage，
  // 不走本通道、不受影響。
  const CREDENTIAL_SETTINGS_KEYS = [
    'readwiseToken',
    'instapaperToken',
    'instapaperTokenSecret',
    'instapaperUsername',
    // v2.6.0：JReader 網址與 token（網址不是秘密，但同屬「使用者連結的服務」，回復預設
    // 時要跟 token 一起保留）
    'jreaderUrl',
    'jreaderToken',
    'geminiApiKey',
    // v3.13.0：其他 AI 供應商的 key；相容服務網址比照 jreaderUrl（不是秘密，但屬「使用者連結的服務」）
    'claudeApiKey',
    'openaiApiKey',
    'compatApiKey',
    'compatBaseUrl'
  ];
  // v3.28.2（review 2026-12-26 R10-01，Jimmy 裁定）：「回復預設」要保留的鍵＝憑證＋「用哪個服務」的選擇。
  // 原本只保留憑證：Readwise／Instapaper 使用者回復後 token 還在、storageService 卻被寫回預設的
  // jreader（沒填網址），送出入口全部失效；AI key 留著、aiProvider 被切回 gemini 同理。
  // 服務選擇算「連結」的一部分。另列一份、不塞進 CREDENTIAL_SETTINGS_KEYS：那份同時決定
  // GET_SETTINGS 裁剪與 content 端不讀的欄位，storageService 在 content 端要讀
  const RESET_KEEP_SETTINGS_KEYS = CREDENTIAL_SETTINGS_KEYS.concat(['storageService', 'aiProvider', 'readwiseSummary']);
  function stripCredentialSettings(settings) {
    if (!settings || typeof settings !== 'object') return settings;
    const out = {};
    for (const k of Object.keys(settings)) {
      if (CREDENTIAL_SETTINGS_KEYS.indexOf(k) !== -1) continue;
      out[k] = settings[k];
    }
    return out;
  }

  // v3.4.0：沒存過 storageService 的舊安裝（儲存服務 v1.6.0 才有）升級時要補哪個值。
  // 預設改 jreader 之前，這種使用者實際用的是 readwise（舊預設）；連結過 Instapaper 的
  // 就是 instapaper。回 null＝已經存過，不必補（交給 onInstalled 補缺漏 key 的迴圈）
  function resolveLegacyStorageService(current) {
    const c = current || {};
    if (typeof c.storageService === 'string') return null;
    if (c.instapaperToken && !c.readwiseToken) return 'instapaper';
    return 'readwise';
  }

  // ─── 匯出 / 匯入設定（v3.4.0，Jimmy 2026-11-25）──────────────────────────
  // 設定頁「進階」分頁的兩顆按鈕。匯出 storage.sync 的偏好成 JSON 檔、匯入時寫回。
  // 範圍：DEFAULT_SETTINGS 的欄位＋兩個不在預設表、但同屬偏好的欄位（懸浮按鈕三態開關、
  // 拖移位置），一律排除憑證（CREDENTIAL_SETTINGS_KEYS：各服務 token、JReader 網址、
  // Instapaper 帳號、Gemini key）——Jimmy 裁定檔案不含憑證，外流也不會洩漏，換電腦重填。
  // 匯出與匯入走同一份白名單（單一資料源），匯入時再逐欄驗型別，壞值略過不寫
  // v3.13.2：本機設定（字級、J 大小 / 位置）不在 sync；匯出時呼叫端把這台的字級、J 大小疊上去（見 options.js）
  const SETTINGS_EXPORT_EXTRA_KEYS = ['floatingIcon', 'floatingIconPos'];
  const SETTINGS_FILE_KIND = 'jread-settings';
  function isTransferableSettingKey(k) {
    if (CREDENTIAL_SETTINGS_KEYS.indexOf(k) !== -1) return false;
    return Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k) || SETTINGS_EXPORT_EXTRA_KEYS.indexOf(k) !== -1;
  }
  // 值的型別要跟預設值同類（預設 null 的欄位：null 或物件 / 字串 / 布林都收）
  function isValidSettingValue(k, v) {
    if (v === undefined) return false;
    // 有合法值清單的欄位照清單（型別不一定跟預設值相同：feedSummaryLines 收數字也收 'all'，R6b-02）
    if (Object.prototype.hasOwnProperty.call(SETTING_RANGES, k) && SETTING_RANGES[k].oneOf) return SETTING_RANGES[k].oneOf.indexOf(v) !== -1;
    const d = DEFAULT_SETTINGS[k];
    if (d === undefined || d === null) {
      return v === null || ['string', 'boolean', 'object', 'number'].indexOf(typeof v) !== -1;
    }
    if (Array.isArray(d)) return Array.isArray(v);
    if (typeof d === 'number') return typeof v === 'number' && Number.isFinite(v);
    if (typeof d === 'object') return v !== null && typeof v === 'object' && !Array.isArray(v);
    return typeof v === typeof d;
  }
  // 設定值的消毒，匯入設定與設定橋（host-bridge）共用（review 2026-12-03 F-05：原本兩套判準）。
  // 回消毒後的值；不合格回 undefined。規則：
  //   - JSON 化後不超過 SETTING_ITEM_MAX_BYTES（storage.sync 單項上限 8KB）
  //   - profiles 走 sanitizeProfiles、customShortcuts 走 shortcut-utils 的 sanitizeTable（逐項驗過）
  //   - activeProfile：null 或字串；floatingIcon：布林；floatingIconPos：{ edge, offsetY }
  //     （opts.allowNull：這兩個 runtime 欄位也收 null＝「沒設過」，匯出檔會有）
  //   - 其餘照預設值的型別：數字要是有限值、陣列只留字串元素、物件／字串／布林同型別
  const SETTING_ITEM_MAX_BYTES = 8192;
  function utf8Bytes(str) {
    try { return new TextEncoder().encode(str).length; } catch (_) { return String(str).length * 3; }
  }
  function cleanSettingValue(k, v, opts) {
    let json;
    try { json = JSON.stringify(v); } catch (_) { return undefined; }
    // review 2026-12-03 C-04：storage.sync 的單項上限算的是 key＋JSON 的 UTF-8 位元組，不是字元數
    if (json === undefined || utf8Bytes(json) + String(k).length > SETTING_ITEM_MAX_BYTES) return undefined;
    const allowNull = !!(opts && opts.allowNull);
    if (k === 'profiles') return Array.isArray(v) ? sanitizeProfiles(v) : undefined;
    if (k === 'customShortcuts') {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
      // shortcut-utils 比這支晚載入，用到時才讀；呼叫端（設定橋）可自己帶進來。沒有消毒表時至少只留字串值
      const SC = (opts && opts.shortcuts) || global.__JReadShortcuts;
      if (SC && typeof SC.sanitizeTable === 'function') return SC.sanitizeTable(v);
      const out = {};
      for (const a of Object.keys(v)) if (typeof v[a] === 'string') out[a] = v[a];
      return out;
    }
    if (k === 'activeProfile') return v === null || typeof v === 'string' ? v : undefined;
    if (k === 'floatingIcon') return typeof v === 'boolean' || (allowNull && v === null) ? v : undefined;
    if (k === 'floatingIconPos') {
      if (allowNull && v === null) return null;
      return v && typeof v === 'object' && (v.edge === 'left' || v.edge === 'right') && typeof v.offsetY === 'number' && isFinite(v.offsetY)
        ? { edge: v.edge, offsetY: v.offsetY } : undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k)) return undefined;
    // 數值範圍與列舉（SETTING_RANGES）：超界夾回、不在清單的丟掉
    const ranged = applySettingRange(k, v);
    if (ranged) return ranged.value;
    const def = DEFAULT_SETTINGS[k];
    if (def === null) return v;
    if (typeof def === 'number') return typeof v === 'number' && isFinite(v) ? v : undefined;
    if (Array.isArray(def)) return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : undefined;
    return typeof v === typeof def && v !== null && !Array.isArray(v) ? v : undefined;
  }
  // storage.sync.get(null) 的結果 → 要寫進檔案的物件
  function buildSettingsExport(all, meta) {
    const settings = {};
    const src = all || {};
    for (const k of Object.keys(src).sort()) {
      if (isTransferableSettingKey(k) && src[k] !== undefined) settings[k] = src[k];
    }
    const m = meta || {};
    return { kind: SETTINGS_FILE_KIND, version: m.version || '', exportedAt: m.exportedAt || '', settings };
  }
  // 檔案文字 → { ok, settings, skipped } 或 { ok:false, error:'PARSE'|'KIND'|'EMPTY' }
  function parseSettingsImport(text) {
    let obj;
    try { obj = JSON.parse(String(text || '')); } catch (_) { return { ok: false, error: 'PARSE' }; }
    if (!obj || typeof obj !== 'object' || obj.kind !== SETTINGS_FILE_KIND || !obj.settings || typeof obj.settings !== 'object') {
      return { ok: false, error: 'KIND' };
    }
    const settings = {};
    const skipped = [];
    for (const k of Object.keys(obj.settings)) {
      const v = obj.settings[k];
      // review 2026-12-03 F-05：值過同一支消毒（cleanSettingValue，設定橋也用它）——設定檔清單、自訂快速鍵
      // 逐項驗過、陣列只留字串、單項超過 8KB 的略過（原本只驗型別；超過上限的一項會讓整批寫入失敗）
      const cv = isTransferableSettingKey(k) && isValidSettingValue(k, v) ? cleanSettingValue(k, v, { allowNull: true }) : undefined;
      if (cv !== undefined) settings[k] = cv;
      else skipped.push(k);
    }
    if (!Object.keys(settings).length) return { ok: false, error: 'EMPTY', skipped };
    return { ok: true, settings, skipped };
  }
  const SETTINGS_TRANSFER = Object.freeze({
    FILE_KIND: SETTINGS_FILE_KIND,
    isTransferableKey: isTransferableSettingKey,
    build: buildSettingsExport,
    parse: parseSettingsImport,
    cleanValue: cleanSettingValue,
    ITEM_MAX_BYTES: SETTING_ITEM_MAX_BYTES
  });

  // ─── 設定檔（profile，v1.9.0）────────────────────────────────────────────
  // 白名單 = popup 面板上會影響閱讀版面的欄位（含翻頁模式）。刻意排除
  // autoEnableDomains（網域專屬、不是外觀）與 options 頁所有欄位。popup（存 /
  // 套用）與 content floating-icon（長按選單切換）共用同一份，兩端不得各自手寫。
  //
  // v1.9.14 資料模型（Jimmy 2026-10-01：兩台電腦要能各用各的設定檔、調整後要能
  // 更新原設定檔）：
  //   storage.sync  flat 版面欄位 = 「自訂」那一組（沒套用設定檔時用，跨裝置共用）
  //   storage.sync  profiles      = 設定檔清單與內容（跨裝置共用）
  //   storage.local profileState  = { name, draft }——**這台裝置**套用哪一組，
  //                                 以及套用後尚未存回設定檔的調整（草稿）
  // 有效版面 = flat ⊕ 設定檔快照 ⊕ 草稿（effectiveSettings，所有讀取端共用）。
  // 套用設定檔只寫 local（不再把快照攤平寫進 sync——那正是 v1.9.0「一台選了、
  // 另一台跟著跳」的根因）；套用中調整欄位只寫 local 草稿（設定檔本身不動、
  // 仍停在該設定檔上顯示「已修改」，按「更新」才 upsert 回 profiles）。
  // 版面欄位的寫入端一律經 routeLayoutPatch / writeLayout 決定落點，不得直接
  // storage.sync.set——套用中設定檔時 flat 欄位被快照蓋住，直寫等於沒反應。
  const PROFILE_KEYS = [
    'theme', 'fontSize', 'titleFontSize', 'lineHeight', 'paragraphSpacing',
    'contentWidth', 'fontWeight', 'fontFamily', 'latinSerif', 'latinSans', 'pagedMode',
    'textJustify'
  ];
  const MAX_PROFILES = 5;
  const MAX_PROFILE_NAME_LEN = 24;

  // 名稱正規化：去頭尾空白、壓成單一空白、截長。回 '' 代表不合法。
  function normalizeProfileName(name) {
    if (typeof name !== 'string') return '';
    return name.replace(/\s+/g, ' ').trim().slice(0, MAX_PROFILE_NAME_LEN);
  }

  // 從一份 settings 抽出 PROFILE_KEYS 快照（只帶存在的欄位，未定義者略過）。
  function snapshotProfileFields(settings) {
    const out = {};
    if (!settings || typeof settings !== 'object') return out;
    for (const k of PROFILE_KEYS) {
      if (settings[k] !== undefined) out[k] = settings[k];
    }
    return out;
  }

  // storage 讀回的 profiles 消毒：非陣列 / 元素損壞 / 名稱重複（首見者留）/
  // 超過上限一律修剪，回傳新陣列（不動原物件）。fields 只留白名單欄位。
  function sanitizeProfiles(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const p of raw) {
      if (!p || typeof p !== 'object') continue;
      const name = normalizeProfileName(p.name);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, fields: snapshotProfileFields(p.fields) });
      if (out.length >= MAX_PROFILES) break;
    }
    return out;
  }

  function findProfile(list, name) {
    const n = normalizeProfileName(name);
    if (!n) return null;
    for (const p of sanitizeProfiles(list)) if (p.name === n) return p;
    return null;
  }

  // 新增或覆寫（同名即覆寫、位置不變；新名稱附加在尾端）。超過上限回 null
  //（呼叫端據此 disable 儲存鈕），其餘回新陣列。
  function upsertProfile(list, name, fields) {
    const n = normalizeProfileName(name);
    if (!n) return null;
    const cur = sanitizeProfiles(list);
    const snap = snapshotProfileFields(fields);
    const idx = cur.findIndex((p) => p.name === n);
    if (idx !== -1) {
      cur[idx] = { name: n, fields: snap };
      return cur;
    }
    if (cur.length >= MAX_PROFILES) return null;
    cur.push({ name: n, fields: snap });
    return cur;
  }

  function removeProfile(list, name) {
    const n = normalizeProfileName(name);
    return sanitizeProfiles(list).filter((p) => p.name !== n);
  }

  const PROFILE_STATE_KEY = 'profileState';

  // 解析「這台裝置套用哪一組」。localRaw = storage.local 的 profileState 原始值：
  //   undefined → 本機從未選過，退回舊欄位 sync.activeProfile（升級相容）
  //   null      → 明確選了「自訂」
  //   { name, draft } → 套用中的設定檔 + 未存回的調整
  // 指到的設定檔不存在（別台刪了）→ 視同自訂。草稿裡與快照同值的欄位剪掉，
  // 所以 modified 純看值：改回原值就不算修改。
  function resolveProfileState(syncValues, localRaw) {
    const list = sanitizeProfiles(syncValues && syncValues.profiles);
    let name = '';
    let draft = {};
    if (localRaw === undefined) {
      name = normalizeProfileName(syncValues && syncValues.activeProfile);
    } else if (localRaw && typeof localRaw === 'object') {
      name = normalizeProfileName(localRaw.name);
      draft = snapshotProfileFields(localRaw.draft);
    }
    const profile = name ? (list.find((p) => p.name === name) || null) : null;
    if (!profile) return { name: null, profile: null, draft: {}, modified: false };
    const pruned = {};
    for (const k of Object.keys(draft)) {
      if (draft[k] !== profile.fields[k]) pruned[k] = draft[k];
    }
    return { name: profile.name, profile, draft: pruned, modified: Object.keys(pruned).length > 0 };
  }

  // ─── 本機設定（v3.13.2，Jimmy 2026-12-01「J 的位置、大小，以及閱讀字型不同步」、選「只有字級」）──
  // 這幾項每台裝置各自記，不跨裝置同步：字級、J 按鈕大小、J 沿左緣的位置。存在一個物件
  // DEVICE_SETTINGS_KEY 裡，**放在哪一區看 runtime**（deviceArea）：
  //   - 擴充（Chrome / Firefox / Safari 的 SW、content、popup、設定頁）→ storage.local
  //   - JRead 自己當 host（iOS App、網頁版）→ 它們的 storage.sync：App 的 sync＝App Group 鏡像，
  //     一支手機一份；網頁版的 sync＝這台瀏覽器的 localStorage。兩者本來就只在這台裝置上
  // 跟擴充之間由兩座橋互轉同一個鍵：iOS 的 lib/app-sync.js（鏡像 ↔ 擴充 local），網頁版的
  // content/host-bridge.js（網頁版 sync ↔ 擴充 local）——同一支手機的 Safari 與 App、同一台電腦的
  // 擴充與網頁版看到同一份本機設定。
  // 有效值：sync 共用值 ⊕ 本機設定 ⊕（這台套用中的設定檔快照 ⊕ 草稿）。本機沒存過的項目
  // 退回 sync 共用值——升級當下每台都從目前同步中的值起步，畫面不跳。
  // 寫入：routeLayoutPatch 分流（沒套用設定檔時字級進本機設定；套用中照舊進草稿，草稿本來就是本機的）
  const DEVICE_SETTINGS_KEY = 'deviceSettings';
  const DEVICE_LOCAL_KEYS = ['fontSize', 'floatingIconSize', 'floatingIconY'];
  const DEVICE_FLOATING_SIZES = ['small', 'medium', 'large'];

  // ─── 設定值的合法範圍（v3.28.4，review 2026-12-26 R10-02、R6b-02）──────────────
  // 匯入設定與設定橋（cleanSettingValue）、popup 的 stepper 共用這一張。原本只驗「跟預設值同型別」：
  //   - 數字不看範圍：手改過的匯出檔裡 fontSize: 999 會原樣寫進 sync、擴散到所有裝置
  //   - 字串不看列舉：theme: "foo" 照收
  //   - 合法值不只一種型別的欄位過不了：feedSummaryLines 的 'all'（預設是數字 2）被當成壞值丟掉
  // 形狀：{ min, max, also? }＝數字，超界夾回範圍內，also 列的特殊值（0＝沿用原站這類）原樣收；
  //       { oneOf }＝只收列出的值（型別也照這張表，不看預設值的型別）。
  // 沒列在這裡的欄位照舊只驗型別（字型堆疊、模型名稱這類自由文字，以及讀取端自己有舊值相容處理的
  // latinSerif / latinSans / storageService / aiProvider）
  const SETTING_RANGES = Object.freeze({
    fontSize: { min: 12, max: 32, also: [0] },
    titleFontSize: { min: 16, max: 96, also: [0] },
    contentWidth: { min: 480, max: 1600 },
    lineHeight: { min: 1, max: 3, also: [0] },
    paragraphSpacing: { min: 0, max: 3, also: [-1] },
    fontWeight: { min: 100, max: 900 },
    spaceScrollRatio: { min: 0, max: 90 },
    positionMemoryDays: { min: 0, max: 7 },
    feedFontScale: { min: 80, max: 150 },
    floatingIconOpacity: { min: 0, max: 1 },
    theme: { oneOf: THEME_NAMES },
    textJustify: { oneOf: TEXT_JUSTIFY_MODES },
    progressBarStyle: { oneOf: PROGRESS_BAR_STYLES },
    appIcon: { oneOf: APP_ICONS },
    floatingIconSize: { oneOf: DEVICE_FLOATING_SIZES },
    uiLanguage: { oneOf: ['auto', 'zh-TW', 'en'] },
    feedTitleLines: { oneOf: [1, 2, 3] },
    feedSummaryLines: { oneOf: [0, 1, 2, 3, 'all'] }
  });
  // 回消毒後的值；不合格回 undefined；這個欄位不在表裡回 null（呼叫端照型別規則處理）
  function applySettingRange(k, v) {
    const r = Object.prototype.hasOwnProperty.call(SETTING_RANGES, k) ? SETTING_RANGES[k] : null;
    if (!r) return null;
    if (r.oneOf) return r.oneOf.indexOf(v) !== -1 ? { value: v } : { value: undefined };
    if (typeof v !== 'number' || !isFinite(v)) return { value: undefined };
    if (r.also && r.also.indexOf(v) !== -1) return { value: v };
    return { value: Math.max(r.min, Math.min(r.max, v)) };
  }
  function sanitizeDeviceSettings(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    if (typeof raw.fontSize === 'number' && Number.isFinite(raw.fontSize) && raw.fontSize >= 0) out.fontSize = raw.fontSize;
    if (DEVICE_FLOATING_SIZES.indexOf(raw.floatingIconSize) !== -1) out.floatingIconSize = raw.floatingIconSize;
    if (typeof raw.floatingIconY === 'number' && raw.floatingIconY >= 0 && raw.floatingIconY <= 1) out.floatingIconY = raw.floatingIconY;
    return out;
  }
  // 設定值疊上本機設定（新物件；沒有本機值時原物件照回）
  function overlayDeviceSettings(values, deviceRaw) {
    const d = sanitizeDeviceSettings(deviceRaw);
    return Object.keys(d).length ? Object.assign({}, values, d) : values;
  }
  // patch 拆成本機設定那幾項與其餘
  function splitDevicePatch(patch) {
    const device = {};
    const rest = {};
    for (const k of Object.keys(patch || {})) {
      if (DEVICE_LOCAL_KEYS.indexOf(k) !== -1) device[k] = patch[k];
      else rest[k] = patch[k];
    }
    return { device, rest };
  }
  // 本機設定物件 + patch → 新物件（值為 null / undefined 的項目移除，回到共用值）
  function mergeDeviceSettings(deviceRaw, patch) {
    const next = sanitizeDeviceSettings(deviceRaw);
    for (const k of Object.keys(patch || {})) {
      if (DEVICE_LOCAL_KEYS.indexOf(k) === -1) continue;
      if (patch[k] === null || patch[k] === undefined) delete next[k];
      else next[k] = patch[k];
    }
    return sanitizeDeviceSettings(next);
  }

  // 匯入設定後這台要清哪些本機狀態（review 2026-12-03 F-06）：只清檔案裡有對應欄位的。
  //   profileState：檔案含版面欄位或設定檔清單 → 這台改成「自訂」，匯入的版面才看得到
  //   device：檔案含字級／J 大小／J 位置的哪幾項，就只清本機設定的那幾項（值 null＝移除、回到共用值）
  function importResetPlan(settings) {
    const has = (k) => !!settings && Object.prototype.hasOwnProperty.call(settings, k);
    const profileState = PROFILE_KEYS.some(has) || has('profiles') || has('activeProfile');
    const device = {};
    if (has('fontSize')) device.fontSize = null;
    if (has('floatingIconSize')) device.floatingIconSize = null;
    if (has('floatingIconPos')) device.floatingIconY = null;
    return { profileState, device: Object.keys(device).length ? device : null };
  }

  // sync 讀回的設定 + 本機狀態 → 有效設定（新物件）。activeProfile 改寫成解析後
  // 的名稱（null = 自訂）。對同一份輸入重複呼叫不是冪等的（輸出的 activeProfile
  // 會被第二次當成舊欄位、草稿就掉了）——每條讀取路徑只套一次。
  // v3.13.2：deviceRaw＝本機設定（DEVICE_SETTINGS_KEY 的原始值），疊在 sync 之上、設定檔之下
  function effectiveSettings(syncValues, localRaw, deviceRaw) {
    const st = resolveProfileState(syncValues, localRaw);
    const out = overlayDeviceSettings(Object.assign({}, syncValues), deviceRaw);
    if (st.profile) Object.assign(out, st.profile.fields, st.draft);
    out.activeProfile = st.name;
    return out;
  }

  // 一份 patch 該寫去哪：套用中設定檔 → 版面欄位進 local 草稿（與快照同值的
  // 欄位從草稿移除）、其餘欄位照寫 sync；自訂 → 整份寫 sync flat。
  // v3.13.2：回傳多一個 device＝要寫進本機設定的那幾項（DEVICE_LOCAL_KEYS；null＝沒有）。
  // 自訂 → 字級等本機項目進 device、其餘進 sync；套用中 → 版面欄位（含字級）照舊進草稿，
  // 不屬設定檔的本機項目（J 大小 / 位置）進 device
  function routeLayoutPatch(patch, syncValues, localRaw) {
    const st = resolveProfileState(syncValues, localRaw);
    const pack = (syncPart, devicePart, local) => ({
      sync: Object.keys(syncPart).length ? syncPart : null,
      local,
      device: Object.keys(devicePart).length ? devicePart : null
    });
    if (!st.profile) {
      const sp = splitDevicePatch(patch);
      return pack(sp.rest, sp.device, null);
    }
    const syncPart = {};
    const devicePart = {};
    const draft = Object.assign({}, st.draft);
    for (const k of Object.keys(patch || {})) {
      if (PROFILE_KEYS.indexOf(k) === -1) {
        if (DEVICE_LOCAL_KEYS.indexOf(k) !== -1) devicePart[k] = patch[k];
        else syncPart[k] = patch[k];
        continue;
      }
      if (patch[k] === st.profile.fields[k]) delete draft[k];
      else draft[k] = patch[k];
    }
    const local = {};
    local[PROFILE_STATE_KEY] = { name: st.name, draft };
    return pack(syncPart, devicePart, local);
  }

  // ── storage I/O（content / popup / SW / reader 頁共用；永不 reject 讀取）──
  function readLocalProfileState() {
    try {
      const area = global.browser && global.browser.storage && global.browser.storage.local;
      if (!area) return Promise.resolve(undefined);
      return Promise.resolve(area.get(PROFILE_STATE_KEY))
        .then((v) => (v ? v[PROFILE_STATE_KEY] : undefined), () => undefined);
    } catch (_) {
      return Promise.resolve(undefined);
    }
  }

  // v3.13.2：本機設定放哪一區（見 DEVICE_SETTINGS_KEY 註解）。JRead 自己當 host（App / 網頁版）→ 'sync'，
  // 其餘（擴充）→ 'local'。判準＝runtimeKindOf（擴充 scheme 永遠優先，網頁版由 host 宣告）
  function deviceArea() {
    try {
      const rt = global.browser && global.browser.runtime;
      const kind = runtimeKindOf(rt && typeof rt.getURL === 'function' ? rt.getURL('') : '', global.__jreadHost);
      return kind === 'app' || kind === 'web' ? 'sync' : 'local';
    } catch (_) {
      return 'local';
    }
  }
  function deviceStorage() {
    const st = global.browser && global.browser.storage;
    return st ? st[deviceArea()] : null;
  }
  // 讀本機設定原始值（永不 reject；沒有＝undefined）
  function readDeviceSettings() {
    try {
      const area = deviceStorage();
      if (!area) return Promise.resolve(undefined);
      return Promise.resolve(area.get(DEVICE_SETTINGS_KEY))
        .then((v) => (v ? v[DEVICE_SETTINGS_KEY] : undefined), () => undefined);
    } catch (_) {
      return Promise.resolve(undefined);
    }
  }
  // 改本機設定（讀 → 合併 → 寫；值 null＝移除該項、回到共用值）
  function writeDeviceSettings(patch) {
    const area = deviceStorage();
    if (!area) return Promise.resolve();
    return readDeviceSettings().then((cur) => {
      const next = mergeDeviceSettings(cur, patch);
      return Object.keys(next).length ? area.set({ [DEVICE_SETTINGS_KEY]: next }) : area.remove(DEVICE_SETTINGS_KEY);
    });
  }
  // 清掉這台的本機設定（回復預設 / 匯入設定）
  function clearDeviceSettings() {
    try {
      const area = deviceStorage();
      return area ? Promise.resolve(area.remove(DEVICE_SETTINGS_KEY)).catch(() => {}) : Promise.resolve();
    } catch (_) {
      return Promise.resolve();
    }
  }
  // storage.onChanged 的 (changes, area) 是不是本機設定變了：是 → { value }（新原始值），否則 null
  function deviceChangeOf(changes, area) {
    if (area !== deviceArea() || !changes || !(DEVICE_SETTINGS_KEY in changes)) return null;
    return { value: changes[DEVICE_SETTINGS_KEY].newValue };
  }

  // 讀有效設定：defaults 是呼叫端要的欄位與預設值（比照 storage.sync.get(obj)）。
  function readEffectiveSettings(defaults) {
    const want = Object.assign({ profiles: [], activeProfile: null }, defaults);
    return global.browser.storage.sync.get(want)
      .then((s) => Promise.all([readLocalProfileState(), readDeviceSettings()])
        .then(([l, d]) => effectiveSettings(s, l, d)));
  }

  // 寫版面欄位（翻頁模式快速鍵 / 長按選單 / debug bridge 這類 popup 以外的寫入端）。
  function writeLayout(patch) {
    const st = global.browser.storage;
    return st.sync.get({ profiles: [], activeProfile: null })
      .then((s) => readLocalProfileState().then((l) => {
        const r = routeLayoutPatch(patch, s, l);
        const ops = [];
        if (r.sync) ops.push(st.sync.set(r.sync));
        if (r.local) ops.push(st.local.set(r.local));
        if (r.device) ops.push(writeDeviceSettings(r.device));
        return Promise.all(ops);
      }));
  }

  // ─── 平台判定（2026-11-15 review C-01 / E-08 / B-10）─────────────────────
  // 「跑在哪個 runtime」「這台是什麼裝置」的單一資料源。本檔是 SW / event page /
  // content script / popup / options / reader 兩頁唯一都有載的檔，所以住這裡
  //（namespace.js 只有 content 與 reader 頁有載）。全部是純函式：呼叫端自己把
  // browser.runtime.getURL('') / navigator.userAgent / navigator.maxTouchPoints
  // 傳進來，本檔不碰任何 API（SW 與 jsdom 都能直接用）。
  //
  // 各判定的語意刻意分開、不合一——收斂前六個檔的判準本來就不同，差異是各
  // 呼叫端要回答的問題不同，不是 drift：
  //   isIOSDeviceUA      UA 自稱 iPhone / iPad / iPod（SW badge 文字分流）。
  //                      **不認 iPadOS 桌面版 UA**（Macintosh）：SW 沒有可靠的
  //                      觸控訊號可以區分 iPad 與 Mac，見 service-worker.js 註解
  //   isIPhoneUA         UA 自稱 iPhone / iPod（styler 翻頁頁碼抬升量）
  //   isIPadOSEnv        真觸控 + iPad UA 或「Macintosh + 觸控」（懸浮按鈕角落
  //                      禁制區；iPadOS 13+ 桌面版 UA 偽裝成 Macintosh）
  //   hasTouchScreen     maxTouchPoints >= 1（options「App 圖示」區塊）
  //   supportsThreeFingerTap  maxTouchPoints >= 3（三指輕點手勢相關 UI；門檻
  //                      = touch-gestures.js 辨識器的 FINGERS）
  const RUNTIME_SCHEMES = {
    safari: 'safari-web-extension://',
    app: 'jread-app://',
    chrome: 'chrome-extension://',
    firefox: 'moz-extension://'
  };
  // 擴充自身 URL（browser.runtime.getURL('')）→ 'safari' | 'app' | 'chrome' |
  // 'firefox' | 'web' | 'other'。結構性平台訊號、非 UA 嗅探。
  // v2.6.0 'web'：一般 https 網頁當 host（JReader 網頁版，擴充 API 由 lib/web-host-shim.js
  // 替身）。https 網址本身分不出「web host」與「隨便一個網頁」，所以這一種改由 host 宣告：
  // web shim 裝好時掛 globalThis.__jreadHost = { kind: 'web' }，呼叫端把它當第二個引數
  // 傳進來（本檔仍不碰全域）。擴充 scheme 永遠優先——擴充頁不可能被宣告改判成 web
  function runtimeKindOf(extUrl, declaredHost) {
    const u = String(extUrl || '');
    for (const kind of Object.keys(RUNTIME_SCHEMES)) {
      if (u.startsWith(RUNTIME_SCHEMES[kind])) return kind;
    }
    if (declaredHost && declaredHost.kind === 'web') return 'web';
    return 'other';
  }
  const TOUCH_SCREEN_MIN_POINTS = 1;
  const THREE_FINGER_MIN_POINTS = 3;
  function isIOSDeviceUA(ua) { return /iPhone|iPad|iPod/.test(ua || ''); }
  function isIPhoneUA(ua) { return /iPhone|iPod/.test(ua || ''); }
  function hasTouchScreen(maxTouchPoints) { return (maxTouchPoints || 0) >= TOUCH_SCREEN_MIN_POINTS; }
  function supportsThreeFingerTap(maxTouchPoints) { return (maxTouchPoints || 0) >= THREE_FINGER_MIN_POINTS; }
  function isIPadOSEnv(ua, maxTouchPoints) {
    if (!hasTouchScreen(maxTouchPoints)) return false;
    ua = ua || '';
    if (isIPhoneUA(ua)) return false;
    return /iPad/.test(ua) || /Macintosh/.test(ua);
  }
  const PLATFORM = {
    RUNTIME_SCHEMES,
    TOUCH_SCREEN_MIN_POINTS,
    THREE_FINGER_MIN_POINTS,
    runtimeKindOf,
    isIOSDeviceUA,
    isIPhoneUA,
    isIPadOSEnv,
    hasTouchScreen,
    supportsThreeFingerTap
  };

  const PROFILES = {
    KEYS: PROFILE_KEYS,
    MAX: MAX_PROFILES,
    MAX_NAME_LEN: MAX_PROFILE_NAME_LEN,
    STATE_KEY: PROFILE_STATE_KEY,
    normalizeName: normalizeProfileName,
    snapshot: snapshotProfileFields,
    sanitize: sanitizeProfiles,
    find: findProfile,
    upsert: upsertProfile,
    remove: removeProfile,
    resolveState: resolveProfileState,
    effective: effectiveSettings,
    routePatch: routeLayoutPatch,
    readLocalState: readLocalProfileState,
    readEffective: readEffectiveSettings,
    writeLayout,
    // v3.13.2 本機設定
    DEVICE_KEY: DEVICE_SETTINGS_KEY,
    DEVICE_KEYS: DEVICE_LOCAL_KEYS,
    sanitizeDevice: sanitizeDeviceSettings,
    overlayDevice: overlayDeviceSettings,
    splitDevice: splitDevicePatch,
    mergeDevice: mergeDeviceSettings,
    deviceArea,
    readDevice: readDeviceSettings,
    writeDevice: writeDeviceSettings,
    importResetPlan,
    clearDevice: clearDeviceSettings,
    deviceChangeOf
  };

  // SW（globalThis）/ event page（window=globalThis）/ content script 都掛
  // globalThis；jsdom regression spec 走 module.exports。
  // v3.1.0：JRead 網頁版（JReader）沿用擴充設定時，擴充端 content/host-bridge.js 只交出這些
  // storage.sync 欄位（白名單，逐項列出）。不在這裡的一律不出擴充：憑證（各服務 token、Gemini
  // key、Instapaper 帳號）、服務選擇（storageService / jreaderUrl，網頁版由 host 釘住）、
  // 自動啟動網域清單（等於瀏覽紀錄，網頁版也用不到）、摘要開關、除錯與 App 圖示這類擴充專屬項目
  const HOST_BRIDGE_SYNC_KEYS = Object.freeze([
    'theme', 'fontSize', 'titleFontSize', 'contentWidth', 'fontFamily', 'latinSerif', 'latinSans',
    'fontWeight', 'lineHeight', 'paragraphSpacing', 'textJustify', 'pangu',
    'uiLanguage',
    'pagedMode', 'mouseRevealButtons', 'readerSummaryOpen', 'feedFontScale', 'feedTitleLines', 'feedSummaryLines', 'feedShowProgress', 'spaceScrollRatio', 'idleCursorHide', 'progressBarStyle',
    'positionMemoryDays', 'syncScrollOnExit',
    'floatingIcon', 'floatingIconOpacity', 'floatingIconSize', 'floatingIconPos',
    'blockPageShortcuts', 'customShortcuts',
    'profiles', 'activeProfile',
    // v3.13.2：本機設定（字級、J 大小 / 位置）。擴充存 storage.local、網頁版存它自己的 sync，橋負責互轉，
    // 不經擴充的 storage.sync（見 host-bridge.js DEVICE_KEY）
    'deviceSettings'
  ]);

  global.__JReadSettingsDefaults = DEFAULT_SETTINGS;
  global.__JReadHostBridgeKeys = HOST_BRIDGE_SYNC_KEYS;
  global.__JReadCredentialSettingsKeys = CREDENTIAL_SETTINGS_KEYS;
  global.__JReadStripCredentialSettings = stripCredentialSettings;
  global.__JReadResetKeepSettingsKeys = RESET_KEEP_SETTINGS_KEYS;
  global.__JReadSettingsTransfer = SETTINGS_TRANSFER;
  global.__JReadResolveLegacyStorageService = resolveLegacyStorageService;
  global.__JReadResolveFloatingIconEnabled = resolveFloatingIconEnabled;
  global.__JReadFontStacks = FONT_STACKS;
  global.__JReadProgressBarStyles = PROGRESS_BAR_STYLES;
  global.__JReadAppIcons = APP_ICONS;
  global.__JReadThemeNames = THEME_NAMES;
  global.__JReadSettingRanges = SETTING_RANGES;
  global.__JReadTextJustifyModes = TEXT_JUSTIFY_MODES;
  global.__JReadLegacyFontStacks = LEGACY_FONT_STACKS;
  global.__JReadLatinFonts = LATIN_FONTS;
  global.__JReadComposeFontStack = composeFontStack;
  global.__JReadResolveLatinFontKey = resolveLatinFontKey;
  global.__JReadProfiles = PROFILES;
  global.__JReadPlatform = PLATFORM;
  // module.exports 維持 === DEFAULT_SETTINGS（既有呼叫端契約，不可附掛其他 key
  // 否則污染 Object.keys / 被當設定欄位寫進 storage）。jsdom spec 需要 font
  // stacks 時 require 本檔後讀 globalThis.__JReadFontStacks。
  if (typeof module !== 'undefined' && module.exports) module.exports = DEFAULT_SETTINGS;
})(typeof globalThis !== 'undefined' ? globalThis : self);
