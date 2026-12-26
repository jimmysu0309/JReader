// 文章圖片搬到 R2（2026-11-24）
//
// 為什麼：Readwise 匯入的文章有 2,199 張圖走 imgproxy.readwise.io，退訂後會失效；其餘 3.2 萬張連原站，
// 原站刪圖或改網址也會破。搬到自己這邊之後只受 JReader 自己管。
//
// 流程：storeHtml（存文章的唯一入口）存完 HTML 就排一個 'mirror-images' 工作 → mirrorDocImages：
//   1. 找出 <img src> 裡還是外部網址的（http/https；data: 與已搬的 /img/ 略過）
//   2. 一個原始網址只存一份（images.original_url 唯一）：已搬過的直接用；沒搬過的抓下來存 R2 `img/<sha256 前 32 碼>.<副檔名>`
//      imgproxy 網址抓不到時改抓它 url 參數裡的原圖（帶文章網址當 Referer）
//   3. 改寫 HTML：src 換成 `/img/<檔名>`（相對路徑；API 輸出時才補成絕對網址，網域換了也不用改存檔）、
//      拿掉 srcset / sizes 與 <picture> 裡的 <source>（只留一張，避免瀏覽器挑到沒搬的那張）
//   4. 記 image_refs（哪篇用到哪張），永久刪除文章時沒人用的圖才刪
//   一次最多 MAX_PER_JOB 張，還有剩就回 more:true，由 queue 再排一次同一篇
// 不動 updated_at（不讓幾千篇文章因為搬圖跳到清單最上面）；改寫 HTML 用 R2 條件寫入（etag 相同才寫），
// 搬圖期間文章被 replace 就放棄這次，下次的工作會用新內容重來。
//
// 抓不到的圖：記 failed、累計嘗試次數，到 MAX_ATTEMPTS 就不再試，HTML 維持原網址。
// 測試環境設 MIRROR_IMAGES=off：queue 不真的去外面抓圖（mirror 的測試直接呼叫並注入 fetchImpl）

import { nowIso, readCapped, sha256Hex, type Env } from './util';

export const IMG_PREFIX = 'img/';
// 沒有縮圖的文章，清單 API 可以回一張預設縮圖（選用）：變數 DEFAULT_THUMB＝R2 裡的 `img/<檔名>`（自己放一張圖進 R2）
// 或完整的 http(s) 網址；沒設＝不補，image_url 照 D1 的值回（NULL）。
// 只在輸出時補（src/store.ts toReadwiseDoc），D1 的 image_url 維持 NULL：之後重抓原文或從 JRead 重存找到真的主圖還能填進去。
// 放在 R2 的那張不在 images 表（搬圖的清除流程不會刪它）；備份的 blobs 會帶到它，還原到新 JReader 也有
export function defaultThumbUrl(env: Env, origin: string): string | null {
  const v = env.DEFAULT_THUMB?.trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return v;
  return `${origin}/${v.replace(/^\/+/, '')}`;
}
const MAX_PER_JOB = 30;
const FETCH_CONCURRENCY = 6;
const MAX_BYTES = 15 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
export const MAX_ATTEMPTS = 3;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/avif': 'avif', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico',
};
const NAME_RE = /^[0-9a-f]{32}\.[a-z0-9]{2,5}$/;

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

