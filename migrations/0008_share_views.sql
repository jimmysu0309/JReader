-- 分享頁統計（2026-11-24）：訪客每打開一次分享頁記一筆
--   day：台灣時間的日期（折線圖分日用）
--   visitor：每天換一次的雜湊（同一天同一人＝同一值，隔天就對不上；不存 IP）
--   referrer：從哪個網站點進來（只存主機名稱；App 內建瀏覽器多半不帶＝NULL）
--   bot：LINE / X 等抓預覽卡的機器人（分開算，不算點擊）
-- 停止分享後紀錄保留（重新分享、或之後想看當時的數字）；文章永久刪除才一起刪
CREATE TABLE share_views (
  id INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  at TEXT NOT NULL,
  day TEXT NOT NULL,
  visitor TEXT,
  referrer TEXT,
  country TEXT,
  bot INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX share_views_doc_day ON share_views (doc_id, day);
CREATE INDEX share_views_day ON share_views (day);
