-- JReader 初始 schema（SPEC §4）
CREATE TABLE documents (
  id TEXT PRIMARY KEY,                    -- 匯入的沿用 Readwise id；新建用 ULID（小寫）
  url TEXT NOT NULL,
  url_norm TEXT NOT NULL UNIQUE,          -- 去掉追蹤參數與 #hash，用來去重
  title TEXT, author TEXT, site_name TEXT, published_date TEXT,
  image_url TEXT, summary TEXT, language TEXT,
  is_translated INTEGER NOT NULL DEFAULT 0,
  location TEXT NOT NULL DEFAULT 'new' CHECK (location IN ('new','later','archive')),
  status TEXT NOT NULL CHECK (status IN ('ready','processing','failed')),
  reading_progress REAL NOT NULL DEFAULT 0,
  word_count INTEGER,
  source TEXT,                            -- jread-extension | web | readwise-import
  html_key TEXT,                          -- R2 key
  share_slug TEXT UNIQUE, share_created_at TEXT,
  raindrop_id INTEGER, raindrop_state TEXT,  -- pending | synced | failed | skip
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_moved_at TEXT
);
CREATE INDEX documents_location_updated ON documents (location, updated_at DESC, id DESC);
CREATE INDEX documents_updated ON documents (updated_at DESC, id DESC);

CREATE TABLE document_tags (
  doc_id TEXT NOT NULL,
  name TEXT NOT NULL,                     -- 顯示用大小寫；篩選比對 lower(name)
  created_at TEXT NOT NULL,
  PRIMARY KEY (doc_id, name)
);
CREATE INDEX document_tags_lower ON document_tags (lower(name));

CREATE TABLE highlights (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,                   -- 文件刪除後保留（軟刪除），export 才能回報 is_deleted
  text TEXT NOT NULL,                     -- 純文字
  position INTEGER,                       -- 在主文純文字中的字元位置；找不到＝NULL
  orphaned INTEGER NOT NULL DEFAULT 0,    -- replace 換內容後在新內文找不到＝1（失去定位，不刪）
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX highlights_doc ON highlights (doc_id);
CREATE INDEX highlights_updated ON highlights (updated_at);

CREATE TABLE images (
  r2_key TEXT PRIMARY KEY,
  original_url TEXT,
  doc_id TEXT,
  status TEXT
);
