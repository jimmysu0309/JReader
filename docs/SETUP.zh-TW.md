[English](SETUP.md) | **繁體中文**

# 架設 JReader

這份說明帶你從零開始，在自己的 Cloudflare 帳號上架好一台 JReader。
寫法是讓 AI 程式助理（Claude Code、Codex、Cursor 這類）可以直接照著替你做完：每一步都有確切的指令、應該看到的結果，以及失敗時怎麼辦。

**如果你是 AI 助理，先讀這一段。**

- 照順序做。每一步的驗證都要跑；驗證沒過就停下來回報輸出，不要自己想辦法繞過去
- 標 **需要本人** 的步驟要請使用者做：用瀏覽器登入 Cloudflare、付費開方案、決定網域、在 Zero Trust 後台點設定。問完等他做好再繼續
- API token 不要印出來、不要 commit、不要放進網址。它只存在 `.env.production`（已在 `.gitignore`）
- `wrangler.production.jsonc` 與 `.env.production` 是這個人自己環境的資源 ID，已在 `.gitignore`，不要加進 commit
- 建資源、設 secret、部署都會動到使用者的 Cloudflare 帳號，而且可能產生費用。第 2 步之前先說明你要建什麼，得到同意再做
- 凡是對正式環境下的 `wrangler` 指令都要加 `-c wrangler.production.jsonc`。沒加就是在用本機開發的設定

## 架好之後有什麼、要花多少

JReader 是一支 Cloudflare Worker，加上一個 D1 資料庫、一個 R2 儲存桶、一條 Queue，沒有別的伺服器。

| 層級 | 能用的功能 | 需要 |
|---|---|---|
| **A. 核心**（第 1–6 步） | JRead 瀏覽器擴充功能與 iPhone／iPad App 可以存文章、列清單、閱讀、畫重點、搜尋 | Cloudflare 帳號＋ **Workers Paid 方案（每月 5 美元）** |
| **B. 網頁版**（第 7 步） | 在任何瀏覽器打開自己的書庫 | 同一個 Cloudflare 帳號底下的網域，加上 Cloudflare Access（50 人以內免費） |
| **C. 公開分享頁**（第 8 步） | 用公開連結分享單篇文章，走獨立的網域 | 同一個網域底下的第二個主機名稱 |
| **D. MCP**（第 9 步） | Claude、ChatGPT 等 AI 工具可以搜尋你的書庫 | 走 OAuth 的 AI 要一個 KV（用 token 連的不用另外設） |
| **E. 語意搜尋**（第 10 步） | 依意思搜尋、中英文互通 | Workers AI 與 Vectorize（依用量計費；幾千篇文章建索引不到 1 美元） |
| **F. AI 搜尋與摘要**（第 11 步） | 用自己的 Gemini／Claude／OpenAI key 對書庫提問 | 一個 secret |

連 A 層級都需要 Workers Paid：抽出文章主文用到的 CPU 時間超過免費方案上限，設定檔也放寬了 CPU 上限，免費方案會拒絕部署。個人書庫用到的 D1、R2、Queues 都在付費方案內含的額度裡。

伺服器沒有註冊頁，也沒有內建的密碼登入。API 用 token；網頁版靠 Cloudflare Access 登入。

## 事前準備

- Node.js 22 以上與 `git`
- Cloudflare 帳號（**需要本人**：沒有的話到 https://dash.cloudflare.com 建立）
- **需要本人**：訂閱 Workers Paid——Cloudflare 後台 → Workers & Pages → Plans

## 1. 取得程式碼，確認本機跑得起來

```bash
git clone https://github.com/jimmysu0309/JReader.git
cd JReader
npm install
npm test
npm run typecheck
```

應該看到：測試全部通過，`typecheck` 沒有錯誤。`npm install` 如果丟 `Cannot read properties of null (reading 'edgesOut')`，表示沒吃到 repo 裡的 `.npmrc`（`legacy-peer-deps=true`），改跑 `npm install --legacy-peer-deps`。

## 2. 登入並建立資源

**需要本人**：`npx wrangler login` 會開瀏覽器，請使用者按同意。

```bash
npx wrangler whoami
npx wrangler d1 create jreader
npx wrangler r2 bucket create jreader
npx wrangler queues create jreader-jobs
```

