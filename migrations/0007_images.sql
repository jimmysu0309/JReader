-- 圖片搬到 R2（2026-11-24）。images 一開始就建好但沒用過（0001）；補欄位並加引用表：
--   images：一個原始網址一張（不同文章用同一張圖只存一份），status＝ready / failed
--   image_refs：哪篇文章用到哪張。永久刪除文章時拿掉引用，沒人用的圖才刪 R2
ALTER TABLE images ADD COLUMN content_type TEXT;
ALTER TABLE images ADD COLUMN bytes INTEGER;
ALTER TABLE images ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE images ADD COLUMN error TEXT;
ALTER TABLE images ADD COLUMN updated_at TEXT;
CREATE UNIQUE INDEX images_original_url ON images (original_url);
CREATE TABLE image_refs (
  doc_id TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  PRIMARY KEY (doc_id, r2_key)
);
CREATE INDEX image_refs_key ON image_refs (r2_key);
