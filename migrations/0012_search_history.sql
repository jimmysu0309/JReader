-- 搜尋歷史（2026-11-29；文字搜尋和 AI 搜尋都記，跨裝置同步，SPEC §16）
--
-- 一個帳號、一種搜尋（text＝關鍵字搜尋、ai＝AI 搜尋）各自一串，同一個查詢（q_norm：去頭尾空白、連續空白收成一個、
-- 英文小寫）只留一列、再搜一次只更新時間與原樣字串。每串最多留 SEARCH_HISTORY_MAX 筆（src/search-history.ts），
-- 超過的寫入時刪掉最舊的。不進備份（tools/backup TABLES 沒有它）：是方便用的紀錄，不是文章資料
CREATE TABLE search_history (
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'ai')),
  q TEXT NOT NULL,
  q_norm TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, q_norm)
);
CREATE INDEX search_history_recent ON search_history (user_id, kind, at DESC);
