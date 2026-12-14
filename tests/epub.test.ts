// 單篇文章 → EPUB（src/epub.ts，SPEC §21、docs/kobo-plan.md §4）
// 驗：zip 第一個檔是不壓縮的 mimetype、container.xml 指到 content.opf；article.xhtml / nav.xhtml / content.opf / toc.ncx 都是
//     合法 XML（tests/xml-check.ts 嚴格檢查）；用一份真實文章 HTML（中文、表格、&nbsp;、<br>、<img>、inline style、自訂元素、
//     <svg>、<video>、data: 圖）當 fixture：開頭標題＋作者列（作者　·　網站　·　日期）、結尾原文連結、&nbsp; 變成字元不是實體、
//     void 元素自閉合、style / class / 事件屬性拿掉；R2 圖片包進去而且 manifest 有列；AVIF 改抓成功換成 WebP 並快取在 img-epub/
//     （第二次不再抓）、改抓還是 AVIF 時拿掉並記下來（第二次不再抓）、改抓失敗時拿掉且不記；Content-Type 說 JPEG 但檔頭是 AVIF
//     也照 AVIF 處理；超過 5MB 的圖（R2 與外部）換成說明文字；外部圖片抓得到就收、抓不到就拿掉；同一張圖用兩次只收一份；
//     dc:language（zh → zh-Hant、沒有 → zh-Hant）；永久刪除文章時 img-epub/ 快取跟著刪
// 不驗：KOReader 實際排版與中文字型（Kobo 實機，kobo-plan §7）、XHTML 內容模型的 EPUB 規格檢查（epubcheck，部署後用正式資料另外跑）、
//       真的對外抓圖（假 fetch）、大檔的記憶體與時間（正式環境實測）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { crc32 } from '../src/zip';
import { EPUB_IMG_PREFIX, epubLanguage, escapeXml, sniffImageType, writeEpub, type EpubSource } from '../src/epub';
import { releaseDocImages } from '../src/images';
import { BASE } from './helpers';
import { xmlError } from './xml-check';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 2, 3]);
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
const WEBP = new Uint8Array([...'RIFF'].map((c) => c.charCodeAt(0)).concat([20, 0, 0, 0], [...'WEBPVP8 '].map((c) => c.charCodeAt(0)), [1, 2, 3, 4]));
const AVIF = new Uint8Array([0, 0, 0, 0x1c, ...[...'ftypavif'].map((c) => c.charCodeAt(0)), 0, 0, 0, 0, 9, 9, 9]);
const BIG = 5 * 1024 * 1024 + 1;

type ZipEntry = { name: string; method: number; data: Uint8Array };
async function readZip(buf: ArrayBuffer): Promise<ZipEntry[]> {
  const v = new DataView(buf);
  const u8 = new Uint8Array(buf);
  let eocd = buf.byteLength - 22;
  while (eocd >= 0 && v.getUint32(eocd, true) !== 0x06054b50) eocd--;
  expect(eocd).toBeGreaterThanOrEqual(0);
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out: ZipEntry[] = [];
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(p, true)).toBe(0x02014b50);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const csize = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true);
    const off = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    let data = u8.slice(start, start + csize);
    if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    expect(crc32(data)).toBe(crc);
    out.push({ name, method, data });
    p += 46 + nlen;
  }
  return out;
}
const text = (e: ZipEntry[], name: string) => new TextDecoder().decode(e.find((x) => x.name === name)!.data);

function fakeFetch(table: Record<string, { status?: number; type?: string; body?: Uint8Array; length?: number }>) {
  const calls: { url: string; accept: string }[] = [];
  const f = async (u: string, init?: RequestInit) => {
    calls.push({ url: u, accept: new Headers(init?.headers).get('Accept') ?? '' });
    const t = table[u];
    if (!t) return new Response('nope', { status: 404 });
    const headers: Record<string, string> = { 'Content-Type': t.type ?? 'image/png' };
    if (t.length) headers['Content-Length'] = String(t.length);
    return new Response(t.body ?? PNG, { status: t.status ?? 200, headers });
  };
  return { f, calls };
}

const hex32 = () => crypto.randomUUID().replace(/-/g, '');
async function putR2(bytes: Uint8Array, type: string, ext: string, original?: string): Promise<string> {
  const name = `${hex32()}.${ext}`;
  await env.BUCKET.put(`img/${name}`, bytes, { httpMetadata: { contentType: type } });
  if (original) {
    await env.DB.prepare("INSERT INTO images (r2_key, original_url, doc_id, status, content_type, bytes, attempts, updated_at) VALUES (?, ?, 'x', 'ready', ?, ?, 1, ?)")
      .bind(`img/${name}`, original, type, bytes.length, new Date().toISOString()).run();
  }
  return name;
}

