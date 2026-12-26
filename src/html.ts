// 文章 HTML 處理：安全過濾、轉純文字、重點文字定位

// 整個節點（含內容）移除。與 JRead sanitizeHtml 的 denylist 同方向；JRead 讀取端另有
// allowlist（sanitizeDom），這層是伺服器自己的防線（分享頁會直接輸出 HTML）。
const DROP_TAGS = [
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'link', 'meta', 'base', 'template', 'noscript', 'form', 'input', 'button',
  'select', 'textarea',
  // svg / math：SMIL 的 <animate attributeName="href" values="javascript:…"> 不在下面的網址屬性檢查範圍；JRead 讀取端
  // 本來就整棵拿掉（SANITIZE_EXCISE_TAGS），這裡先拿掉不影響顯示
  'svg', 'math',
];
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'background', 'cite', 'data']);

// HTMLRewriter 給的屬性值沒有解實體，瀏覽器卻會先解再當網址用：&#106;avascript:、javascript&colon;、
// java&Tab;script: 都會執行。判斷前照瀏覽器的規則解開（數字實體可以沒有分號）
function decodeForScheme(v: string): string {
  return v
    .replace(/&#x([0-9a-f]+);?/gi, (m, h: string) => { try { return String.fromCodePoint(parseInt(h, 16)); } catch { return m; } })
    .replace(/&#(\d+);?/g, (m, d: string) => { try { return String.fromCodePoint(parseInt(d, 10)); } catch { return m; } })
    .replace(/&colon;/gi, ':').replace(/&(tab|newline);/gi, ' ');
}

export function isDangerousUrl(raw: string): boolean {
  // 去掉控制字元與空白後判斷 scheme（防 "java\nscript:" 這類繞法）
  const v = decodeForScheme(raw);
  const t = v.replace(/[\u0000- \u007f-\u009f]/g, '').toLowerCase();
  return t.startsWith('javascript:') || t.startsWith('vbscript:') || t.startsWith('data:text/html');
}

export async function sanitizeHtml(html: string): Promise<string> {
  let rw = new HTMLRewriter();
  for (const tag of DROP_TAGS) rw = rw.on(tag, { element: (e) => { e.remove(); } });
  rw = rw.on('*', {
    element: (e) => {
      const attrs = [...e.attributes];
      for (const [name, value] of attrs) {
        const n = name.toLowerCase();
        if (n.startsWith('on') || n === 'srcdoc' || n === 'style' && /expression\s*\(|url\s*\(\s*['"]?\s*javascript:/i.test(value)) {
          e.removeAttribute(name);
        } else if (URL_ATTRS.has(n) && isDangerousUrl(value)) {
          e.removeAttribute(name);
        } else if (n === 'srcset' && /javascript:/i.test(value)) {
          e.removeAttribute(name);
        }
      }
    },
  });
  rw = rw.onDocument({ comments: (c) => { c.remove(); } });
  return rw.transform(new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })).text();
}

const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—',
  ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', times: '×', deg: '°', shy: '­',
  eacute: 'é', egrave: 'è', aacute: 'á', agrave: 'à', oacute: 'ó', uacute: 'ú', iacute: 'í',
  ntilde: 'ñ', ouml: 'ö', uuml: 'ü', auml: 'ä', ccedil: 'ç', szlig: 'ß', zwj: '‍', zwnj: '‌',
};
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, g: string) => {
    if (g[0] === '#') {
      const cp = g[1] === 'x' || g[1] === 'X' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return NAMED[g.toLowerCase()] ?? m;
  });
}

const BLOCK = /<\/?(p|div|li|ul|ol|dl|dt|dd|h[1-6]|blockquote|pre|figure|figcaption|table|thead|tbody|tfoot|tr|td|th|caption|section|article|aside|header|footer|main|nav|details|summary|hr|br|address)\b[^>]*>/gi;

// 已過濾的 HTML → 純文字（段落邊界換行）。用於重點定位與字數，不追求排版正確。
export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(BLOCK, '\n')
      .replace(/<[^>]*>/g, ''),
  );
}

