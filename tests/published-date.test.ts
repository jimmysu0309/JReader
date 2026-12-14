// 發布日期解析：src/published-date.ts（fetch-article 與 tools/fix-dates 共用）
// 驗：壞格式救回（BIOS monthly 的 "2016-06-01CST…"）、中文日期、不合理年份 / 不存在的日期丟掉；
//     來源順序 meta → JSON-LD（含 @graph）→ itemprop → Readability；不拿 dateModified；
//     extractArticle 用的就是這份（JSON-LD 壞格式也能抽到日期）
// 不驗：真實網站的抽取成功率（tools/fix-dates scan 的報告才看得到）

import { parseHTML } from 'linkedom';
import { describe, expect, it } from 'vitest';
import { findPublishedDate, normalizeDate } from '../src/published-date';
import { extractArticle } from '../src/fetch-article';

const NOW = new Date('2026-11-25T00:00:00Z');
const doc = (head: string, body = '') => parseHTML(`<html><head>${head}</head><body>${body}</body></html>`).document;

describe('normalizeDate', () => {
  it('各種格式 → YYYY-MM-DD', () => {
    expect(normalizeDate('2016-06-01CST00:00:00+08:00', NOW)).toBe('2016-06-01');
    expect(normalizeDate('2019-03-05T10:00:00Z', NOW)).toBe('2019-03-05');
    expect(normalizeDate('2015/7/9', NOW)).toBe('2015-07-09');
    expect(normalizeDate('2014年 3月 2日', NOW)).toBe('2014-03-02');
  });
  it('不合理的丟掉', () => {
    expect(normalizeDate('2015-02-30', NOW)).toBeNull();
    expect(normalizeDate('1970-01-01', NOW)).toBeNull();
    expect(normalizeDate('2030-01-01', NOW)).toBeNull();
    expect(normalizeDate('June 1, 2016', NOW)).toBeNull();
    expect(normalizeDate(null, NOW)).toBeNull();
  });
});

describe('findPublishedDate', () => {
  it('meta 優先', () => {
    const d = doc(`<meta property="article:published_time" content="2018-01-02T00:00:00Z">
      <script type="application/ld+json">{"datePublished":"2017-05-05"}</script>`);
    expect(findPublishedDate(d, null, NOW)).toBe('2018-01-02');
  });
  it('沒有 meta 用 JSON-LD（含 @graph、壞格式），不拿 dateModified', () => {
    const d = doc(`<script type="application/ld+json">{"@graph":[{"@type":"WebPage"},
      {"@type":"Article","dateModified":"2020-07-24CST17:52:47+08:00","datePublished":"2016-06-01CST00:00:00+08:00"}]}</script>`);
    expect(findPublishedDate(d, null, NOW)).toBe('2016-06-01');
    const onlyModified = doc(`<script type="application/ld+json">{"dateModified":"2020-07-24"}</script>`);
    expect(findPublishedDate(onlyModified, null, NOW)).toBeNull();
  });
  it('meta 壞掉換下一個候選；itemprop 與 Readability 當備案', () => {
    const d = doc(`<meta name="date" content="unknown"><script type="application/ld+json">{壞 JSON</script>`,
      `<time itemprop="datePublished" datetime="2013-04-05">四月</time>`);
    expect(findPublishedDate(d, null, NOW)).toBe('2013-04-05');
    expect(findPublishedDate(doc(''), '2012-12-12T00:00:00Z', NOW)).toBe('2012-12-12');
    expect(findPublishedDate(doc(''), null, NOW)).toBeNull();
  });
});

describe('extractArticle 用同一份日期邏輯', () => {
  it('JSON-LD 壞格式的日期抽得到', () => {
    const page = `<html><head><title>t</title><script type="application/ld+json">
      {"@context":"https://schema.org","@type":"NewsArticle","datePublished":"2016-06-01CST00:00:00+08:00"}</script></head>
      <body><article><p>${'足夠長的主文內容，讓 Readability 判斷這裡是文章。'.repeat(20)}</p></article></body></html>`;
    expect(extractArticle(page, 'https://example.com/a')?.published_date).toBe('2016-06-01');
  });
});