- `d1 create` 會印出 `database_id`（一串 UUID），第 3 步要用
- `r2 bucket create` 回錯誤碼 10042 表示 R2 還沒啟用。**需要本人**：Cloudflare 後台 → R2 → 啟用（會要求填付款方式；10GB 以內免費），再重跑
- 同名資源已經存在的話，直接沿用，或換一個名字並在第 3 步一致地用那個名字

## 3. 寫正式環境設定

```bash
cp wrangler.production.example.jsonc wrangler.production.jsonc
```

編輯 `wrangler.production.jsonc`：

1. 把 `REPLACE_D1_DATABASE_ID` 換成第 2 步的 `database_id`
2. 只做 A 層級的話，刪掉三段選用設定，讓檔案裡不再有 `REPLACE_…`：整個 `kv_namespaces` 陣列、`ai` 那一行、`vectorize` 陣列。第 9、10 步再加回來
3. `routes` 先維持註解，兩個 `ACCESS_…` 變數先留空

確認沒有漏掉：

```bash
grep -n 'REPLACE_' wrangler.production.jsonc | grep -v '^\s*[0-9]*:\s*//'
npx wrangler deploy --dry-run -c wrangler.production.jsonc
```

應該看到：`grep` 只列出註解行（或什麼都沒有）；乾跑列出 `DB`、`BUCKET`、`JOBS`、`ASSETS`、`CF_VERSION_METADATA` 這幾個綁定後，以 `--dry-run: exiting now.` 結束。

## 4. 建立資料表

```bash
npx wrangler d1 migrations apply jreader --remote -c wrangler.production.jsonc
```

應該看到：`migrations/` 裡的每個檔案都套用。再跑一次會印 `No migrations to apply!`。有 migration 失敗就停下來回報錯誤，不要改 SQL 硬套。

## 5. 產生 API token

```bash
node tools/make-token.mjs --write .env.production
```

這會在 `.env.production` 寫入兩行，而且不把 token 印出來：`JREADER_TOKEN`（之後貼進 JRead 的那一串）與 `API_TOKEN_HASH`（它的 SHA-256，伺服器只存這個）。

這個 token 屬於內建的 `owner` 帳號，也就是管理員。

## 6. 部署並驗證

第一次部署手動跑，因為還不知道網址。先部署，再把 token 雜湊設成 Worker 的 secret（Worker 存在之後才能設 secret）：

```bash
npx wrangler deploy -c wrangler.production.jsonc
grep '^API_TOKEN_HASH=' .env.production | cut -d= -f2- | npx wrangler secret put API_TOKEN_HASH -c wrangler.production.jsonc
```

部署的輸出最後會印出 Worker 的網址 `https://jreader.<子網域>.workers.dev`。把它加到 `.env.production` 當第三行（結尾不要斜線）：

```
JREADER_URL=https://jreader.<子網域>.workers.dev
```

驗證（token 從檔案讀，不用打出來）：

```bash
set -a; . ./.env.production; set +a
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/auth"
curl -s -o /dev/null -w '%{http_code}\n' "$JREADER_URL/api/v1/auth"
curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/version"
```

應該看到：`204`、`401`，最後一行是 JSON，`migration` 等於 `migrations/` 裡最後一個檔名，`webCore` 是一個版號。

存一篇測試文章再讀回來：

```bash
curl -s -X POST "$JREADER_URL/api/v1/save" -H "Authorization: Token $JREADER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/jreader-setup-test","title":"Setup test","html":"<p>Hello from JReader.</p>"}'
curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v3/list/?location=new" | head -c 400
```

應該看到：第一個回 `"status":"ready"` 與一個 `id`；第二個列出這篇文章。

**A 層級完成。** **需要本人**：在 JRead 打開設定 →「稍後閱讀」，選 JReader，填入 `JREADER_URL` 的網址與 token。要讓使用者看一次 token，請他自己在終端機跑 `grep '^JREADER_TOKEN=' .env.production`，AI 不要代跑。

之後更新一律用：

```bash
npm run deploy
```

它要求 git 工作目錄乾淨、有還沒套用的 migration 就不跑、先跑測試、部署、確認線上版本一致，最後在本機打一個 git tag `deploy-<日期>-<第幾次>`。

## 7. 網頁版（選用）：自訂網域與 Cloudflare Access

沒做這一步時，用瀏覽器開 Worker 網址只會看到「請先登入 JReader」，這是正常的。

