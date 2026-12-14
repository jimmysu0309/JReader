// 伺服器自己的頁面與訊息：繁中 / 英文（2026-12-02；
// 後台頁面也一起做）。做法照 JRead 的 lib/i18n.js（gettext 式）：程式裡的繁中字串本身就是鍵，外面包 t('…')；
// 英文對照在下面的 EN 字典，查不到就照原樣回繁中（最壞情況是某段退回中文，不會壞掉）。
//   t('已複製')                          → 'Copied'
//   t('近 {n} 天', { n: 30 })             → 'Last 30 days'
//   英文單複數：EN 值寫 {n|article|articles}（n === 1 取前者，不印數字本身）
//
// 語言判定（同 JRead）：Accept-Language 的第一個語言是中文系（zh、zh-*）→ 繁中，
// 其他 → 英文。**沒帶 Accept-Language**（tools、curl、測試這類非瀏覽器）＝繁中，維持原本的行為。
// 語言是「這個請求」的：index.ts 在進入點用 withLang 包住整個處理流程（AsyncLocalStorage，nodejs_compat），
// 之後任何地方呼叫 t() 都拿到這個請求的語言，不必一路把參數傳下去。不在請求範圍內（Queue、排程、
// 測試直接呼叫函式）＝繁中。
// 限制：JRead 的「介面語言」手動設定不會傳到伺服器——伺服器只看瀏覽器 / App 送的 Accept-Language

import { AsyncLocalStorage } from 'node:async_hooks';

export type Lang = 'zh-TW' | 'en';

const store = new AsyncLocalStorage<Lang>();

export function langFromAcceptLanguage(header: string | null | undefined): Lang {
  const first = String(header ?? '').split(',')[0].split(';')[0].trim().toLowerCase();
  if (!first || first === '*') return 'zh-TW';
  return first === 'zh' || first.startsWith('zh-') || first.startsWith('zh_') ? 'zh-TW' : 'en';
}

export function withLang<T>(lang: Lang, fn: () => T): T {
  return store.run(lang, fn);
}

export function currentLang(): Lang {
  return store.getStore() ?? 'zh-TW';
}

export const isEn = () => currentLang() === 'en';

// <html lang> 用
export const htmlLang = () => (isEn() ? 'en' : 'zh-Hant-TW');

export function format(s: string, params?: Record<string, string | number>): string {
  if (!params) return s;
  const has = (k: string) => Object.prototype.hasOwnProperty.call(params, k);
  return s
    .replace(/\{(\w+)\|([^|{}]*)\|([^|{}]*)\}/g, (m, k, one, other) => (has(k) ? (Number(params[k]) === 1 ? one : other) : m))
    .replace(/\{(\w+)\}/g, (m, k) => (has(k) ? String(params[k]) : m));
}

export function t(zh: string, params?: Record<string, string | number>): string {
  const s = isEn() && Object.prototype.hasOwnProperty.call(EN, zh) ? EN[zh] : zh;
  return format(s, params);
}

