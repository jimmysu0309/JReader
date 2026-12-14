// 上傳檔案存成文章（2026-12-07；Markdown、純文字與 PDF：PDF 抽出文字當文章讀、
// 原檔留著可以再打開，掃描檔的文字辨識不做）。
//
//   POST /api/v1/upload?filename=<檔名>[&format=markdown|text|pdf][&location=new|later|archive]
//     body＝檔案內容。Markdown / 純文字要是 UTF-8（Big5 等舊編碼由 JRead 在瀏覽器裡先轉好——Workers 的
//     TextDecoder 不認 Big5）；PDF 是原始位元組
//   GET  /api/v1/documents/:id/file[?download=1]　原檔
//
// 沒有網址的文章：`url`＝`jreader-file:<內容 SHA-256 前 40 碼>`，同一個帳號同一份檔案只會有一篇
//（沿用 (user_id, url_norm) 的去重；在垃圾桶裡的再傳一次＝救回來）。不進 Raindrop。
// Markdown / 純文字當場轉好（201 ready）；PDF 先回 202 processing，抽文字放 Queue（extract-file），
// JRead 沿用貼網址那套輪詢。抽不出文字（掃描檔、有密碼）＝status failed、`file.error` 記原因，原檔照樣留著。
// 文件列的寫入照 store.ts 的路（storeHtml / writeTextStats / tagStatements）

import { extractPdf, layoutPdf, PDF_MIN_CHARS_PER_PAGE } from './pdf';
import { indexDocument } from './search';
import { storeHtml, tagStatements, writeTextStats, type DocRow } from './store';
import { markdownToArticle, textToArticle, titleFromFilename, type Converted } from './upload-convert';
import { CONTENT_TYPE, FILE_URL_PREFIX, fileKey, parseFile, type FileType, type StoredFile } from './files';
import { json, nowIso, uid, ulid, type Env } from './util';

export const MAX_TEXT_BYTES = 10 * 1024 * 1024;
export const MAX_PDF_BYTES = 50 * 1024 * 1024;
// 抽文字最多試幾次：超過 CPU 上限時整個呼叫直接中斷、來不及標失敗，所以第 3 次進來就不再試、直接標失敗
const EXTRACT_MAX_ATTEMPTS = 2;

const LOCATIONS = ['new', 'later', 'archive'];

export function fileTypeOf(filename: string, format?: string | null): FileType | null {
  if (format) return format === 'pdf' || format === 'markdown' || format === 'text' ? format : null;
  const ext = /\.([A-Za-z0-9]+)$/.exec(filename)?.[1]?.toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'md' || ext === 'markdown' || ext === 'mdown' || ext === 'mkd') return 'markdown';
  if (ext === 'txt' || ext === 'text') return 'text';
  return null;
}

