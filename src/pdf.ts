// PDF → 文章 HTML（上傳檔案，src/upload.ts，2026-12-07；
// 抽出文字當文章讀、原檔另外留著）。
//
// 兩層：
//   - extractPdf：用 unpdf（pdf.js 的 serverless 版）讀出每頁的文字片段與位置。只有這一層碰 pdf.js
//   - layoutPdf：純函式，把文字片段還原成標題與段落（去頁首頁尾、接回被換行切開的句子、認出小標）。
//     測試直接餵文字片段，不必有 PDF 檔
// 不做：圖片、表格結構（表格會變成一行一行的字）、掃描檔的文字辨識（沒有文字層＝NO_TEXT，由呼叫端標成失敗）。
// 這些情況使用者還是可以從文章資訊開原始 PDF

import { getDocumentProxy } from 'unpdf';
import type { Env } from './util';

export interface PdfItem { str: string; x: number; y: number; w: number; h: number; eol: boolean }
export interface PdfPage { width: number; height: number; items: PdfItem[] }
export interface PdfMeta { title: string | null; author: string | null }
export interface PdfLayout { html: string; title: string | null; chars: number }

// 平均每頁不到這麼多字＝當成沒有文字層（掃描檔常有幾個零星的頁碼或浮水印字）
export const PDF_MIN_CHARS_PER_PAGE = 12;

// 舊的中文 PDF 用預先定義的字碼表（CMap，例如 ETen-B5-H），檔案裡沒有對照表；pdf.js 要另外讀 .bcmap。
// 放在 Static Assets 的 /pdf-cmaps/（從 pdfjs-dist 複製，tools/sync-pdf-cmaps.sh），由 ASSETS 綁定讀
const CMAP_PATH = '/pdf-cmaps/';
// pdf.js 讀外部二進位資源的入口是 BinaryDataFactory（kind＝'cMapUrl' / 'standardFontDataUrl' / 'wasmUrl'）；
// 抽文字只需要字碼表，其餘兩種不給（抽文字用不到標準字型檔與 wasm 解碼器）
function binaryFactory(env: Env) {
  return class {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      if (kind !== 'cMapUrl') throw new Error(`PDF_ASSET_${kind}`);
      const res = await env.ASSETS.fetch(new Request(`https://assets.local${CMAP_PATH}${encodeURIComponent(filename)}`));
      if (!res.ok) throw new Error(`CMAP_${res.status}_${filename}`);
      return new Uint8Array(await res.arrayBuffer());
    }
  };
}

export async function extractPdf(env: Env, data: Uint8Array): Promise<{ pages: PdfPage[]; meta: PdfMeta }> {
  const pdf = await getDocumentProxy(data, {
    BinaryDataFactory: binaryFactory(env), cMapUrl: CMAP_PATH, cMapPacked: true, useWorkerFetch: false, useWasm: false,
  } as Parameters<typeof getDocumentProxy>[1]);
  try {
    const pages: PdfPage[] = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const items: PdfItem[] = [];
      for (const it of tc.items as { str?: string; transform?: number[]; width?: number; height?: number; hasEOL?: boolean }[]) {
        if (typeof it.str !== 'string' || !it.transform) continue;
        // 轉了 90 度的字（頁邊的戳記、浮水印）不是內文
        if (Math.abs(it.transform[1]) > Math.abs(it.transform[0])) continue;
        items.push({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width || 0, h: it.height || 0, eol: !!it.hasEOL });
      }
      pages.push({ width: vp.width, height: vp.height, items });
      page.cleanup();
    }
    let title: string | null = null;
    let author: string | null = null;
    try {
      const info = ((await pdf.getMetadata()) as { info?: Record<string, unknown> }).info || {};
      if (typeof info.Title === 'string') title = info.Title.trim() || null;
      if (typeof info.Author === 'string') author = info.Author.trim() || null;
    } catch { /* 沒有 metadata 不影響內文 */ }
    return { pages, meta: { title, author } };
  } finally {
    try { await (pdf as unknown as { cleanup?: () => Promise<void> }).cleanup?.(); } catch { /* 釋放失敗不影響結果 */ }
  }
}

// ---------------------------------------------------------------------------
// 文字整理