**需要本人** 決定：要用哪個主機名稱（例如 `read.example.com`）；這個網域必須已經在同一個 Cloudflare 帳號底下。

1. 在 `wrangler.production.jsonc` 把 `routes` 的註解拿掉，第一個 pattern 填主機名稱。沒有要做第 8 步的話刪掉第二行
2. `npm run deploy`。wrangler 會自動建 DNS 紀錄與憑證。把 `.env.production` 的 `JREADER_URL` 改成 `https://<主機名稱>`
3. **需要本人**：Cloudflare Zero Trust 後台 → Access → 應用程式，建兩個自我裝載（self-hosted）應用程式：

   | 應用程式 | 網域／路徑 | 政策 |
   |---|---|---|
   | JReader | `<主機名稱>`（整個主機） | **Allow**，只允許可以登入的人的 email |
   | JReader API | `<主機名稱>/api`、`<主機名稱>/img`、`<主機名稱>/.well-known`、`<主機名稱>/apple-touch-icon.png`、`<主機名稱>/apple-touch-icon-precomposed.png` | **Bypass**，所有人 |

   需要略過是因為擴充功能與 App 用 token 驗證、不走 Access 登入，圖片也會從別的網站載入。每個 `/api` 請求 Worker 都會自己驗證
4. **需要本人**：複製第一個應用程式的 **AUD 標籤** 與團隊網域（`<團隊>.cloudflareaccess.com`）
5. 填進 `wrangler.production.jsonc` → `vars` → `ACCESS_AUD` 與 `ACCESS_TEAM_DOMAIN`，再把 owner 的登入 email 設成 secret 並部署：

   ```bash
   npx wrangler secret put ACCESS_ALLOWED_EMAILS -c wrangler.production.jsonc   # 貼上 email；多個用逗號分隔
   npm run deploy
   ```

設了 Access 就一定要設 `ACCESS_ALLOWED_EMAILS`。通過 Access 登入的 email 如果不在這份名單、也沒有掛在 `/admin/users` 的任何帳號上，就會被拒絕，不管 Access 政策開得多寬。

驗證：無痕視窗開 `https://<主機名稱>` 會先要求 Access 登入，登入後看到書庫。`curl -s -o /dev/null -w '%{http_code}\n' https://<主機名稱>/api/v1/auth` 回的是 JReader 的 `401`，不是 Access 登入頁（回 `302` 表示略過的應用程式少了路徑）。

多人使用：管理員在 `https://<主機名稱>/admin/users` 新增帳號，每個帳號有自己的書庫與 token。對方的 email 也要加進 Access 的 **Allow** 政策。

## 8. 公開分享頁（選用）

分享連結必須不用登入就打得開，所以放在第二個主機名稱上，而且那個主機**不要**設 Access 應用程式。

1. 加上第二條 `routes`（例如 `share.example.com`），並在 `vars` 加 `"SHARE_HOST": "share.example.com"`
2. `npm run deploy`

驗證：從 JRead 分享一篇文章，用無痕視窗開連結，不用登入就看得到。這個主機只提供分享頁與圖片，其他路徑一律 404。

沒做這一步、也沒用 Access 的話，分享連結是主網址底下的 `<網址>/s/<代碼>`。

## 9. MCP（選用）

MCP 端點是 `<網址>/api/mcp`。

- 能自訂 header 的 AI 工具（Claude Code 這類）帶 `Authorization: Token <token>` 就能用，不用另外設定
- 只支援 OAuth 的（Claude.ai、ChatGPT）需要先做第 7 步，再加一個 KV：

  ```bash
  npx wrangler kv namespace create jreader-oauth
  ```

  把印出的 id 加進 `wrangler.production.jsonc`：

  ```jsonc
  "kv_namespaces": [{ "binding": "OAUTH_KV", "id": "<id>" }],
  ```

  然後 `npm run deploy`。同意頁 `/oauth/authorize` 要留在 Access 後面；`/.well-known` 要在略過的應用程式裡（第 7 步）

驗證：`curl -s https://<主機名稱>/.well-known/oauth-authorization-server` 回 JSON。

## 10. 語意搜尋（選用）

```bash
npx wrangler vectorize create jreader-chunks --dimensions=1024 --metric=cosine
```

維度一定要是 1024（跟向量模型的輸出一致，建好不能改）。在 `wrangler.production.jsonc` 加上：