function cleanFilename(raw: string | null): string | null {
  if (!raw) return null;
  const name = raw.replace(/[\u0000-\u001f]/g, '').split(/[\\/]/).pop()!.trim();
  return name && name.length <= 255 ? name : null;
}
async function sha256Bytes(data: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function isPdf(data: Uint8Array): boolean {
  const head = new TextDecoder('latin1').decode(data.subarray(0, 1024));
  return head.includes('%PDF-');
}

export async function upload(req: Request, env: Env): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const name = cleanFilename(p.get('filename'));
  if (!name) return json({ error: 'INVALID_PAYLOAD', field: 'filename' }, 400);
  const type = fileTypeOf(name, p.get('format'));
  if (!type) return json({ error: 'UNSUPPORTED_TYPE' }, 400);
  const location = p.get('location') ?? 'new';
  if (!LOCATIONS.includes(location)) return json({ error: 'INVALID_PAYLOAD', field: 'location' }, 400);
  const max = type === 'pdf' ? MAX_PDF_BYTES : MAX_TEXT_BYTES;
  const len = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(len) && len > max) return json({ error: 'TOO_LARGE', max_bytes: max }, 413);
  const data = new Uint8Array(await req.arrayBuffer());
  if (data.byteLength > max) return json({ error: 'TOO_LARGE', max_bytes: max }, 413);
  if (!data.byteLength) return json({ error: 'EMPTY_FILE' }, 400);

  let converted: Converted | null = null;
  if (type === 'pdf') {
    if (!isPdf(data)) return json({ error: 'INVALID_FILE' }, 400);
  } else {
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data); } catch { return json({ error: 'INVALID_ENCODING' }, 400); }
    converted = type === 'markdown' ? markdownToArticle(text, name) : textToArticle(text, name);
    if (!converted.html.replace(/<[^>]*>/g, '').trim()) return json({ error: 'EMPTY_FILE' }, 400);
  }

  const user = uid(env);
  const url = FILE_URL_PREFIX + (await sha256Bytes(data)).slice(0, 40);
  const at = nowIso();
  const existing = await env.DB.prepare('SELECT id, location, status, deleted_at FROM documents WHERE user_id = ? AND url_norm = ?')
    .bind(user, url).first<{ id: string; location: string; status: string; deleted_at: string | null }>();
  if (existing) {
    if (!existing.deleted_at) return json({ id: existing.id, url, location: existing.location, status: existing.status, existed: true });
    // 同一份檔案在垃圾桶裡：再傳一次＝救回來（同 /api/v1/save）
    await env.DB.prepare('UPDATE documents SET deleted_at = NULL, prev_location = CASE WHEN location = ? THEN prev_location ELSE location END, location = ?, last_moved_at = ?, updated_at = ? WHERE id = ?')
      .bind(location, location, at, at, existing.id).run();
    return json({ id: existing.id, url, location, status: existing.status, restored: true }, 201);
  }

  const id = ulid();
  const file: StoredFile = { key: fileKey(id, type), name, type, size: data.byteLength };
  await env.BUCKET.put(file.key, data, { httpMetadata: { contentType: CONTENT_TYPE[type] }, customMetadata: { name: encodeURIComponent(name) } });
  let htmlKey: string | null = null;
  let words: number | null = null;
  let text = '';
  let stats = null;
  if (converted) {
    const stored = await storeHtml(env, id, converted.html, null);
    htmlKey = stored.key; words = stored.words; text = stored.text; stats = stored.stats;
  }
  const status = converted ? 'ready' : 'processing';
  const title = converted?.title ?? titleFromFilename(name);
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO documents (id, user_id, url, url_norm, title, author, site_name, published_date,
        is_translated, location, status, reading_progress, word_count, source, html_key, raindrop_state, file,
        created_at, updated_at, last_moved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, 'upload', ?, 'skip', ?, ?, ?, ?)`)
        .bind(id, user, url, url, title, converted?.author ?? null, name, converted?.published_date ?? null,
          location, status, words, htmlKey, JSON.stringify(file), at, at, at),
      ...(converted?.tags ? tagStatements(env, id, converted.tags, at) : []),
    ]);
  } catch (e) {
    // 同一份檔案同時送兩次：輸的那次當作已存在
    await env.BUCKET.delete([file.key, ...(htmlKey ? [htmlKey] : [])]);
    const again = await env.DB.prepare('SELECT id, location, status FROM documents WHERE user_id = ? AND url_norm = ?').bind(user, url).first<{ id: string; location: string; status: string }>();
    if (again) return json({ id: again.id, url, location: again.location, status: again.status, existed: true });
    throw e;
  }
  if (stats) await writeTextStats(env, id, stats);
  await indexDocument(env, id, text);
  if (!converted) {
    await env.JOBS.send({ type: 'extract-file', id });
    return json({ id, url, location, status, title }, 202);
  }
  return json({ id, url, location, status, title }, 201);
}

// Queue job：把上傳的 PDF 抽成文章。throw＝暫時失敗、讓 Queue 重試；其餘情況都把文件標成 ready 或 failed
export async function extractFileJob(env: Env, id: string, attempts: number): Promise<void> {
  const doc = await env.DB.prepare('SELECT id, status, file FROM documents WHERE id = ?').bind(id).first<{ id: string; status: string; file: string | null }>();
  if (!doc || doc.status !== 'processing') return;
  const file = parseFile(doc.file);
  const fail = async (reason: string) => {
    console.log('[jreader] 上傳的檔案轉文章失敗', id, reason);
    await env.DB.prepare("UPDATE documents SET status = 'failed', file = ?, updated_at = ? WHERE id = ?")
      .bind(file ? JSON.stringify({ ...file, error: reason }) : doc.file, nowIso(), id).run();
  };
  if (!file || file.type !== 'pdf') return fail('UNSUPPORTED_TYPE');
  if (attempts > EXTRACT_MAX_ATTEMPTS) return fail('EXTRACT_FAILED');
  const obj = await env.BUCKET.get(file.key);
  if (!obj) return fail('FILE_MISSING');
  let layout;
  let author: string | null = null;
  let pageCount = 0;
  try {
    const { pages, meta } = await extractPdf(env, new Uint8Array(await obj.arrayBuffer()));
    pageCount = pages.length;
    author = meta.author;
    layout = layoutPdf(pages, meta);
  } catch (e) {
    const msg = String((e as Error)?.message || e);
    if (/password/i.test(msg)) return fail('PASSWORD');
    if (/Invalid PDF|InvalidPDF|bad XRef|Missing PDF/i.test(msg)) return fail('INVALID_FILE');
    if (attempts >= EXTRACT_MAX_ATTEMPTS) return fail('EXTRACT_FAILED');
    throw e;
  }
  if (!layout.html || layout.chars < Math.max(1, pageCount) * PDF_MIN_CHARS_PER_PAGE) return fail('NO_TEXT');
  const stored = await storeHtml(env, id, layout.html, null);
  await env.DB.prepare(`UPDATE documents SET status = 'ready', html_key = ?, word_count = ?, title = COALESCE(?, title),
      author = COALESCE(author, ?), updated_at = ? WHERE id = ?`)
    .bind(stored.key, stored.words, layout.title ? layout.title.slice(0, 1000) : null, author ? author.slice(0, 500) : null, nowIso(), id).run();
  await writeTextStats(env, id, stored.stats);
  await indexDocument(env, id, stored.text);
}

// GET /api/v1/documents/:id/file：原檔。PDF 直接在瀏覽器裡開（inline）；Markdown / 純文字一律當純文字回
//（不讓瀏覽器把上傳的內容當 HTML 執行）。?download=1＝下載
export async function getFile(req: Request, env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare('SELECT file FROM documents WHERE id = ? AND user_id = ?').bind(id, uid(env)).first<Pick<DocRow, 'file'>>();
  const file = parseFile(row?.file);
  if (!file) return json({ error: 'NOT_FOUND' }, 404);
  const obj = await env.BUCKET.get(file.key);
  if (!obj) return json({ error: 'NOT_FOUND' }, 404);
  const download = new URL(req.url).searchParams.get('download') === '1';
  return new Response(obj.body, {
    headers: {
      'Content-Type': CONTENT_TYPE[file.type] ?? 'application/octet-stream',
      'Content-Length': String(obj.size),
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
