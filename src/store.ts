// 文件寫入的單一路徑：/api/v1/save 與 /api/v1/import 都經這裡存 HTML、設標籤、
// 重新定位重點，避免兩條 path 各自處理同一份事實。

import { absolutizeLinks, htmlToText, leadImageUrl, locateAllInText, looseKey, nearestPosition, sanitizeHtml, textStats, type TextStats } from './html';
import { absolutizeImages } from './images';
import { semanticEnabled } from './semantic';
import { copyFile, publicFile } from './files';
import { nowIso, uid, ulid, type Env } from './util';

export interface DocRow {
  id: string; url: string; url_norm: string;
  title: string | null; author: string | null; site_name: string | null; published_date: string | null;
  image_url: string | null; summary: string | null; language: string | null;
  is_translated: number; location: string; status: string; reading_progress: number;
  word_count: number | null; cjk_chars: number | null; latin_words: number | null;
  source: string | null; html_key: string | null;
  created_at: string; updated_at: string; last_moved_at: string | null;
  last_read_at: string | null;
  notes: string | null;
  textshots?: string | null;
  shared_from?: string | null;
  file?: string | null;
  deleted_at: string | null;
  share_slug?: string | null;
  raindrop_state?: string | null;
}

export function htmlKey(id: string): string {
  return `html/${id}.html`;
}