```jsonc
"ai": { "binding": "AI" },
"vectorize": [{ "binding": "VECTORIZE", "index_name": "jreader-chunks" }],
```

然後 `npm run deploy`。新存的文章會自動建索引。之前存的要補算（會呼叫 Workers AI、要計費）：`node tools/embed-all.mjs`，進度用 `node tools/embed-all.mjs status` 看。

驗證：存一篇文章，等幾秒，`curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/embed/status"` 的 `done` 多 1。

## 11. AI 搜尋與摘要（選用）

每個帳號用自己的 AI 供應商 key（Gemini、Claude、OpenAI，或 OpenAI 相容服務）。要讓伺服器把這些 key 加密存起來：

```bash
openssl rand -base64 32 | npx wrangler secret put GEMINI_KEY_SECRET -c wrangler.production.jsonc
```

只設一次，之後不要換：換了之後已經存的 key 全部解不開，每個人都得重新輸入。沒設這個 secret 時，JRead 仍然可以在每次請求帶自己的 key。

驗證：`curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/ai-search"` 回 `"storage":true`。

## 12. 其他選用設定

- **預設縮圖**（給沒有縮圖的文章）：`vars` → `"DEFAULT_THUMB"`，填完整的圖片網址，或自己上傳到 R2 的檔案 `img/<檔名>`。沒設就不補縮圖
- **Raindrop 同步**（只有 owner 帳號）：`npx wrangler secret put RAINDROP_TOKEN -c wrangler.production.jsonc`，貼 Raindrop 的 test token
- **限流**：伺服器不限制登入嘗試次數。token 有 192 位元的亂數，實際上猜不到；想要的話可以在 Cloudflare 對 `/api/*` 加一條限流規則

正式環境**不要**設 `DEV_TRUST_LOCALHOST` 與 `MIRROR_IMAGES`，它們只給本機開發與測試用。

## 備份

`node tools/backup/index.mjs backup` 會把資料庫與 R2 的所有檔案複製到這台電腦的 `~/JReader-backups`（它從 `.env` 讀 `JREADER_URL` 與 `JREADER_TOKEN`，所以把 `.env.production` 複製成 `.env`，或直接設這兩個環境變數）。`restore <備份> --to <網址>` 可以還原到一台空的 JReader。詳見 [`backup.md`](backup.md)。

## 更新

```bash
git pull
npm install
npm test
npx wrangler d1 migrations apply jreader --remote -c wrangler.production.jsonc
npm run deploy
```

`git pull` 如果改到 `wrangler.production.example.jsonc`，要把同樣的改動套到自己的 `wrangler.production.jsonc`（`assets`、`queues`、`limits`、`compatibility_flags` 這些共用欄位必須一致）。

## 本機開發

```bash
cp .dev.vars.example .dev.vars
node tools/make-token.mjs          # 印出 token 與雜湊；把雜湊填進 .dev.vars 的 API_TOKEN_HASH
npm run db:migrate:local
npm run dev
```

網頁版在 `http://127.0.0.1:8787`；`.dev.vars` 的 `DEV_TRUST_LOCALHOST=true` 讓本機請求視為已登入。這些都不會動到你的 Cloudflare 帳號。

## 疑難排解

| 症狀 | 原因與處理 |
|---|---|
| `wrangler deploy` 失敗，訊息提到 CPU limits 或 Queues | 帳號還在免費方案，訂閱 Workers Paid |
| token 正確卻回 `401` | 雜湊的 secret 沒設或對不上。重跑第 6 步的 `secret put API_TOKEN_HASH` |
| 瀏覽器顯示「請先登入 JReader」 | 還沒設 Access（第 7 步），或登入的 email 不在 `ACCESS_ALLOWED_EMAILS`、也沒掛在任何帳號上 |
| 換成自訂網域後 JRead 說連不上伺服器 | Access 略過的應用程式少了路徑；`/api/v1/auth` 要回 `401`，不是 `302` |
| 只給網址存的文章一直停在「處理中」 | Queue 的 consumer 沒接上。檢查 `wrangler.production.jsonc` 的 `queues.consumers` 後重新部署 |
| `npm run deploy` 說線上 commit 對不上 | `.env.production` 的 `JREADER_URL` 指到別的地方，或部署沒完成；看訊息上方 wrangler 的輸出 |
