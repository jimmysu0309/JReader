// 備份與還原（tools/backup 用）
//
// 為什麼不用 `wrangler d1 export`：D1 匯出不支援含虛擬表的資料庫，JReader 的搜尋索引是 FTS5 虛擬表
//（官方文件 d1/best-practices/import-export-data「Known limitations」）。所以走自己的端點：
//   - 表：TABLES 這幾張逐批讀出 / 寫回（search_*、d1_migrations 不備份：搜尋索引還原後重建、
//     migration 由目標環境自己 apply）
//   - R2：列出 key、逐一下載 / 上傳（整個 bucket：文章 HTML、圖片、上傳的原檔、編輯留的舊版）
//   - 搜尋索引：還原後分批重建（reindex）
//
// 「寫入文件只有一條路 src/store.ts」的例外：還原是把備份當時的狀態原封不動放回去（含 updated_at、
// 進度、重點位置），不能經過 store 重新處理。只在目標是空的時候用（tools/backup restore 會先檢查）。
// 寫回時只寫目標表現有的欄位（PRAGMA table_info）：舊備份還原到欄位變多的新版本照樣能用

import { indexDocument } from './search';
import { json, type Env } from './util';

// users、api_tokens（多帳號，migration 0010）：token 只有雜湊，還原後各帳號的 token 照樣能用
// share_views（分享頁點擊統計）、send_targets / doc_sends（誰能分享給誰、分享紀錄）：量小，重建後統計與紀錄不必歸零
// 加表要同步改 tools/backup/index.mjs 的 TABLES（tests/config.test.ts 會比對）
export const TABLES = ['documents', 'document_tags', 'highlights', 'images', 'image_refs', 'users', 'api_tokens', 'share_views', 'send_targets', 'doc_sends'] as const;
type Table = (typeof TABLES)[number];
const isTable = (t: string | null): t is Table => !!t && (TABLES as readonly string[]).includes(t);

const ROWS_PAGE = 500;
const WRITE_MAX = 200;
const BLOB_PAGE = 1000;

// GET /api/v1/backup/status：各表筆數、R2 物件數（備份前後比對、還原前確認目標是空的）
export async function backupStatus(_req: Request, env: Env): Promise<Response> {
  const counts: Record<string, number> = {};
  for (const t of TABLES) {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>();
    counts[t] = r?.n ?? 0;
  }
  let blobs = 0;
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ cursor, limit: BLOB_PAGE });
    blobs += page.objects.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return json({ tables: counts, blobs });
}

// GET /api/v1/backup/rows?table=&after=<rowid>：依 rowid 分頁讀出整列（含所有欄位）
export async function backupRows(req: Request, env: Env): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const table = p.get('table');
  if (!isTable(table)) return json({ error: 'INVALID_TABLE', tables: TABLES }, 400);
  const after = Number(p.get('after') ?? 0);
  if (!Number.isInteger(after) || after < 0) return json({ error: 'INVALID_AFTER' }, 400);
  const { results } = await env.DB.prepare(`SELECT rowid AS _rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`)
    .bind(after, ROWS_PAGE).all<Record<string, unknown>>();
  const last = results.length ? Number(results[results.length - 1]._rowid) : null;
  const rows = results.map(({ _rowid, ...r }) => r);
  return json({ rows, next: results.length === ROWS_PAGE ? last : null });
}

// POST /api/v1/backup/rows { table, rows }：寫回（INSERT OR REPLACE）。只寫目標表有的欄位
export async function restoreRows(req: Request, env: Env): Promise<Response> {
  let b: { table?: string; rows?: unknown };
  try { b = await req.json(); } catch { return json({ error: 'INVALID_JSON' }, 400); }
  const table = b.table ?? null;
  if (!isTable(table)) return json({ error: 'INVALID_TABLE', tables: TABLES }, 400);
  if (!Array.isArray(b.rows) || b.rows.length > WRITE_MAX || b.rows.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) {
    return json({ error: 'INVALID_ROWS', max: WRITE_MAX }, 400);
  }
  const { results: info } = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  const cols = new Set(info.map((c) => c.name));
  // 語意搜尋的向量在 Vectorize、不在備份裡（同搜尋索引）：還原後這兩欄當「還沒算」，由 tools/embed-all.mjs 重建
  if (table === 'documents') { cols.delete('embed_chunks'); cols.delete('embedded_at'); }
  const stmts = (b.rows as Record<string, unknown>[]).map((r) => {
    const keys = Object.keys(r).filter((k) => cols.has(k));
    return env.DB.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
      .bind(...keys.map((k) => (r[k] === undefined ? null : r[k])));
  });
  if (stmts.length) await env.DB.batch(stmts);
  return json({ written: stmts.length });
}

// GET /api/v1/backup/blobs?cursor=：列出 R2 物件（key、大小、etag、Content-Type）
export async function backupBlobs(req: Request, env: Env): Promise<Response> {
  const cursor = new URL(req.url).searchParams.get('cursor') || undefined;
  const page = await env.BUCKET.list({ cursor, limit: BLOB_PAGE, include: ['httpMetadata'] });
  return json({
    blobs: page.objects.map((o) => ({ key: o.key, size: o.size, etag: o.etag, contentType: o.httpMetadata?.contentType ?? null })),
    cursor: page.truncated ? page.cursor : null,
  });
}

// GET /api/v1/backup/blob?key=：下載一個 R2 物件
export async function backupBlob(req: Request, env: Env): Promise<Response> {
  const key = new URL(req.url).searchParams.get('key');
  if (!key) return json({ error: 'NO_KEY' }, 400);
  const obj = await env.BUCKET.get(key);
  if (!obj) return json({ error: 'NOT_FOUND' }, 404);
  return new Response(obj.body, {
    headers: { 'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream', ETag: obj.httpEtag },
  });
}

// PUT /api/v1/backup/blob?key=：上傳一個 R2 物件（Content-Type 照請求的）
export async function restoreBlob(req: Request, env: Env): Promise<Response> {
  const key = new URL(req.url).searchParams.get('key');
  if (!key || key.length > 1024) return json({ error: 'NO_KEY' }, 400);
  const body = await req.arrayBuffer();
  const contentType = req.headers.get('Content-Type') || undefined;
  await env.BUCKET.put(key, body, contentType ? { httpMetadata: { contentType } } : undefined);
  return json({ key, size: body.byteLength });
}

// POST /api/v1/backup/reindex?after=<doc id>&limit=：依 id 順序分批重建搜尋索引（垃圾桶裡的也建，
// 跟平常一樣——搜尋時才排除）。回 next＝下一批的 after，null＝做完
export async function reindex(req: Request, env: Env): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const after = p.get('after') ?? '';
  const limit = Math.min(50, Math.max(1, Number(p.get('limit')) || 20));
  const { results } = await env.DB.prepare('SELECT id FROM documents WHERE id > ? ORDER BY id LIMIT ?').bind(after, limit).all<{ id: string }>();
  for (const r of results) await indexDocument(env, r.id);
  return json({ indexed: results.length, next: results.length === limit ? results[results.length - 1].id : null });
}
