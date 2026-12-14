// 從網頁找發布日期（fetch-article 抓網頁、tools/fix-dates 修 Readwise 匯入的錯日期，兩邊共用這一份）
//
// 來源順序：meta 標籤 → JSON-LD 的 datePublished → itemprop="datePublished" → Readability 給的 publishedTime。
// 每個候選都先過 normalizeDate：只取「年-月-日」，壞格式也救得回來
// （例：BIOS monthly 的 "2016-06-01CST00:00:00+08:00"），年份不合理就丟掉、換下一個候選。
// 不用 dateModified / article:modified_time：那是更新日期，不是發布日期。

type El = { getAttribute(n: string): string | null; textContent: string | null };
type Doc = { querySelector(s: string): El | null; querySelectorAll(s: string): ArrayLike<El> };

const META_NAMES = ['article:published_time', 'og:published_time', 'article:published', 'datePublished',
  'pubdate', 'publishdate', 'publish-date', 'date', 'DC.date.issued', 'DC.date', 'dcterms.created'];

// 字串 → 'YYYY-MM-DD'；認不出或年份不合理（1990 以前、未來超過一天）回 null
export function normalizeDate(raw: unknown, now = new Date()): string | null {
  if (typeof raw !== 'string') return null;
  const m = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/.exec(raw.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null; // 2月30日之類
  if (y < 1990 || dt.getTime() > now.getTime() + 86_400_000) return null;
  return `${m[1]}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function jsonLdDates(doc: Doc): string[] {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== 'object' || depth > 5) return;
    if (Array.isArray(v)) { v.forEach((x) => walk(x, depth + 1)); return; }
    const o = v as Record<string, unknown>;
    if (typeof o.datePublished === 'string') out.push(o.datePublished);
    if (o['@graph']) walk(o['@graph'], depth + 1);
    if (o.mainEntity) walk(o.mainEntity, depth + 1);
  };
  for (const el of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    try { walk(JSON.parse(el.textContent || ''), 0); } catch { /* 壞 JSON 跳過 */ }
  }
  return out;
}

export function findPublishedDate(doc: Doc, readabilityPublished?: string | null, now = new Date()): string | null {
  const candidates: (string | null | undefined)[] = [];
  for (const n of META_NAMES) {
    const el = doc.querySelector(`meta[property="${n}"], meta[name="${n}"], meta[itemprop="${n}"]`);
    candidates.push(el?.getAttribute('content'));
  }
  candidates.push(...jsonLdDates(doc));
  const item = doc.querySelector('[itemprop="datePublished"]');
  candidates.push(item?.getAttribute('datetime') || item?.getAttribute('content') || item?.textContent);
  candidates.push(readabilityPublished);
  for (const c of candidates) {
    const d = normalizeDate(c, now);
    if (d) return d;
  }
  return null;
}