// 寬鬆比對：只留字母 / 數字（含 CJK），小寫。與 JRead reader-highlights 的寬鬆比對同方向
const LOOSE_CHAR = /[\p{L}\p{N}]/u;
function looseWithMap(s: string): { flat: string; map: number[] } {
  let flat = '';
  const map: number[] = [];
  let i = 0;
  for (const ch of s) {
    if (LOOSE_CHAR.test(ch)) {
      // flat 的每個 UTF-16 單位都要對到一個原文位置：BMP 以外的字（𠮷、擴充區漢字）佔兩個單位、少數字轉小寫會變長
      //（İ → i̇），只 push 一次的話這個字之後的位置全部偏掉，靠近文末的還會查到 undefined
      const low = ch.toLowerCase();
      flat += low;
      for (let k = 0; k < low.length; k++) map.push(i);
    }
    i += ch.length;
  }
  return { flat, map };
}

export function looseKey(s: string): string {
  return looseWithMap(s).flat;
}

// 回重點在純文字中的起始字元位置；找不到回 null
export function locateInText(text: string, needle: string): number | null {
  const n = looseKey(needle);
  if (!n) return null;
  const { flat, map } = looseWithMap(text);
  const at = flat.indexOf(n);
  return at < 0 ? null : map[at];
}

// 重點文字在純文字中每一處出現的起始字元位置（由前到後；重疊的也各算一處，跟 JRead findMatch 的找法一致）。
// 同一段字在文章裡出現好幾次時，用來挑「使用者畫的是第幾處」（JRead review 2026-12-03 E-11）
export function locateAllInText(text: string, needle: string): number[] {
  const n = looseKey(needle);
  if (!n) return [];
  const { flat, map } = looseWithMap(text);
  const out: number[] = [];
  for (let at = flat.indexOf(n); at >= 0; at = flat.indexOf(n, at + 1)) out.push(map[at]);
  return out;
}

// JRead 送來「第 occurrence 處（從 0 起算），它那邊一共數到 total 處」→ 挑伺服器這邊的哪一處。
// 兩邊數到的處數相同就照序號；不同（兩邊的純文字不完全一樣）按比例換算，至少不會一律落在第一處
export function pickOccurrence(all: number[], occurrence: number | null, total: number | null): number | null {
  if (!all.length) return null;
  if (occurrence == null || all.length === 1) return all[0];
  const idx = total != null && total > 1 && total !== all.length
    ? Math.round((Math.min(occurrence, total - 1) / (total - 1)) * (all.length - 1))
    : occurrence;
  return all[Math.max(0, Math.min(idx, all.length - 1))];
}

// 一串候選位置裡離 hint 最近的那個（hint 沒有就第一個）；沒有候選回 null
export function nearestPosition(all: number[], hint: number | null): number | null {
  if (!all.length) return null;
  if (hint == null) return all[0];
  let best = all[0];
  for (const p of all) if (Math.abs(p - hint) < Math.abs(best - hint)) best = p;
  return best;
}

// 字數統計：中日韓文字逐字計（cjk）、其他語言以空白分詞（latin）。閱讀時間兩者用不同速度
// 分開算（JRead reader-info.js），word_count（Readwise 相容欄位）＝ 兩者相加
export interface TextStats { cjk: number; latin: number; words: number }
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
export function textStats(text: string): TextStats {
  const cjk = text.match(CJK_CHAR)?.length ?? 0;
  const latin = text.replace(CJK_CHAR, ' ').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  return { cjk, latin, words: cjk + latin };
}
export function wordCount(text: string): number {
  return textStats(text).words;
}