// 康熙部首、部首補充（U+2F00–2FDF、U+2E80–2EFF）：有些 PDF（macOS 產生的常見）把「高」存成部首字「⾼」，
// 看起來一樣但搜尋不到。只對這兩段做 NFKC——整段做會把全形標點變半形
const RADICALS = /[⺀-⻿⼀-⿟]/g;
// 部首補充區常見的幾個字 NFKC 沒有對應，手動對照
const RADICAL_SUPPLEMENT: Record<string, string> = { '\u2EC4': '西', '\u2EA0': '民', '\u2ED1': '長', '\u2ED8': '青', '\u2EDD': '食', '\u2EE4': '鬼', '\u2EE9': '黃', '\u2EE3': '骨', '\u2E81': '厂', '\u2E9F': '母', '\u2EDA': '頁', '\u2ED7': '雨', '\u2ECB': '車' };
// 直排用的標點變體（U+FE10–FE19）換回一般全形
const VERTICAL_PUNCT: Record<string, string> = { '︐': '，', '︑': '、', '︒': '。', '︓': '：', '︔': '；', '︕': '！', '︖': '？', '︙': '…' };
export function normalizePdfText(s: string): string {
  return s
    .replace(RADICALS, (c) => RADICAL_SUPPLEMENT[c] ?? c.normalize('NFKC'))
    .replace(/[︐-︙]/g, (c) => VERTICAL_PUNCT[c] ?? c)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F�]/g, '')
    .replace(/­/g, '');
}

const CJK = /[⺀-鿿豈-﫿＀-￯　-〿]/;
const isCjk = (ch: string | undefined) => !!ch && CJK.test(ch);
// 句子結束的標點（後面可以跟引號、括號）
const TERMINAL = /[。！？!?\.．：:；;…」』）)\]"”’]$/;
const BULLET = /^(?:[•‧·▪■□●○◆◇➤►▶\-–—*]\s|\(?\d{1,3}[.)、](?!\d)\s?|[（(][一二三四五六七八九十\d]{1,3}[)）]|[一二三四五六七八九十]{1,3}、)/;

interface Line { text: string; x0: number; x1: number; y: number; h: number; page: number }

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// 一頁的文字片段 → 行（照 PDF 內容順序，不重排：pdf.js 給的順序多半已經是閱讀順序，雙欄也是）
function pageLines(page: PdfPage, pageNo: number): Line[] {
  const lines: Line[] = [];
  let cur: { parts: string[]; x0: number; x1: number; y: number; h: number } | null = null;
  const flush = () => {
    if (!cur) return;
    const text = normalizePdfText(cur.parts.join('')).replace(/[ \t ]+/g, ' ').trim();
    if (text) lines.push({ text, x0: cur.x0, x1: cur.x1, y: cur.y, h: cur.h, page: pageNo });
    cur = null;
  };
  for (const it of page.items) {
    const blank = !it.str.trim();
    if (cur && !blank && it.h > 0 && Math.abs(it.y - cur.y) > Math.max(cur.h, it.h) * 0.6) flush(); // 換行了但沒有 EOL 標記
    if (!blank || (cur && it.str)) {
      if (!cur) cur = { parts: [], x0: it.x, x1: it.x + it.w, y: it.y, h: it.h };
      // 同一行相鄰兩段之間隔得夠開、兩邊又不是中文＝補一個空白（pdf.js 多半已給空白片段，這是保險）
      if (cur.parts.length && !blank) {
        const gap = it.x - cur.x1;
        const prev = cur.parts[cur.parts.length - 1];
        if (gap > Math.max(cur.h, it.h) * 0.25 && !/\s$/.test(prev) && !/^\s/.test(it.str) && !(isCjk(prev.slice(-1)) && isCjk(it.str[0]))) cur.parts.push(' ');
      }
      cur.parts.push(it.str);
      if (!blank) {
        cur.x0 = Math.min(cur.x0, it.x);
        cur.x1 = Math.max(cur.x1, it.x + it.w);
        cur.h = Math.max(cur.h, it.h);
      }
    }
    if (it.eol) flush();
  }
  flush();
  return lines;
}

// 內文字級：字數最多的那個行高（四捨五入到 0.5）
function bodyHeight(lines: Line[]): number {
  const weight = new Map<number, number>();
  for (const l of lines) {
    const k = Math.round(l.h * 2) / 2;
    if (k > 0) weight.set(k, (weight.get(k) || 0) + l.text.length);
  }
  let best = 0;
  let max = -1;
  for (const [k, w] of weight) if (w > max) { max = w; best = k; }
  return best || 10;
}

