// 伺服器抓網頁（JReader 網頁「+」貼網址，docs/api-save.md「只有網址時」）
// 抓 → linkedom 建 DOM → Mozilla Readability 抽主文 → 走與 /api/v1/save 同一條 storeHtml。
// 由 Queue consumer 呼叫（失敗自動重試）；PDF 等非 HTML 直接標 failed、不重試。

import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { fillLeadImage, relocateHighlights, storeHtml, writeTextStats } from './store';
import { indexDocument } from './search';
import { findPublishedDate, normalizeDate } from './published-date';
import { nowIso, type Env } from './util';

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
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MAX_BYTES) throw new PermanentFetchError('TOO_LARGE');
  const charset = /charset=([\w-]+)/.exec(type)?.[1] || 'utf-8';
  try { return new TextDecoder(charset).decode(buf); } catch { return new TextDecoder().decode(buf); }
}

// Queue job：抓一篇。回 true＝處理完（成功或永久失敗），throw＝暫時失敗要重試
export async function fetchArticleJob(env: Env, id: string, lastAttempt: boolean): Promise<void> {
  const doc = await env.DB.prepare('SELECT id, url, status FROM documents WHERE id = ?').bind(id).first<{ id: string; url: string; status: string }>();
  if (!doc || doc.status !== 'processing') return;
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
  await env.DB.prepare(`UPDATE documents SET status = 'ready', html_key = ?, word_count = ?,
      title = COALESCE(title, ?), author = COALESCE(author, ?), site_name = COALESCE(?, site_name),
      summary = COALESCE(summary, ?), language = COALESCE(language, ?), published_date = COALESCE(published_date, ?),
      image_url = COALESCE(image_url, ?), updated_at = ? WHERE id = ?`)
    .bind(stored.key, stored.words, extracted.title, extracted.author, extracted.site_name, extracted.summary,
      extracted.language, extracted.published_date, extracted.image_url, nowIso(), id).run();
  await writeTextStats(env, id, stored.stats);
  await fillLeadImage(env, id, stored.leadImage); // og:image 沒有才用內文第一張圖
  await relocateHighlights(env, id, stored.text);
  await indexDocument(env, id, stored.text);
}