// 過濾 → 相對網址補成原文網址（absolutizeLinks，baseUrl＝文章原文網址；不是 http(s) 就不補）→ 存 R2 →
// 回 { key, text, words, stats, leadImage }。呼叫端寫完文件列後要 writeTextStats；存新內容的入口（save、匯入、伺服器抓網頁）
// 另外呼叫 fillLeadImage 補封面
export async function storeHtml(env: Env, id: string, rawHtml: string, baseUrl: string | null) {
  const html = (await absolutizeLinks(await sanitizeHtml(rawHtml), baseUrl)).html;
  const key = htmlKey(id);
  await env.BUCKET.put(key, html, { httpMetadata: { contentType: 'text/html; charset=utf-8' } });
  // 有外部圖片就排搬圖工作（src/images.ts；新存、replace、匯入、伺服器抓網頁都經這裡）
  if (/<img\b[^>]*\bsrc\s*=\s*["']?https?:/i.test(html)) await env.JOBS.send({ type: 'mirror-images', id });
  // 語意搜尋的向量（src/semantic.ts）：內容變了就重算。Queue 晚一點才跑，文件列那時已寫好
  if (semanticEnabled(env)) await env.JOBS.send({ type: 'embed', id });
  const text = htmlToText(html);
  const stats = textStats(text);
  return { key, text, words: stats.words, stats, leadImage: await leadImageUrl(html) };
}

// 封面還是空的就用內文第一張夠格的圖補（leadImageUrl，src/html.ts）。只補空的：送來的 image_url、伺服器抓到的 og:image、
// 使用者在文章資訊改的都優先。只有「存新內容」的入口呼叫（save 新建與 replace、匯入、伺服器抓網頁）；網頁編輯、版本還原、
// 寄給別人、上傳檔案不呼叫——使用者清掉封面後改個字不該又長回來
export async function fillLeadImage(env: Env, id: string, leadImage: string | null | undefined): Promise<void> {
  if (!leadImage) return;
  await env.DB.prepare("UPDATE documents SET image_url = ? WHERE id = ? AND (image_url IS NULL OR trim(image_url) = '')").bind(leadImage, id).run();
}

// 字數統計三欄的唯一寫入點（新存、replace、匯入、伺服器抓網頁都經這裡）
export function writeTextStats(env: Env, id: string, stats: TextStats): Promise<unknown> {
  return env.DB.prepare('UPDATE documents SET word_count = ?, cjk_chars = ?, latin_words = ? WHERE id = ?')
    .bind(stats.words, stats.cjk, stats.latin, id).run();
}

// 既有文章補相對網址（Queue 工作 fix-links，POST /api/v1/links/fix-all 排）：只改 R2 裡的 HTML，不動 updated_at（不讓文章
// 跳到清單最上面；JRead 文章頁本來就會在顯示時補，舊快取照樣能用）、不重建搜尋索引與向量（只改網址、字沒變）。
// 搬圖工作同時改這篇時以 etag 比對：讀到後被換過就不寫（下次重排再補）。回 changed＝改了幾個屬性
export async function fixDocLinks(env: Env, id: string): Promise<{ changed: number }> {
  const row = await env.DB.prepare('SELECT url, html_key FROM documents WHERE id = ?').bind(id).first<{ url: string; html_key: string | null }>();
  if (!row?.html_key) return { changed: 0 };
  const obj = await env.BUCKET.get(row.html_key);
  if (!obj) return { changed: 0 };
  const r = await absolutizeLinks(await obj.text(), row.url);
  if (!r.changed) return { changed: 0 };
  await env.BUCKET.put(row.html_key, r.html, {
    httpMetadata: { contentType: 'text/html; charset=utf-8' },
    onlyIf: { etagMatches: obj.etag },
  });
  return { changed: r.changed };
}

// 既有文章補封面（Queue 工作 fill-lead-image，POST /api/v1/images/fill-lead-all 排；2026-12-09 一次性回填）：封面還是空的
// 才動，規則同存檔時的 fillLeadImage。既有文章的圖多半已搬到 R2（HTML 裡是 /img/<檔名>），先照 images 表換回原始網址再挑——
// 跟新存的文章一致（新存的在搬圖之前挑，存的就是原始網址）。只寫 image_url，不動 updated_at（文章不跳到清單最上面）。
// 回 filled＝有沒有補上
export async function fillDocLeadImage(env: Env, id: string): Promise<{ filled: boolean }> {
  const row = await env.DB.prepare('SELECT image_url, html_key FROM documents WHERE id = ?').bind(id).first<Pick<DocRow, 'image_url' | 'html_key'>>();
  if (!row?.html_key || row.image_url?.trim()) return { filled: false };
  let html = await readHtml(env, row);
  if (html.includes('"/img/')) {
    const { results } = await env.DB.prepare(`SELECT i.r2_key, i.original_url FROM image_refs r JOIN images i ON i.r2_key = r.r2_key
      WHERE r.doc_id = ? AND i.original_url IS NOT NULL`).bind(id).all<{ r2_key: string; original_url: string }>();
    for (const im of results) {
      if (/^https?:\/\/[^\s"<>]+$/i.test(im.original_url)) html = html.replaceAll(`src="/${im.r2_key}"`, `src="${im.original_url.replace(/&/g, '&amp;')}"`);
    }
  }
  const lead = await leadImageUrl(html);
  if (!lead) return { filled: false };
  await fillLeadImage(env, id, lead);
  return { filled: true };
}

export async function readHtml(env: Env, row: Pick<DocRow, 'html_key'>): Promise<string> {
  if (!row.html_key) return '';
  const obj = await env.BUCKET.get(row.html_key);
  return obj ? obj.text() : '';
}

// 加一個標籤（已有同名的不重複，不分大小寫；不動其他標籤）。批次加標籤與分享時自動加 jshared 共用
export function addTagStatement(env: Env, docId: string, tag: string, at: string): D1PreparedStatement {
  return env.DB.prepare(`INSERT INTO document_tags (doc_id, name, created_at) SELECT id, ?, ? FROM documents
    WHERE id = ? AND NOT EXISTS (SELECT 1 FROM document_tags WHERE doc_id = ? AND lower(name) = lower(?))`).bind(tag, at, docId, docId, tag);
}
// 拿掉一個標籤（不分大小寫）
export function removeTagStatement(env: Env, docId: string, tag: string): D1PreparedStatement {
  return env.DB.prepare('DELETE FROM document_tags WHERE doc_id = ? AND lower(name) = lower(?)').bind(docId, tag);
}

// 分享中的文章自動帶這個標籤：分享時加、停止分享時拿掉——標籤＝「目前分享中」。
// 只有 share.ts 的 setShareTag 能加減它（單一資料源＝share_slug）；整組覆蓋標籤的路一律不碰它，見 tagStatements
export const SHARE_TAG = 'jshared';

// 標籤整組覆蓋（大小寫不同視為同一個，保留第一次出現的寫法）
// 原本就有的標籤留著不動（寫法與 created_at 都不變）、只刪掉不在新清單裡的、只加新的——created_at 才是
// 「這個標籤哪時候加到這篇」，GET /api/v1/tags 的 last_used_at 靠它（2026-12-07，JRead 3.23.0 標籤選單依最近使用排序；
// 原本整組刪掉重加，改一個標籤整篇的標籤時間全部變成現在）
export function tagStatements(env: Env, docId: string, tags: string[], at: string): D1PreparedStatement[] {
  const seen = new Set<string>();
  const uniq: string[] = [];
  for (const t of tags) {
    const name = typeof t === 'string' ? t.trim() : '';
    // jshared 跟著分享狀態走，不由呼叫端的清單決定（2026-12-10，分享後的文章沒有「已分享文章」標籤：
    // JRead 分享完手上的標籤清單還是舊的，接著加一個標籤就整組送來、清單裡沒有 jshared，原本會被下面的 DELETE 刪掉；
    // 同一篇重存帶 tags 也一樣）。清單裡有它不加、沒有它不刪
    if (name.toLowerCase() === SHARE_TAG) continue;
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    uniq.push(name);
  }
  return [
    env.DB.prepare('DELETE FROM document_tags WHERE doc_id = ? AND lower(name) <> ? AND lower(name) NOT IN (SELECT lower(value) FROM json_each(?))')
      .bind(docId, SHARE_TAG, JSON.stringify(uniq)),
    ...uniq.map((n) => env.DB.prepare(`INSERT INTO document_tags (doc_id, name, created_at) SELECT ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM document_tags WHERE doc_id = ? AND lower(name) = lower(?))`).bind(docId, n, at, docId, n)),
  ];
}

// replace 換內容後：每個未刪除的重點在新內文重新找位置；找不到標 orphaned，不刪
export async function relocateHighlights(env: Env, docId: string, text: string): Promise<void> {
  const { results } = await env.DB.prepare('SELECT id, text, position FROM highlights WHERE doc_id = ? AND deleted_at IS NULL')
    .bind(docId).all<{ id: string; text: string; position: number | null }>();
  if (!results.length) return;
  const at = nowIso();
  await env.DB.batch(results.map((h) => {
    // 同一段字出現好幾次時挑離原位置最近的那一處（原本一律第一處：畫在第 5 處的重點改一次內文就跑到第 1 處）
    const pos = nearestPosition(locateAllInText(text, h.text), h.position);
    return env.DB.prepare('UPDATE highlights SET position = ?, orphaned = ?, updated_at = ? WHERE id = ?')
      .bind(pos, pos == null ? 1 : 0, at, h.id);
  }));
}

export async function tagsFor(env: Env, ids: string[]): Promise<Map<string, { name: string; created_at: string }[]>> {
  const out = new Map<string, { name: string; created_at: string }[]>();
  if (!ids.length) return out;
  const { results } = await env.DB.prepare(
    'SELECT doc_id, name, created_at FROM document_tags WHERE doc_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, name',
  ).bind(JSON.stringify(ids)).all<{ doc_id: string; name: string; created_at: string }>();
  for (const r of results) {
    const list = out.get(r.doc_id) ?? [];
    list.push({ name: r.name, created_at: r.created_at });
    out.set(r.doc_id, list);
  }
  return out;
}

// D1 row → Readwise v3 list 的 document 形狀
// 垃圾桶保留天數：只在這裡定義（排程清除、purge_at、回給 JRead 的 trash_keep_days 都從這裡來）
export const TRASH_KEEP_DAYS = 30;
export const TRASH_KEEP_MS = TRASH_KEEP_DAYS * 86400000;

// JReader 網頁版裡這篇文章的網址（單一資料源：list 的 url、存文章 / 建重點的回應、export 的 reader_url、MCP 的 reader_url）。
// 頁面在 /core/reader/article.html（src/web.ts pageFor）。2026-12-01 前寫成 /article.html?id=，那個路徑沒有頁面（404），
// JRead 不讀這個欄位所以沒人發現
// 文章摘要（文章資訊「產生摘要」，src/ai-summary.ts）。不動 updated_at：補摘要不該讓文章跳到 Inbox 最上面（同筆記）
export async function setDocumentSummary(env: Env, id: string, summary: string): Promise<void> {
  await env.DB.prepare('UPDATE documents SET summary = ? WHERE id = ? AND user_id = ?').bind(summary, id, uid(env)).run();
}

// 文章資訊（PATCH /api/v1/documents/:id/meta，src/api.ts updateMeta 已驗過值）：只改有給的欄位，null＝清掉；更新 updated_at
// （JRead 文章快取靠它判過期，別的裝置才會換成新標題）
export type DocMeta = Partial<Record<'title' | 'author' | 'site_name' | 'published_date' | 'image_url' | 'summary', string | null>>;
export async function setDocumentMeta(env: Env, id: string, meta: DocMeta, at: string): Promise<void> {
  const keys = (Object.keys(meta) as (keyof DocMeta)[]).filter((k) => meta[k] !== undefined);
  if (!keys.length) return;
  await env.DB.prepare(`UPDATE documents SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ? AND user_id = ?`)
    .bind(...keys.map((k) => meta[k]), at, id, uid(env)).run();
}

export function readerUrl(origin: string, id: string): string {
  return `${origin}/core/reader/article.html?id=${encodeURIComponent(id)}`;
}

// 儲存的圖卡：欄位存 JSON 字串，壞掉或不是陣列一律當沒有
export function parseTextshots(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}

// 這篇是誰分享來的（帳號之間分享，src/send.ts）：欄位存 JSON { user, name, note, at }；輸出不帶帳號 id
export function parseSharedFrom(raw: string | null | undefined): { name: string; note: string; at: string } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Record<string, unknown>;
    if (!v || typeof v.name !== 'string' || !v.name) return null;
    return { name: v.name, note: typeof v.note === 'string' ? v.note : '', at: typeof v.at === 'string' ? v.at : '' };
  } catch { return null; }
}

function parseFileKey(raw: string | null): string | null {
  try { return raw ? (JSON.parse(raw) as { key?: string }).key ?? null : null; } catch { return null; }
}

// 把一篇文章送一份副本到另一個帳號（帳號之間分享，src/send.ts 已驗過權限與狀態）。寫入文件仍走這個檔：
//   - 對方沒有這個網址：新建一篇進 Inbox（內容經 storeHtml：存 R2、排搬圖與向量；圖片引用照抄，原文章永久刪除時圖才不會被收走）。
//     帶過去的：標題、作者、網站、日期、封面、摘要、語言、是否翻譯過。不帶：標籤、筆記、閱讀進度、圖卡、公開分享
//   - 對方已經有（同帳號內網址不重複）：不另建、不換內容，只補上「誰分享的」並更新 updated_at（浮到清單上面）。
//     在垃圾桶裡的完全不動（別的帳號不能把人家丟掉的東西拉回來）
//   - highlights：把寄件人的重點（沒刪、沒失去定位的）抄一份成對方自己的重點；已有同文字同位置的不重複。
//     只抄進「這位寄件人之前分享過去的那份副本」（shared_from.copy）或這次新建的；對方自己存的文章不寫入
// 回 { id, created, highlights＝抄了幾則, sent＝寄件人勾選時帶出的重點數, text＝新建時的純文字（呼叫端建搜尋索引用） }。
// 呼叫端不可以把 id、created、highlights 回給寄件人：那等於讓人探測別的帳號存過哪些網址（src/send.ts 回的是 sent）
export async function copyDocumentTo(
  env: Env, src: DocRow, toUser: string, sharedFrom: { user: string; name: string; note: string; at: string }, opts: { highlights?: boolean; raindropState: string },
): Promise<{ id: string; created: boolean; highlights: number; sent: number; text?: string }> {
  const at = sharedFrom.at;
  const existing = await env.DB.prepare('SELECT id, deleted_at, shared_from FROM documents WHERE user_id = ? AND url_norm = ?').bind(toUser, src.url_norm).first<{ id: string; deleted_at: string | null; shared_from: string | null }>();
  // 對方那篇是不是這位寄件人之前分享過去的副本
  let ownCopy = false;
  try { const p = existing?.shared_from ? JSON.parse(existing.shared_from) : null; ownCopy = !!p && p.copy === true && p.user === sharedFrom.user; } catch { ownCopy = false; }
  const tag = JSON.stringify(!existing || ownCopy ? { ...sharedFrom, copy: true } : sharedFrom);
  let id: string;
  let created = false;
  let text: string | undefined;
  if (existing) {
    id = existing.id;
    if (!existing.deleted_at) await env.DB.prepare('UPDATE documents SET shared_from = ?, updated_at = ? WHERE id = ?').bind(tag, at, id).run();
  } else {
    id = ulid();
    created = true;
    const stored = await storeHtml(env, id, await readHtml(env, src), src.url);
    text = stored.text;
    // 上傳的檔案：原檔也抄一份過去（各自一份）
    const fileCopy = await copyFile(env, src.file, id);
    try {
      await env.DB.prepare(`INSERT INTO documents (id, user_id, url, url_norm, title, author, site_name, published_date, image_url,
        summary, language, is_translated, location, status, reading_progress, word_count, source, html_key,
        raindrop_state, shared_from, file, created_at, updated_at, last_moved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', 'ready', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, toUser, src.url, src.url_norm, src.title, src.author, src.site_name, src.published_date, src.image_url,
          src.summary, src.language, src.is_translated, stored.words, src.source, stored.key, opts.raindropState, tag, fileCopy, at, at, at).run();
    } catch (e) {
      await env.BUCKET.delete(stored.key);
      const copied = parseFileKey(fileCopy);
      if (copied) await env.BUCKET.delete(copied);
      throw e;
    }
    await writeTextStats(env, id, stored.stats);
    await env.DB.prepare('INSERT OR IGNORE INTO image_refs (doc_id, r2_key) SELECT ?, r2_key FROM image_refs WHERE doc_id = ?').bind(id, src.id).run();
  }
  let copied = 0;
  let sent = 0;
  if (opts.highlights) {
    const { results: mine } = await env.DB.prepare('SELECT text, position FROM highlights WHERE doc_id = ? AND deleted_at IS NULL AND orphaned = 0 ORDER BY position, created_at')
      .bind(src.id).all<{ text: string; position: number | null }>();
    const { results: theirs } = created ? { results: [] as { text: string; position: number | null }[] }
      : await env.DB.prepare('SELECT text, position FROM highlights WHERE doc_id = ? AND deleted_at IS NULL').bind(id).all<{ text: string; position: number | null }>();
    sent = mine.length;
    const seen = new Set(theirs.map((h) => `${looseKey(h.text)}@${h.position ?? ''}`));
    const stmts: D1PreparedStatement[] = [];
    const writable = created || (ownCopy && !existing?.deleted_at);
    for (const h of writable ? mine : []) {
      const k = `${looseKey(h.text)}@${h.position ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      stmts.push(env.DB.prepare('INSERT INTO highlights (id, doc_id, user_id, text, position, orphaned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
        .bind(ulid(), id, toUser, h.text, h.position, at, at));
    }
    for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
    copied = stmts.length;
  }
  return { id, created, highlights: copied, sent, text };
}

// shareBase：分享網址前段（src/share.ts shareBase）；給了且這篇有分享就回 share_url
export function toReadwiseDoc(row: DocRow, tags: { name: string; created_at: string }[], origin: string, html?: string, shareBase?: string, defaultThumb: string | null = null) {
  // Readwise tags 是物件：key＝小寫名稱、value { name, type, created }
  const tagObj: Record<string, { name: string; type: string; created: number }> = {};
  for (const t of tags) tagObj[t.name.toLowerCase()] = { name: t.name, type: 'manual', created: Date.parse(t.created_at) };
  const doc: Record<string, unknown> = {
    id: row.id,
    // Readwise 的 url＝Reader 內的閱讀網址、source_url＝原文；比照
    url: readerUrl(origin, row.id),
    source_url: row.url,
    title: row.title,
    author: row.author,
    source: row.source,
    category: 'article',
    location: row.location,
    tags: tagObj,
    site_name: row.site_name,
    word_count: row.word_count,
    // JReader 擴充欄位：閱讀時間中英分開算（JRead reader-info.js readingMinutes）
    cjk_char_count: row.cjk_chars,
    latin_word_count: row.latin_words,
    created_at: row.created_at,
    updated_at: row.updated_at,
    published_date: row.published_date,
    summary: row.summary,
    // 沒縮圖就給預設圖（有設的話；src/images.ts defaultThumbUrl）；JRead 列表卡片讀這欄
    image_url: row.image_url?.trim() ? row.image_url : defaultThumb,
    // JReader 擴充：預設縮圖網址（沒設＝null）。image_url 有值但圖已失效（網域不在、404）時，JRead 卡片 onerror 換成這張；
    // 網址只從 defaultThumbUrl 這一處來，JRead 不另存一份
    default_image_url: defaultThumb,
    content: null,
    notes: row.notes ?? '',
    // JReader 擴充：這篇存下來的圖卡（PUT /api/v1/documents/:id/textshots；JRead 文章資訊面板「圖卡」）
    textshots: parseTextshots(row.textshots),
    // JReader 擴充：別的帳號分享來的（{ name, note, at }；null＝自己存的。src/send.ts）
    shared_from: parseSharedFrom(row.shared_from),
    // JReader 擴充：這篇是上傳的檔案（{ name, type, size, error }；null＝不是。src/upload.ts）。原檔在
    // GET /api/v1/documents/:id/file；這時 source_url 是 jreader-file:<指紋>，不是網址
    file: publicFile(row.file),
    parent_id: null,
    reading_progress: row.reading_progress,
    first_opened_at: null,
    last_opened_at: row.last_read_at,
    saved_at: row.created_at,
    last_moved_at: row.last_moved_at,
    language: row.language,
    is_translated: !!row.is_translated,
    status: row.status,
    // JReader 擴充：在垃圾桶的時間（null＝不在垃圾桶）
    deleted_at: row.deleted_at ?? null,
    // 預定自動永久刪除的時間（deleted_at + 30 天，src/api.ts TRASH_KEEP_DAYS）。JRead 顯示「N 天後自動永久刪除」用這個，
    // 不自己算——天數只寫在伺服器
    purge_at: row.deleted_at ? new Date(Date.parse(row.deleted_at) + TRASH_KEEP_MS).toISOString() : null,
    // 垃圾桶保留天數（JRead 2026-11-24 交接單要求）：JRead 的刪除確認、垃圾桶說明、文章資訊面板讀這個，不再寫死 30
    trash_keep_days: TRASH_KEEP_DAYS,
    // JReader 擴充：公開分享網址（null＝沒分享）
    share_url: row.share_slug && shareBase ? `${shareBase}/${row.share_slug}` : null,
    // JReader 擴充：Raindrop 同步狀態（pending / synced / failed / skip；JRead 只在 failed 時提示）
    raindrop_state: row.raindrop_state ?? null,
  };
  // 已搬到 R2 的圖存成 /img/ 相對路徑，輸出時補成這個 JReader 的絕對網址
  if (html !== undefined) doc.html_content = absolutizeImages(html, origin);
  return doc;
}