function source(html: string, over: Partial<EpubSource> = {}): EpubSource {
  return {
    id: 'doc' + hex32().slice(0, 10), title: '海獺的一天 & 其他', author: '王小明', site_name: '動物新聞', published_date: '2026-01-02',
    url: 'https://example.com/otter?a=1&b=2', language: 'zh', updated_at: '2026-12-14T03:04:05.000Z', html, ...over,
  };
}

async function build(src: EpubSource, fetchImpl?: (u: string, i?: RequestInit) => Promise<Response>) {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const w = writable.getWriter();
  const body = new Response(readable).arrayBuffer();
  const stats = await writeEpub(env, src, BASE, w, { fetchImpl: fetchImpl ?? (async () => new Response('x', { status: 404 })) });
  await w.close();
  const entries = await readZip(await body);
  return { stats, entries, article: text(entries, 'OEBPS/article.xhtml'), opf: text(entries, 'OEBPS/content.opf') };
}

describe('EPUB 結構', () => {
  it('mimetype 第一個、不壓縮；container.xml 指到 content.opf；各 XML 檔都合法', async () => {
    const { entries, opf } = await build(source('<p>你好</p>'));
    expect(entries[0].name).toBe('mimetype');
    expect(entries[0].method).toBe(0);
    expect(new TextDecoder().decode(entries[0].data)).toBe('application/epub+zip');
    expect(text(entries, 'META-INF/container.xml')).toContain('full-path="OEBPS/content.opf"');
    for (const n of ['META-INF/container.xml', 'OEBPS/content.opf', 'OEBPS/nav.xhtml', 'OEBPS/article.xhtml', 'OEBPS/toc.ncx']) {
      expect(xmlError(text(entries, n)), n).toBeNull();
    }
    expect(opf).toContain('version="3.0"');
    expect(opf).toContain('<dc:title>海獺的一天 &amp; 其他</dc:title>');
    expect(opf).toContain('<dc:creator>王小明</dc:creator>');
    expect(opf).toContain('<meta property="dcterms:modified">2026-12-14T03:04:05Z</meta>');
    expect(opf).toContain('properties="nav"');
    expect(opf).toContain('<itemref idref="article"/>');
  });

  it('真實文章 fixture：作者列、原文連結、&nbsp; 變字元、void 自閉合、表格保留、不安全或沒用的東西拿掉', async () => {
    const fixture = `<div class="post" style="color:#999">
<h2 id="s1">第一節：海獺怎麼睡覺</h2>
<p>海獺會手牽手&nbsp;睡覺，避免漂走。<br>這是第二行<span style="font-size:30px">放大字</span>。</p>
<p>A&amp;B &lt;tag&gt; “引號” — 破折號&hellip;</p>
<table><thead><tr><th>名稱</th><th colspan="2">數量</th></tr></thead><tbody><tr><td>海獺</td><td>3</td><td>4</td></tr></tbody></table>
<my-widget data-x="1"><p>自訂元素裡的字</p></my-widget>
<svg viewBox="0 0 10 10"><path d="M0 0"></path></svg>
<video src="https://example.com/v.mp4"></video>
<p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="佔位"> 後面的字</p>
<p onclick="x()" class="lead" data-foo="1">結尾<a href="javascript:alert(1)">壞連結</a><a href="https://example.com/x?a=1&amp;b=2">好連結</a><a href="#s1">內部</a></p>
<p>重複 id</p><p id="s1">同一個 id 再一次</p>
</div>`;
    const { article } = await build(source(fixture));
    expect(xmlError(article)).toBeNull();
    expect(article).toContain('<h1 class="jr-title">海獺的一天 &amp; 其他</h1>');
    expect(article).toContain('<p class="jr-byline">王小明　·　動物新聞　·　2026-01-02</p>');
    expect(article).toContain('原文：<a href="https://example.com/otter?a=1&amp;b=2">');
    expect(article).toContain('lang="zh-Hant" xml:lang="zh-Hant"');
    expect(article).toContain('手牽手 睡覺');
    expect(article).not.toContain('&nbsp;');
    expect(article).not.toContain('&hellip;');
    expect(article).toContain('<br/>這是第二行');
    expect(article).toContain('A&amp;B &lt;tag&gt;');
    expect(article).toContain('<th colspan="2">數量</th>');
    expect(article).toContain('<div><p>自訂元素裡的字</p></div>');
    expect(article).not.toMatch(/style=|class="post"|class="lead"|onclick|data-|<svg|<path|<video|javascript:|data:image/);
    expect(article).toContain('<a href="https://example.com/x?a=1&amp;b=2">好連結</a>');
    expect(article).toContain('<a href="#s1">內部</a>');
    expect(article).toContain('<a>壞連結</a>');
    expect(article.match(/id="s1"/g)).toHaveLength(1);
    expect(article).not.toContain('<img');
  });

  it('沒有作者 / 網站 / 日期時作者列只放有的；上傳檔（不是網址）不放原文連結；完整時間轉台灣日期', async () => {
    const a = await build(source('<p>x</p>', { author: null, site_name: '網站', published_date: '2026-03-01T20:00:00Z', url: 'jreader-file:abc' }));
    expect(a.article).toContain('<p class="jr-byline">網站　·　2026-03-02</p>');
    expect(a.article).not.toContain('jr-source');
    const b = await build(source('<p>x</p>', { author: null, site_name: null, published_date: null }));
    expect(b.article).not.toContain('jr-byline');
  });

  it('dc:language：zh → zh-Hant、沒有或不合法 → zh-Hant、其他照用', () => {
    expect(epubLanguage('zh')).toBe('zh-Hant');
    expect(epubLanguage(null)).toBe('zh-Hant');
    expect(epubLanguage('不是語言')).toBe('zh-Hant');
    expect(epubLanguage('en')).toBe('en');
    expect(epubLanguage('zh-CN')).toBe('zh-CN');
  });

  it('XML 檢查本身會抓到 HTML 寫法（確認上面的「合法」有意義）', () => {
    expect(xmlError('<p>a<br>b</p>')).not.toBeNull();
    expect(xmlError('<p>a&nbsp;b</p>')).not.toBeNull();
    expect(xmlError('<p class=x>a</p>')).not.toBeNull();
    expect(xmlError('<p a="1" a="2">a</p>')).not.toBeNull();
    expect(xmlError('<p><b>a</p></b>')).not.toBeNull();
    expect(xmlError('<p>a</p><p>b</p>')).not.toBeNull();
    expect(xmlError('<?xml version="1.0"?>\n<!DOCTYPE html>\n<html><p>a&amp;b&#160;<br/></p></html>\n')).toBeNull();
  });

  it('escapeXml 拿掉 XML 不允許的控制字元', () => {
    expect(escapeXml('a\u0001b\u000bc\td')).toBe('abc\td');
    expect(escapeXml('"x"\n', true)).toBe('&quot;x&quot; ');
  });
});

