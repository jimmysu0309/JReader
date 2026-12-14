-- 垃圾桶（2026-11-24）：刪除先移到垃圾桶（deleted_at 有值），可還原（location 保留刪除前的資料夾）；
-- 永久刪除才真的刪列、R2、標籤、索引
ALTER TABLE documents ADD COLUMN deleted_at TEXT;
CREATE INDEX documents_deleted ON documents (deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL;
