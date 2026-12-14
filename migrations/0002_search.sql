-- 全文搜尋（2026-11-24）
-- 中文逐字切開後用 unicode61 斷詞，查詢時把中文組成詞組（"台 灣"）＝精確子字串比對。
-- 實測 6.6K 篇：這種做法索引 58M，trigram 230M 且查不到兩字詞。
-- contentless（不另存一份全文，原文在 R2）＋ contentless_delete（可依 rowid 刪除 / 重建）。
CREATE TABLE search_rows (
  rowid INTEGER PRIMARY KEY,              -- = search_index 的 rowid
  doc_id TEXT NOT NULL UNIQUE
);
CREATE VIRTUAL TABLE search_index USING fts5(
  title, meta, body,                      -- meta＝作者、網站名稱
  content = '', contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2'
);