describe('EPUB 圖片', () => {
  it('R2 圖片包進去、manifest 有列；同一張圖用兩次只收一份；本站絕對網址也認', async () => {
    const name = await putR2(WEBP, 'image/webp', 'webp');
    const { entries, article, opf, stats } = await build(source(`<p><img src="/img/${name}" alt="海獺"></p><figure><img src="${BASE}/img/${name}"><figcaption>圖說</figcaption></figure>`));
    expect(stats).toMatchObject({ images: 1, tooLarge: 0, dropped: 0 });
    const img = entries.find((e) => e.name === 'OEBPS/images/img001.webp')!;
    expect(img.method).toBe(0);
    expect([...img.data]).toEqual([...WEBP]);
    expect(opf).toContain('<item id="img1" href="images/img001.webp" media-type="image/webp"/>');
    expect(article.match(/<img [^>]*src="images\/img001\.webp"/g)).toHaveLength(2);
    expect(article).toContain('<img src="images/img001.webp" alt="海獺"/>');
    expect(xmlError(article)).toBeNull();
  });

  it('AVIF：改用不含 AVIF 的 Accept 抓原始網址，拿到 WebP 就收、存 img-epub/；第二次直接用快取', async () => {
    const orig = `https://cdn.example.com/${hex32()}.jpg`;
    const name = await putR2(AVIF, 'image/avif', 'avif', orig);
    const ff = fakeFetch({ [orig]: { body: WEBP, type: 'image/webp' } });
    const r1 = await build(source(`<p><img src="/img/${name}"></p>`), ff.f);
    expect(r1.stats).toMatchObject({ images: 1, avifReplaced: 1 });
    expect(ff.calls).toEqual([{ url: orig, accept: 'image/webp,image/jpeg,image/png' }]);
    expect(r1.opf).toContain('media-type="image/webp"');
    expect(r1.article).toContain('<img alt="" src="images/img001.webp"/>');
    const cached = await env.BUCKET.get(EPUB_IMG_PREFIX + name);
    expect(cached?.httpMetadata?.contentType).toBe('image/webp');
    await cached?.body.cancel();
    const r2 = await build(source(`<p><img src="/img/${name}"></p>`), ff.f);
    expect(r2.stats.images).toBe(1);
    expect(ff.calls).toHaveLength(1);
  });

  it('AVIF：改抓還是 AVIF → 拿掉並記下來，第二次不再抓；改抓失敗 → 拿掉、不記', async () => {
    const orig = `https://cdn.example.com/${hex32()}.jpg`;
    const name = await putR2(AVIF, 'image/avif', 'avif', orig);
    const ff = fakeFetch({ [orig]: { body: AVIF, type: 'image/jpeg' } });
    const r1 = await build(source(`<p>前<img src="/img/${name}">後</p>`), ff.f);
    expect(r1.stats).toMatchObject({ images: 0, dropped: 1 });
    expect(r1.article).toContain('<p>前後</p>');
    const marker = await env.BUCKET.head(EPUB_IMG_PREFIX + name);
    expect(marker?.customMetadata?.unavailable).toBe('image/avif');
    await build(source(`<p><img src="/img/${name}"></p>`), ff.f);
    expect(ff.calls).toHaveLength(1);

    const orig2 = `https://cdn.example.com/${hex32()}.jpg`;
    const name2 = await putR2(AVIF, 'image/avif', 'avif', orig2);
    const r2 = await build(source(`<p><img src="/img/${name2}"></p>`));
    expect(r2.stats.dropped).toBe(1);
    expect(await env.BUCKET.head(EPUB_IMG_PREFIX + name2)).toBeNull();
  });

  it('Content-Type 說 JPEG、檔頭是 AVIF：照 AVIF 處理', async () => {
    expect(sniffImageType(AVIF)).toBe('image/avif');
    expect(sniffImageType(JPEG)).toBe('image/jpeg');
    const orig = `https://cdn.example.com/${hex32()}.jpg`;
    const name = await putR2(AVIF, 'image/jpeg', 'jpg', orig);
    const ff = fakeFetch({ [orig]: { body: JPEG, type: 'image/jpeg' } });
    const r = await build(source(`<p><img src="/img/${name}"></p>`), ff.f);
    expect(r.stats).toMatchObject({ images: 1, avifReplaced: 1 });
    expect(r.opf).toContain('href="images/img001.jpg" media-type="image/jpeg"');
  });

  it('超過 5MB 的圖（R2 與外部）換成說明文字', async () => {
    const bigBytes = new Uint8Array(BIG);
    bigBytes.set([0xff, 0xd8, 0xff]);
    const big = await putR2(bigBytes, 'image/jpeg', 'jpg');
    const ext = 'https://cdn.example.com/huge.png';
    const ff = fakeFetch({ [ext]: { length: BIG } });
    const r = await build(source(`<p><img src="/img/${big}"></p><p><img src="${ext}"></p>`), ff.f);
    expect(r.stats).toMatchObject({ images: 0, tooLarge: 2 });
    expect(r.article.match(/<span class="jr-note">（圖片太大，沒有收進這本 EPUB）<\/span>/g)).toHaveLength(2);
    expect(r.entries.some((e) => e.name.startsWith('OEBPS/images/'))).toBe(false);
    expect(xmlError(r.article)).toBeNull();
  });

  it('外部圖片：抓得到就收（Accept 不要 AVIF）、抓不到或不是圖就拿掉', async () => {
    const ok = 'https://cdn.example.com/ok.png';
    const html = 'https://cdn.example.com/page.html';
    const ff = fakeFetch({ [ok]: { body: PNG, type: 'image/png' }, [html]: { body: new TextEncoder().encode('<html></html>'), type: 'text/html' } });
    const r = await build(source(`<p><img src="${ok}"><img src="https://cdn.example.com/gone.png"><img src="${html}"><img src="relative/x.png"></p>`), ff.f);
    expect(r.stats).toMatchObject({ images: 1, dropped: 3 });
    expect(r.opf).toContain('href="images/img001.png" media-type="image/png"');
    expect(r.article.match(/<img /g)).toHaveLength(1);
    expect(ff.calls.find((c) => c.url === ok)?.accept).not.toContain('avif');
  });

  it('永久刪除文章、沒人用的圖被刪時，img-epub/ 快取一起刪', async () => {
    const name = await putR2(AVIF, 'image/avif', 'avif');
    await env.BUCKET.put(EPUB_IMG_PREFIX + name, WEBP, { httpMetadata: { contentType: 'image/webp' } });
    const docId = 'doc' + hex32().slice(0, 10);
    await env.DB.prepare('INSERT INTO image_refs (doc_id, r2_key) VALUES (?, ?)').bind(docId, `img/${name}`).run();
    await releaseDocImages(env, docId);
    expect(await env.BUCKET.head(`img/${name}`)).toBeNull();
    expect(await env.BUCKET.head(EPUB_IMG_PREFIX + name)).toBeNull();
  });
});