// <img src> 裡還是外部網址的（去重、照出現順序）
export async function externalImageUrls(html: string): Promise<string[]> {
  const out = new Set<string>();
  await new HTMLRewriter().on('img', {
    element(el) {
      const src = (el.getAttribute('src') || '').trim().replace(/&amp;/g, '&');
      if (/^https?:\/\//i.test(src)) out.add(src);
    },
  }).transform(new Response(html)).text();
  return [...out];
}

// 抓一張圖：要 2xx、Content-Type 是 image/*、不超過 MAX_BYTES。imgproxy 失敗改抓原圖
export async function fetchImage(url: string, referer: string | null, fetchImpl: FetchImpl = fetch):
  Promise<{ ok: true; body: ArrayBuffer; contentType: string } | { ok: false; error: string }> {
  const tryOne = async (u: string): Promise<{ ok: true; body: ArrayBuffer; contentType: string } | { ok: false; error: string }> => {
    let res: Response;
    try {
      res = await fetchImpl(u, {
        headers: { 'User-Agent': UA, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8', ...(referer && /^https?:/i.test(referer) ? { Referer: referer } : {}) }, // 上傳的檔案「網址」是 jreader-file:<指紋>，不當 Referer 送出去
        redirect: 'follow',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      return { ok: false, error: `NETWORK ${String((e as Error)?.message ?? e).slice(0, 80)}` };
    }
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const type = (res.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/')) return { ok: false, error: `NOT_IMAGE ${type || '?'}` };
    if (Number(res.headers.get('Content-Length') || 0) > MAX_BYTES) return { ok: false, error: 'TOO_LARGE' };
    // 讀內文時也可能逾時（AbortSignal.timeout 在下載途中觸發）或連線中斷：當作這張圖失敗，
    // 不能丟出去——丟出去會讓整批 Queue 工作重試，其他已抓好的圖也白做（2026-11-24 本機搬圖實測）
    // 邊讀邊數（readCapped）：對方不給 Content-Length 又很大時，整個讀完才量會吃滿記憶體、連累同一批其他工作
    let bytes: Uint8Array | null;
    try {
      bytes = await readCapped(res.body, MAX_BYTES);
    } catch (e) {
      const err = e as Error;
      return { ok: false, error: `${err?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK'} ${String(err?.message ?? e).slice(0, 80)}` };
    }
    if (!bytes) return { ok: false, error: 'TOO_LARGE' };
    if (!bytes.byteLength) return { ok: false, error: 'EMPTY' };
    return { ok: true, body: bytes.buffer as ArrayBuffer, contentType: type };
  };
  const first = await tryOne(url);
  if (first.ok) return first;
  const wiki = first.error === 'HTTP 400' ? wikimediaStandardThumb(url) : null;
  if (wiki) {
    const second = await tryOne(wiki);
    return second.ok ? second : { ok: false, error: `${first.error}; 標準寬度 ${second.error}` };
  }
  try {
    const u = new URL(url);
    const original = u.hostname === 'imgproxy.readwise.io' ? u.searchParams.get('url') : null;
    if (original && /^https?:\/\//i.test(original)) {
      const second = await tryOne(original);
      if (second.ok) return second;
      return { ok: false, error: `${first.error}; 原圖 ${second.error}` };
    }
  } catch { /* 不是合法網址 */ }
  return first;
}

// 維基百科（upload.wikimedia.org）的縮圖只接受固定寬度，其他寬度回 400「Use thumbnail sizes listed on
// https://w.wiki/GHai」（2026-11-24 本機搬圖實測）。換成不小於原寬度的下一個標準寬度再抓。
// 標準寬度出處：https://www.mediawiki.org/wiki/Common_thumbnail_sizes
const WIKIMEDIA_STEPS = [20, 40, 60, 120, 250, 330, 500, 960, 1280, 1920, 3840];
export function wikimediaStandardThumb(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.hostname !== 'upload.wikimedia.org' || !u.pathname.includes('/thumb/')) return null;
  const m = /\/((?:[a-z]+\d*-)?)(\d+)px-([^/]+)$/.exec(u.pathname);
  if (!m) return null;
  const want = Number(m[2]);
  const step = WIKIMEDIA_STEPS.find((w) => w >= want) ?? WIKIMEDIA_STEPS[WIKIMEDIA_STEPS.length - 1];
  if (step === want) return null;
  u.pathname = u.pathname.slice(0, m.index) + `/${m[1]}${step}px-${m[3]}`;
  return u.href;
}

async function imageName(url: string, contentType: string): Promise<string> {
  return `${(await sha256Hex(url)).slice(0, 32)}.${EXT[contentType] ?? 'img'}`;
}

type ImgRow = { original_url: string; r2_key: string; status: string; attempts: number };
async function knownImages(env: Env, urls: string[]): Promise<Map<string, ImgRow>> {
  const out = new Map<string, ImgRow>();
  for (let i = 0; i < urls.length; i += 90) {
    const chunk = urls.slice(i, i + 90);
    const { results } = await env.DB.prepare(`SELECT original_url, r2_key, status, attempts FROM images WHERE original_url IN (${chunk.map(() => '?').join(', ')})`)
      .bind(...chunk).all<ImgRow>();
    for (const r of results) out.set(r.original_url, r);
  }
  return out;
}

// 改寫 HTML：搬好的 src 換成 /img/<檔名>，並拿掉 srcset、sizes、所在 <picture> 的 <source>
export async function rewriteImages(html: string, map: Map<string, string>): Promise<string> {
  if (!map.size) return html;
  const srcOf = (el: Element) => (el.getAttribute('src') || '').trim().replace(/&amp;/g, '&');
  // <source> 排在 <img> 前面，讀到它時還不知道這個 <picture> 的圖搬了沒：先掃一趟記下哪幾個 <picture> 的圖搬好了，
  // 第二趟只拿掉那幾個的 <source>。沒搬成的要留著——它的 <source> 常是唯一還能顯示的來源
  const done = new Set<number>();
  if (/<picture\b/i.test(html)) {
    let n = -1;
    await new HTMLRewriter()
      .on('picture', { element() { n++; } })
      .on('picture img', { element(el) { if (map.has(srcOf(el))) done.add(n); } })
      .transform(new Response(html)).text();
  }
  let p = -1;
  return new HTMLRewriter()
    .on('picture', { element() { p++; } })
    .on('img', {
      element(el) {
        const key = map.get(srcOf(el));
        if (!key) return;
        el.setAttribute('src', '/' + key);
        el.removeAttribute('srcset');
        el.removeAttribute('sizes');
      },
    })
    .on('picture source', { element(el) { if (done.has(p)) el.remove(); } })
    .transform(new Response(html)).text();
}

export type MirrorResult = { mirrored: number; failed: number; reused: number; more: boolean; skipped?: string };

export async function mirrorDocImages(env: Env, id: string, deps: { fetchImpl?: FetchImpl } = {}): Promise<MirrorResult> {
  const none: MirrorResult = { mirrored: 0, failed: 0, reused: 0, more: false };
  if (env.MIRROR_IMAGES === 'off' && !deps.fetchImpl) return { ...none, skipped: 'off' };
  const doc = await env.DB.prepare('SELECT id, url, html_key FROM documents WHERE id = ?').bind(id).first<{ id: string; url: string; html_key: string | null }>();
  if (!doc || !doc.html_key) return { ...none, skipped: 'no-doc' };
  const obj = await env.BUCKET.get(doc.html_key);
  if (!obj) return { ...none, skipped: 'no-html' };
  const html = await obj.text();
  const urls = await externalImageUrls(html);
  if (!urls.length) return none;

  const known = await knownImages(env, urls);
  const map = new Map<string, string>(); // 原始網址 → R2 key
  const todo: string[] = [];
  let reused = 0;
  for (const u of urls) {
    const k = known.get(u);
    if (k && k.status === 'ready') { map.set(u, k.r2_key); reused++; } else if (!k || k.attempts < MAX_ATTEMPTS) todo.push(u);
  }
  const batch = todo.slice(0, MAX_PER_JOB);
  let mirrored = 0;
  let failed = 0;
  const at = nowIso();
  // 同時抓 FETCH_CONCURRENCY 張（大部分時間在等網路；一張一張抓，本機實測一分鐘只搬 31 張）
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, batch.length) }, async () => {
    while (next < batch.length) await mirrorOne(batch[next++]);
  }));
  async function mirrorOne(u: string) {
    const r = await fetchImage(u, doc!.url, deps.fetchImpl);
    if (r.ok) {
      const key = IMG_PREFIX + (await imageName(u, r.contentType));
      await env.BUCKET.put(key, r.body, { httpMetadata: { contentType: r.contentType } });
      await env.DB.prepare(`INSERT INTO images (r2_key, original_url, doc_id, status, content_type, bytes, attempts, error, updated_at)
        VALUES (?, ?, ?, 'ready', ?, ?, 1, NULL, ?)
        ON CONFLICT(original_url) DO UPDATE SET r2_key = excluded.r2_key, status = 'ready', content_type = excluded.content_type,
          bytes = excluded.bytes, attempts = images.attempts + 1, error = NULL, updated_at = excluded.updated_at`)
        .bind(key, u, id, r.contentType, r.body.byteLength, at).run();
      map.set(u, key);
      mirrored++;
    } else {
      // 失敗也要有 r2_key（主鍵）：用網址雜湊佔位，不會有對應的 R2 物件
      const placeholder = IMG_PREFIX + (await sha256Hex(u)).slice(0, 32) + '.failed';
      await env.DB.prepare(`INSERT INTO images (r2_key, original_url, doc_id, status, attempts, error, updated_at)
        VALUES (?, ?, ?, 'failed', 1, ?, ?)
        ON CONFLICT(original_url) DO UPDATE SET status = 'failed', attempts = images.attempts + 1, error = excluded.error, updated_at = excluded.updated_at`)
        .bind(placeholder, u, id, r.error.slice(0, 200), at).run();
      failed++;
    }
  }

  if (map.size) {
    const rewritten = await rewriteImages(html, map);
    if (rewritten !== html) {
      // etag 相同才寫：搬圖期間文章被 replace 過就放棄，新內容會有自己的搬圖工作
      const put = await env.BUCKET.put(doc.html_key, rewritten, {
        httpMetadata: obj.httpMetadata ?? { contentType: 'text/html; charset=utf-8' },
        onlyIf: { etagMatches: obj.etag },
      });
      if (!put) return { mirrored, failed, reused, more: false, skipped: 'changed' };
    }
    await env.DB.batch([...new Set(map.values())].map((k) => env.DB.prepare('INSERT OR IGNORE INTO image_refs (doc_id, r2_key) VALUES (?, ?)').bind(id, k)));
  }
  return { mirrored, failed, reused, more: todo.length > batch.length };
}

