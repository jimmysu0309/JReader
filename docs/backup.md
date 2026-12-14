[English](backup.en.md) | **繁體中文**

# 備份與還原

JReader 的資料在兩個地方：D1（文章資料、標籤、重點、筆記、進度、帳號）與 R2（文章 HTML、圖片、上傳的檔案）。`tools/backup` 把兩邊都複製到你自己的電腦，並且可以還原到另一台 JReader。

指令都在專案根目錄執行。工具從環境變數或根目錄的 `.env` 讀連線設定：

```
JREADER_URL=https://<你的 JReader 網址>
JREADER_TOKEN=<管理員的 API token>
```

架設時產生的 `.env.production` 就有這兩行，複製成 `.env` 即可（兩個檔都在 `.gitignore`）。備份端點只收管理員的 token。

## 有哪幾層保護

| 層 | 在哪裡 | 擋得住 | 擋不住 |
|---|---|---|---|
| D1 Time Travel | Cloudflare，自動 | 資料庫 30 天內被改壞或誤刪 | R2 的檔案；超過 30 天；Cloudflare 帳號出事 |
| 本機增量備份 | `~/JReader-backups` | 資料庫＋R2 全部檔案；檔案被改壞（舊版留著） | 這台電腦壞掉 |
| 第二份（選用） | 你指定的另一顆磁碟 | 這台電腦壞掉 | 那顆磁碟也壞掉 |
| 下載 zip | 管理頁手動下載 | 給人看的離線副本（單一帳號） | 不能還原回 JReader |

搜尋索引與語意搜尋的向量不備份，還原後從文章重建。

## 備份

```bash
node tools/backup/index.mjs backup     # 備份一次（增量：沒變的檔案不重抓）
node tools/backup/index.mjs list       # 列出備份
```

第一次會下載全部檔案；之後只抓有變動的。備份資料夾：

```
~/JReader-backups/
  blobs/              R2 的全部檔案，每個檔只留最新版
  snapshots/<時間>/   每次備份一份資料表快照＋manifest.json（最後才寫；沒有＝那次沒備份完）
  versions/<時間>/    那一次備份覆蓋掉的舊檔，還原舊備份時用
  logs/               排程執行的紀錄
```

快照 30 天內全留，更早的每週只留最後一份。

選用的環境變數：

| 變數 | 用途 |
|---|---|
| `JREADER_BACKUP_DIR` | 備份放哪（預設 `~/JReader-backups`） |
| `JREADER_BACKUP_MIRROR` | 第二份的位置，例如外接硬碟或 NAS 上的 `/Volumes/<磁碟>/JReader-backups`。每次備份成功後同步過去；磁碟沒掛載就跳過，下次自動補 |

不要把 `JREADER_BACKUP_DIR` 直接設在網路磁碟上：每次備份要讀寫幾萬個小檔，會非常慢。備份放本機，再用 `JREADER_BACKUP_MIRROR` 同步第二份。

### 每天自動備份（macOS）

```bash
tools/backup/scheduled.sh install      # 安裝排程：每天 03:00 備份一次
tools/backup/scheduled.sh status       # 上次成功時間、排程有沒有載入
tools/backup/scheduled.sh run          # 現在就跑一次
tools/backup/scheduled.sh uninstall
```

排程實際執行的是 `install` 複製到 `~/Library/Application Support/JReader-backup/` 的那一份（連同 `.env`）。**改了 `tools/backup/`、換了 token、或改了備份位置之後要重跑 `install`。** 失敗或超過 3 天沒有成功會跳 macOS 通知。

其他系統請用自己的排程工具（cron、systemd timer、工作排程器）每天跑一次 `node tools/backup/index.mjs backup`。

每次備份的結果也會回報給伺服器，管理頁的「備份」頁（`/admin/backups`）看得到。

## 還原

還原只能寫進**空的** JReader，避免蓋掉現有資料。先照 [`SETUP.zh-TW.md`](SETUP.zh-TW.md) 架好一台新的（做到 migration 與 token 即可），然後：

```bash
node tools/backup/index.mjs list
node tools/backup/index.mjs restore <備份名稱> --to https://<新的 JReader 網址>
```

- 目標的 token 與來源不同時，設 `JREADER_RESTORE_TOKEN`
- 中途斷掉：同一行加 `--resume` 接著做
- 資料都還原了、只差搜尋索引：`node tools/backup/index.mjs reindex <備份名稱> --to <網址>`
- 還原舊的備份時，工具會依那次備份的紀錄從 `versions/` 挑出每個檔當時的版本
- 有設語意搜尋的話，還原後跑 `node tools/embed-all.mjs` 重算向量（Workers AI 計費）

想先確認備份真的能用，可以還原到本機：`npm run db:migrate:local`、`npm run dev`，再 `restore <備份名稱> --to http://127.0.0.1:8787`。

### 只救一篇文章

文章改壞時先試文章資訊裡的「復原上一版」「回到原文」（伺服器替每篇留了這兩份）。不行的話，從 `~/JReader-backups/blobs/html/<文章 id>.html`（或 `versions/<時間>/` 裡的舊版）取出檔案，用備份端點放回去：

```bash
set -a; . ./.env; set +a
curl -X PUT -H "Authorization: Token $JREADER_TOKEN" --data-binary @<那個檔> \
  "$JREADER_URL/api/v1/backup/blob?key=html/<文章 id>.html"
```

### 資料庫被改壞（30 天內）

用 Cloudflare 的 D1 Time Travel 把資料庫倒回某個時間點，不需要動到本機備份：

```bash
npx wrangler d1 time-travel info jreader -c wrangler.production.jsonc
npx wrangler d1 time-travel restore jreader --timestamp=<時間> -c wrangler.production.jsonc
```

這會把整個資料庫倒回去，那個時間點之後存的文章紀錄會消失（R2 裡的檔案還在）。動手前先跑一次 `backup`。

## 備份裡沒有的東西

重建整台伺服器時，除了程式碼與備份，還需要這些（都不在備份裡）：

- `wrangler.production.jsonc`（你的資源 ID 與網域）與 `.env.production`（token）：自己另外保存一份
- Worker 的 secret：`API_TOKEN_HASH` 可以從 token 重算；`GEMINI_KEY_SECRET` 遺失的話，各帳號存在伺服器的 AI key 要重新輸入
- Cloudflare Access 的應用程式與政策：照 SETUP 第 7 步重設
- MCP 的 OAuth 授權（存在 KV）：各個 AI 工具重新連線一次即可
