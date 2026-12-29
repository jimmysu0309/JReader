# JReader 存文章 API（v1）

> 實作在 `src/api.ts` 的 `save`，測試在 `tests/save.test.ts`。下面標「實作差異」的地方以程式為準。

## 為什麼不沿用 Readwise 的 `v3/save`

讀取、搬資料夾、畫重點、閱讀進度沿用 Readwise 相容 API（JRead 已經有現成程式碼）。**存文章則另開獨立端點**，原因是 JRead 為了遷就 Readwise 的 save 累積了一堆繞路，自己的後端不需要繼承：

| JRead 現在的繞路 | 原因（Readwise 的限制） | JReader 的做法 |
|---|---|---|
| `should_clean_html` 一般頁開、翻譯頁關 | 開了才會改寫圖片走 imgproxy；但開了會重新解析、翻譯頁譯文被丟掉 | **JRead 抽出的 HTML 就是最終內容**，伺服器只做安全過濾，不重新解析 |
| 翻譯頁把內文圖內嵌成 `data:` URI（48K → 727K，送出 40–45 秒） | raw HTML 模式不改寫圖片，防盜連站會破圖 | 伺服器存檔後自己帶來源站 Referer 把圖抓到 R2，JRead 不必內嵌 |
| raw 模式強制補 author / title | Readwise 驗證規則 | 兩欄都選填 |
| 送 `language` 擋自動偵測誤判成 ko | Readwise 語言偵測器 | 照存 JRead 給的值，伺服器不猜 |
| 送出逾時訂到 90 秒 | Readwise 處理大 payload 慢 | 收到就回應，圖片鏡像與 Raindrop 同步改在背景做 |

## 端點

```
POST /api/v1/save
Authorization: Token <token>
Content-Type: application/json
```

### Request body

| 欄位 | 型別 | 必填 | 說明 |
|---|---|---|---|
| `url` | string | ✅ | 文章網址，http/https。翻譯頁傳**原文網址**（JRead 的 `findOriginalArticleUrl` 已經在做） |
| `html` | string | | JRead 抽出的乾淨主文。**沒帶 = 伺服器自己抓網頁解析**（JReader 網頁「+」貼網址時） |
| `title` | string | | |
| `author` | string | | |
| `site_name` | string | | 沒帶就用網域 |
| `published_date` | string | | ISO 8601 |
| `image_url` | string | | 封面圖。沒帶而 `html` 裡有圖：伺服器用內文第一張夠格的圖補（規則見 `src/html.ts` 的 `leadImageUrl`） |
| `summary` | string | | JRead 的 Gemini 摘要 |
| `language` | string | | 例如 `zh-TW` |
| `is_translated` | boolean | | 譯文頁（Shinkansen 翻譯過的頁面） |
| `tags` | string[] | | 新建時設標籤；`replace` 時整組換掉原有的 |
| `add_tags` | string[] | | 只補上還沒有的標籤、原有的不動。新建時與 `tags` 併在一起；`replace` 時補進去；已存在而沒帶 `replace` 時不處理 |
| `location` | `new` \| `later` \| `archive` | | 預設 `new`（Inbox） |
| `replace` | boolean | | 網址已存在時是否用這次的內容覆蓋，預設 `false` |
| `source` | string | | `jread-extension` / `web`，只用於記錄 |

### Response

| 狀態 | 情境 | body |
|---|---|---|
| `201` | 新建，且有帶 `html` | `{ id, url, location, status: "ready" }` |
| `202` | 新建，只有網址，伺服器在背景抓 | `{ id, url, location, status: "processing" }` |
| `200` | 網址已存在 | `{ id, url, location, status, existed: true, replaced }` |
| `400` | `{ error: "INVALID_URL" \| "INVALID_PAYLOAD" }` | |
| `401` | `{ error: "AUTH" }` | |
| `413` | `{ error: "TOO_LARGE" }`，上限 10MB | |

**實作差異**：沒有限流，不會回 `429`（個人使用的量級不需要）；只帶網址時一律先回 `202`，抓到 PDF 等非 HTML 是在背景把文件標成 `failed`（錯誤 `UNSUPPORTED_TYPE`），不是同步回 `400`。

錯誤代碼刻意對齊 JRead 現有的分類（`AUTH` / `NETWORK` / `TIMEOUT` / `RATE_LIMIT` / `INVALID_PAYLOAD`），既有的 toast 文案可以直接用。

## 伺服器行為

1. **去重**：網址正規化後比對（去掉 `utm_*`、`fbclid` 這類追蹤參數和 `#hash`）。已存在且沒帶 `replace` → 回 `200`，內容不變（與 Readwise 語意相同）。帶 `replace: true` → 換內容，但保留重點、標籤、閱讀位置。換掉之前目前的內容會存成上一版（還沒有原文版本時同時存成原文），之後可以用 `POST /api/v1/documents/:id/versions/previous/restore` 復原。重點在新內容找不到原文時標記為「失去定位」，**不刪除**。同一網址在垃圾桶時再存＝從垃圾桶救回（回 `201`、帶 `restored: true`，有帶 HTML 就換內容）。
2. **安全過濾**：移除 script、style、iframe、`on*` 事件屬性、`javascript:` 網址。規則和 JRead 的 `sanitizeHtml` 一致。
3. **只有網址時**：Worker 抓網頁 → 用 Readability 抽主文 → 更新文件 → 狀態改 `ready`。抓不到（付費牆、需登入）時狀態改 `failed`，文件仍留在 Inbox，至少保有網址和標題。
4. **背景工作**（走 Cloudflare Queues，失敗會自動重試）：
   - 圖片鏡像：每張外部 `<img>` 帶 `Referer: <來源站>` 抓進 R2，HTML 改寫成 `/img/<檔名>`（`src/images.ts`）。抓不到的圖保留原網址。**實作差異**：`data:` 圖片原樣保留、不拆成 R2 檔
   - Raindrop：新建文件時（`replace` 不算）呼叫 Raindrop API 建書籤（要設 `RAINDROP_TOKEN`，`src/raindrop.ts`）。
5. **計量估算**：一般文章 6–54K，翻譯頁以後不必內嵌圖片，送出量應降回同一量級；圖片放 R2（免費額度 10GB）。

## 驗證 token

```
GET /api/v1/auth → 204（有效）/ 401
```

供 JRead options 頁的「驗證」按鈕使用，與 Readwise `v2/auth` 同形。

## 存文章的入口（只有兩個）

| 入口 | 內容 | 打哪支 |
|---|---|---|
| **JRead 擴充**（Chrome / Firefox / Safari，含 iOS Safari） | JRead 抽好的乾淨 HTML | `POST /api/v1/save`（帶 `html`，`source: "jread-extension"`） |
| **JReader 網頁的「+」** | 只貼網址 | `POST /api/v1/save`（只帶 `url`，`source: "web"`，伺服器自己抓網頁解析） |

JRead 擴充在 `storageService` 新增第三個服務 `jreader`（`popup-core` 的服務抽象層本來就為多服務設計）。讀取、重點、進度走 Readwise 相容端點，base URL 換成 JReader 的。

## PDF

這支端點只收 HTML 或網址。伺服器在背景抓網址時遇到 PDF（`Content-Type: application/pdf`）會把文件標成 `failed`（`UNSUPPORTED_TYPE`）。要存 PDF、Markdown 或純文字檔，用上傳端點 `POST /api/v1/upload`（`src/upload.ts`）。
