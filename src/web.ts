// 網頁版（SPEC §7）：用 JRead web core 的頁面模板，只在 hostMarker 插入 host 設定。
// 合約：../JRead/SPEC.md「Host 合約（v3.0.0，hostContract 1）」。模板其餘部分不改、不增減 script。

import type { Env } from './util';
import { htmlLang, t } from './i18n';
import coreManifest from '../public/core/core-manifest.json';

// tools/sync-jread.sh 會讀這行比對 core-manifest.json 的 hostContract
export const HOST_CONTRACT = 1;

export const CORE_BASE = '/core/';
const MARKER = '<!-- jread-host-head -->';

// 分頁圖示：每個伺服器產的頁面都用這一行（網頁版、分享頁、管理頁、OAuth 同意頁、分享 404）。
// 網址帶 web core 版號——瀏覽器的分頁圖示快取不照一般快取規則重新驗證，JRead 3.26.0 換圖示後舊圖一直留著；
// 版號跟著 tools/sync-jread.sh 換 core 自動變，不用手動改
//
// apple-touch-icon：Safari「喜好項目」、iOS「加入主畫面」只認這個（不認 rel="icon"），沒有就用站名首字加一塊底色
//（實際看到的是藍底細字 J）。要 180px、滿版不透明，web core 的圖示有圓角透明邊不能用；
// 檔案是 JRead 的 docs/apple-touch-icon.png（同一份來源產的），tools/sync-jread.sh 每次換 core 一起複製過來。
// 放在根目錄的固定檔名（另有一份 -precomposed）：Safari 會在背景、不帶 cookie 直接抓 /apple-touch-icon(-precomposed).png，
// 被 Access 擋下就抓到登入頁的圖示。這兩個路徑在 Access 的略過清單裡（docs/deploy-runbook.md 第 6 節），只回這張公開的圖
export const ICON_LINK = `<link rel="icon" type="image/png" href="${CORE_BASE}assets/icons/icon-32.png?v=${coreManifest.version}">`
  + `<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=${coreManifest.version}">`;

export type PageKind = 'feed' | 'article' | 'panel';
const TEMPLATE: Record<PageKind, string> = {
  feed: 'reader/reader.html',
  article: 'reader/article.html',
  panel: 'popup/popup.html',
};

// 網址 → 頁面。`/` 是清單；其餘是模板本身的位置（相對網址以 <coreBase>reader/ 為基準，
// 卡片連到 article.html?id=…、文章頁退出回 reader.html?tab=…，都落在這裡）
export function pageFor(path: string): PageKind | null {
  if (path === '/') return 'feed';
  if (path === `${CORE_BASE}reader/reader.html`) return 'feed';
  if (path === `${CORE_BASE}reader/article.html`) return 'article';
  if (path === `${CORE_BASE}popup/popup.html`) return 'panel';
  return null;
}

// web core 自帶、不需要 host 設定的獨立頁面（例：JRead 3.6.0 的圖卡頁 reader/textshot.html，文章頁用 iframe 開）。
// wrangler.jsonc 讓 /core/reader/*.html 先進 Worker，不在 pageFor 名單上的原本一律 404——圖卡在網頁版「閃一下就關」
//（2026-11-26，Mac Safari / Chrome）。單一資料源是 JRead 打包時寫進 core-manifest.json 的 assets：
// 列在裡面的 .html 才原樣回（套 PAGE_CSP），不在伺服器寫死檔名
export async function coreStaticPage(path: string, req: Request, env: Env): Promise<Response | null> {
  if (!path.startsWith(CORE_BASE) || !path.endsWith('.html')) return null;
  const rel = path.slice(CORE_BASE.length);
  const manRes = await env.ASSETS.fetch(new Request(new URL(`${CORE_BASE}core-manifest.json`, req.url), { method: 'GET' }));
  if (!manRes.ok) return null;
  let assets: unknown = null;
  try { assets = ((await manRes.json()) as { assets?: unknown }).assets; } catch { return null; }
  if (!Array.isArray(assets) || !assets.includes(rel)) return null;
  const res = await env.ASSETS.fetch(new Request(new URL(path, req.url), { method: 'GET' }));
  if (!res.ok) return null;
  return new Response(req.method === 'HEAD' ? null : await res.text(), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PAGE_CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      'Cache-Control': 'no-store',
    },
  });
}

// <script type="application/json"> 內不能出現 </script>：把 < 跳脫（合約建議）
export function jsonForScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, '\\u003c');
}

export const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", // 模板內嵌 <style>、styler 注入 <style>
  'img-src * data: blob:', // 文章圖片來自各站
  'media-src * data: blob:',
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'", // 設定浮層 popup.html
  "frame-ancestors 'self'", // 合約：浮層只能被同源嵌入；其他頁也不給別站嵌
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

// mode 'public'：公開分享頁的「功能選單」浮層（popup.html?panel=1，只有 panel 會用）。訪客沒登入、
// 分享網域也只開分享頁，原本這支浮層拿到 404 / 401（2026-11-26：分享頁點功能選單出現 not found）。
// 公開設定不帶任何憑證（同分享頁的 mode 'public'），設定只存在訪客自己的瀏覽器
export async function renderPage(kind: PageKind, req: Request, env: Env, mode: 'private' | 'public' = 'private'): Promise<Response> {
  const tplUrl = new URL(`${CORE_BASE}${TEMPLATE[kind]}`, req.url);
  const tplRes = await env.ASSETS.fetch(new Request(tplUrl, { method: 'GET' }));
  if (!tplRes.ok) return new Response(t('JRead web core 不見了（public/core/）'), { status: 500 });
  const tpl = await tplRes.text();
  const at = tpl.indexOf(MARKER);
  if (at < 0) return new Response(t('JRead 頁面模板缺 host 標記'), { status: 500 });

  const config = mode === 'public'
    ? { contract: HOST_CONTRACT, coreBase: CORE_BASE, mode: 'public' }
    : { contract: HOST_CONTRACT, coreBase: CORE_BASE, mode: 'private', auth: 'session' };
  const head: string[] = [
    MARKER,
    `<script type="application/json" id="jread-host-config">${jsonForScript(config)}</script>`,
    ICON_LINK,
    '<meta name="robots" content="noindex">',
  ];
  // `/` 不在模板的真實位置，用 <base> 讓相對網址落回 <coreBase>reader/
  if (new URL(req.url).pathname === '/') head.splice(1, 0, `<base href="${CORE_BASE}reader/">`);

  const html = tpl.slice(0, at) + head.join('\n') + tpl.slice(at + MARKER.length);
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PAGE_CSP,
      'Referrer-Policy': 'no-referrer', // 很多防盜連的圖站放行空 Referer
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      'Cache-Control': 'no-store',
    },
  });
}

export function loginRequired(): Response {
  const html = `<!doctype html><html lang="${htmlLang()}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex"><title>JReader</title></head>
<body style="font-family:system-ui,sans-serif;margin:2rem"><p>${t('請先登入 JReader。')}</p></body></html>`;
  return new Response(html, { status: 401, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
