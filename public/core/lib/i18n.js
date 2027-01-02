// JRead — 介面多語系（v3.16.0，Jimmy 2026-12-02「app 和 UI 改為多語言適用，先導入繁中和英文」）
//
// 做法（gettext 式）：程式裡的繁中字串本身就是鍵，外面包 _t('…')；英文對照放本檔的 EN 字典。
// 查不到對照一律原樣回繁中——最壞情況是某個字串退回中文，不會壞掉。
//   _t('已送出')                       → 'Sent'
//   _t('已儲存 {n} 篇', { n: 3 })      → 'Saved 3 articles'
// 參數一律用 {name} 佔位，繁中與英文各自決定位置。
//
// 各檔取用方式：在檔案（或 IIFE）頂端放這一行晚綁定的 helper（名稱用 _t 不用 t——t 在程式裡
// 當區域變數用了九百多次，遮蔽就會壞；function 宣告在多支 classic script 間重複也不衝突）：
//   function _t(s, p) { var I = globalThis.__JReadI18n; return I ? I.t(s, p) : (p ? String(s).replace(/\{(\w+)\}/g, function (m, k) { return k in p ? p[k] : m; }) : s); }
// 本檔沒載入（jsdom spec 單獨 eval 某支檔案）時退回繁中＋代入參數
//
// 語言決定（Jimmy 2026-12-02 裁定）：設定 uiLanguage = 'auto' | 'zh-TW' | 'en'，預設 auto＝跟隨
// 瀏覽器 / 系統的第一個偏好語言：中文系（zh-*，含簡中、港澳）顯示繁中，其他語言一律英文。
//
// 載入的 context（每份載入清單都要列本檔，排在用 _t() 的檔案之前；不過各檔的 _t() 是晚綁定，
// 漏載也只是退回繁中）：content script、popup / 設定頁 / 閱讀器各頁、SW / event page、
// JReader 網頁版與 iOS App（web core 隨 sync-jread.sh 帶過去）。
//
// 靜態 HTML：<html data-jread-i18n> 的頁面（我們自己的擴充頁）載入時自動把文字節點與
// title / aria-label / placeholder / alt / label 屬性換成英文（整段完全相符才換）；混有行內
// 標籤、要整段一起翻的元素加 data-i18n，鍵＝收合空白後的 innerHTML。content script 跑在別人的
// 網頁上，那些頁面沒有這個屬性，本檔絕不碰它們的 DOM。
//
// 改語言：擴充頁（有 data-jread-i18n）偵測到語言變了就重新載入，content script 之後新產生的
// 字串直接用新語言（已經畫好的浮動選單等下次打開）。偏好值另外快取在該頁 origin 的 localStorage
//（只限我們自己的頁面），讓手動指定語言的人第一個畫面就是對的語言、不閃一下中文。
(function (global) {
  'use strict';

  const EN = {
    // ─── content ───
    "點擊有虛線框的雜訊段落即可移除": "Click any dashed-outline block to remove it",
    "復原": "Undo",
    "完成": "Done",
    "已移除 {n}　誤刪可按「復原」或 Cmd/Ctrl+Z": "Removed {n}. Removed by mistake? Click “Undo” or press Cmd/Ctrl+Z",
    "JRead：點一下切換閱讀模式，長按開選單": "JRead: tap to toggle reader mode, long-press for the menu",
    "選單": "Menu",
    "文章資訊": "Article info",
    "重新抓取文章": "Re-fetch article",
    "回到文章列表": "Back to article list",
    "回到文章列表（Esc）": "Back to article list (Esc)",
    "搜尋內文": "Find in article",
    "搜尋內文（F）": "Find in article (F)",
    "分頁模式：開": "Page mode: on",
    "分頁模式：關": "Page mode: off",
    "送出中…": "Sending…",
    "切換分頁模式": "Toggle page mode",
    "送到 {service}": "Send to {service}",
    "逐字稿": "Transcript",
    "進入 Reader": "Open Reader",
    "設定檔：{name}": "Profile: {name}",
    "找不到設定檔：{name}": "Profile not found: {name}",
    "設定檔套用失敗，請再試一次": "Couldn't apply the profile. Please try again",
    "關閉影院模式": "Turn off cinema mode",
    "啟動影院模式": "Turn on cinema mode",
    "關閉無邊模式": "Turn off borderless mode",
    "啟動無邊模式": "Turn on borderless mode",
    "設定": "Settings",
    "外觀設定": "Appearance",
    "JReader 總覽": "JReader dashboard",
    "圖片預覽": "Image preview",
    "此頁無法偵測主推文": "Couldn't find the main post on this page",
    "此頁無法偵測主貼文": "Couldn't find the main post on this page",
    "此頁無法偵測主文": "Couldn't find the article on this page",
    "此頁無法啟用閱讀模式": "Reader mode can't be turned on for this page",
    "影院模式不支援翻頁模式": "Page mode isn't available in cinema mode",
    "翻頁模式已開啟": "Page mode on",
    "翻頁模式已關閉": "Page mode off",
    "送出失敗：模組未載入": "Couldn't send: module not loaded",
    "無法讀取設定，請稍後再試": "Couldn't read settings, please try again later",
    "影院模式無法送出": "Can't send from cinema mode",
    "閱讀模式未啟動": "Reader mode isn't on",
    "送出失敗（{reason}）": "Couldn't send ({reason})",
    "內部錯誤": "internal error",
    "請按下含一般按鍵的組合": "Press a combination that includes a regular key",
    "ESC 保留給退出閱讀模式": "Esc is reserved for leaving reader mode",
    "Safari 需用 ⌃ Control 組合（⌘ 會被系統攔截、傳不到網頁）": "Safari needs a ⌃ Control combination (⌘ is intercepted by the system and never reaches the page)",
    "⌘ 組合會被瀏覽器或系統搶走，請改用 ⌥ 或 ⌃ 組合": "⌘ combinations are taken by the browser or system, use ⌥ or ⌃ instead",
    "Safari 需用 ⌃ Control 組合（⌥ 組合會被 Safari 攔截、傳不到網頁）": "Safari needs a ⌃ Control combination (⌥ combinations are intercepted by Safari and never reach the page)",
    "組合需包含 ⌥ 或 ⌃（避免打字時誤觸）": "Include ⌥ or ⌃ (so typing doesn't trigger it by accident)",
    "{key} 已是內建預設快速鍵": "{key} is already a built-in default shortcut",

    // ─── ios ───
    "沒有加入相簿的權限，請到「設定」允許 JRead 加入照片": "JRead doesn't have permission to add photos. Allow it in Settings",
    "圖片處理失敗": "Couldn't process the image",
    "已存到相簿": "Saved to Photos",

    // ─── options ───
    "離開閱讀模式時記住閱讀位置，再進入閱讀模式自動回到上次位置。預設記憶 <strong>3 天</strong>、最長 <strong>7 天</strong>；<strong>0 = 停用</strong>": "Remembers where you were when you leave reader mode and jumps back there next time. Kept for <strong>3 days</strong> by default, up to <strong>7 days</strong>; <strong>0 = off</strong>",
    "閱讀模式頂端那條進度指示。它疊在捲動的內容上，底下可能是任何顏色的圖片或區塊，所以純色細線在同色系背景上會看不見。<strong>漸層</strong>（預設）條子自身同時含亮青與深靛，任何底色最多吃掉一端；<strong>細線</strong>是 v1.7.52 以前的純色樣式；<strong>描邊</strong>加一圈深淺雙色輪廓，深底靠白邊、淺底靠黑邊；<strong>描邊＋軌道</strong>連未讀段也有底色；<strong>加高</strong>加厚到 5px 並加投影。翻頁模式沒有頂端進度條，看的是底部頁碼": "The progress indicator at the top of reader mode. It sits over the scrolling content, which can be an image or block of any color, so a solid thin line can vanish on a similar background. <strong>Gradient</strong> (default) contains both bright cyan and deep indigo, so any background hides at most one end; <strong>Hairline</strong> is the solid style used before v1.7.52; <strong>Outline</strong> adds a light-and-dark outline, white edge on dark backgrounds and black edge on light ones; <strong>Outline + track</strong> also shades the unread part; <strong>Thick</strong> makes it 5px tall with a shadow. Page mode has no top progress bar; it shows page numbers at the bottom",
    "工具列圖示選單顯示「移除雜訊」按鈕，手動點掉 cleaner 漏網的雜訊段落（誤刪按 <strong>Cmd/Ctrl+Z</strong>，重整即復原）。關閉則隱藏該按鈕": "Shows a “Remove clutter” button in the toolbar icon menu so you can click away clutter that the cleaner missed (press <strong>Cmd/Ctrl+Z</strong> to undo, or reload to restore). Turn off to hide the button",
    "符合以下網域時，頁面載入即自動進入閱讀模式。<strong>一行一個網域</strong>。<code>abc.com</code> 會涵蓋 <code>www.abc.com</code> 與所有子網域；<code>www.abc.com</code> 只匹配 <code>www.abc.com</code> 本身（不含 <code>123.abc.com</code>）。也可在工具列圖示選單用「此網域自動啟動」開關快速加入目前網域": "Pages on these domains open in reader mode automatically. <strong>One domain per line</strong>. <code>abc.com</code> covers <code>www.abc.com</code> and all subdomains; <code>www.abc.com</code> only matches <code>www.abc.com</code> itself (not <code>123.abc.com</code>). You can also add the current domain with the “Auto-enable on this site” switch in the toolbar icon menu",
    "捲動閱讀模式時，按 <strong>space</strong> 鍵每次前進一個段落（<strong>shift+space</strong> 回上一段），畫面中段落超過此處比例即平滑捲回螢幕頂端。預設 <strong>50%</strong>，<strong>0 = 停用</strong>（整頁捲動）": "In scrolling reader mode, each press of <strong>space</strong> moves forward one paragraph (<strong>shift+space</strong> goes back one); once a paragraph passes this point on screen it scrolls smoothly to the top. Default <strong>50%</strong>, <strong>0 = off</strong> (scroll a full page)",
    "閱讀模式下滑鼠停著不動 <strong>2 秒</strong>後隱藏游標，移動或點擊立刻回來。捲動不算移動，所以用滾輪或 space 鍵讀時游標會一直隱藏；觸控裝置沒有游標，此設定不影響": "Hides the pointer after the mouse stays still for <strong>2 seconds</strong> in reader mode; it comes back as soon as you move or click. Scrolling doesn't count as moving, so the pointer stays hidden while you read with the wheel or space key; no effect on touch devices",
    "Reader 與 JReader 網頁版讀文章時，滑鼠一動就顯示齒輪、文章資訊、回到列表這些按鈕，停 <strong>2 秒</strong>收起。關閉時點一下畫面才顯示；觸控裝置不影響": "When reading in Reader or the JReader web app, the gear, Article info and back-to-list buttons appear as soon as the mouse moves and hide after <strong>2 seconds</strong>. When off, tap the page to show them; no effect on touch devices",
    "點欄位後直接按下想要的組合鍵（需包含 <strong>⌥ Option</strong> 或 <strong>⌃ Control</strong>，按 <strong>ESC</strong> 取消錄製）。自訂鍵由 JRead 在頁面內攔截；內建預設鍵仍然有效；位址列輸入中時自訂鍵收不到按鍵（預設鍵不受此限）": "Click a field, then press the key combination you want (it must include <strong>⌥ Option</strong> or <strong>⌃ Control</strong>; press <strong>ESC</strong> to cancel). Custom shortcuts are caught by JRead inside the page; the built-in defaults still work; custom shortcuts don't fire while you're typing in the address bar (defaults do)",
    "點欄位後直接按下想要的組合鍵（Safari 需用 <strong>⌃ Control</strong> 組合，按 <strong>ESC</strong> 取消錄製）。<strong>⌥ Option／⌘ Command 組合會被 Safari 系統層攔截、傳不到網頁</strong>，自訂鍵一定要含 ⌃ Control。<strong>iOS / iPadOS 沒有瀏覽器層快速鍵設定，外接鍵盤請在這裡自訂。</strong>內建預設鍵仍然有效": "Click a field, then press the key combination you want (Safari needs a <strong>⌃ Control</strong> combination; press <strong>ESC</strong> to cancel). <strong>⌥ Option / ⌘ Command combinations are caught by Safari and never reach the page</strong>, so custom shortcuts must include ⌃ Control. <strong>iOS / iPadOS have no browser shortcut settings; set shortcuts for an external keyboard here.</strong> The built-in defaults still work",
    "內建預設 <strong>⌥R</strong>": "Built-in default <strong>⌥R</strong>",
    "送到你選的稍後閱讀服務。內建預設 <strong>⌥⇧R</strong>": "Sends to the read-later service you picked. Built-in default <strong>⌥⇧R</strong>",
    "內建預設 <strong>⌥Y</strong>": "Built-in default <strong>⌥Y</strong>",
    "閱讀模式未啟動時會直接以翻頁模式進入。內建預設 <strong>⌥P</strong>": "If reader mode is off, enters it directly in page mode. Built-in default <strong>⌥P</strong>",
    "左下角常駐的 J 按鈕：<strong>點一下</strong>切換閱讀模式、<strong>長按</strong>開選單，按住拖動可沿左緣上下移動": "The J button pinned at the bottom left: <strong>tap</strong> to toggle reader mode, <strong>press and hold</strong> to open the menu, hold and drag to move it up or down along the left edge",
    "JReader 文章列表卡片的標題、資訊列、摘要一起縮放。預設 <strong>100%</strong>，範圍 80–150%；字型跟著閱讀模式的中文字型": "Scales the title, info line and summary of JReader article list cards together. Default <strong>100%</strong>, range 80–150%; uses the reader mode font",
    "空白 = 不啟用。Token 從 <a href=\"https://readwise.io/access_token\" target=\"_blank\" rel=\"noopener\">readwise.io/access_token</a> 取得": "Leave blank to turn off. Get a token at <a href=\"https://readwise.io/access_token\" target=\"_blank\" rel=\"noopener\">readwise.io/access_token</a>",
    "送出時用下方選的 AI 先產生<strong>文章摘要</strong>一起送到你選的稍後閱讀服務。需填入該 AI 的 API key 才會生效；產生失敗時照常送出": "When sending, uses the AI picked below to write an <strong>article summary</strong> and sends it along to your read-later service. Needs that AI's API key; if the summary fails the article is still sent",
    "空白＝用預設的 <strong>gemini-flash-lite-latest</strong>；新模型推出時直接貼上模型名稱": "Leave blank to use the default <strong>gemini-flash-lite-latest</strong>; paste a new model name when one comes out",
    "空白＝用預設的 <strong>claude-haiku-5-5</strong>；新模型推出時直接貼上模型名稱": "Leave blank to use the default <strong>claude-haiku-5-5</strong>; paste a new model name when one comes out",
    "空白＝用預設的 <strong>gpt-6-luna</strong>；新模型推出時直接貼上模型名稱": "Leave blank to use the default <strong>gpt-6-luna</strong>; paste a new model name when one comes out",
    "<strong>必填</strong>，填服務商提供的模型名稱，例如 deepseek-chat": "<strong>Required</strong>. Enter the model name from your provider, e.g. deepseek-chat",
    "在 YouTube 影片頁開啟 JRead 視窗時，除了一般的「切換閱讀模式」按鈕之外，還會多出兩種觀影專用模式。請依場景擇一使用，<strong>啟動後按 <code>ESC</code> 即可退出</strong>。影院模式跟一般閱讀模式共用 <code>Alt+R</code> 快速鍵——在 YouTube 影片頁按下會自動切到影院模式；無邊模式內建預設鍵 <code>Alt+Y</code>，也可在「操作」分頁的「快速鍵」區自訂（Chrome 亦可到 <code>chrome://extensions/shortcuts</code> 設瀏覽器層快速鍵）": "When you open the JRead window on a YouTube video page, you get two viewing modes in addition to the usual “Toggle reader mode” button. Pick one to suit the moment; <strong>press <code>ESC</code> to exit</strong>. Cinema mode shares the <code>Alt+R</code> shortcut with reader mode — pressing it on a YouTube video page switches to cinema mode automatically; borderless mode's default is <code>Alt+Y</code>, and you can customize it under Shortcuts on the Controls tab (in Chrome you can also set browser shortcuts at <code>chrome://extensions/shortcuts</code>)",
    "JRead 採用 <strong>Elastic License 2.0 (ELv2)</strong> 授權": "JRead is licensed under the <strong>Elastic License 2.0 (ELv2)</strong>",
    "你可以自由查看原始碼、學習、修改、自己使用，但<strong>不能把 JRead（或改寫版本）包成服務拿去賣</strong>": "You're free to read, learn from, modify and use the source code yourself, but <strong>you may not sell JRead (or a modified version) as a service</strong>",
    "完整條款請見擴充功能目錄內的 LICENSE 檔案，或參閱 <a href=\"https://www.elastic.co/licensing/elastic-license\" target=\"_blank\" rel=\"noopener\">Elastic License 2.0 官方全文</a>": "For the full terms, see the LICENSE file in the extension folder or the <a href=\"https://www.elastic.co/licensing/elastic-license\" target=\"_blank\" rel=\"noopener\">official Elastic License 2.0 text</a>",
    "作者：Jimmy Su ・ Twitter (X)：<a href=\"https://x.com/jimmy_su\" target=\"_blank\" rel=\"noopener\">@jimmy_su</a>": "Author: Jimmy Su ・ Twitter (X): <a href=\"https://x.com/jimmy_su\" target=\"_blank\" rel=\"noopener\">@jimmy_su</a>",
    "JRead 偏好設定": "JRead Settings",
    "設定分類": "Settings categories",
    "閱讀": "Reading",
    "操作": "Controls",
    "稍後閱讀": "Read later",
    "進階": "Advanced",
    "關於": "About",
    "介面語言": "Interface language",
    "預設跟隨瀏覽器或系統語言：中文顯示繁體中文，其他語言顯示英文": "Follows your browser or system language by default: Chinese shows Traditional Chinese, other languages show English",
    "自動（跟隨系統）": "Auto (follow system)",
    "閱讀位置記憶": "Reading position memory",
    "閱讀進度條樣式": "Progress bar style",
    "漸層": "Gradient",
    "細線": "Hairline",
    "描邊": "Outline",
    "描邊＋軌道": "Outline + track",
    "加高": "Thick",
    "中英文間自動補空白 + 中文標點全形化": "Add spaces between CJK and Latin text + full-width CJK punctuation",
    "中英文 / 數字相鄰處自動補空白，中文邊界半形標點轉全形；程式碼與連結不受影響": "Adds a space where Chinese meets English or numbers, and converts half-width punctuation at Chinese boundaries to full-width; code and links are left alone",
    "點連結時自動延續閱讀模式": "Keep reader mode when following links",
    "閱讀模式下點文內連結，目標頁（原分頁或新分頁）自動進入閱讀模式；在網址列自己輸入網址不受影響": "In reader mode, links you click in the article open in reader mode (same tab or new tab); URLs you type in the address bar aren't affected",
    "編輯模式": "Edit mode",
    "自動啟動網域": "Auto-enable domains",
    "鍵盤與滑鼠": "Keyboard and mouse",
    "進入閱讀模式時攔截原站快速鍵": "Block site shortcuts in reader mode",
    "閱讀模式下擋掉網站的鍵盤快速鍵，避免誤按觸發背景的原頁面操作": "Blocks the site's keyboard shortcuts in reader mode so a stray key doesn't trigger actions on the page behind",
    "按 space 鍵行為設定": "Space key behavior",
    "滑鼠閒置時隱藏游標": "Hide pointer when idle",
    "滑鼠移動浮現按鈕": "Show buttons on mouse move",
    "快速鍵": "Shortcuts",
    "切換純閱讀模式": "Toggle reader mode",
    "還原預設": "Reset to default",
    "送到稍後閱讀服務": "Send to read-later service",
    "切換 YouTube 無邊模式": "Toggle YouTube borderless mode",
    "切換翻頁模式": "Toggle page mode",
    "觸控與懸浮控制": "Touch and floating controls",
    "觸控裝置（iPhone / iPad）與懸浮按鈕的入口設定": "Entry points for touch devices (iPhone / iPad) and the J button",
    "懸浮按鈕": "J button",
    "懸浮按鈕大小": "J button size",
    "小": "Small",
    "中（預設）": "Medium (default)",
    "大": "Large",
    "三指輕點切換閱讀模式": "Three-finger tap toggles reader mode",
    "觸控裝置三指輕點頁面即切換閱讀模式": "On touch devices, tap the page with three fingers to toggle reader mode",
    "App 圖示": "App icon",
    "JRead App 在主畫面上的圖示。下次開啟 JRead App 時套用，iOS 會跳出「已更改圖示」提示": "The JRead App's Home Screen icon. Applied the next time you open the JRead App; iOS will show an “icon changed” notice",
    "灰底黑字（預設）": "Black on gray (default)",
    "白底黑字": "Black on white",
    "選一個稍後閱讀服務並連結。啟用後在工具列圖示選單點「送到<服務>」會把 JRead 處理過的乾淨內容存進去，也能在 JReader 內直接讀取該服務的文章。憑證儲存在瀏覽器的同步空間，只會送到你連結的服務": "Pick a read-later service and link it. Once set up, “Send to <service>” in the toolbar icon menu saves JRead's cleaned-up content there, and JReader can read that service's articles directly. Credentials are stored in your browser's sync storage and are only sent to the service you linked",
    "稍後閱讀服務": "Read-later service",
    "JReader 網址": "JReader URL",
    "你自架的 JReader 網址，例如 jreader.example.com（沒寫 https:// 會自動補上）": "Your self-hosted JReader URL, e.g. jreader.example.com (https:// is added if missing)",
    "貼上 token": "Paste token",
    "測試": "Test",
    "文章列表字級": "Article list font size",
    "文章列表標題行數": "Article list title lines",
    "1 行": "1 line",
    "2 行": "2 lines",
    "3 行": "3 lines",
    "文章列表摘要行數": "Article list summary lines",
    "文章列表顯示閱讀進度": "Show reading progress in the article list",
    "讀到一半的文章在卡片底緣畫一條細線，長度就是進度；讀完的在資訊列最後面標 <strong>✓</strong>": "Articles you are partway through get a thin line along the bottom of the card, as long as your progress; finished ones get a <strong>✓</strong> at the end of the info line",
    "讀到一半的文章在卡片底緣畫一條細線，讀完的在資訊列標 ✓": "Articles you are partway through get a thin line along the bottom of the card; finished ones get a ✓ in the info line",
    "顯示閱讀進度": "Show reading progress",
    "已讀 {n}%": "{n}% read",
    "不顯示": "None",
    "全部": "All",
    "此版本未內建 Instapaper 金鑰，無法連結": "This build has no built-in Instapaper key, so it can't link",
    "Firefox 需要你先同意，JRead 才能把資料送到你連結的服務。同意後，文章內容、文章網址與你填的服務憑證只會送到你自己設定的稍後閱讀與 AI 服務": "Firefox needs your consent before JRead can send data to the services you connect. After you agree, article content, article URLs and the credentials you enter go only to the read-later and AI services you set up",
    "同意並繼續": "Agree and continue",
    "✗ 尚未同意，無法連結服務": "✗ Not agreed yet, so services can't be connected",
    "Instapaper 帳號 Email": "Instapaper email",
    "Instapaper 密碼": "Instapaper password",
    "輸入密碼以連結": "Enter password to link",
    "連結": "Link",
    "密碼只用於換取一組存取權杖，用完即丟不會儲存": "Your password is only used to get an access token and is never stored",
    "Instapaper 帳號": "Instapaper account",
    "解除連結": "Unlink",
    "已連結。解除連結會清掉本機存取權杖": "Linked. Unlinking removes the access token from this device",
    "送出時自動產生摘要": "Generate a summary when sending",
    "AI 供應商": "AI provider",
    "摘要與 JReader 的 AI 搜尋都用這裡的設定。API key 存在你的瀏覽器同步空間，只會送到你選的 AI 供應商；稍後閱讀服務選 JReader 時，這裡的 AI 設定與 key 會同步到你的 JReader（加密儲存），網頁版與 JReader 總覽頁也用同一份。這裡留空的 key 不會清掉 JReader 上的": "Used for summaries and JReader's AI search. API keys are stored in your browser's sync storage and only sent to the AI provider you pick; when JReader is your read-later service, these AI settings and keys are synced to your JReader (stored encrypted) and shared with the web app and the JReader dashboard. Keys left blank here won't clear the ones on JReader",
    "OpenAI 相容": "OpenAI-compatible",
    "從 Google AI Studio 取得": "Get one from Google AI Studio",
    "貼上 API key": "Paste API key",
    "模型": "Model",
    "從 Claude Console 取得": "Get one from the Claude Console",
    "從 OpenAI Platform 取得": "Get one from the OpenAI Platform",
    "OpenRouter、DeepSeek、Groq 這類支援 OpenAI 格式的服務，填服務商提供的網址，例如 https://openrouter.ai/api/v1": "For services that support the OpenAI format, like OpenRouter, DeepSeek or Groq. Enter the URL from your provider, e.g. https://openrouter.ai/api/v1",
    "OpenAI 相容 API Key": "OpenAI-compatible API key",
    "服務商給的 API key": "The API key from your provider",
    "模型名稱": "Model name",
    "本機快取（除錯）": "Local cache (debugging)",
    "閱讀位置記憶與 JReader 讀過的文章存在瀏覽器本機快取（不佔偏好設定空間）。若閱讀位置忽然記不住或文章內容不對，可在這裡看用量與筆數，再一鍵清除重置": "Reading positions and articles read in JReader are kept in the browser's local cache (separate from settings). If reading positions stop being remembered or articles look wrong, check usage and counts here, then clear to reset",
    "計算中…": "Calculating…",
    "清除本機快取": "Clear local cache",
    "清掉所有已記住的閱讀位置，以及 JReader 存在本機的文章清單與文章（不影響字體、主題等任何偏好設定）": "Removes all saved reading positions plus JReader's local article list and articles (fonts, themes and other settings are untouched)",
    "清除快取": "Clear cache",
    "匯出設定": "Export settings",
    "把目前的偏好設定、設定檔、自動啟動網域與自訂快速鍵存成 JSON 檔，可在別台裝置匯入（iPhone / iPad 會開分享面板，可選「儲存到檔案」）。檔案不含任何 API key、token、JReader 網址與 Instapaper 帳號": "Saves your current settings, profiles, auto-enable domains and custom shortcuts as a JSON file you can import on another device (on iPhone / iPad this opens the share sheet; choose “Save to Files”). The file contains no API keys, tokens, JReader URL or Instapaper account",
    "匯出": "Export",
    "匯入設定": "Import settings",
    "讀入先前匯出的 JSON 檔，檔案裡有的設定會覆蓋目前的值，憑證維持不動": "Loads a previously exported JSON file. Settings in the file replace the current values; credentials are left as they are",
    "匯入": "Import",
    "回復預設設定": "Reset to defaults",
    "把所有設定複寫回預設值，並清掉已儲存的設定檔、自動啟動網域清單與自訂快速鍵，清掉後無法復原（稍後閱讀服務與 AI 的選擇、連結與 API key 會保留）": "Resets all settings to their defaults and removes saved profiles, the auto-enable domain list and custom shortcuts. This can't be undone (your read-later service and AI provider choices, links and API keys are kept)",
    "回復預設": "Reset",
    "除錯記錄": "Debug log",
    "送出到儲存服務等流程會留下逐步記錄，遇到「按了沒反應」時可在這裡回查卡在哪一步。記錄只存在本機瀏覽器，不會上傳": "Sending to your read-later service and other flows leave a step-by-step log, so when “nothing happened” you can check here where it stopped. The log stays in this browser and is never uploaded",
    "詳細記錄": "Detailed log",
    "關閉時仍記錄送出流程與所有錯誤；開啟後連主文偵測、雜訊清除、排版這類高頻流程都記，並同步印到瀏覽器主控台": "When off, still logs the send flow and all errors; when on, also logs frequent steps like article detection, clutter removal and layout, and prints them to the browser console",
    "分類篩選": "Filter by category",
    "全部分類": "All categories",
    "送出": "Send",
    "主文偵測": "Article detection",
    "雜訊清除": "Clutter removal",
    "排版": "Layout",
    "翻頁": "Page mode",
    "系統": "System",
    "等級篩選": "Filter by level",
    "全部等級": "All levels",
    "重新整理": "Refresh",
    "複製 JSON": "Copy JSON",
    "清除": "Clear",
    "YouTube 模式": "YouTube modes",
    "影院模式": "Cinema mode",
    "把影片放大置中、四周變黑底，並把上方搜尋列、留言、影片描述、推薦清單、片尾彈出卡片等干擾元素全部隱藏。瀏覽器視窗大小不變": "Enlarges and centers the video on a black background, and hides the search bar, comments, description, recommendations, end-screen cards and other distractions. The browser window size stays the same",
    "無邊模式": "Borderless mode",
    "影片直接撐滿整個瀏覽器視窗、所有 YouTube 介面隱藏，視窗高度也會自動調整成符合影片比例——最沉浸的觀影體驗": "The video fills the whole browser window with all YouTube UI hidden, and the window height adjusts to the video's aspect ratio — the most immersive way to watch",
    "授權資訊": "License",
    "按下組合鍵…": "Press keys…",
    "{key}（預設）": "{key} (default)",
    "未設定": "Not set",
    "{key} 已指派給其他指令": "{key} is already assigned to another command",
    "存檔中…": "Saving…",
    "已存檔": "Saved",
    "儲存失敗，請稍後再試": "Couldn't save, try again later",
    "✗ 請先貼上 token": "✗ Paste a token first",
    "✗ 無法載入驗證模組": "✗ Couldn't load the validation module",
    "測試中…": "Testing…",
    "✓ Token 有效": "✓ Token is valid",
    "✗ Token 無效或已過期": "✗ Token is invalid or expired",
    "✗ Readwise 沒有回應，請再試一次": "✗ Readwise didn't respond, try again",
    "✗ 無法連線，請檢查網路": "✗ Can't connect, check your network",
    "✗ 測試失敗（{reason}）": "✗ Test failed ({reason})",
    "未知": "unknown",
    "✗ 請先填入 JReader 網址": "✗ Enter your JReader URL first",
    "✗ JReader 沒有回應，請再試一次": "✗ JReader didn't respond, try again",
    "✗ 無法連線，請檢查網址與網路": "✗ Can't connect, check the URL and your network",
    "同步到 JReader 中…": "Syncing to JReader…",
    "✓ 已同步到 JReader": "✓ Synced to JReader",
    "同步失敗": "Sync failed",
    "{who} API key 無效，JReader 沒有更新": "{who} API key is invalid; JReader wasn't updated",
    "JReader 伺服器還沒設定加密金鑰，不能存 key": "The JReader server has no encryption key set up yet, so it can't store keys",
    "JReader 伺服器版本太舊，請先更新伺服器": "The JReader server is out of date; update the server first",
    "JReader token 無效": "JReader token is invalid",
    "JReader 沒有回應，請再試一次": "JReader didn't respond, try again",
    "連不上 JReader": "Can't reach JReader",
    "同步失敗（HTTP {status}）": "Sync failed (HTTP {status})",
    "服務商": "The provider",
    "✗ 請先貼上 API key": "✗ Paste an API key first",
    "✓ 連得上，但這個服務不提供驗證，實際使用時才知道 key 是否有效": "✓ Connected, but this service doesn't offer key validation; you'll only know if the key works when you use it",
    "✓ API key 有效": "✓ API key is valid",
    "✗ API key 無效": "✗ API key is invalid",
    "✗ 請先填 https 開頭的 Base URL": "✗ Enter a Base URL starting with https first",
    "✗ {vendor} 沒有回應，請再試一次": "✗ {vendor} didn't respond, try again",
    "✗ 請輸入帳號與密碼": "✗ Enter your email and password",
    "✗ 無法載入 Instapaper 模組": "✗ Couldn't load the Instapaper module",
    "連結中…": "Linking…",
    "✗ 帳號或密碼錯誤": "✗ Wrong email or password",
    "✗ 此版本未內建 Instapaper 金鑰": "✗ This build has no built-in Instapaper key",
    "✗ Instapaper 沒有回應，請再試一次": "✗ Instapaper didn't respond, try again",
    "✗ 連結失敗（{reason}）": "✗ Couldn't link ({reason})",
    "再按一次確認": "Click again to confirm",
    "已回復預設設定": "Settings reset to defaults",
    "回復失敗，請稍後再試": "Couldn't reset, try again later",
    "已匯出 {n} 項設定": "Exported {n} {n|setting|settings}",
    "匯出失敗，請稍後再試": "Couldn't export, try again later",
    "匯入失敗：檔案不是 JSON 格式": "Import failed: the file isn't JSON",
    "匯入失敗：這不是 JRead 匯出的設定檔": "Import failed: this isn't a JRead settings file",
    "匯入失敗：檔案裡沒有可用的設定": "Import failed: the file has no usable settings",
    "已匯入 {n} 項設定（略過 {skipped} 項無法套用的欄位）": "Imported {n} {n|setting|settings} (skipped {skipped} that couldn't be applied)",
    "已匯入 {n} 項設定": "Imported {n} {n|setting|settings}",
    "匯入失敗，請稍後再試": "Couldn't import, try again later",
    "閱讀位置記憶：{n} 筆，約 {size}": "Reading positions: {n} {n|entry|entries}, about {size}",
    "　⚠ 上次寫入失敗：{error}": "  ⚠ Last write failed: {error}",
    "　|　本機快取總用量 {size}": "  |  Local cache total {size}",
    "無法讀取本機快取": "Couldn't read the local cache",
    "JReader 文章：{n} 篇，約 {size}": "JReader articles: {n} {n|article|articles}, about {size}",
    "已清除本機快取": "Local cache cleared",
    "清除失敗，請稍後再試": "Couldn't clear, try again later",
    "偵測": "Detection",
    "目前篩選條件沒有記錄": "No entries match the current filters",
    "尚無記錄。送出一篇文章後，流程記錄會出現在這裡": "No entries yet. Send an article and the log will show up here",
    "{total} 筆": "{total} {total|entry|entries}",
    "{n} / {total} 筆": "{n} / {total} entries",
    "無法讀取除錯記錄": "Couldn't read the debug log",
    "已複製到剪貼簿": "Copied to clipboard",
    "{action}失敗，稍後再試": "{action} failed, try again later",
    "最多存 {n} 張圖卡，請先刪掉幾張": "You can keep up to {n} cards. Delete some first",
    "已複製標題": "Title copied",
    "再點一下標題就會複製": "Tap the title once more to copy",
    "打開這張圖卡": "Open this card",
    "圖卡（{n}）": "Cards ({n})",
    "失敗，稍後再試": "Failed, try again later",
    "圖卡沒有文字": "The card has no text",
    "已儲存圖卡，可從文章資訊查看": "Card saved. Find it in Article info",
    "刪除失敗，稍後再試": "Delete failed, try again later",
    "已刪除圖卡": "Card deleted",
    "這張圖卡已經存過了": "This card is already saved",
    "儲存圖卡": "Save card",
    "刪除圖卡": "Delete card",
    "複製失敗": "Couldn't copy",
    "此瀏覽器不支援複製": "This browser doesn't support copying",
    "沒有可匯出的記錄": "No entries to export",
    "已匯出 {n} 筆記錄": "Exported {n} {n|entry|entries}",
    "已清除除錯記錄": "Debug log cleared",

    // ─── popup ───
    "此頁面無法啟動閱讀模式": "Reader mode can't run on this page",
    "無法連線到此頁面，請改用三指手勢切換或重新整理頁面": "Can't reach this page. Use a three-finger tap to toggle, or reload the page",
    "無法連線到此頁面，請重新整理頁面後再試": "Can't reach this page. Reload it and try again",
    "送出中…（內容較大，需要久一點）": "Sending… (large article, this takes a bit longer)",
    "產生摘要中…": "Generating summary…",
    "送出沒回音，改送精簡版…": "No response, sending a lighter version…",
    "內容過大，改送精簡版…": "Article too large, sending a lighter version…",
    "已存在於 {label}": "Already in {label}",
    "已送到 {label}": "Sent to {label}",
    "已更新 {label} 裡的這篇": "Updated in {label}",
    "尚未設定 {label} 憑證，請到{place}填入": "No {label} credentials yet. Add them in {place}",
    "設定頁": "Settings",
    "「進階設定」": "“Settings”",
    " Safari 的 JRead 設定頁": "JRead settings in Safari",
    "此版本未內建 {label} 金鑰": "This version doesn't include a {label} key",
    "{label} 憑證無效或已過期": "{label} credentials are invalid or expired",
    "{label} 沒有回應，請再試一次": "{label} didn't respond, please try again",
    "網路錯誤，請稍後再試": "Network error, please try again later",
    "（HTTP {status}）": " (HTTP {status})",
    "（{error}）": " ({error})",
    "：{detail}": ": {detail}",
    "送出失敗{detail}{reason}": "Couldn't send{detail}{reason}",
    "登入憑證無效或已過期": "Sign-in credentials are invalid or expired",
    "此版本未內建 Instapaper 金鑰，無法{action}": "This version doesn't include an Instapaper key, couldn't {action}",
    "伺服器沒有回應，{action}失敗，請再試一次": "The server didn't respond, couldn't {action}. Please try again",
    "沒有網路連線，{action}失敗": "No internet connection, couldn't {action}",
    "連不上伺服器，{action}失敗，請稍後再試": "Can't reach the server, couldn't {action}. Please try again later",
    "{service} 請求太頻繁，{action}失敗，請稍候一分鐘再試": "Too many requests to {service}, couldn't {action}. Please wait a minute and try again",
    "{action}失敗{detail}": "Couldn't {action}{detail}",
    "載入": "Load",
    "封存": "Archive",
    "批次處理": "Process selection",
    "載入重點": "Load highlights",
    "更新重點": "Update highlights",
    "產生摘要": "Generate summary",
    "儲存文章資訊": "Save article info",
    "移動": "Move",
    "設為已閱讀": "Mark as read",
    "設為未讀": "Mark as unread",
    "已讀完": "Finished",
    "更新標籤": "Update tags",
    "分享": "Share",
    "停止分享": "Stop sharing",
    "還原": "Restore",
    "刪除": "Delete",
    "搜尋": "Search",
    "儲存": "Save",
    "儲存修改": "Save changes",
    "更新清單": "Refresh list",
    "（摘要沒產生：{reason}）": " (no summary: {reason})",
    "{who} API key 無效": "{who} API key is invalid",
    "{who} 額度不足，請到 {who} 後台儲值": "{who} is out of credit, top up in the {who} dashboard",
    "{who} 使用量暫時到上限": "{who} usage limit reached for now",
    "{who} 找不到這個模型，請檢查模型名稱": "{who} can't find this model, check the model name",
    "{who} 太久沒回應": "{who} took too long to respond",
    "連不上 {who}": "Can't reach {who}",
    "{who} 沒有回傳內容": "{who} returned nothing",
    "{who} 拒絕回答": "{who} declined to answer",
    "還沒有 AI API key": "No AI API key yet",
    "OpenAI 相容服務要填 https 開頭的 Base URL 與模型名稱": "OpenAI-compatible services need an https Base URL and a model name",
    "{who} 回應錯誤": "{who} returned an error",
    "啟動閱讀模式": "Turn on reader mode",
    "退出閱讀模式": "Exit reader mode",
    "退出影院模式": "Exit cinema mode",
    "退出無邊模式": "Exit borderless mode",
    "開啟 Readwise Reader 收件匣最新文章，用 JRead 版型閱讀": "Open the latest articles in your Readwise Reader inbox in the JRead layout",
    "影片填滿視窗 + 自動 resize 視窗高度匹配影片比例（YouTube watch 頁專用）": "Video fills the window, and the window height resizes to match the video (YouTube watch pages only)",
    "把當前 reader card 內容送到 Readwise Reader": "Send this reader-mode article to Readwise Reader",
    "送到 Readwise Reader": "Send to Readwise Reader",
    "送到 {label}": "Send to {label}",
    "把當前 reader card 內容送到 {label}": "Send this reader-mode article to {label}",
    "進入編輯模式，點擊頁面上的雜訊段落即可移除（重新整理頁面後復原）": "Turn on edit mode and click clutter on the page to remove it (reloading the page restores it)",
    "編輯模式：移除雜訊": "Edit mode: remove clutter",
    "完成編輯": "Done editing",
    "設定檔": "Profile",
    "把目前這組版面設定存成新的設定檔": "Save the current layout settings as a new profile",
    "刪除目前選取的設定檔": "Delete the selected profile",
    "— 自訂 —": "— Custom —",
    "設定檔名稱": "Profile name",
    "{name}（已修改）": "{name} (modified)",
    "更新": "Update",
    "最多 {max} 組，請先刪除一組": "Up to {max} profiles. Delete one first",
    "用目前的調整更新「{name}」": "Update “{name}” with the current adjustments",
    "確定": "OK",
    "以這個名稱儲存": "Save with this name",
    "取消": "Cancel",
    "確定？": "Sure?",
    "列表字級": "List text",
    "列表字級縮小": "Smaller list text",
    "列表字級放大": "Larger list text",
    "標題行數": "Title lines",
    "標題最多 1 行": "Titles up to 1 line",
    "標題最多 2 行（預設）": "Titles up to 2 lines (default)",
    "標題最多 3 行": "Titles up to 3 lines",
    "摘要行數": "Summary lines",
    "不顯示摘要": "Don't show summaries",
    "無": "0",
    "摘要最多 1 行": "Summaries up to 1 line",
    "摘要最多 2 行（預設）": "Summaries up to 2 lines (default)",
    "摘要最多 3 行": "Summaries up to 3 lines",
    "摘要全部顯示": "Show full summaries",
    "全": "All",
    "主題": "Theme",
    "亮色": "Light",
    "亮": "Aa",
    "暗色": "Dark",
    "暗": "Aa",
    "米色": "Sepia",
    "米": "Aa",
    "灰色": "Gray",
    "灰": "Aa",
    "夜藍": "Night",
    "夜": "Aa",
    "字級": "Font size",
    "保留各站點原本的字級（不覆寫）": "Keep each site's own font size (don't override)",
    "自動": "Auto",
    "字級減小": "Smaller font",
    "字級放大": "Larger font",
    "標題字級": "Title size",
    "保留各站點原本的標題大小（不覆寫）": "Keep each site's own title size (don't override)",
    "標題字級減小": "Smaller title",
    "標題字級放大": "Larger title",
    "行距": "Line height",
    "保留各站點原本的行距（不覆寫）": "Keep each site's own line height (don't override)",
    "行距減小": "Decrease line height",
    "行距放大": "Increase line height",
    "段落間距": "Paragraphs",
    "保留各站點原本的段落間距（不覆寫）": "Keep each site's own paragraph spacing (don't override)",
    "段落間距縮小": "Decrease paragraph spacing",
    "段落間距放大": "Increase paragraph spacing",
    "版心寬度": "Width",
    "版心變窄": "Narrower",
    "版心變寬": "Wider",
    "字重": "Font weight",
    "細（font-weight 300）": "Thin (font-weight 300)",
    "細": "Thin",
    "中（font-weight 400，預設）": "Regular (font-weight 400, default)",
    "中": "Reg",
    "粗（font-weight 500 Medium）": "Bold (font-weight 500 Medium)",
    "粗": "Bold",
    "左右對齊": "Justify",
    "全部靠左": "Align everything left",
    "關": "Off",
    "只對中文段落左右對齊（預設）": "Justify CJK paragraphs only (default)",
    "中文": "CJK",
    "英文段落也左右對齊，並自動斷字": "Also justify English paragraphs, with hyphenation",
    "中文字型": "Font",
    "系統預設": "System default",
    "襯線": "Serif",
    "無襯線": "Sans-serif",
    "等寬": "Monospace",
    "英文字型": "Latin font",
    "像電子書一樣左右翻頁：左右滑動、← → 鍵或滾輪翻頁，圖片自動縮放至單頁內": "Turn pages like an e-book: swipe, use ← → or scroll; images shrink to fit a page",
    "翻頁模式": "Page mode",
    "閱讀文章時滑鼠一動就顯示齒輪等按鈕，停 2 秒收起；關閉時點一下畫面才顯示": "While reading, moving the mouse shows the gear and other buttons; they hide after 2 seconds. When off, click the page to show them",
    "頁面載入時自動進入閱讀模式；關閉會移除清單中所有符合此網域的條目": "Turn on reader mode automatically when pages load. Turning it off removes every matching entry for this site",
    "此網域自動啟動": "Auto-enable on this site",
    "進階設定 →": "Settings →",
    "今天": "Today",
    "昨天": "Yesterday",
    "{n} 天前": "{n} days ago",
    "{mon}{d}日": "{mon} {d}",
    "{y}年{mon}{d}日": "{mon} {d}, {y}",
    "1月": "Jan",
    "2月": "Feb",
    "3月": "Mar",
    "4月": "Apr",
    "5月": "May",
    "6月": "Jun",
    "7月": "Jul",
    "8月": "Aug",
    "9月": "Sep",
    "10月": "Oct",
    "11月": "Nov",
    "12月": "Dec",
    "更多": "More",
    "切換純閱讀": "Toggle reader mode",
    "三指輕點：切換純閱讀": "Three-finger tap: toggle reader mode",
    "快速鍵：{key}": "Shortcut: {key}",
    "快速鍵未設定——可在進階設定錄製": "No shortcut set — record one in Settings",
    "無法取得當前分頁": "Couldn't get the current tab",
    "無法取得頁面內容（請重新整理頁面）": "Couldn't get the page content (reload the page)",
    "無法取得頁面內容（請重新啟動閱讀模式）": "Couldn't get the page content (turn reader mode on again)",
    "自動啟動設定儲存失敗，請稍後再試": "Couldn't save the auto-enable setting, please try again later",
    "送出失敗（{stage}逾時）": "Couldn't send ({stage} timed out)",
    "狀態查詢": "status check",
    "內容抽取": "content extraction",
    "無法取得頁面內容（逾時）": "Couldn't get the page content (timed out)",
    "無法取得頁面內容": "Couldn't get the page content",
    "JRead 分享": "JRead Share",

    // ─── reader-article ───
    "儲存中…": "Saving…",
    "儲存失敗，稍後再試": "Couldn't save, try again later",
    "已儲存": "Saved",
    "產生摘要失敗：這篇沒有內文": "Couldn't generate summary: this article has no text",
    "產生摘要失敗：還沒有 AI API key，到 JReader 總覽頁或 JRead 設定頁設定": "Couldn't generate summary: no AI API key yet. Set one on the JReader overview page or in JRead Settings",
    "產生摘要失敗：{reason}": "Couldn't generate summary: {reason}",
    "產生摘要失敗": "Couldn't generate summary",
    "已產生摘要": "Summary generated",
    "標題不能空白，最多 1000 字": "Title can't be empty; up to 1,000 characters",
    "最多 500 字": "Up to 500 characters",
    "日期格式是 YYYY-MM-DD": "Use the date format YYYY-MM-DD",
    "要是 http:// 或 https:// 開頭的網址": "Must be a URL starting with http:// or https://",
    "最多 20000 字": "Up to 20,000 characters",
    "儲存失敗：找不到這篇，或 JReader 伺服器還沒更新": "Couldn't save: article not found, or the JReader server hasn't been updated yet",
    "儲存文章資訊失敗": "Couldn't save article info",
    "已更新文章資訊": "Article info updated",
    "標題": "Title",
    "作者": "Author",
    "沒有作者就留空": "Leave blank if there's no author",
    "發布日期": "Published date",
    "網站名稱": "Site name",
    "沒有就顯示網域": "Leave blank to show the domain",
    "封面圖網址": "Cover image URL",
    "摘要": "Summary",
    "沒有摘要就留空": "Leave blank if there's no summary",
    "移動失敗": "Couldn't move",
    "已移動": "Moved",
    "設為已閱讀失敗": "Couldn't mark as read",
    "設為未讀失敗": "Couldn't mark as unread",
    "更新標籤失敗": "Couldn't update tags",
    "已複製分享連結": "Share link copied",
    "複製失敗，請直接選取網址": "Couldn't copy; select the URL instead",
    "停止分享？": "Stop sharing?",
    "已經傳出去的連結會失效。之後再分享會是新的網址": "Links you've already sent will stop working. Sharing again later creates a new URL",
    "失敗": "Failed",
    "已產生並複製分享連結": "Share link created and copied",
    "已產生分享連結": "Share link created",
    "{name} 分享": "From {name}",
    "分享自": "Shared by",
    "分享給帳號": "Share with account",
    "附一句話（可不填）": "Add a note (optional)",
    "附言": "Note",
    "連同我的重點": "Include my highlights",
    "分享中…": "Sharing…",
    "已分享給 {name}": "Shared with {name}",
    "{name} 已經有這篇，已標上是你分享的": "{name} already has this article. It’s now marked as shared by you",
    "已停止分享": "Stopped sharing",
    "{done}：{title}": "{done}: {title}",
    "標籤": "Tags",
    "筆記": "Note",
    "編輯文章資訊": "Edit article info",
    "（無標題）": "(Untitled)",
    "編輯": "Edit",
    "關閉文章資訊": "Close article info",
    "看這個網站的其他文章": "More articles from this site",
    "開啟原文 ↗": "Open original ↗",
    "來源": "Source",
    "看這位作者的其他文章": "More articles by this author",
    "作者與發布日期": "Author and date",
    "存入 {date}": "Saved {date}",
    "{n} 字": "{n} {count|word|words}",
    "約 {n} 分鐘": "About {n} min",
    "閱讀進度": "Reading progress",
    "資料夾": "Folder",
    "分享中的文章由系統自動加上；停止分享後會拿掉": "Added automatically to shared articles; removed when you stop sharing",
    "移除標籤 {tag}": "Remove tag {tag}",
    "Raindrop 同步失敗：這篇或它的標籤沒有送到 Raindrop，再改一次標籤會重試": "Raindrop sync failed: this article or its tags didn't reach Raindrop. Changing the tags again will retry",
    "跳到這個重點": "Jump to this highlight",
    "重點（{n}）": "Highlights ({n})",
    "產生中…": "Generating…",
    "重新產生摘要": "Regenerate summary",
    "複製連結": "Copy link",
    "產生分享連結": "Create share link",
    "公開分享": "Public sharing",
    "編輯文章": "Edit article",
    "復原上一版": "Revert to previous version",
    "回到原文": "Revert to original",
    "文章內容": "Article content",
    "永久刪除": "Delete permanently",
    "刪除這篇": "Delete article",
    "寫點筆記": "Write a note",
    "文章筆記": "Article note",
    "＋ 新增標籤": "+ Add tag",
    "新增標籤": "Add tag",
    "請先儲存或取消編輯": "Save or cancel your edits first",
    "復原上一版？": "Revert to previous version?",
    "換回 {when} 存檔前的內容。目前的內容會變成上一版，可以再復原回來": "Switch back to the content saved before {when}. The current content becomes the previous version, so you can revert again",
    "換回存檔前的內容。目前的內容會變成上一版，可以再復原回來": "Switch back to the content before the last save. The current content becomes the previous version, so you can revert again",
    "回到原文？": "Revert to original?",
    "換回第一次修改前的內容。目前的內容會變成上一版，可以再復原回來": "Switch back to the content before your first edit. The current content becomes the previous version, so you can revert again",
    "找不到這一版，請重新整理後再試": "Couldn't find this version. Refresh and try again",
    "復原失敗": "Couldn't revert",
    "已復原上一版": "Reverted to previous version",
    "已回到原文": "Reverted to original",
    "這篇已經在垃圾桶裡": "This article is already in the trash",
    "這篇在垃圾桶裡": "This article is in the trash",
    "這篇在垃圾桶裡，{n} 天後自動永久刪除": "This article is in the trash and will be permanently deleted in {n} {n|day|days}",
    "這篇在垃圾桶裡，即將自動永久刪除": "This article is in the trash and will be permanently deleted soon",
    "封存這篇": "Archive this article",
    "本文收錄自：": "Saved from: ",
    "{site}（{host}）": "{site} ({host})",
    "初始化失敗（缺少：{parts}）": "Couldn't start (missing: {parts})",
    "缺少文章 ID": "Missing article ID",
    "尚未連結 Instapaper 帳號，請到擴充功能的進階設定連結": "No Instapaper account connected yet. Connect one in the extension's Settings",
    "尚未設定 JReader 網址與 token，請到擴充功能的進階設定填入": "JReader URL and token aren't set yet. Enter them in the extension's Settings",
    "尚未設定 Readwise token，請到擴充功能的進階設定填入": "Readwise token isn't set yet. Enter it in the extension's Settings",
    "找不到這篇文章的內容": "Couldn't find this article's content",
    "載入失敗：{reason}": "Couldn't load: {reason}",
    "讀取設定失敗，請重新整理": "Couldn't read settings. Please refresh",
    "在文章裡找不到這條重點": "Couldn't find this highlight in the article",
    "圖卡": "Textshot",
    "圖卡開不起來，請重新整理後再試": "Couldn't open Textshot. Refresh and try again",
    "這篇已在封存區": "This article is already in Archive",
    "封存中…": "Archiving…",
    "封存失敗": "Couldn't archive",
    "已封存：{title}": "Archived: {title}",
    "已封存": "Archived",
    "已畫重點": "Highlighted",
    "已刪除重點": "Highlight deleted",
    "已更新標籤": "Tags updated",
    "{done}（連線後自動同步）": "{done} (will sync when online)",
    "有 {n} 項離線時的修改無法同步，文章可能已經刪除或改過": "{n} offline change(s) could not be synced. The article may have been deleted or edited",
    "這篇沒有原始網址": "This article has no original URL",
    "套用閱讀版型失敗：{reason}，": "Couldn't apply the reading layout: {reason}. ",
    "套用閱讀版型失敗，": "Couldn't apply the reading layout. ",
    "回文章清單": "Back to article list",
    "已修改 {n} 處": "{n} {n|change|changes}",
    "點文字直接修改": "Tap text to edit",
    "編輯中": "Editing",
    "翻頁模式下不能編輯，請先切換成捲動模式": "Can't edit in page mode. Switch to scrolling first",
    "先切換成捲動模式編輯，編輯完會切回翻頁": "Switching to scrolling to edit; page mode comes back when you're done",
    "這篇沒有可以編輯的文字": "This article has no editable text",
    "放棄修改？": "Discard changes?",
    "還沒儲存的修改會不見": "Unsaved changes will be lost",
    "放棄修改": "Discard changes",
    "沒有修改": "No changes",
    "標題不能空白": "Title can't be empty",
    "這 {n} 段的排版跟原文對不上，無法存回": "{n} {n|paragraph doesn't|paragraphs don't} match the original layout and can't be saved",
    "有 {n} 段無法存回": "{n} {n|paragraph|paragraphs} can't be saved",
    "這幾段的排版跟原文對不上，修改不會存。其他修改要先儲存嗎": "These paragraphs don't match the original layout, so their changes won't be saved. Save your other changes?",
    "儲存其他修改": "Save other changes",
    "儲存中": "Saving",
    "儲存失敗": "Couldn't save",
    "已儲存修改": "Changes saved",
    "搜尋取代": "Find & replace",
    "取代為": "Replace with",
    "上一筆": "Previous match",
    "下一筆": "Next match",
    "取代": "Replace",
    "全部取代": "Replace all",
    "已取代 {n} 處": "Replaced {n}",
    "這篇在別處改過，請取消編輯、重新抓取文章後再改": "This article was changed elsewhere. Cancel editing and re-fetch it before editing again",
    "最近畫重點": "Recently highlighted",
    "存入日期": "Date saved",
    "（沒有標題）": "(Untitled)",
    "原文": "Original",
    "重點": "Highlights",
    "JRead 文章重點": "JRead highlights",
    "匯出日期 {date} · {n} 篇 · {total} 則重點": "Exported {date} · {n} {n|article|articles} · {total} {total|highlight|highlights}",
    "文章": "Article",
    "{title} - 重點 {date}": "{title} - highlights {date}",
    "點一下展開 / 收合摘要": "Click to expand / collapse the summary",
    "開啟文章並跳到這條重點": "Open the article at this highlight",
    "{n} 則重點 · 最後畫於 {date}": "{n} {n|highlight|highlights} · last on {date}",
    "{n} 則重點": "{n} {n|highlight|highlights}",
    "複製": "Copy",
    "複製文章標題": "Copy article title",
    "{name}：{reason}": "{name}: {reason}",
    "一次最多上傳 {n} 個檔案": "You can upload up to {n} files at a time",
    "上傳": "Upload",
    "上傳 Markdown、純文字或 PDF": "Upload Markdown, plain text or PDF",
    "上傳中…": "Uploading…",
    "上傳檔案": "Upload file",
    "只能上傳 Markdown、純文字與 PDF": "Only Markdown, plain text and PDF files can be uploaded",
    "已上傳：{title}": "Uploaded: {title}",
    "找不到原始檔": "Original file not found",
    "放開就上傳（Markdown、純文字、PDF）": "Drop to upload (Markdown, plain text, PDF)",
    "檔案太大（上限 {n}MB）": "File too large (limit {n} MB)",
    "檔案是空的": "The file is empty",
    "正在轉成文章…": "Converting to an article…",
    "看不懂這個文字檔的編碼": "Couldn't work out this text file's encoding",
    "貼網址或上傳檔案": "Paste a URL or upload a file",
    "轉成文章失敗": "Couldn't convert it to an article",
    "這不是有效的 PDF 檔": "This isn't a valid PDF file",
    "這份 PDF 有密碼保護": "This PDF is password-protected",
    "這份 PDF 沒有可以抽出的文字（可能是掃描檔）": "This PDF has no extractable text (it may be a scan)",
    "這個檔案已經上傳過了": "This file was already uploaded",
    "這個檔案已經上傳過了（在 {folder}）": "This file was already uploaded (in {folder})",
    "開啟原始檔": "Open original file",
    "開啟原始檔失敗": "Couldn't open the original file",
    "把這篇的重點複製成 Markdown": "Copy this article's highlights as Markdown",
    "把這篇的重點存成 Markdown 檔": "Save this article's highlights as a Markdown file",
    "文章重點 — JRead": "Highlights — JRead",
    "← 返回": "← Back",
    "文章重點": "Highlights",
    "匯出全部": "Export all",
    "把目前列出的所有重點存成一份 Markdown 檔": "Save all listed highlights as one Markdown file",
    "搜尋重點、標題、作者": "Search highlights, titles, authors",
    "搜尋重點": "Search highlights",
    "載入更多": "Load more",
    "下載": "Download",
    "分享失敗": "Couldn't share",
    "已下載 {name}": "Downloaded {name}",
    "下載失敗": "Couldn't download",
    "已複製這篇的重點": "Highlights copied",
    "沒有可以匯出的重點": "No highlights to export",
    "JRead 重點 {date}": "JRead highlights {date}",
    "{n} 篇 · {total} 則": "{n} {n|article|articles} · {total}",
    "找到 {n} 篇": "Found {n} {n|article|articles}",
    "還沒有畫過重點：在文章頁選取文字後按「畫重點」（或 H 鍵）": "No highlights yet. Select text in an article and choose “Highlight” (or press H)",
    "找不到符合的重點": "No matching highlights",
    "畫重點": "Highlight",
    "刪除重點": "Delete highlight",
    "這段文字在 Readwise 的原文裡找不到，無法畫重點": "Couldn't find this text in the Readwise original, so it can't be highlighted",
    "{action}失敗": "{action} failed",
    "上一個（Shift+Enter）": "Previous (Shift+Enter)",
    "下一個（Enter）": "Next (Enter)",
    "關閉（Esc）": "Close (Esc)",
    "橫式": "Landscape",
    "直式": "Portrait",
    "方形": "Square",
    "漸層字": "Gradient text",
    "漸層底": "Gradient background",
    "{title} 圖卡": "{title} textshot",
    "已下載圖片": "Image downloaded",
    "已複製圖片，可直接貼上": "Image copied, ready to paste",
    "這個瀏覽器不支援分享圖片，請改用「下載圖片」": "This browser can't share images. Use “Download image” instead",
    "圖片產生失敗": "Couldn't create the image",
    "JRead 圖卡": "JRead Textshot",
    "編輯文字": "Edit text",
    "關閉": "Close",
    "上一個重點": "Previous highlight",
    "下一個重點": "Next highlight",
    "作者列": "Byline",
    "下載圖片": "Download image",
    "載入中…": "Loading…",
    "復原\u0004revert": "Revert",

    // ─── reader-list ───
    "移回 Inbox": "Move back to Inbox",
    "加入 Later": "Add to Later",
    "加星": "Star",
    "已加星": "Starred",
    "開啟原始網址": "Open original URL",
    "選取": "Select",
    "Reader 初始化失敗（缺少：{list}）": "Reader failed to start (missing: {list})",
    "還沒收到 Safari 擴充的設定：請到 Safari 開任一網頁讓 JRead 同步，回到這裡就會自動載入（若 Safari 擴充也還沒填憑證，請先到擴充功能的進階設定填入）": "Settings from the Safari extension haven't arrived yet: open any web page in Safari so JRead can sync, then come back and this will load automatically (if the Safari extension doesn't have credentials yet, enter them in the extension's Settings first)",
    "尚未連結 Instapaper 帳號，請到擴充功能的進階設定連結後再開啟 Reader": "No Instapaper account connected. Connect one in the extension's Settings, then open Reader again",
    "尚未設定 JReader 網址與 token，請到擴充功能的進階設定填入後再開啟 Reader": "JReader URL and token aren't set. Enter them in the extension's Settings, then open Reader again",
    "尚未設定 Readwise token，請到擴充功能的進階設定填入後再開啟 Reader": "Readwise token isn't set. Enter it in the extension's Settings, then open Reader again",
    "放超過 {days} 天的文章會自動永久刪除": "Articles kept here longer than {days} {days|day|days} are deleted permanently",
    "{empty}（已隱藏封存的文章，長按 {tab} 可顯示）": "{empty} (archived articles are hidden, long-press {tab} to show them)",
    "{n} 篇": "{n} {n|article|articles}",
    "總共": "Total",
    "讀到一半": "In progress",
    "近 {days} 天進來": "Added, last {days} {days|day|days}",
    "近 {days} 天離開": "Left, last {days} {days|day|days}",
    "最舊的一篇": "Oldest",
    "{n} 天前存入": "saved {n} {n|day|days} ago",
    "{n} 年前存入": "saved {n} {n|year|years} ago",
    "今天存入": "saved today",
    "已下載": "Downloaded",
    "{folder} 資料夾狀態": "{folder} folder status",
    "資料夾狀態": "Folder status",
    "資料夾狀態載入失敗": "Couldn't load folder status",
    "沒有網路連線，資料夾狀態載入失敗": "No internet connection, couldn't load folder status",
    "垃圾桶": "Trash",
    "清空垃圾桶": "Empty trash",
    "垃圾桶是空的": "Trash is empty",
    "已清空垃圾桶": "Trash emptied",
    "沒有網路連線，更新清單失敗": "No internet connection, couldn't refresh the list",
    "沒有網路連線，載入失敗": "No internet connection, couldn't load",
    "更新清單失敗：{detail}": "Couldn't refresh the list: {detail}",
    "載入失敗：{detail}": "Couldn't load: {detail}",
    "{tab}：已隱藏封存的文章": "{tab}: archived articles hidden",
    "{tab}：顯示封存的文章": "{tab}: showing archived articles",
    "長按：顯示或隱藏封存的文章": "Long-press: show or hide archived articles",
    "讀取設定失敗：{detail}": "Couldn't read settings: {detail}",
    "相關": "Relevant",
    "最新": "Newest",
    "最舊": "Oldest",
    "存入": "Saved",
    "發布": "Published",
    "正在抓取內文…": "Fetching article…",
    "開原網頁": "Open original page",
    "搜尋文章": "Search articles",
    "貼網址存文章": "Save an article by URL",
    "AI 搜尋：用一句話描述想找的文章": "AI search: describe the article you're looking for in one sentence",
    "AI 搜尋": "AI search",
    "收起工具列": "Hide toolbar",
    "貼上文章網址": "Paste article URL",
    "文章網址": "Article URL",
    "搜尋歷史": "Search history",
    "空白＝都要有　OR＝其中之一　-詞＝排除　\"整句\"": "space = all words　OR = any　-word = exclude　\"exact phrase\"",
    "排序": "Sort",
    "依哪個日期排": "Sort by which date",
    "依存入日期排": "Sort by date saved",
    "依文章的發布日期排（沒有發布日期的排在最後）": "Sort by publish date (articles without one go last)",
    "搜尋、貼網址、標籤（/）": "Search, save URL, tags (/)",
    "開啟搜尋與工具列": "Open search and toolbar",
    "{scope} 裡沒有標記「{tag}」的文章": "No articles tagged “{tag}” in {scope}",
    "沒有標記「{tag}」的文章": "No articles tagged “{tag}”",
    "、": ", ",
    "{scope} 裡找不到含有「{q}」的文章": "No articles containing “{q}” in {scope}",
    "找不到含有「{q}」的文章": "No articles containing “{q}”",
    "搜尋中…": "Searching…",
    "JReader 伺服器還不支援只用標籤瀏覽，請先更新伺服器": "This JReader server can't browse by tag alone yet, please update the server",
    "只有排除的詞沒辦法搜尋，請再加一個要找的詞，例如「Apple -iPhone」": "Can't search with only excluded words, add a word to look for, e.g. “Apple -iPhone”",
    "搜尋失敗": "Search failed",
    "抓不到內文": "Couldn't fetch the article",
    "仍在處理，稍後重新整理": "Still processing, refresh later",
    "請貼上文章網址": "Please paste an article URL",
    "網址格式不對": "That doesn't look like a valid URL",
    "這篇已經存過了（在 {folder}）": "Already saved (in {folder})",
    "這篇已經存過了": "Already saved",
    "取消標籤篩選": "Clear tag filter",
    "找標籤": "Find tag",
    "沒有符合的標籤": "No matching tags",
    "還沒有任何標籤": "No tags yet",
    "標籤載入失敗": "Couldn't load tags",
    "問 AI 找文章": "Ask AI to find articles",
    "用一句話描述想找的文章，AI 會搜尋你的書庫，並說明每一篇為什麼列入": "Describe the article you're looking for in one sentence. AI will search your library and explain why each article is listed",
    "從搜尋歷史移除 {q}": "Remove {q} from search history",
    "清除搜尋歷史": "Clear search history",
    "已選 {n} 篇": "{n} selected",
    "多選動作": "Selection actions",
    "全選": "Select all",
    "加標籤": "Add tag",
    "離開多選": "Exit selection",
    "標籤名稱": "Tag name",
    "要加的標籤": "Tag to add",
    "加上": "Add",
    "已加上標籤「{tag}」": "Tagged “{tag}”",
    "批次處理失敗": "Couldn't process the selection",
    "{done}（{n} 篇）": "{done} ({n} {n|article|articles})",
    "語意搜尋「{q}」": "Semantic search “{q}”",
    "關鍵字搜尋「{q}」": "Keyword search “{q}”",
    "閱讀〈{title}〉": "Reading “{title}”",
    "閱讀一篇文章": "Reading an article",
    "瀏覽文章清單": "Browsing the article list",
    "查看標籤": "Checking tags",
    "查詢 {name}": "Querying {name}",
    "還沒有 AI API key：到 JReader 總覽頁設定，或在 JRead 設定頁「稍後閱讀」分頁填入": "No AI API key yet: set one on the JReader dashboard, or enter it on the “Read later” tab of JRead Settings",
    "{who} API key 無效，請檢查 JRead 設定頁或 JReader 總覽頁的 key": "{who} API key is invalid, check the key in JRead Settings or on the JReader dashboard",
    "{who} 使用量暫時到上限，請稍後再試": "{who} usage limit reached for now, try again later",
    "{who} 找不到這個模型，請檢查設定頁或 JReader 總覽頁的模型名稱": "{who} can't find this model, check the model name in Settings or on the JReader dashboard",
    "{who} 拒絕回答這個問題，請換個說法再試一次": "{who} declined to answer, try rephrasing",
    "OpenAI 相容服務要填 https 開頭的 Base URL 與模型名稱，請到設定頁檢查": "An OpenAI-compatible service needs an https Base URL and a model name, check Settings",
    "AI 沒有回應，請再試一次": "AI didn't respond, try again",
    "無法連線，請檢查網路": "Can't connect, check your network",
    "AI 沒有給出回答，請換個說法再試一次": "AI didn't give an answer, try rephrasing",
    "JReader 伺服器還不支援 AI 搜尋，請先更新伺服器": "This JReader server doesn't support AI search yet, please update the server",
    "JReader token 無效，請到設定頁檢查": "JReader token is invalid, check Settings",
    "AI 搜尋失敗（HTTP {status}）": "AI search failed (HTTP {status})",
    "AI 搜尋失敗": "AI search failed",
    "整理結果中…": "Putting results together…",
    "AI 正在搜尋你的書庫…": "AI is searching your library…",
    "沒有找到相關的文章": "No related articles found",
    "刪除「{title}」？": "Delete “{title}”?",
    "刪除 {n} 篇？": "Delete {n} {n|article|articles}?",
    "刪除這篇？": "Delete this article?",
    "文章會移到垃圾桶，{days} 天內可以從清單最下方的「垃圾桶」還原，之後自動永久刪除": "The article moves to the trash. You can restore it from “Trash” at the bottom of the list within {days} {days|day|days}, after that it's deleted permanently",
    "永久刪除「{title}」？": "Delete “{title}” permanently?",
    "永久刪除 {n} 篇？": "Delete {n} {n|article|articles} permanently?",
    "永久刪除這篇？": "Delete this article permanently?",
    "文章、重點與筆記會一起刪除，無法復原": "The article, its highlights and notes will be deleted. This can't be undone",
    "清空垃圾桶？": "Empty trash?",
    "{n} 篇文章會永久刪除，無法復原": "{n} {n|article|articles} will be deleted permanently. This can't be undone",
    "垃圾桶裡的文章會永久刪除，無法復原": "Articles in the trash will be deleted permanently. This can't be undone",
    "清空": "Empty",
    "確定嗎？": "Are you sure?",
    "按 {key} 確認": "Press {key} to confirm",
    "收件匣目前沒有文章": "Your Inbox is empty",
    "Later 目前沒有文章": "Later is empty",
    "沒有標記 jread 的文章": "No articles tagged jread",
    "未讀": "Unread",
    "未讀清單目前沒有文章": "No unread articles",
    "沒有加星的文章": "No starred articles",
    "封存區目前沒有文章": "Archive is empty",
    "沒有讀到一半的文章": "No articles in progress",
    "已加入 Later": "Added to Later",
    "已移回 Inbox": "Moved back to Inbox",
    "已移到垃圾桶": "Moved to trash",
    "已還原": "Restored",
    "已永久刪除": "Deleted permanently",
    "已設為已閱讀": "Marked as read",
    "已設為未讀": "Marked as unread",
    "作者：{name}": "Author: {name}",
    "找不到這位作者的文章": "No articles by this author",
    "網站：{name}": "Site: {name}",
    "找不到這個網站的文章": "No articles from this site",
    "已分享文章": "Shared articles",
    "「{tag}」「{label}」是系統保留的標籤名稱": "“{tag}” and “{label}” are reserved tag names",
    "無法在內嵌框架中開啟": "Can't be opened inside an embedded frame",
    "離開搜尋結果、收起工具列": "Leave search results, hide toolbar",
    "下一篇、上一篇": "Next / previous article",
    "打開選到的文章": "Open selected article",
    "封存選到的文章": "Archive selected article",
    "加入 Later（Instapaper：加星）": "Add to Later (Instapaper: star)",
    "在新分頁開啟原始網址": "Open original URL in a new tab",
    "刪除選到的文章（移到垃圾桶，再按一次 D 確認）": "Delete selected article (moves to trash, press D again to confirm)",
    "多選：勾選 / 取消選到的文章（Shift+點卡片也可以）": "Multi-select: check / uncheck selected article (or Shift-click a card)",
    "往下一個畫面（翻頁模式：下一頁）": "Scroll down one screen (page mode: next page)",
    "往上一個畫面（翻頁模式：上一頁）": "Scroll up one screen (page mode: previous page)",
    "翻頁模式：上一頁、下一頁": "Page mode: previous / next page",
    "翻頁模式：第一頁、最後一頁": "Page mode: first / last page",
    "搜尋內文（Enter 下一個、Shift+Enter 上一個）": "Find in article (Enter next, Shift+Enter previous)",
    "把選取的文字畫成重點": "Highlight selected text",
    "文章資訊（來源、標籤、資料夾）": "Article info (source, tags, folder)",
    "編輯標籤": "Edit tags",
    "刪除這篇（移到垃圾桶，再按一次 D 確認）": "Delete this article (moves to trash, press D again to confirm)",
    "編輯文章（修正翻譯等文字；Esc 取消、⌘S 儲存）": "Edit article (fix translations and other text; Esc cancel, ⌘S save)",
    "進入 / 退出閱讀模式": "Enter / exit reader mode",
    "顯示 / 關閉這份說明": "Show / hide this help",
    "在輸入框裡打字時，這些按鍵不會觸發": "These keys don't work while typing in a text field"
  };

  const PREF_KEY = 'uiLanguage';
  const CACHE_KEY = 'jread.uiLanguage';
  const PREFS = ['auto', 'zh-TW', 'en'];
  const CJK_RE = /[㐀-鿿豈-﫿]/;
  const I18N_ATTRS = ['title', 'aria-label', 'placeholder', 'alt', 'label'];
  // 自動翻譯跳過的子樹：明示不翻（data-i18n-ignore）、可編輯區、閱讀模式的主文卡片
  const SKIP_SEL = '[data-i18n-ignore],[contenteditable=""],[contenteditable="true"],[data-jread-active]';

  function navLanguages() {
    try {
      // iOS App（WKWebView）由原生在 document start 注入系統語言順序（JReadWebHost.swift manifestScript）：
      // WKWebView 的 navigator.languages 受 App 本身支援的語系影響，不等於使用者的系統設定
      const injected = global.__JREAD_PREFERRED_LANGUAGES;
      if (Array.isArray(injected) && injected.length) return injected.slice();
      const n = global.navigator;
      if (!n) return [];
      if (n.languages && n.languages.length) return Array.prototype.slice.call(n.languages);
      return n.language ? [n.language] : [];
    } catch (_) { return []; }
  }

  // 偏好值 + 瀏覽器語言清單 → 'zh-TW' | 'en'（純函式，spec 直接測）
  function resolveLang(pref, langs) {
    if (pref === 'zh-TW' || pref === 'en') return pref;
    const first = String((langs || navLanguages())[0] || '');
    return /^zh(\b|[-_])/i.test(first) || first.toLowerCase() === 'zh' ? 'zh-TW' : 'en';
  }

  // {name} 代入參數；英文的單複數用 {n|article|articles}（n === 1 取前者，其餘取後者，不印數字本身）
  function format(s, params) {
    if (!params) return s;
    return String(s)
      .replace(/\{(\w+)\|([^|{}]*)\|([^|{}]*)\}/g, (m, k, one, other) => (Object.prototype.hasOwnProperty.call(params, k) ? (Number(params[k]) === 1 ? one : other) : m))
      .replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(params, k) ? String(params[k]) : m));
  }

  // 頁面是不是我們自己的擴充頁（只有這種頁面才自動翻 DOM、才用 localStorage 快取）
  function isOwnPage() {
    try {
      const d = global.document;
      return !!(d && d.documentElement && d.documentElement.hasAttribute('data-jread-i18n'));
    } catch (_) { return false; }
  }

  function readCache() {
    if (!isOwnPage()) return null;
    try {
      const v = global.localStorage.getItem(CACHE_KEY);
      return PREFS.indexOf(v) !== -1 ? v : null;
    } catch (_) { return null; }
  }
  function writeCache(pref) {
    if (!isOwnPage()) return false;
    try { global.localStorage.setItem(CACHE_KEY, pref); return true; } catch (_) { return false; }
  }

  let pref = readCache() || 'auto';
  let lang = resolveLang(pref);
  const listeners = [];

  // 同一個繁中字在不同地方意思不同（例如「復原」：編輯模式是 Undo、換回上一版是 Revert）時，
  // 呼叫端帶情境 _t('復原', { _ctx: 'revert' })，EN 字典用「鍵 + \u0004 + 情境」另列一條；
  // 沒列情境版就退回一般鍵。繁中輸出不受影響
  function t(zh, params) {
    let s = zh;
    if (lang === 'en') {
      const ctxKey = params && params._ctx ? zh + '\u0004' + params._ctx : null;
      if (ctxKey && Object.prototype.hasOwnProperty.call(EN, ctxKey)) s = EN[ctxKey];
      else if (Object.prototype.hasOwnProperty.call(EN, zh)) s = EN[zh];
    }
    return format(s, params);
  }

  // ─── 靜態 DOM ──────────────────────────────────────────────────────────
  const collapse = (s) => String(s).replace(/\s+/g, ' ').trim();

  function translateText(text) {
    if (!CJK_RE.test(text)) return null;
    const key = collapse(text);
    if (!Object.prototype.hasOwnProperty.call(EN, key)) return null;
    const lead = /^\s*/.exec(text)[0];
    const tail = /\s*$/.exec(text)[0];
    return lead + EN[key] + tail;
  }

  // 把 root 底下的靜態文字換成目前語言（繁中時不動——HTML 原文就是繁中）
  function apply(root) {
    const doc = global.document;
    if (!doc) return;
    const base = root || doc.documentElement;
    if (!base) return;
    if (base === doc.documentElement || base === doc) {
      doc.documentElement.setAttribute('lang', lang === 'en' ? 'en' : 'zh-Hant');
    }
    if (lang !== 'en') return;
    const whole = [];
    if (base.nodeType === 1 && base.hasAttribute('data-i18n')) whole.push(base);
    if (base.querySelectorAll) whole.push.apply(whole, base.querySelectorAll('[data-i18n]'));
    for (const el of whole) {
      const key = collapse(el.innerHTML);
      if (Object.prototype.hasOwnProperty.call(EN, key)) el.innerHTML = EN[key];
    }
    const walker = doc.createTreeWalker(base, 1 | 4); // ELEMENT | TEXT
    let node = base.nodeType === 1 ? base : walker.nextNode();
    while (node) {
      if (node.nodeType === 3) {
        const p = node.parentNode;
        if (p && !/^(SCRIPT|STYLE)$/.test(p.nodeName) && !(p.closest && p.closest('[data-i18n],' + SKIP_SEL))) {
          const out = translateText(node.nodeValue);
          if (out !== null) node.nodeValue = out;
        }
      } else if (node.nodeType === 1) {
        // 文章內容、使用者可編輯的區塊整棵跳過（內文剛好等於某個鍵也不能被換掉）
        if (node !== base && node.matches && node.matches(SKIP_SEL)) {
          let next = null;
          for (let a = node; a && a !== base && !next; a = a.parentNode) next = a.nextSibling;
          if (!next) break;
          walker.currentNode = next;
          node = next;
          continue;
        }
        for (const a of I18N_ATTRS) {
          const v = node.getAttribute(a);
          if (v && CJK_RE.test(v)) {
            const key = collapse(v);
            if (Object.prototype.hasOwnProperty.call(EN, key)) node.setAttribute(a, EN[key]);
          }
        }
      }
      node = walker.nextNode();
    }
  }

  function setPref(next) {
    const p = PREFS.indexOf(next) !== -1 ? next : 'auto';
    const prevLang = lang;
    pref = p;
    lang = resolveLang(p);
    const cached = writeCache(p);
    if (lang !== prevLang) {
      for (const fn of listeners.slice()) { try { fn(lang); } catch (_) {} }
      // 我們自己的頁面：已經畫好的字串散在各處，整頁重載最可靠。快取寫不進去時不重載，
      // 免得下次載入又讀到舊值、無限重載
      if (cached && autoReload) { try { global.location.reload(); } catch (_) {} }
    }
    return lang;
  }

  let autoReload = false;
  // 從 storage 讀偏好、之後跟著變。browser 由 settings-defaults.js / namespace.js / 網頁版 shim 設好，
  // 本檔載入時可能還沒有（網頁版 shim 晚載）——DOMContentLoaded 再試一次
  let storageHooked = false;
  function hookStorage() {
    if (storageHooked) return;
    const b = global.browser || global.chrome;
    if (!b || !b.storage || !b.storage.sync) return;
    storageHooked = true;
    try {
      const pr = b.storage.sync.get(PREF_KEY);
      if (pr && typeof pr.then === 'function') {
        pr.then((r) => { setPref(r && r[PREF_KEY]); }, () => {});
      }
    } catch (_) {}
    try {
      b.storage.onChanged.addListener((changes, area) => {
        if (area === 'sync' && changes && changes[PREF_KEY]) setPref(changes[PREF_KEY].newValue);
      });
    } catch (_) {}
  }

  const api = {
    t,
    format,
    apply,
    setPref,
    resolveLang,
    getLang: () => lang,
    // 給 toLocaleDateString / Intl 用的 locale
    getLocale: () => (lang === 'en' ? 'en-US' : 'zh-TW'),
    getPref: () => pref,
    isEn: () => lang === 'en',
    onChange: (fn) => { if (typeof fn === 'function') listeners.push(fn); },
    PREFS,
    PREF_KEY,
    EN
  };
  global.__JReadI18n = api;

  hookStorage();
  if (isOwnPage()) {
    const run = () => {
      apply(global.document);
      hookStorage();
      // 初次畫面已用 pref 畫好，之後語言變了才重載
      autoReload = true;
    };
    if (global.document.readyState === 'loading') global.document.addEventListener('DOMContentLoaded', run, { once: true });
    else run();
  } else if (global.document && global.document.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', hookStorage, { once: true });
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
