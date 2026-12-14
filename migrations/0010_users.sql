-- 多帳號（2026-11-25）：伺服器支援多個帳號，管理頁面能管理帳號
--
-- users：帳號。既有資料全部屬於 'owner'（管理員）。role＝admin / user；disabled_at 有值＝停用（token、登入都失效，資料保留）
-- api_tokens：每個帳號自己的 API token（只存 SHA-256）。舊的 secret API_TOKEN_HASH 仍然有效、對應 owner（src/auth.ts）
-- documents.user_id：文章屬於哪個帳號。網址去重改成「同一個帳號內不重複」——兩個人可以存同一篇
--   SQLite 不能拿掉欄位上的 UNIQUE，所以重建 documents（欄位、索引照舊，只多 user_id、UNIQUE 改成 (user_id, url_norm)）
-- highlights.user_id：文章永久刪除後重點留著軟刪除（export 增量要回報），那時已經 join 不到文章，所以重點自己記帳號
-- document_tags、share_views、image_refs、search_rows 都掛在文章 id 上，經文章就知道帳號，不另加欄位
-- images（R2 圖片）以原始網址去重、所有帳號共用一份：同一張圖不存兩次；沒有文章引用才刪

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT COLLATE NOCASE,               -- Cloudflare Access 登入用的 email（網頁版）；沒有＝只能用 token
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
  created_at TEXT NOT NULL,
  disabled_at TEXT
);
CREATE UNIQUE INDEX users_email ON users (email) WHERE email IS NOT NULL;
INSERT INTO users (id, name, role, created_at) VALUES ('owner', 'Owner', 'admin', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,               -- token 的 SHA-256 hex；token 本身只在產生當下顯示一次
  label TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX api_tokens_user ON api_tokens (user_id);

CREATE TABLE documents_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL DEFAULT 'owner',
  url TEXT NOT NULL,
  url_norm TEXT NOT NULL,
  title TEXT, author TEXT, site_name TEXT, published_date TEXT,
  image_url TEXT, summary TEXT, language TEXT,
  is_translated INTEGER NOT NULL DEFAULT 0,
  location TEXT NOT NULL DEFAULT 'new' CHECK (location IN ('new','later','archive')),
  status TEXT NOT NULL CHECK (status IN ('ready','processing','failed')),
  reading_progress REAL NOT NULL DEFAULT 0,
  word_count INTEGER,
  source TEXT,
  html_key TEXT,
  share_slug TEXT UNIQUE, share_created_at TEXT,
  raindrop_id INTEGER, raindrop_state TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_moved_at TEXT,
  cjk_chars INTEGER, latin_words INTEGER, last_read_at TEXT, notes TEXT, deleted_at TEXT, embed_chunks INTEGER, embedded_at TEXT,
  UNIQUE (user_id, url_norm)
);
INSERT INTO documents_new (id, user_id, url, url_norm, title, author, site_name, published_date, image_url, summary, language,
  is_translated, location, status, reading_progress, word_count, source, html_key, share_slug, share_created_at,
  raindrop_id, raindrop_state, created_at, updated_at, last_moved_at, cjk_chars, latin_words, last_read_at, notes, deleted_at,
  embed_chunks, embedded_at)
SELECT id, 'owner', url, url_norm, title, author, site_name, published_date, image_url, summary, language,
  is_translated, location, status, reading_progress, word_count, source, html_key, share_slug, share_created_at,
  raindrop_id, raindrop_state, created_at, updated_at, last_moved_at, cjk_chars, latin_words, last_read_at, notes, deleted_at,
  embed_chunks, embedded_at
FROM documents;
DROP TABLE documents;
ALTER TABLE documents_new RENAME TO documents;
CREATE INDEX documents_location_updated ON documents (user_id, location, updated_at DESC, id DESC);
CREATE INDEX documents_updated ON documents (user_id, updated_at DESC, id DESC);
CREATE INDEX documents_last_read ON documents (user_id, last_read_at DESC, id DESC) WHERE last_read_at IS NOT NULL;
CREATE INDEX documents_deleted ON documents (user_id, deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL;
CREATE INDEX documents_created ON documents (user_id, created_at DESC);

ALTER TABLE highlights ADD COLUMN user_id TEXT NOT NULL DEFAULT 'owner';
CREATE INDEX highlights_user_updated ON highlights (user_id, updated_at);
