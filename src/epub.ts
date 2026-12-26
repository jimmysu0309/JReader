// 單篇文章 → EPUB 3（Kobo 上的 KOReader 用，SPEC §21、docs/kobo-plan.md §4）。src/wallabag.ts 的 export.epub 呼叫。
//
// 容器沿用 src/zip.ts 的 ZipWriter，串流寫出（一篇最多幾十 MB 圖片，不在記憶體裡組整個檔）：
//   mimetype（第一個、不壓縮，EPUB 規格要求）→ META-INF/container.xml → OEBPS/images/*（邊抓邊寫）
//   → OEBPS/article.xhtml → nav.xhtml、toc.ncx、style.css、content.opf（要等圖片處理完才知道留哪幾張，所以放最後；
//   zip 裡的順序除了 mimetype 之外不重要）
//
// 內文：R2 的 HTML 已經過 sanitizeHtml。用 linkedom 解析後自己走節點輸出 XHTML——linkedom 的 toString() 輸出的是
// HTML 不是 XML（void 元素不自閉合、屬性名可能不合法），嚴格的 EPUB 閱讀器會壞。文字一律當 UTF-8 字元輸出、
// 只逸出 & < > "，所以 &nbsp; 這類 HTML 實體不會出現在 XHTML 裡；屬性只留白名單；inline style 拿掉（字型、
// 字級、顏色交給 KOReader 設定）。
//
// 圖片（docs/kobo-plan.md §4、§4.1）：
//   - /img/<檔名>（已搬到 R2）直接讀 R2；外部網址抓一次（逾時 5 秒），抓不到就拿掉那張 <img>（KOReader 離線讀）
//   - AVIF（KOReader 讀不了）：拿 images 表的原始網址、Accept 不要 AVIF 再抓一次，抓到的存 R2 `img-epub/<同檔名>`
//     下次直接用；還是 AVIF 就存一個「沒有替代格式」的空標記（下次不再白抓），抓不到就拿掉那張圖
//   - 單張超過 5MB：不收，換成一行說明文字
//   - 只收 JPEG / PNG / GIF / WebP / SVG（EPUB 3.3 核心媒體型別）；Content-Type 跟檔頭不一致時以檔頭為準
// 不縮圖（Workers 沒有免費的縮圖）、不快取整本 EPUB（外掛每篇只抓一次）

import { parseHTML } from 'linkedom';
import { ZipWriter } from './zip';
import { IMG_PREFIX } from './images';
import { t } from './i18n';
import { readCapped, type Env } from './util';

export const EPUB_IMG_PREFIX = 'img-epub/';
export const EPUB_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const EXTERNAL_TIMEOUT_MS = 5_000;
const AVIF_REFETCH_TIMEOUT_MS = 10_000;
const IMAGE_CONCURRENCY = 4;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const NO_AVIF_ACCEPT = 'image/webp,image/jpeg,image/png';
const EXTERNAL_ACCEPT = 'image/webp,image/jpeg,image/png,image/gif,image/svg+xml;q=0.8';
const R2_NAME = /^[0-9a-f]{32}\.[a-z0-9]{2,5}$/;

const EPUB_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
};

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export type EpubSource = {
  id: string; title: string | null; author: string | null; site_name: string | null; published_date: string | null;
  url: string; language: string | null; updated_at: string; html: string;
};
export type EpubStats = { images: number; tooLarge: number; dropped: number; avifReplaced: number };

type Resolved =
  | { kind: 'ok'; bytes: Uint8Array; type: string; avifReplaced?: boolean }
  | { kind: 'too-large' }
  | { kind: 'drop'; reason: string };

// ---------- 圖片 ----------

// 檔頭判斷格式（R2 的 Content-Type 偶爾不準；AVIF 偽裝成 image/jpeg 也抓得到）
export function sniffImageType(b: Uint8Array): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  const ascii = (s: number, e: number) => String.fromCharCode(...b.subarray(s, e));
  if (b.length >= 6 && ascii(0, 4) === 'GIF8') return 'image/gif';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 12 && ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    return 'image/heif'; // heic / mif1 等：EPUB 不收
  }
  const head = new TextDecoder().decode(b.subarray(0, 512)).trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return null;
}

