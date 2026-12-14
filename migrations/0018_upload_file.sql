-- 上傳檔案（2026-12-07，POST /api/v1/upload）：這篇文章是從哪個檔案來的，JSON
-- { key＝R2 上的原檔, name＝檔名, type＝pdf / markdown / text, size＝位元組, error?＝轉成文章失敗的原因 }。
-- NULL＝不是上傳的（存網頁、匯入）
ALTER TABLE documents ADD COLUMN file TEXT;
