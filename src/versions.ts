// 文章的舊版本（2026-12-01，JRead 3.11.0「編輯文章」的復原；上一版和原文都留）
//
// 每篇最多兩份，存在 R2（跟文章 HTML 同一個 bucket，備份工具列整個 bucket，舊版會一起備份）：
//   versions/<id>/original.json  第一次修改之前的內容；之後不再覆寫（「回到原文」）
//   versions/<id>/previous.json  最近一次修改 / 復原之前的內容（「復原上一版」）
// 內容＝{ html（存檔用的 HTML，/img/ 是相對路徑）, title, highlights: [{ id, text }], saved_at }。重點文字要一起留：
// 修改時改到的重點會換成新文字（JRead 3.10.1），只換回 HTML 的話那些重點就對不上舊文字了。
//
// 復原也先把「目前的內容」存成上一版——復原之後還能再復原回來。不加 D1 欄位（不必 migration）：有沒有舊版
// 看 R2 有沒有那個檔，時間放在 R2 的 customMetadata。永久刪除文章時一起刪（api.ts purgeDocument）。

import { readHtml, relocateHighlights, storeHtml, writeTextStats, type DocRow } from './store';
import { indexDocument } from './search';
import { json, nowIso, uid, type Env } from './util';

export type VersionKind = 'original' | 'previous';
export const VERSION_KINDS: VersionKind[] = ['original', 'previous'];

interface Snapshot {
  html: string;
  title: string | null;
  highlights: { id: string; text: string }[];
  saved_at: string;
}

export function versionKey(id: string, kind: VersionKind): string {
  return `versions/${id}/${kind}.json`;
}

// 這篇目前的內容（HTML、標題、還沒刪的重點文字）
export async function takeSnapshot(env: Env, id: string): Promise<Snapshot | null> {
  const row = await env.DB.prepare('SELECT id, title, html_key FROM documents WHERE id = ?').bind(id)
    .first<Pick<DocRow, 'id' | 'title' | 'html_key'>>();
  if (!row) return null;
  const { results } = await env.DB.prepare('SELECT id, text FROM highlights WHERE doc_id = ? AND deleted_at IS NULL ORDER BY position, created_at')
    .bind(id).all<{ id: string; text: string }>();
  return { html: await readHtml(env, row), title: row.title, highlights: results, saved_at: nowIso() };
}

async function putVersion(env: Env, id: string, kind: VersionKind, snap: Snapshot): Promise<void> {
  await env.BUCKET.put(versionKey(id, kind), JSON.stringify(snap), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
    customMetadata: { saved_at: snap.saved_at },
  });
}

// 修改之前呼叫：目前的內容存成上一版；還沒有原文就同時存成原文
export async function keepBeforeEdit(env: Env, id: string): Promise<void> {
  const snap = await takeSnapshot(env, id);
  if (!snap) return;
  if (!(await env.BUCKET.head(versionKey(id, 'original')))) await putVersion(env, id, 'original', snap);
  await putVersion(env, id, 'previous', snap);
}

// 這篇最近一次修改 / 復原的時刻（＝上一版的存檔時間：每次修改、復原之前都會存一份）；沒改過回 null。
// PUT …/content 的版本前提用它（api.ts updateContent）
export async function lastEditAt(env: Env, id: string): Promise<string | null> {
  return savedAt(env, versionKey(id, 'previous'));
}

// 一份舊版的存檔時間。備份還原回來的檔沒有 customMetadata：讀檔案內容裡的 saved_at。不能退回 R2 的上傳時間——
// 那是還原那一刻，用戶端手上的版本前提（還原前的 saved_at）會永遠對不上，之後每次修改都被當成衝突
async function savedAt(env: Env, key: string): Promise<string | null> {
  const h = await env.BUCKET.head(key);
  if (!h) return null;
  if (h.customMetadata?.saved_at) return h.customMetadata.saved_at;
  try {
    const at = ((await (await env.BUCKET.get(key))?.json()) as Partial<Snapshot> | undefined)?.saved_at;
    if (typeof at === 'string' && at) return at;
  } catch { /* 內容壞了：用上傳時間 */ }
  return h.uploaded.toISOString();
}

export async function deleteVersions(env: Env, id: string): Promise<void> {
  await env.BUCKET.delete(VERSION_KINDS.map((k) => versionKey(id, k)));
}

async function ownDoc(env: Env, id: string): Promise<boolean> {
  return !!(await env.DB.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').bind(id, uid(env)).first());
}

// GET /api/v1/documents/:id/versions → { original: { saved_at } | null, previous: { saved_at } | null }
export async function listVersions(_req: Request, env: Env, id: string): Promise<Response> {
  if (!(await ownDoc(env, id))) return json({ error: 'NOT_FOUND' }, 404);
  const out: Record<string, { saved_at: string } | null> = {};
  for (const k of VERSION_KINDS) {
    const at = await savedAt(env, versionKey(id, k));
    out[k] = at ? { saved_at: at } : null;
  }
  return json(out);
}

// POST /api/v1/documents/:id/versions/(original|previous)/restore：換回那一版（HTML、標題、重點文字），
// 目前的內容先存成上一版。寫入走 storeHtml（過濾、R2、向量）、字數、重點重新定位、搜尋索引，同修改
export async function restoreVersion(_req: Request, env: Env, id: string, kind: string): Promise<Response> {
  if (kind !== 'original' && kind !== 'previous') return json({ error: 'INVALID_VERSION' }, 400);
  if (!(await ownDoc(env, id))) return json({ error: 'NOT_FOUND' }, 404);
  const obj = await env.BUCKET.get(versionKey(id, kind));
  if (!obj) return json({ error: 'NO_VERSION' }, 404);
  let snap: Snapshot;
  try { snap = JSON.parse(await obj.text()) as Snapshot; } catch { return json({ error: 'NO_VERSION' }, 404); }
  if (typeof snap.html !== 'string' || !snap.html.trim()) return json({ error: 'NO_VERSION' }, 404);
  const current = await takeSnapshot(env, id);
  const at = nowIso();
  const url = await env.DB.prepare('SELECT url FROM documents WHERE id = ?').bind(id).first<string>('url');
  const stored = await storeHtml(env, id, snap.html, url);
  await env.DB.prepare(`UPDATE documents SET html_key = ?, word_count = ?, status = 'ready', title = COALESCE(?, title), updated_at = ? WHERE id = ?`)
    .bind(stored.key, stored.words, snap.title ?? null, at, id).run();
  await writeTextStats(env, id, stored.stats);
  const hls = Array.isArray(snap.highlights) ? snap.highlights.filter((h) => h && typeof h.id === 'string' && typeof h.text === 'string' && h.text.trim()) : [];
  if (hls.length) {
    await env.DB.batch(hls.map((h) => env.DB.prepare('UPDATE highlights SET text = ?, updated_at = ? WHERE id = ? AND doc_id = ? AND deleted_at IS NULL')
      .bind(h.text, at, h.id, id)));
  }
  await relocateHighlights(env, id, stored.text);
  await indexDocument(env, id, stored.text);
  if (current) await putVersion(env, id, 'previous', { ...current, saved_at: at });
  const row = await env.DB.prepare('SELECT title, word_count, updated_at FROM documents WHERE id = ?').bind(id)
    .first<{ title: string | null; word_count: number | null; updated_at: string }>();
  return json({ id, restored: kind, title: row?.title ?? null, word_count: row?.word_count ?? null, updated_at: row?.updated_at ?? at });
}