// 內文的相對網址以原文網址補成絕對網址（2026-12-02：
// 存進來的 HTML 有 `/car-review/…` 這種根相對連結，閱讀頁在 JReader 的主網域底下，瀏覽器照目前網址解析就指到 JReader
// 自己）。storeHtml 存檔前一律跑一次（新存、replace、匯入、伺服器抓網頁、網頁編輯、版本還原都經它）；既有文章由
// POST /api/v1/links/fix-all 排 fix-links 工作補（fixDocLinks）。
//   - 只認 http(s) 原文網址；`#錨點` 不動（文內跳轉）；已是絕對網址（含 mailto: / data:）new URL 後不變、不改
//   - `/img/<32 碼 hex>.<副檔名>` 不動：那是搬到 R2 的圖（src/images.ts），API 輸出時才補成 JReader 自己的網址。
//     只認這個檔名形狀——原站自己的 `/img/photo.jpg` 照樣要補成原站網址
//   - 屬性值是原始字串（實體沒解開），先解開再算、寫回時 & 再編回 &amp;
//   - srcset 以「逗號＋空白」拆候選
// 回 { html, changed }：changed＝改了幾個屬性（0 就是原字串）
// 已搬到 R2 的圖在 HTML 裡的樣子（檔名規則同 src/images.ts NAME_RE）
export const MIRRORED_IMG = /^\/img\/[0-9a-f]{32}\.[a-z0-9]{2,5}$/;
export async function absolutizeLinks(html: string, base: string | null | undefined): Promise<{ html: string; changed: number }> {
  if (!base || !/^https?:\/\//i.test(base) || !html) return { html, changed: 0 };
  let changed = 0;
  const abs = (raw: string): string | null => {
    const v = decodeEntities(raw).trim();
    if (!v || v[0] === '#' || MIRRORED_IMG.test(v)) return null;
    try {
      const out = new URL(v, base).href;
      return out === v ? null : out.replace(/&/g, '&amp;');
    } catch { return null; }
  };
  const fix = (e: Element, attr: string) => {
    const v = e.getAttribute(attr);
    if (v == null) return;
    const out = abs(v);
    if (out) { e.setAttribute(attr, out); changed++; }
  };
  const res = await new HTMLRewriter()
    .on('a[href], area[href]', { element: (e) => fix(e, 'href') })
    .on('img, source, video, audio, track', {
      element: (e) => {
        fix(e, 'src'); fix(e, 'poster');
        const ss = e.getAttribute('srcset');
        if (ss) {
          const next = ss.split(/,\s+/).map((c) => {
            const m = /^(\S+)(\s+.*)?$/.exec(c.trim());
            if (!m) return c;
            const out = abs(m[1]);
            return out ? out + (m[2] ?? '') : c.trim();
          }).join(', ');
          if (next !== ss) { e.setAttribute('srcset', next); changed++; }
        }
      },
    })
    .transform(new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })).text();
  return changed ? { html: res, changed } : { html, changed: 0 };
}

// 內文第一張夠格的圖（2026-12-09；文章裡有照片、清單縮圖卻是預設縮圖：Miniflux 推送端只認文章開頭的圖
// 與來源頁 og:image，圖在文中、來源站又擋抓取就沒有封面）。存文章時 image_url 還是空的才用它補（src/store.ts
// fillLeadImage）。伺服器沒有版面可量，只能看屬性：
//   - 只認 http(s) 網址（src，沒有就取 srcset 第一個候選）、最多 2048 字（同 PATCH meta 的上限）
//   - width / height 屬性有寫而且小於 100 的跳過（圖示、追蹤像素、表情符號）；寫百分比的當作不知道
//   - .svg / .ico，與網址帶 emoji / avatar / gravatar 的跳過（站方圖示、作者頭像）
// 都不合格回 null（輸出時照舊補預設縮圖）
const LEAD_IMAGE_MIN = 100;
export async function leadImageUrl(html: string): Promise<string | null> {
  if (!html || !/<img\b/i.test(html)) return null;
  let found: string | null = null;
  const dim = (e: Element, attr: string): number | null => {
    const v = e.getAttribute(attr)?.trim();
    if (!v || !/^\d+(\.\d+)?(px)?$/i.test(v)) return null;
    return parseFloat(v);
  };
  await new HTMLRewriter().on('img', {
    element: (e) => {
      if (found) return;
      const w = dim(e, 'width');
      const h = dim(e, 'height');
      if ((w != null && w < LEAD_IMAGE_MIN) || (h != null && h < LEAD_IMAGE_MIN)) return;
      let src = decodeEntities(e.getAttribute('src') ?? '').trim();
      if (!/^https?:\/\//i.test(src)) {
        src = decodeEntities(e.getAttribute('srcset') ?? '').split(/,\s+/)[0]?.trim().split(/\s+/)[0] ?? '';
      }
      if (!/^https?:\/\/\S+$/i.test(src) || src.length > 2048) return;
      let path = '';
      try { path = new URL(src).pathname; } catch { return; }
      if (/\.(svg|ico)$/i.test(path) || /emoji|avatar|gravatar/i.test(src)) return;
      found = src;
    },
  }).transform(new Response(html)).text();
  return found;
}