function typeOf(bytes: Uint8Array, declared: string | undefined | null): string {
  return sniffImageType(bytes) ?? String(declared ?? '').split(';')[0].trim().toLowerCase();
}

type Fetched = { ok: true; bytes: Uint8Array; type: string } | { ok: false; tooLarge?: boolean; error: string };

async function fetchImageBytes(url: string, referer: string | null, accept: string, timeoutMs: number, fetchImpl: FetchImpl): Promise<Fetched> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      headers: { 'User-Agent': UA, Accept: accept, ...(referer && /^https?:/i.test(referer) ? { Referer: referer } : {}) },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { ok: false, error: `NETWORK ${String((e as Error)?.message ?? e).slice(0, 80)}` };
  }
  if (!res.ok) { await res.body?.cancel().catch(() => {}); return { ok: false, error: `HTTP ${res.status}` }; }
  if (Number(res.headers.get('Content-Length') || 0) > EPUB_MAX_IMAGE_BYTES) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, tooLarge: true, error: 'TOO_LARGE' };
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await readCapped(res.body, EPUB_MAX_IMAGE_BYTES); // 邊讀邊數，超過就停（不靠 Content-Length）
  } catch (e) {
    return { ok: false, error: `NETWORK ${String((e as Error)?.message ?? e).slice(0, 80)}` };
  }
  if (!bytes) return { ok: false, tooLarge: true, error: 'TOO_LARGE' };
  if (!bytes.length) return { ok: false, error: 'EMPTY' };
  return { ok: true, bytes, type: typeOf(bytes, res.headers.get('Content-Type')) };
}

