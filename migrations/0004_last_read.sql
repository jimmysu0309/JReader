-- Progress 分頁（2026-11-24）：最後閱讀時間。寫閱讀進度時更新；匯入時沿用 Readwise 的 last_opened_at
ALTER TABLE documents ADD COLUMN last_read_at TEXT;
CREATE INDEX documents_last_read ON documents (last_read_at DESC, id DESC) WHERE last_read_at IS NOT NULL;
