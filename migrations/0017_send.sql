-- 帳號之間分享文章（2026-12-07；把自己存的文章分享給另一個帳號：
-- 送一份副本、可以連同重點、不做通知、誰能分享給誰由管理員指定）。SPEC §19，src/send.ts
--
-- send_targets：誰可以分享給誰（單向；管理頁帳號頁勾選）
-- doc_sends：分享紀錄（寄件人文章資訊顯示「已分享給某帳號」）。doc_id＝寄件人那篇、to_doc_id＝收件人帳號裡那篇
-- documents.shared_from：這篇是誰分享來的，JSON { user, name, note, at }；NULL＝自己存的
CREATE TABLE send_targets (
  from_user TEXT NOT NULL,
  to_user TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (from_user, to_user)
);
CREATE TABLE doc_sends (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  from_user TEXT NOT NULL,
  to_user TEXT NOT NULL,
  to_doc_id TEXT NOT NULL,
  note TEXT,
  with_highlights INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX doc_sends_doc ON doc_sends (doc_id, created_at);
ALTER TABLE documents ADD COLUMN shared_from TEXT;