// R2 裡的 AVIF → 同一個原始網址改要 WebP / JPEG / PNG。結果（或「沒有替代格式」）快取在 img-epub/<檔名>
async function replaceAvif(env: Env, name: string, referer: string, fetchImpl: FetchImpl | null): Promise<Resolved> {
  const cacheKey = EPUB_IMG_PREFIX + name;
  const cached = await env.BUCKET.get(cacheKey);
  if (cached) {
    if (cached.customMetadata?.unavailable) { await cached.body.cancel().catch(() => {}); return { kind: 'drop', reason: 'avif-cached-unavailable' }; }
    const bytes = new Uint8Array(await cached.arrayBuffer());
    const type = typeOf(bytes, cached.httpMetadata?.contentType);
    return EPUB_TYPES[type] ? { kind: 'ok', bytes, type, avifReplaced: true } : { kind: 'drop', reason: 'avif-cache-bad' };
  }
  if (!fetchImpl) return { kind: 'drop', reason: 'avif-no-fetch' };
  const row = await env.DB.prepare('SELECT original_url FROM images WHERE r2_key = ?').bind(IMG_PREFIX + name).first<{ original_url: string | null }>();
  const original = row?.original_url;
  if (!original || !/^https?:\/\//i.test(original)) return { kind: 'drop', reason: 'avif-no-original' };
  const r = await fetchImageBytes(original, referer, NO_AVIF_ACCEPT, AVIF_REFETCH_TIMEOUT_MS, fetchImpl);
  if (!r.ok) return r.tooLarge ? { kind: 'too-large' } : { kind: 'drop', reason: `avif-refetch ${r.error}` };
  if (!EPUB_TYPES[r.type]) {
    // 原站只給 AVIF（或別的 EPUB 不收的格式）：記下來，下次不再白抓
    await env.BUCKET.put(cacheKey, new Uint8Array(0), { customMetadata: { unavailable: r.type || 'unknown' } });
    return { kind: 'drop', reason: `avif-still ${r.type}` };
  }
  await env.BUCKET.put(cacheKey, r.bytes, { httpMetadata: { contentType: r.type } });
  return { kind: 'ok', bytes: r.bytes, type: r.type, avifReplaced: true };
}

// 一張圖：src 是 /img/<檔名>（或本站絕對網址）→ R2；http(s) → 外部抓；其他（data:、相對路徑）→ 拿掉
async function resolveImage(env: Env, src: string, referer: string, fetchImpl: FetchImpl | null): Promise<Resolved> {
  // 本站絕對網址在 prepare 已轉成 /img/ 相對路徑
  const name = src.startsWith('/img/') ? src.slice(5) : null;
  if (name !== null) {
    if (!R2_NAME.test(name)) return { kind: 'drop', reason: 'bad-name' };
    const head = await env.BUCKET.head(IMG_PREFIX + name);
    if (!head) return { kind: 'drop', reason: 'r2-missing' };
    const declared = (head.httpMetadata?.contentType ?? '').toLowerCase();
    if (declared === 'image/avif' || name.endsWith('.avif')) return replaceAvif(env, name, referer, fetchImpl);
    if (head.size > EPUB_MAX_IMAGE_BYTES) return { kind: 'too-large' };
    const obj = await env.BUCKET.get(IMG_PREFIX + name);
    if (!obj) return { kind: 'drop', reason: 'r2-missing' };
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const type = typeOf(bytes, declared);
    if (type === 'image/avif') return replaceAvif(env, name, referer, fetchImpl);
    return EPUB_TYPES[type] ? { kind: 'ok', bytes, type } : { kind: 'drop', reason: `type ${type}` };
  }
  if (/^https?:\/\//i.test(src)) {
    if (!fetchImpl) return { kind: 'drop', reason: 'external-off' };
    const r = await fetchImageBytes(src, referer, EXTERNAL_ACCEPT, EXTERNAL_TIMEOUT_MS, fetchImpl);
    if (!r.ok) return r.tooLarge ? { kind: 'too-large' } : { kind: 'drop', reason: r.error };
    return EPUB_TYPES[r.type] ? { kind: 'ok', bytes: r.bytes, type: r.type } : { kind: 'drop', reason: `type ${r.type}` };
  }
  return { kind: 'drop', reason: 'unsupported-src' };
}

// ---------- XHTML ----------

const VOID = new Set(['br', 'hr', 'img', 'wbr', 'col', 'area']);
// 整個節點（含內容）丟掉：EPUB 裡放不了或沒意義的。inline <svg> 多半是圖示，屬性名在 HTML 解析時已被轉小寫（viewBox→viewbox），留著也畫不對
const DROP = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'meta', 'base', 'template',
  'noscript', 'form', 'input', 'button', 'select', 'textarea', 'video', 'audio', 'source', 'track', 'canvas', 'svg',
  'head', 'title', 'dialog', 'map',
]);
// 只留標籤、內容照輸出：結構性的外殼
const UNWRAP = new Set(['html', 'body', 'picture', 'font', 'center']);
const KNOWN = new Set([
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption', 'cite', 'code', 'col', 'colgroup',
  'data', 'dd', 'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5',
  'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'nav', 'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's',
  'samp', 'section', 'small', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time',
  'tr', 'u', 'ul', 'var', 'wbr', 'area',
]);
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'i', 'ins', 'kbd', 'mark', 'q',
  's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'label', 'font']);
const ATTRS: Record<string, Set<string>> = {
  '*': new Set(['id', 'lang', 'dir', 'title']),
  a: new Set(['href']),
  img: new Set(['src', 'alt']),
  td: new Set(['colspan', 'rowspan', 'headers']),
  th: new Set(['colspan', 'rowspan', 'headers', 'scope', 'abbr']),
  col: new Set(['span']), colgroup: new Set(['span']),
  ol: new Set(['start', 'reversed', 'type']),
  li: new Set(['value']),
  blockquote: new Set(['cite']), q: new Set(['cite']), del: new Set(['cite', 'datetime']), ins: new Set(['cite', 'datetime']),
  time: new Set(['datetime']), data: new Set(['value']),
};

