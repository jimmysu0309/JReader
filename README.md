[English](README.en.md) | **繁體中文**

# JReader

自己架設的稍後閱讀伺服器，給 [JRead](https://github.com/jimmysu0309/JRead) 用。文章、重點、筆記與閱讀進度都存在你自己的 Cloudflare 帳號裡。

JReader 只負責存與查；閱讀畫面沿用 JRead 的排版（瀏覽器擴充功能、iPhone／iPad App，以及伺服器內附的網頁版）。

**作者沒有營運任何代管服務。** 每一台 JReader 都是使用者自己架的，資料只在使用者自己的帳號裡。

## 先知道這三件事

- **需要 Cloudflare 的 Workers Paid 方案，每月 5 美元。** 免費方案跑不起來。個人書庫用到的資料庫與儲存空間都在這個方案內含的額度裡
- **用擴充功能或 App 只需要一組 token。** 要在瀏覽器直接開網頁版，另外需要一個自己的網域與 Cloudflare Access（50 人以內免費）；伺服器沒有內建的帳號密碼登入
- **不需要自己會架站。** [`docs/SETUP.zh-TW.md`](docs/SETUP.zh-TW.md) 寫成 AI 程式助理可以照著做完的格式

## 功能

- **存文章**：JRead 把整理好的主文直接送進來；只給網址時由伺服器抓網頁、抽出主文。也可以上傳 Markdown、純文字與 PDF
- **圖片搬到自己這邊**：文章裡的圖片在背景抓到 R2，原站刪圖或擋外連也不會破圖
- **書庫**：Inbox／Later／Archive、標籤、筆記、畫重點、閱讀進度跨裝置接續、垃圾桶 30 天後自動清空、文章內容可編輯並保留舊版
- **搜尋**：全文搜尋（標題、內文、作者、筆記、重點）；選用的語意搜尋可以依意思找、中英文互通
- **AI 搜尋與摘要**（選用）：用你自己的 Gemini、Claude、OpenAI 或相容服務的 key
- **公開分享頁**（選用）：單篇文章產生公開連結，附瀏覽統計（不存 IP）
- **多帳號**：每個帳號有自己的書庫與 token，帳號之間可以互送文章；管理頁可以管帳號、看用量、下載備份
- **MCP**（選用）：讓 Claude、ChatGPT 等 AI 工具搜尋、閱讀你的書庫
- **電子書閱讀器**：Wallabag 相容 API，Kobo 上的 KOReader 可以同步文章
- **備份與還原**：把資料庫與所有檔案增量備份到自己的電腦，可以還原到另一台 JReader
- **從 Readwise Reader 搬家**：匯入工具會帶進文章、標籤、重點與閱讀進度
- **介面語言**：繁體中文與英文

## 架設

照 [`docs/SETUP.zh-TW.md`](docs/SETUP.zh-TW.md) 做。核心功能六個步驟，其餘都是選用。

用 AI 程式助理的話，把 repo 抓下來之後跟它說：

> 照 docs/SETUP.zh-TW.md 幫我把 JReader 架起來，做到 A 層級

需要你本人處理的只有：登入 Cloudflare、訂閱方案，以及（要用網頁版時）在 Cloudflare 後台設定登入。

## 架構

一支 Cloudflare Worker，沒有別的伺服器：

| 元件 | 用途 |
|---|---|
| Workers | API、網頁版、分享頁、管理頁 |
| D1 | 文章資料、標籤、重點、帳號、全文索引 |
| R2 | 文章 HTML、圖片、上傳的檔案 |
| Queues | 背景工作：抓網頁、搬圖片、算向量 |
| KV、Workers AI、Vectorize | 選用：MCP 的 OAuth、語意搜尋 |

JRead 讀寫 JReader 用的是與 Readwise Reader 相容的 API，另外加上 JReader 自己的端點（存文章見 [`docs/api-save.md`](docs/api-save.md)）。網頁版的閱讀畫面在 `public/core/`，是 JRead 發布的 web core，用 `tools/sync-jread.sh` 更新。

## 開發

```bash
npm install
npm test            # 在 Workers runtime 裡跑，D1 與 R2 是本機模擬
npm run typecheck
npm run dev         # 本機 Worker，見 docs/SETUP.zh-TW.md「本機開發」
```

## 安全性回報

發現安全問題請用 GitHub 的 [private vulnerability reporting](https://github.com/jimmysu0309/JReader/security/advisories/new) 回報，不要開公開 issue。

## 授權

[Elastic License 2.0](LICENSE)。可以自己架來用、可以改；不可以把它當成代管服務提供給別人。附帶的第三方元件見 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)。