// 頁首頁尾：落在頁面上下 8% 的行，文字（數字換成 #）在一半以上的頁面重複出現；或整行只有頁碼
function dropHeadersFooters(lines: Line[], pages: PdfPage[]): Line[] {
  if (pages.length < 3) return lines.filter((l) => !isPageNumberAtEdge(l, pages));
  const key = (l: Line) => l.text.replace(/\d+/g, '#').replace(/\s+/g, ' ');
  const inMargin = (l: Line) => {
    const H = pages[l.page].height || 0;
    return H > 0 && (l.y > H * 0.92 || l.y < H * 0.08);
  };
  const seen = new Map<string, Set<number>>();
  for (const l of lines) {
    if (!inMargin(l)) continue;
    const k = key(l);
    if (!seen.has(k)) seen.set(k, new Set());
    seen.get(k)!.add(l.page);
  }
  const repeated = new Set([...seen].filter(([, s]) => s.size >= Math.max(3, pages.length * 0.5)).map(([k]) => k));
  return lines.filter((l) => !(inMargin(l) && repeated.has(key(l))) && !isPageNumberAtEdge(l, pages));
}
function isPageNumberAtEdge(l: Line, pages: PdfPage[]): boolean {
  const H = pages[l.page].height || 0;
  if (!(H > 0 && (l.y > H * 0.92 || l.y < H * 0.08))) return false;
  return /^(?:[-–—\s]*\d{1,4}[-–—\s]*|第\s*\d{1,4}\s*頁|(?:page\s*)?\d{1,4}\s*(?:\/|of)\s*\d{1,4})$/i.test(l.text);
}

// 兩行接成一段：英文行尾的連字號接回去、中文之間不加空白、其餘加一個空白
function joinLines(a: string, b: string): string {
  if (!a) return b;
  if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b;
  if (isCjk(a.slice(-1)) || isCjk(b[0])) return a + b;
  return a + ' ' + b;
}

interface Block { text: string; h: number; lines: number; page: number }

export function layoutPdf(pages: PdfPage[], meta: PdfMeta = { title: null, author: null }): PdfLayout {
  let lines: Line[] = [];
  pages.forEach((p, i) => { lines.push(...pageLines(p, i)); });
  lines = dropHeadersFooters(lines, pages);
  const body = bodyHeight(lines);
  const blocks: Block[] = [];
  let cur: Block | null = null;
  let prev: Line | null = null;
  // 這一欄的右邊界：同一段往下累積看到的最右端，用來判斷上一行是不是「沒寫滿就換行」
  let colRight = 0;
  for (const l of lines) {
    let fresh = !cur || !prev;
    if (cur && prev) {
      const sizeChanged = Math.abs(l.h - prev.h) > Math.max(prev.h, l.h) * 0.15;
      const jumped = l.page !== prev.page || l.y > prev.y + prev.h * 0.5; // 換頁或換欄（往上跳）
      const gap = prev.y - l.y;
      const ended = TERMINAL.test(prev.text);
      const prevShort = prev.x1 < colRight - prev.h * 2;
      const indented = l.x0 > prev.x0 + l.h * 0.9;
      if (sizeChanged) fresh = true;
      else if (BULLET.test(l.text)) fresh = true;
      else if (jumped) fresh = ended; // 句子沒結束就跨頁 / 跨欄：接著同一段
      else if (gap > Math.max(prev.h, l.h) * 1.9) fresh = true;
      else if (ended && (prevShort || indented)) fresh = true;
      else if (cur.h > body * 1.15 && gap > Math.max(prev.h, l.h) * 1.45) fresh = true; // 連續兩行小標
    }
    if (fresh) {
      cur = { text: l.text, h: l.h, lines: 1, page: l.page };
      blocks.push(cur);
      colRight = l.x1;
    } else {
      cur!.text = joinLines(cur!.text, l.text);
      cur!.lines++;
      colRight = Math.max(colRight, l.x1);
    }
    prev = l;
  }

  // 標題：第一頁字最大的一塊（明顯比內文大、長度合理）；沒有就用 PDF 自己的標題欄（常是「Microsoft Word - x.docx」
  // 這種，像檔名的不用）
  let titleBlock: Block | null = null;
  for (const b of blocks) {
    if (b.page !== 0) break;
    if (b.h >= body * 1.3 && b.text.length >= 2 && b.text.length <= 200 && (!titleBlock || b.h > titleBlock.h)) titleBlock = b;
  }
  const metaTitle = meta.title && !/\.(docx?|pptx?|xlsx?|pdf|indd|pages|tex|dvi)$/i.test(meta.title) && !/^(untitled|microsoft word)/i.test(meta.title) ? normalizePdfText(meta.title) : null;
  const title = titleBlock ? titleBlock.text : metaTitle;

  const out: string[] = [];
  let chars = 0;
  for (const b of blocks) {
    chars += b.text.length;
    if (b === titleBlock) continue; // 標題另外存，不在內文重複
    const heading = b.h >= body * 1.15 && b.text.length <= 120 && b.lines <= 3;
    out.push(heading ? `<h2>${esc(b.text)}</h2>` : `<p>${esc(b.text)}</p>`);
  }
  return { html: out.join('\n'), title: title || null, chars };
}
