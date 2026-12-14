-- 資料夾狀態（2026-12-05，GET /api/v1/folder-stats）：搬資料夾時記下搬之前在哪個資料夾，
-- 「近 7 天離開這個資料夾幾篇」靠它算。既有文章是 NULL（不知道之前在哪），所以離開的篇數從這個 migration 之後才開始累積
ALTER TABLE documents ADD COLUMN prev_location TEXT;