// 英文字典。鍵必須與 t() 的第一個參數逐字相同（forcing：tests/i18n.test.ts 用英文渲染各頁、驗沒有殘留中文）
export const EN: Record<string, string> = {
  // ─── 共用外框、導覽 ───
  '總覽': 'Overview',
  '帳號': 'Accounts',
  '我的 token': 'My tokens',
  '分享': 'Shares',
  '回到 JReader': 'Back to JReader',
  '（管理員）': ' (admin)',
  '還沒有資料': 'No data yet',
  '複製': 'Copy',
  '已複製': 'Copied',
  '分享網址': 'Share URL',
  '未知': 'Unknown',
  '請先登入 JReader。': 'Please sign in to JReader.',
  'JRead web core 不見了（public/core/）': 'JRead web core is missing (public/core/)',
  'JRead 頁面模板缺 host 標記': 'JRead page template is missing the host marker',
  '找不到這篇文章': 'Article not found',
  '找不到這篇文章，分享可能已經停止。': 'Article not found. Sharing may have been stopped.',

  // ─── 分享管理（/shares）───
  '日': 'Day',
  '週': 'Week',
  '月': 'Month',
  '近 {n} 天': 'Last {n} days',
  '近 12 週': 'Last 12 weeks',
  '近 12 個月': 'Last 12 months',
  '解析度': 'Resolution',
  '{d}：點擊 {v}、不重複訪客 {u}': '{d}: {v} {v|view|views}, {u} unique {u|visitor|visitors}',
  '點擊': 'Views',
  '不重複訪客': 'Unique visitors',
  '（每日加總）': ' (sum of daily)',
  '近 {n} 天點擊折線圖': 'Views over the last {n} days',
  '近 {n} 週點擊折線圖': 'Views over the last {n} weeks',
  '近 {n} 個月點擊折線圖': 'Views over the last {n} months',
  '分享的文章': 'Shared articles',
  '分享中 {n} 篇；分享時自動加上「{tag}」標籤，停止分享時拿掉': '{n} {n|article|articles} shared. Sharing adds the “{tag}” tag automatically; stopping removes it',
  '分享中': 'Shared',
  '近 {n} 天點擊': 'Views, last {n} days',
  '近 {n} 天不重複訪客（每日）': 'Unique visitors, last {n} days (daily)',
  '近 7 天點擊': 'Views, last 7 days',
  '{title}（全部分享文章）': '{title} (all shared articles)',
  '文章': 'Articles',
  '訪客': 'Visitors',
  '近 7 天': 'Last 7 days',
  '動作': 'Actions',
  '分享於 {d}': 'Shared {d}',
  '最近點擊 {d}': 'Last view {d}',
  '統計': 'Stats',
  '打開': 'Open',
  '停止分享': 'Stop sharing',
  '目前沒有分享中的文章。在 JRead 文章資訊面板按「產生分享連結」就會出現在這裡': 'No shared articles yet. Tap “Create share link” in the JRead Article info panel and it will show up here',
  '點擊＝有人打開分享頁的次數（重新整理也算；從這裡或 JRead 文章資訊按「打開」過的瀏覽器，之後你自己打開都不算）；訪客＝每天各算一次的不重複裝置；LINE、X 等抓預覽卡的機器人不算': 'Views = how many times the share page was opened (reloads count; once you have used “Open” here or in JRead Article info, your own visits from that browser don’t count). Visitors = unique devices, counted once per day. Bots fetching link previews (LINE, X…) are not counted',
  '分享的文章 · JReader': 'Shared articles · JReader',
  '找不到 · JReader': 'Not found · JReader',
  '← 分享的文章': '← Shared articles',
  '<strong>已停止分享</strong>（紀錄保留）': '<strong>Sharing stopped</strong> (stats kept)',
  '原文 ↗': 'Original ↗',
  '打開分享頁': 'Open share page',
  '總點擊': 'Total views',
  '不重複訪客（每日）': 'Unique visitors (daily)',
  '預覽卡抓取（不算點擊）': 'Link preview fetches (not counted)',
  '最近一次點擊': 'Last view',
  '從哪裡點進來': 'Referrers',
  '直接開啟 / 未知（App 內建瀏覽器多半不告知來源）': 'Direct / unknown (in-app browsers usually don’t send a referrer)',
  '國家 / 地區': 'Countries / regions',
  '分享統計': 'Share stats',
  '停止分享？ · JReader': 'Stop sharing? · JReader',
  '停止分享「{title}」？': 'Stop sharing “{title}”?',
  '已經傳出去的連結會立刻失效；之後再分享會是新的網址。統計紀錄會保留。': 'Links you already sent stop working right away; sharing again creates a new URL. Stats are kept.',
  '取消': 'Cancel',

  // ─── 總覽（/dashboard）───
  '沒有權限 · JReader': 'No permission · JReader',
  '沒有權限': 'You don’t have permission',
  '找不到這個帳號': 'Account not found',
  '近 {n} 天{what}篇數': '{what} per day, last {n} days',
  '{d}：{what} {n} 篇': '{d}: {what} {n}',
  '（登入 email 設在伺服器 secret）': '(sign-in email is set in a server secret)',
  '（沒有 email，只能用 token）': '(no email; token only)',
  'JRead 擴充 / App': 'JRead extension / app',
  '網頁版貼網址': 'Pasted URL on the web',
  'Readwise 匯入': 'Readwise import',
  '（未記錄）': '(not recorded)',
  'JReader 總覽': 'JReader overview',
  '{name} 的書庫': '{name}’s library',
  '文章（不含垃圾桶）': 'Articles (excl. trash)',
  '重點': 'Highlights',
  '標籤': 'Tags',
  '讀到一半': 'In progress',
  '有筆記': 'With notes',
  '垃圾桶': 'Trash',
  '{n} 篇還在抓取中。': '{n} {n|article is|articles are} still being fetched. ',
  '{n} 篇抓取失敗（沒有內文），可在 JRead 打開原文後重新送出': '{n} {n|article|articles} failed to fetch (no content). Open the original in JRead and send it again',
  '近 {n} 天存入（共 {total} 篇）': 'Saved in the last {n} days ({total} total)',
  '存入': 'Saved',
  '來源': 'Sources',
  '最常用的標籤': 'Top tags',
  '最近存入': 'Recently saved',
  '資料夾': 'Folder',
  '還沒有文章': 'No articles yet',
  '系統': 'System',
  '部署': 'Deployment',
  '本機（沒有部署資訊）': 'Local (no deployment info)',
  '資料庫': 'Database',
  '圖片（R2）': 'Images (R2)',
  '{n} 張、{size}；搬不到 {f} 張': '{n} {n|image|images}, {size}; {f} failed to copy',
  '語意搜尋': 'Semantic search',
  '已算 {d} 篇、還沒算 {p} 篇': '{d} indexed, {p} pending',
  '關閉（本機）': 'Off (local)',
  '關閉（沒設 token）': 'Off (no token set)',
  '帳號（{n}）': 'Accounts ({n})',
  '管理員': 'Admin',
  '停用': 'Disabled',
  '備份': 'Backup',
  '管理帳號 →': 'Manage accounts →',
  '總覽 · JReader': 'Overview · JReader',

  // ─── 帳號 ───
  'email 格式不對': 'Invalid email',
  '這個 email 是管理員（owner）登入用的': 'This email is the admin (owner) sign-in',
  '{who} 的新 token': 'New token for {who}',
  '只會顯示這一次，離開這頁就看不到了。請現在複製，貼到 JRead（擴充或 App 的設定 → 儲存服務選 JReader，網址填這個網站）': 'Shown only once; you won’t see it again after leaving this page. Copy it now and paste it into JRead (extension or app Settings → read-later service: JReader, with this site as the URL)',
  '完成': 'Done',
  '每個帳號有自己的書庫（文章、重點、標籤、分享各自分開）。圖片在伺服器上共用，同一張圖只存一份': 'Each account has its own library (articles, highlights, tags and shares are separate). Images are shared on the server; each image is stored once',
  '角色': 'Role',
  '建立': 'Created',
  '一般': 'User',
  '管理': 'Manage',
  '新增帳號': 'New account',
  '名稱': 'Name',
  '網頁版登入用，可以先空著': 'For web sign-in; can be left empty',
  '一般（只看得到自己的書庫）': 'User (sees only their own library)',
  '管理員（可以管理帳號、看系統狀態）': 'Admin (manages accounts, sees system status)',
  '新增並產生 token': 'Create and generate token',
  'App 與擴充只要 token 就能用。網頁版（{host}）要用 email 登入的話，還要到 Cloudflare Zero Trust → Access → 應用程式「JReader」的原則把這個 email 加進去，不然會被擋在登入頁': 'The app and extension only need a token. To sign in to the web version ({host}) with email, also add the email to the policy of the “JReader” application in Cloudflare Zero Trust → Access; otherwise it will be stopped at the sign-in page',
  '帳號 · JReader': 'Accounts · JReader',
  '← 帳號': '← Accounts',
  '一般帳號': 'User account',
  '附言最多 {n} 字': 'The note can be at most {n} characters',
  '垃圾桶裡的文章不能分享': 'Articles in Trash can’t be shared',
  '這篇文章還沒抓好內容，稍後再分享': 'This article’s content isn’t ready yet. Try sharing later',
  '不能分享給這個帳號': 'You can’t share with this account',
  '建立於 {d}': 'Created {d}',
  '文章 {n} 篇': '{n} {n|article|articles}',
  '已停用（{d}）': 'Disabled ({d})',
  'JRead 擴充、iOS App、RSS 等程式用 token 連進來。每台裝置各用一個，弄丟或不用了就撤銷那一個': 'The JRead extension, iOS app, RSS and other programs connect with a token. Use one per device; revoke it if it’s lost or no longer used',
  '最近使用': 'Last used',
  '（沒有名稱）': '(no name)',
  '撤銷': 'Revoke',
  '還沒有 token': 'No tokens yet',
  '另外還有部署時設定的那一組（伺服器 secret API_TOKEN_HASH，JRead 與 tools 目前用的），不在這張表裡；要換照 docs/deploy-runbook.md 11.1': 'There is also the token set at deployment (server secret API_TOKEN_HASH, used by JRead and tools), which is not in this table; to change it, follow docs/deploy-runbook.md 11.1',
  '例如 iPhone、Mac Chrome': 'e.g. iPhone, Mac Chrome',
  '產生新 token': 'Generate new token',
  '帳號資料': 'Account details',
  '儲存': 'Save',
  '管理員本人的登入 email 在伺服器 secret ACCESS_ALLOWED_EMAILS，不在這裡改': 'The admin’s own sign-in email is in the server secret ACCESS_ALLOWED_EMAILS and can’t be changed here',
  '重新啟用': 'Enable again',
  '停用帳號': 'Disable account',
  '刪除帳號': 'Delete account',
  '停用：這個帳號的 token 與登入立刻失效，資料保留，可以重新啟用。': 'Disable: this account’s tokens and sign-in stop working right away; data is kept and the account can be enabled again. ',
  '有文章的帳號不能直接刪除（先下載備份、停用即可）': 'Accounts with articles can’t be deleted (download a backup and disable it instead)',
  '名稱不可以空白': 'Name can’t be empty',
  '這個 email 已經有帳號了': 'This email already has an account',
  '第一個 token': 'First token',
  '管理員本人（owner）不能停用或刪除': 'The admin (owner) can’t be disabled or deleted',
  '有文章的帳號不能刪除，請先停用': 'Accounts with articles can’t be deleted; disable it instead',

  // ─── AI 搜尋卡片 ───
  '已儲存，網頁版與 JRead 都能用 AI 搜尋了': 'Saved. AI search now works on the web and in JRead',
  '已清除': 'Cleared',
  '選用的供應商還沒有 API key，沒有儲存': 'The selected provider has no API key; nothing was saved',
  'OpenAI 相容要填 https 開頭的 base URL 與模型名，沒有儲存': 'OpenAI-compatible needs a base URL starting with https and a model name; nothing was saved',
  'key 無效（供應商拒絕），沒有儲存': 'Invalid key (rejected by the provider); nothing was saved',
  '連不上 AI 供應商，沒有儲存，請稍後再試': 'Couldn’t reach the AI provider; nothing was saved. Try again later',
  'AI 供應商回應異常，沒有儲存，請稍後再試': 'The AI provider returned an error; nothing was saved. Try again later',
  'OpenAI 相容': 'OpenAI-compatible',
  'AI 搜尋': 'AI search',
  '在 JRead 文章清單按工具列的「AI」，用一句話描述想找的文章，AI 會搜尋你的書庫並說明每一篇為什麼列入。可用 Google Gemini、Claude、OpenAI 或 OpenAI 相容服務，費用算在你填的 key 上。JRead 擴充或 App 設定頁改了 AI 設定會同步到這裡；設定頁有填 key 時，擴充與 App 優先用自己那把': 'In the JRead article list, tap “AI” in the toolbar and describe the articles you want in a sentence; the AI searches your library and explains why each one was picked. Works with Google Gemini, Claude, OpenAI or an OpenAI-compatible service, billed to the key you enter. AI settings changed in the JRead extension or app Settings sync here; when Settings has a key, the extension and app use their own',
  '伺服器還沒設定加密金鑰（secret GEMINI_KEY_SECRET），暫時不能在這裡存 key；JRead 擴充 / App 用自己設定的 key 照樣能用': 'The server has no encryption key yet (secret GEMINI_KEY_SECRET), so keys can’t be stored here for now; the JRead extension / app still work with their own keys',
  '{provider}：{msg}': '{provider}: {msg}',
  '　已設定（結尾 {last}）': '  set (ends in {last})',
  '留空＝沿用已存的 key': 'Leave empty to keep the saved key',
  '貼上 API key': 'Paste API key',
  '模型': 'Model',
  '空白＝{model}': 'Empty = {model}',
  '必填，例如 deepseek-chat': 'Required, e.g. deepseek-chat',
  '清除 {provider} key': 'Clear {provider} key',
  '目前：': 'Current: ',
  '還沒設定': 'Not set',
  '使用': 'Use',
  '驗證並儲存': 'Verify and save',
  '新填的 key 存之前會先跟供應商驗證，無效的不存；模型名可以直接貼新推出的。key 從 {links} 取得；OpenAI 相容填服務商給的 base URL（例如 OpenRouter 的 https://openrouter.ai/api/v1）。key 加密存在伺服器，頁面只顯示結尾四碼': 'New keys are verified with the provider before saving; invalid ones aren’t saved. You can paste the name of a newly released model. Get keys from {links}; for OpenAI-compatible, enter the base URL your provider gives you (e.g. OpenRouter’s https://openrouter.ai/api/v1). Keys are stored encrypted on the server; this page only shows the last four characters',
  '、': ', ',

  // ─── 備份 ───
  '下載備份': 'Download backup',
  '一個 zip 檔：全部文章的資料（資料夾、標籤、筆記、閱讀進度）、重點、每篇文章的 HTML、文章裡的圖片，以及一份可以直接用瀏覽器打開的目錄 index.html。檔案是一邊產生一邊下載，下載途中請不要關掉分頁': 'One zip file: data for every article (folder, tags, notes, reading progress), highlights, each article’s HTML, the images in the articles, and an index.html you can open in a browser. The file is generated while it downloads, so keep the tab open until it finishes',
  '下載 {name} 的完整備份（含 {n} 張圖片，約 {size}）': 'Download full backup of {name} ({n} {n|image|images}, about {size})',
  '只要文字（不含圖片）': 'Text only (no images)',
  '備份紀錄 →': 'Backup history →',
  '{s} 秒': '{s}s',
  '{m} 分 {s} 秒': '{m}m {s}s',
  '{h} 小時 {m} 分': '{h}h {m}m',
  '文章 HTML': 'Article HTML',
  '收尾': 'Finishing',
  '圖片': 'Images',
  '資料表': 'Tables',
  '進行中': 'Running',
  '成功': 'OK',
  '失敗': 'Failed',
  '對方中斷': 'Client aborted',
  '中斷': 'Interrupted',
  '本機增量備份': 'Local incremental backup',
  '下載 zip（只要文字）': 'Zip download (text only)',
  '下載 zip（含圖片）': 'Zip download (with images)',
  '階段：{p}': 'Phase: {p}',
  '最後處理：{f}': 'Last item: {f}',
  '最後更新：{at}': 'Last update: {at}',
  '沒有結束紀錄：伺服器在這裡被中止（下載途中重新部署、超過 CPU 或記憶體上限），或連線被切斷': 'No end record: the server was stopped here (redeployed mid-download, or CPU / memory limit exceeded), or the connection was cut',
  '下載的那一端中斷了（關掉分頁、取消下載、網路斷線或電腦睡眠）': 'The downloading side went away (tab closed, download cancelled, network dropped or computer asleep)',
  '今天': 'today',
  '{n} 天前': '{n} {n|day|days} ago',
  '還沒有': 'None yet',
  '本機增量備份已經超過 {n} 天沒有成功，請檢查每天的排程': 'No successful local incremental backup for more than {n} days — check the daily schedule',
  '還沒有成功的本機增量備份紀錄': 'No successful local incremental backup on record yet',
  '上次成功的本機增量備份': 'Last successful local backup',
  '文章 {d} 篇、檔案 {b} 個；這次下載 {n} 個（{size}）': '{d} articles, {b} files; {n} downloaded this run ({size})',
  '上次成功的下載 zip': 'Last successful zip download',
  '進度': 'Progress',
  '已寫入': 'Written',
  '已下載': 'Downloaded',
  '{n} 個檔、{size}': '{n} {n|file|files}, {size}',
  '已經跑了': 'Running for',
  '{at} 開始': 'started {at}',
  '最後回報': 'Last report',
  '{s} 秒前': '{s}s ago',
  '正在處理': 'Working on',
  '這一頁每 10 秒自動更新。超過 5 分鐘沒有回報會改列為中斷': 'This page refreshes every 10 seconds. A run with no report for more than 5 minutes is shown as interrupted',
  '磁碟沒有掛載': 'disk not mounted',
  '第二份': 'Second copy',
  '未同步': 'Not synced',
  '同步第二份': 'Syncing second copy',
  '第二份備份（{path}）沒有同步：{why}。磁碟掛載後排程會自動補': 'The second copy ({path}) was not synced: {why}. The schedule will catch up once the disk is mounted',
  '被覆蓋前保留的舊版：{n} 個（{size}）': 'Old versions kept before overwrite: {n} ({size})',
  '本機增量備份與下載 zip 的狀態與紀錄': 'Status and history of local incremental backups and zip downloads',
  '下載 zip 的狀態與紀錄': 'Status and history of zip downloads',
  '狀態': 'Status',
  '歷史': 'History',
  '開始': 'Started',
  '種類': 'Type',
  '結果': 'Result',
  '檔案': 'Files',
  '大小': 'Size',
  '耗時': 'Duration',
  '本機增量備份的檔案與大小是這次實際下載的量（沒變的不重抓）。失敗、中斷的列點一下結果可以看停在哪裡': 'For local incremental backups, files and size are what this run actually downloaded (unchanged files are skipped). Click the result of a failed or interrupted row to see where it stopped',
  '還沒有備份紀錄': 'No backup history yet',
  '失敗、中斷的列點一下結果可以看停在哪裡': 'Click the result of a failed or interrupted row to see where it stopped',
  '備份 · JReader': 'Backup · JReader',
  '← 目錄': '← Index',
  '原文': 'Original',
  '{name} 的 JReader 備份': 'JReader backup of {name}',
  '{n} 篇　·　備份時間 {at}': '{n} {n|article|articles}  ·  backed up {at}',

  // ─── OAuth 同意頁（MCP）───
  '發行者：': 'Publisher: ',
  '這個應用程式是自行註冊的，名稱沒有經過驗證。': 'This app registered itself; its name hasn’t been verified.',
  '授權會交給<strong>這台電腦上的程式</strong>。只有在你剛從那個程式發起連線時才允許。': 'Authorization will go to <strong>a program on this computer</strong>. Only allow it if you just started connecting from that program.',
  '允許「{name}」連接 JReader？': 'Allow “{name}” to connect to JReader?',
  '允許後，它可以：': 'If you allow it, it can:',
  '搜尋、閱讀你存的所有文章、重點與筆記': 'Search and read all your saved articles, highlights and notes',
  '替文章加標籤（不會移除既有標籤）': 'Add tags to articles (existing tags are never removed)',
  '在文章筆記後面加字（不會修改或刪除既有內容）': 'Append to article notes (existing content is never changed or deleted)',
  '它不能搬資料夾、刪除文章或改閱讀進度。授權結果會送到 <strong>{host}</strong>。': 'It can’t move folders, delete articles or change reading progress. The authorization result will be sent to <strong>{host}</strong>.',
  '拒絕': 'Deny',
  '允許': 'Allow',
  '無法授權': 'Couldn’t authorize',
  '請回到 AI 那邊重新連線。': 'Go back to the AI app and connect again.',
  '需要登入': 'Sign-in required',
  '請先登入 JReader 再回來授權。': 'Sign in to JReader first, then come back to authorize.',
  '授權 JReader': 'Authorize JReader',

  // ─── API 錯誤訊息（JRead 會把 detail 顯示在錯誤提示裡）───
  '這支端點只收 token': 'This endpoint only accepts tokens',
  '只有管理員能用': 'Admins only',
  '帳號已停用': 'Account disabled',
  'domain 格式不對': 'Invalid domain',
  'updatedAfter 格式不對': 'Invalid updatedAfter',
  'pageCursor 不對': 'Invalid pageCursor',
  '需要 JSON body': 'JSON body required',
  '不支援的 location': 'Unsupported location',
  '必須是 0 到 1 的數字': 'Must be a number from 0 to 1',
  '必須是字串': 'Must be a string',
  '最多 {n} 字': 'At most {n} characters',
  '只接受 true': 'Only true is accepted',
  '沒有可更新的欄位（支援 location、reading_progress、notes、opened）': 'No fields to update (supported: location, reading_progress, notes, opened)',
  'JReader 的 v3/save 只用來建立重點（要帶 parent_id）。存文章請用 POST /api/v1/save': 'JReader’s v3/save only creates highlights (parent_id required). To save articles, use POST /api/v1/save',
  '重點文字不可為空': 'Highlight text can’t be empty',
  'parent_id 對應的文件不存在': 'No document matches parent_id',
  '伺服器還沒設定加密金鑰（GEMINI_KEY_SECRET）': 'The server has no encryption key yet (GEMINI_KEY_SECRET)',
  'body 要是 JSON': 'Body must be JSON',
  'provider 要是 gemini / claude / openai / compatible': 'provider must be gemini / claude / openai / compatible',
  'base_url 要是 https 網址': 'base_url must be an https URL',
  'OpenAI 相容要有 base_url': 'OpenAI-compatible needs base_url',
  'question 要是 1–{n} 字': 'question must be 1–{n} characters',
  'history 格式不對或太長': 'history is malformed or too long',
  '沒有 AI API key：JRead 設定頁填入，或在 JReader 總覽頁設定': 'No AI API key: enter one in JRead Settings, or set it on the JReader overview page',
  'OpenAI 相容服務要有 https 的 base URL 與模型名': 'OpenAI-compatible services need an https base URL and a model name',
  '這篇沒有內文': 'This article has no content',
  'kind 要是 text 或 ai': 'kind must be text or ai',
  'q 要是 1–{n} 字': 'q must be 1–{n} characters',
  // ─── Wallabag 相容 API、EPUB（src/wallabag.ts、src/epub.ts）───
  'token 不對或已撤銷': 'Token is invalid or revoked',
  '只支援 grant_type=password': 'Only grant_type=password is supported',
  '密碼要填 JReader 的 API token': 'The password must be a JReader API token',
  '（圖片太大，沒有收進這本 EPUB）': '(Image too large; not included in this EPUB)',
};

// 英文月份縮寫（月折線圖的標籤）
export const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
