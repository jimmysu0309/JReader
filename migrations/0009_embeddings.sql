-- 語意搜尋（2026-11-25，docs/mcp-plan.md §5）：文章全文切段轉向量存在 Cloudflare Vectorize。
-- embed_chunks＝這篇目前在 Vectorize 裡有幾段（向量 id 為 `<文件 id>#<段號>`，段號 0 起算），
-- 重算或永久刪除時靠它知道要刪哪些 id。NULL＝還沒算過（tools/embed-all.mjs 會補）
ALTER TABLE documents ADD COLUMN embed_chunks INTEGER;
ALTER TABLE documents ADD COLUMN embedded_at TEXT;
