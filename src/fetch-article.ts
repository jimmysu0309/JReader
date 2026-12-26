// 伺服器抓網頁（JReader 網頁「+」貼網址，docs/api-save.md「只有網址時」）
// 抓 → linkedom 建 DOM → Mozilla Readability 抽主文 → 走與 /api/v1/save 同一條 storeHtml。
// 由 Queue consumer 呼叫（失敗自動重試）；PDF 等非 HTML 直接標 failed、不重試。

import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { fillLeadImage, relocateHighlights, storeHtml, writeTextStats } from './store';
import { indexDocument } from './search';
import { findPublishedDate, normalizeDate } from './published-date';
import { nowIso, readCapped, type Env } from './util';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MAX_BYTES = 8 * 1024 * 1024;

export class PermanentFetchError extends Error {}

export interface Extracted {
  html: string; title: string | null; author: string | null; site_name: string | null;
  summary: string | null; language: string | null; published_date: string | null; image_url: string | null;
}

type LDocument = ReturnType<typeof parseHTML>["document"];
function meta(doc: LDocument, ...names: string[]): string | null {
  for (const n of names) {
    const el = doc.querySelector(`meta[property="${n}"], meta[name="${n}"]`);
    const v = el?.getAttribute('content')?.trim();
    if (v) return v;
  }
  return null;
}

// 純函式，方便測試：網頁原始碼 + 網址 → 主文與 metadata
export function extractArticle(source: string, url: string): Extracted | null {
  // <base> 讓 Readability 把相對網址轉成絕對網址
  const withBase = /<head[^>]*>/i.test(source)
    ? source.replace(/<head([^>]*)>/i, `<head$1><base href="${url.replace(/"/g, '&quot;')}">`)
    : `<base href="${url.replace(/"/g, '&quot;')}">${source}`;
  const { document } = parseHTML(withBase);
  const image = meta(document, 'og:image', 'twitter:image');
  const lang = document.documentElement?.getAttribute('lang')?.trim() || null;
  // Readability.parse() 會改動 document，日期要在它之前找
  const published = findPublishedDate(document);
  const article = new Readability(document as unknown as ConstructorParameters<typeof Readability>[0], { charThreshold: 200 }).parse();
  if (!article || !article.content || !article.textContent?.trim()) return null;
  let imageUrl: string | null = null;
  if (image) { try { imageUrl = new URL(image, url).toString(); } catch { /* 壞網址 */ } }
  return {
    html: article.content,
    title: article.title?.trim() || null,
    author: article.byline?.trim() || null,
    site_name: article.siteName?.trim() || null,
    summary: article.excerpt?.trim() || null,
    language: article.lang?.trim() || lang,
    published_date: published ?? normalizeDate(article.publishedTime),
    image_url: imageUrl && /^https?:/i.test(imageUrl) ? imageUrl : null,
  };
}

async function download(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
  });
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (type.includes('application/pdf')) throw new PermanentFetchError('UNSUPPORTED_TYPE');
  if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) throw new PermanentFetchError(`HTTP_${res.status}`);
  if (!res.ok) throw new Error(`HTTP_${res.status}`); // 5xx、429：讓 Queue 重試
  if (type && !type.includes('html') && !type.includes('xml')) throw new PermanentFetchError('UNSUPPORTED_TYPE');
  if (Number(res.headers.get('content-length') || 0) > MAX_BYTES) { await res.body?.cancel().catch(() => {}); throw new PermanentFetchError('TOO_LARGE'); }
  const buf = await readCapped(res.body, MAX_BYTES);
  if (!buf) throw new PermanentFetchError('TOO_LARGE');
  // 編碼：標頭有寫照標頭；沒寫看開頭的 <meta charset> / http-equiv（舊站常只寫在這裡）；都沒有當 UTF-8。
  // 這個編碼 Workers 解不了就標失敗——硬當 UTF-8 解會存下整篇亂碼還標成 ready、進搜尋索引
  const charset = /charset=["']?([\w-]+)/.exec(type)?.[1]
    || /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(new TextDecoder('latin1').decode(buf.subarray(0, 2048)))?.[1]
    || 'utf-8';
  try { return new TextDecoder(charset).decode(buf); } catch { throw new PermanentFetchError('UNSUPPORTED_ENCODING'); }
}

// Queue job：抓一篇。正常結束＝處理完（成功或永久失敗），throw＝暫時失敗要重試
export async function fetchArticleJob(env: Env, id: string, lastAttempt: boolean): Promise<void> {
  const doc = await env.DB.prepare('SELECT id, url, status FROM documents WHERE id = ?').bind(id).first<{ id: string; url: string; status: string }>();
  if (!doc || doc.status !== 'processing') return;
  // 最後一次：先標失敗再試，成功了下面會改回 ready。超大頁面讓抽主文超過 CPU / 記憶體上限時整個呼叫被硬切，
  // 沒有程式碼能接住；不先標，這篇會永遠停在 processing
  if (lastAttempt) await env.DB.prepare("UPDATE documents SET status = 'failed' WHERE id = ?").bind(id).run();
  const markFailed = async (reason: string) => {
    console.log('[jreader] 抓網頁失敗', id, doc.url, reason);
    await env.DB.prepare("UPDATE documents SET status = 'failed', updated_at = ? WHERE id = ?").bind(nowIso(), id).run();
  };
  let extracted: Extracted | null;
  try {
    extracted = extractArticle(await download(doc.url), doc.url);
  } catch (e) {
    if (e instanceof PermanentFetchError || lastAttempt) return markFailed(String((e as Error).message));
    throw e;
  }
  if (!extracted) return markFailed('READABILITY_EMPTY');
  const stored = await storeHtml(env, id, extracted.html, doc.url);
  // status 最後才改成 ready：中間任何一步失敗，Queue 重試進來看到的還是 processing，會整個重做；
  // 先標 ready 的話重試直接略過，字數、重點位置、搜尋索引就永遠沒補
  await env.DB.prepare(`UPDATE documents SET html_key = ?, word_count = ?,
      title = COALESCE(title, ?), author = COALESCE(author, ?), site_name = COALESCE(?, site_name),
      summary = COALESCE(summary, ?), language = COALESCE(language, ?), published_date = COALESCE(published_date, ?),
      image_url = COALESCE(image_url, ?), updated_at = ? WHERE id = ?`)
    .bind(stored.key, stored.words, extracted.title, extracted.author, extracted.site_name, extracted.summary,
      extracted.language, extracted.published_date, extracted.image_url, nowIso(), id).run();
  await writeTextStats(env, id, stored.stats);
  await fillLeadImage(env, id, stored.leadImage); // og:image 沒有才用內文第一張圖
  await relocateHighlights(env, id, stored.text);
  await indexDocument(env, id, stored.text);
  await env.DB.prepare("UPDATE documents SET status = 'ready' WHERE id = ?").bind(id).run();
}
