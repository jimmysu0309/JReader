-- 備份紀錄（2026-12-06；dashboard 有一頁顯示備份狀態和歷史，
-- 伺服器另外留備份的 log，中斷時可以回頭看 log 診斷，SPEC §18）
--
-- 每次備份一列，兩種來源：
--   zip   管理頁「下載備份」（src/admin.ts）：伺服器自己記開始、每隔一段的進度、結束
--   local 本機增量備份（tools/backup）：工具開始、每 500 個檔、結束各回報一次
-- status：running → ok / failed（有錯誤訊息）/ aborted（下載的人那邊斷線，伺服器寫不出去）。
-- 伺服器被硬切（部署、超過 CPU / 記憶體上限）時沒有機會寫結束紀錄：status 停在 running、updated_at 不再前進，
-- 讀的時候超過 STALE_MS 沒更新就當「中斷」（src/backup-log.ts），停在哪裡看 phase / files / bytes / last_item。
-- 只留最近 KEEP 筆。不進備份（tools/backup TABLES 沒有它）：是維運紀錄，不是文章資料
CREATE TABLE backup_runs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('zip', 'local')),
  user_id TEXT NOT NULL,        -- zip：被備份的帳號；local：執行工具的 token 所屬帳號
  actor_id TEXT,                -- 誰按的下載（管理員可以下載別人的）
  status TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'aborted')),
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,     -- 最後一次進度更新
  finished_at TEXT,
  phase TEXT,                   -- 做到哪個階段（documents / highlights / images / finish；local：tables / blobs）
  files INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  last_item TEXT,               -- 最後處理的檔案
  error TEXT,
  detail TEXT                   -- JSON：zip＝{ images, commit }；local＝{ snapshot, tables, blobs, downloaded, source… }
);
CREATE INDEX backup_runs_recent ON backup_runs (started_at DESC);
CREATE INDEX backup_runs_user ON backup_runs (user_id, started_at DESC);