// XML 1.0 不允許的字元（控制字元、落單的 surrogate、U+FFFE / U+FFFF）
const BAD_XML_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
export function escapeXml(s: string, attr = false): string {
  const out = s.replace(BAD_XML_CHARS, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return attr ? out.replace(/"/g, '&quot;').replace(/[\t\n\r]/g, ' ') : out;
}

// linkedom 的節點（Workers 的型別裡沒有 DOM；Element 這個名字是 HTMLRewriter 的），只宣告用到的部分
type Node = { nodeType: number; nodeValue?: string | null; localName?: string; childNodes: ArrayLike<Node>; attributes?: ArrayLike<{ name: string; value: string }> };
type DomEl = Node & {
  getAttribute(n: string): string | null; setAttribute(n: string, v: string): void; hasAttribute(n: string): boolean;
  remove(): void; replaceWith(n: DomEl): void; textContent: string | null;
  ownerDocument: { createElement(tag: string): DomEl };
};
type DomDoc = { querySelectorAll(sel: string): ArrayLike<DomEl> };

function safeHref(v: string): string | null {
  const h = v.trim();
  if (/^(https?:|mailto:)/i.test(h)) return h;
  if (h.startsWith('#') && h.length > 1) return h;
  return null;
}

// 把節點樹輸出成 XHTML 字串
function serialize(nodes: ArrayLike<Node>, ids: Set<string>, out: string[]): void {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.nodeType === 3) { out.push(escapeXml(n.nodeValue ?? '')); continue; }
    if (n.nodeType !== 1) continue; // 註解、處理指令、CDATA
    const tag = String(n.localName ?? '').toLowerCase();
    if (DROP.has(tag)) continue;
    if (UNWRAP.has(tag)) { serialize(n.childNodes, ids, out); continue; }
    // 不認得的元素（自訂元素、拼錯的）：行內內容當 span、其他當 div，不讓奇怪的標籤名進 XHTML
    const name = KNOWN.has(tag) ? tag : INLINE.has(tag) ? 'span' : 'div';
    const allowed = ATTRS[name];
    let attrs = '';
    for (const a of Array.from(n.attributes ?? [])) {
      const an = a.name.toLowerCase();
      let v = a.value ?? '';
      // class 只留這裡自己加的 jr-*（說明文字的樣式）；原文的 class 沒有對應的 CSS
      if (an === 'class') { if (/^jr-[a-z-]+$/.test(v)) attrs += ` class="${v}"`; continue; }
      if (!ATTRS['*'].has(an) && !allowed?.has(an)) continue;
      if (an === 'href') { const h = safeHref(v); if (!h) continue; v = h; }
      if (an === 'id') { if (!/^[A-Za-z_][\w.-]*$/.test(v) || ids.has(v)) continue; ids.add(v); }
      if (an === 'lang' && !/^[A-Za-z]{1,8}(-[A-Za-z0-9]{1,8})*$/.test(v)) continue;
      attrs += ` ${an}="${escapeXml(v, true)}"`;
    }
    if (VOID.has(name)) { out.push(`<${name}${attrs}/>`); continue; }
    out.push(`<${name}${attrs}>`);
    serialize(n.childNodes, ids, out);
    out.push(`</${name}>`);
  }
}