// 永久刪除文章時：拿掉它的圖片引用，沒有其他文章用的圖才刪 R2 與 images 列
export async function releaseDocImages(env: Env, id: string): Promise<void> {
  const { results } = await env.DB.prepare('SELECT r2_key FROM image_refs WHERE doc_id = ?').bind(id).all<{ r2_key: string }>();
  if (!results.length) return;
  await env.DB.prepare('DELETE FROM image_refs WHERE doc_id = ?').bind(id).run();
  for (const { r2_key } of results) {
    const other = await env.DB.prepare('SELECT 1 FROM image_refs WHERE r2_key = ? LIMIT 1').bind(r2_key).first();
    if (other) continue;
    // 連同 EPUB 用的替代格式快取（AVIF 換成的 WebP / JPEG，src/epub.ts）一起刪
    await env.BUCKET.delete([r2_key, 'img-epub/' + r2_key.slice(IMG_PREFIX.length)]);
    await env.DB.prepare('DELETE FROM images WHERE r2_key = ?').bind(r2_key).run();
  }
}

// 存檔的 /img/ 相對路徑 → API 輸出時補成絕對網址（JRead 擴充在別的 origin，相對路徑會指錯地方）
export function absolutizeImages(html: string, origin: string): string {
  return html.includes('="/img/') ? html.replaceAll('src="/img/', `src="${origin}/img/`) : html;
}

// absolutizeImages 的反向：網頁編輯後整份 HTML 送回來（PUT /api/v1/documents/:id/content），裡面已搬的圖是
// 這個 JReader 的絕對網址，存檔前改回 /img/ 相對路徑——不改的話 storeHtml 會把它當外部圖再搬一次
export function relativizeImages(html: string, origin: string): string {
  const abs = `${origin}/img/`;
  if (!html.includes(abs)) return html;
  return html.replace(/(\s(?:src|href)\s*=\s*["'])([^"']*)/gi, (m, pre: string, url: string) =>
    url.startsWith(abs) ? pre + '/img/' + url.slice(abs.length) : m);
}

// GET /img/<檔名>：不用登入（檔名是網址雜湊、猜不到；JRead 擴充與分享頁的 <img> 都帶不了登入）。
// 只回 image/*；CSP sandbox＋nosniff：SVG 被直接打開也跑不了腳本
export async function serveImage(_req: Request, env: Env, name: string): Promise<Response> {
  if (!NAME_RE.test(name)) return new Response('Not found', { status: 404 });
  const obj = await env.BUCKET.get(IMG_PREFIX + name);
  if (!obj) return new Response('Not found', { status: 404 });
  const type = obj.httpMetadata?.contentType ?? '';
  return new Response(obj.body, {
    headers: {
      'Content-Type': type.startsWith('image/') ? type : 'application/octet-stream',
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: obj.httpEtag,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}

// POST /api/v1/images/mirror-all?after=<doc id>&limit=：替既有文章排搬圖工作（依 id 分批，tools/mirror-images.mjs 用）
export async function mirrorAll(req: Request, env: Env): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const after = p.get('after') ?? '';
  const limit = Math.min(500, Math.max(1, Number(p.get('limit')) || 200));
  const { results } = await env.DB.prepare('SELECT id FROM documents WHERE id > ? AND html_key IS NOT NULL ORDER BY id LIMIT ?')
    .bind(after, limit).all<{ id: string }>();
  // Queues 的 sendBatch 一次最多 100 則（超過整批失敗，2026-11-24 本機實跑撞到）
  for (let i = 0; i < results.length; i += 100) {
    await env.JOBS.sendBatch(results.slice(i, i + 100).map((r) => ({ body: { type: 'mirror-images' as const, id: r.id } })));
  }
  return new Response(JSON.stringify({ queued: results.length, next: results.length === limit ? results[results.length - 1].id : null }), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// GET /api/v1/images/status：搬了多少、失敗多少、還有幾篇文章含外部圖片網址（tools/mirror-images.mjs 看進度）
export async function imagesStatus(_req: Request, env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(`SELECT status, COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes,
      SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS given_up FROM images GROUP BY status`)
    .bind(MAX_ATTEMPTS).all<{ status: string; n: number; bytes: number; given_up: number }>();
  const by = Object.fromEntries(results.map((r) => [r.status, r]));
  return new Response(JSON.stringify({
    ready: by.ready?.n ?? 0, bytes: by.ready?.bytes ?? 0,
    failed: by.failed?.n ?? 0, given_up: by.failed?.given_up ?? 0,
  }), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}