// 作者列的日期：純日期原樣；完整時間換成台灣日期（同 JRead formatDay 的輸出格式 YYYY-MM-DD）
function formatDay(raw: string | null): string {
  if (!raw) return '';
  const pure = /^\s*(\d{4})-(\d{2})-(\d{2})\s*$/.exec(raw);
  if (pure) return `${pure[1]}-${pure[2]}-${pure[3]}`;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

// dc:language：文件的 language 合法就用；中文沒寫字形的當繁中（預設使用情境的中文文章以繁中為主，KOReader 依語言挑字形）
export function epubLanguage(lang: string | null): string {
  const l = (lang ?? '').trim();
  if (!/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/.test(l)) return 'zh-Hant';
  if (l.toLowerCase() === 'zh') return 'zh-Hant';
  return l;
}

function parseBody(html: string): { body: Node; doc: DomDoc } {
  const full = /<body[\s>]/i.test(html) ? html : `<!DOCTYPE html><html><head></head><body>${html}</body></html>`;
  const { document } = parseHTML(full);
  return { body: (document.body ?? document.documentElement) as unknown as Node, doc: document as unknown as DomDoc };
}

// ---------- 組 EPUB ----------

function containerXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`;
}

const CSS = `img { max-width: 100%; height: auto; }
figure { margin: 1em 0; }
blockquote { margin: 1em 0 1em 1.5em; }
pre { white-space: pre-wrap; }
table { border-collapse: collapse; }
td, th { border: 1px solid #888; padding: 0.2em 0.4em; }
.jr-byline, .jr-source, .jr-note { font-size: 0.85em; }
.jr-note { font-style: italic; }
`;

function xhtmlPage(title: string, lang: string, body: string): string {
  const tl = escapeXml(title, true);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${lang}" xml:lang="${lang}">
<head>
<meta charset="UTF-8"/>
<title>${tl}</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
${body}
</body>
</html>
`;
}

function modifiedStamp(iso: string): string {
  const d = new Date(iso);
  return (Number.isNaN(d.getTime()) ? new Date() : d).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

type Prepared = { body: Node; imgs: { el: DomEl; src: string }[]; srcs: string[] };

// 解析 HTML、找出要處理的圖片（同一個 src 只處理一次）。在開始串流之前做，出錯可以回正常的錯誤碼
function prepare(html: string, origin: string): Prepared {
  const { body, doc } = parseBody(html);
  const imgs: { el: DomEl; src: string }[] = [];
  const srcs: string[] = [];
  const seen = new Set<string>();
  for (const el of Array.from(doc.querySelectorAll('img'))) {
    let src = (el.getAttribute('src') || '').trim().replace(/&amp;/g, '&');
    // 本站絕對網址的 /img/ 跟相對路徑是同一張圖
    if (src.startsWith(origin + '/img/')) src = src.slice(origin.length);
    imgs.push({ el, src });
    if (src && !seen.has(src)) { seen.add(src); srcs.push(src); }
  }
  return { body, imgs, srcs };
}

// 寫整本 EPUB 到 writer（不關閉 writer，呼叫端處理）
export async function writeEpub(env: Env, src: EpubSource, origin: string, writer: WritableStreamDefaultWriter<Uint8Array>,
  deps: { fetchImpl?: FetchImpl } = {}, prepared: Prepared = prepare(src.html, origin)): Promise<EpubStats> {
  const fetchImpl: FetchImpl | null = deps.fetchImpl ?? (env.MIRROR_IMAGES === 'off' ? null : (u, i) => fetch(u, i));
  const zip = new ZipWriter(writer);
  const mtime = new Date(src.updated_at);
  const when = Number.isNaN(mtime.getTime()) ? new Date() : mtime;
  await zip.add('mimetype', 'application/epub+zip', when, { store: true });
  await zip.add('META-INF/container.xml', containerXml(), when);

  // 圖片：同時處理 IMAGE_CONCURRENCY 張（大部分時間在等 R2 / 網路），照順序寫進 zip；記憶體最多 4 × 5MB
  const stats: EpubStats = { images: 0, tooLarge: 0, dropped: 0, avifReplaced: 0 };
  const result = new Map<string, { href: string; type: string } | 'too-large' | 'drop'>();
  const manifest: { id: string; href: string; type: string }[] = [];
  const work = (s: string) => resolveImage(env, s, src.url, fetchImpl).catch((e): Resolved => ({ kind: 'drop', reason: `error ${String(e).slice(0, 80)}` }));
  const queue = prepared.srcs;
  const inflight: Promise<Resolved>[] = [];
  let next = 0;
  for (let k = 0; k < queue.length; k++) {
    while (inflight.length < IMAGE_CONCURRENCY && next < queue.length) inflight.push(work(queue[next++]));
    const r = await inflight.shift()!;
    if (r.kind === 'ok') {
      const n = manifest.length + 1;
      const href = `images/img${String(n).padStart(3, '0')}.${EPUB_TYPES[r.type]}`;
      await zip.add(`OEBPS/${href}`, r.bytes, when, { store: r.type !== 'image/svg+xml' });
      manifest.push({ id: `img${n}`, href, type: r.type });
      result.set(queue[k], { href, type: r.type });
      stats.images++;
      if (r.avifReplaced) stats.avifReplaced++;
    } else {
      result.set(queue[k], r.kind);
      if (r.kind === 'too-large') stats.tooLarge++; else stats.dropped++;
    }
  }

  // 改寫 <img>：收進來的指到 images/…；太大的換成說明；其餘拿掉
  const tooLargeText = t('（圖片太大，沒有收進這本 EPUB）');
  for (const { el, src: s } of prepared.imgs) {
    const r = s ? result.get(s) : 'drop';
    if (r && typeof r === 'object') {
      el.setAttribute('src', r.href);
      if (!el.hasAttribute('alt')) el.setAttribute('alt', '');
    } else if (r === 'too-large') {
      const note = el.ownerDocument.createElement('span');
      note.setAttribute('class', 'jr-note');
      note.textContent = tooLargeText;
      el.replaceWith(note);
    } else {
      el.remove();
    }
  }

  const lang = epubLanguage(src.language);
  const title = (src.title ?? '').trim() || src.url;
  const parts: string[] = [`<h1 class="jr-title">${escapeXml(title)}</h1>`];
  const byline = [src.author, src.site_name, formatDay(src.published_date)].map((x) => (x ?? '').trim()).filter(Boolean);
  if (byline.length) parts.push(`<p class="jr-byline">${escapeXml(byline.join('　·　'))}</p>`);
  const content: string[] = [];
  const ids = new Set<string>();
  serialize(prepared.body.childNodes, ids, content);
  parts.push(content.join(''));
  if (/^https?:\/\//i.test(src.url)) {
    parts.push('<hr/>', `<p class="jr-source">${escapeXml(t('原文'))}：<a href="${escapeXml(src.url, true)}">${escapeXml(src.url)}</a></p>`);
  }
  await zip.add('OEBPS/article.xhtml', xhtmlPage(title, lang, parts.join('\n')), when);

  const tl = escapeXml(title);
  await zip.add('OEBPS/nav.xhtml', xhtmlPage(title, lang,
    `<nav epub:type="toc" id="toc"><h1>${tl}</h1><ol><li><a href="article.xhtml">${tl}</a></li></ol></nav>`), when);
  await zip.add('OEBPS/toc.ncx', `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="urn:jreader:${escapeXml(src.id, true)}"/></head>
<docTitle><text>${tl}</text></docTitle>
<navMap><navPoint id="p1" playOrder="1"><navLabel><text>${tl}</text></navLabel><content src="article.xhtml"/></navPoint></navMap>
</ncx>
`, when);
  await zip.add('OEBPS/style.css', CSS, when);
  const author = (src.author ?? '').trim();
  await zip.add('OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="${lang}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">urn:jreader:${escapeXml(src.id)}</dc:identifier>
<dc:title>${tl}</dc:title>
<dc:language>${lang}</dc:language>
${author ? `<dc:creator>${escapeXml(author)}</dc:creator>\n` : ''}${src.site_name?.trim() ? `<dc:publisher>${escapeXml(src.site_name.trim())}</dc:publisher>\n` : ''}${/^https?:\/\//i.test(src.url) ? `<dc:source>${escapeXml(src.url)}</dc:source>\n` : ''}<meta property="dcterms:modified">${modifiedStamp(src.updated_at)}</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="article" href="article.xhtml" media-type="application/xhtml+xml"/>
<item id="css" href="style.css" media-type="text/css"/>
${manifest.map((m) => `<item id="${m.id}" href="${m.href}" media-type="${m.type}"/>`).join('\n')}
</manifest>
<spine toc="ncx">
<itemref idref="article"/>
</spine>
</package>
`, when);
  await zip.finish();
  return stats;
}

// 串流回應：先解析（出錯丟出去，由呼叫端回 500），再一邊產生一邊送
export function epubResponse(env: Env, src: EpubSource, origin: string, ctx?: ExecutionContext, deps: { fetchImpl?: FetchImpl } = {}): Response {
  const prepared = prepare(src.html, origin);
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const work = writeEpub(env, src, origin, writer, deps, prepared).then(
    async (stats) => {
      if (stats.tooLarge || stats.dropped || stats.avifReplaced) console.log('[jreader] EPUB', src.id, stats);
      await writer.close().catch(() => {});
    },
    async (e) => {
      // 寫到一半出錯：中斷串流，KOReader 看到連線錯誤會刪掉半個檔，不會留一本壞的 EPUB
      console.error('[jreader] EPUB 產生失敗', src.id, e);
      await writer.abort(e).catch(() => {});
    },
  );
  ctx?.waitUntil(work);
  return new Response(readable, {
    headers: {
      'Content-Type': 'application/epub+zip',
      'Content-Disposition': `attachment; filename="${src.id.replace(/[^\w.-]/g, '_')}.epub"`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    },
  });
}
