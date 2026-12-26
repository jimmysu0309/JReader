// 公開分享頁（SPEC §8，2026-11-24 實作）
//
// 網址：正式環境 `https://<SHARE_HOST>/<slug>`（例如 share.example.com，不在 Cloudflare Access 後面）；
// 沒設 SHARE_HOST（本機）用 `<這個 JReader>/s/<slug>`。slug 12 碼隨機小寫英數（36^12 ≈ 4.7×10^18，猜不到）。
// 撤銷＝清掉 share_slug，舊網址立刻 404；文章在垃圾桶裡也 404。
//
// 頁面：JRead web core 的 article.html 模板＋公開唯讀模式（host 設定 mode: 'public'，文章與重點直接放在頁面裡，
// 不打 API；合約見 ../JRead/SPEC.md「Host 合約」）。伺服器另外加 Open Graph（LINE / X 預覽卡）、noindex。
// 重點只給文字與位置提示，**標記由 JRead 在瀏覽器做**（SPEC §8：找重點位置的邏輯只能有一份）。
// 不給：標籤、閱讀進度、筆記。
//
// 限制（與 SPEC §8 原本的「沒跑 JavaScript 也看得到內文」不同）：host 合約只允許在模板的 host 標記插入 <head>，
// 不能改模板 <body>，所以沒跑 JavaScript 的訪客只看得到預覽卡資訊（標題、摘要），看不到內文

import { htmlToText } from './html';
import { addTagStatement, readHtml, removeTagStatement, SHARE_TAG, type DocRow } from './store';
import { queueRaindrop } from './raindrop';
import { absolutizeImages } from './images';
import { CORE_BASE, HOST_CONTRACT, ICON_LINK, jsonForScript, PAGE_CSP } from './web';
import { json, noContent, nowIso, sha256Hex, uid, type Env } from './util';
import { htmlLang, t } from './i18n';

// 分享中的文章自動帶 jshared 標籤（常數正本在 store.ts）：在 JRead 用標籤篩選就看得到全部分享中的文章。
// 跟一般改標籤一樣更新 updated_at、同步 Raindrop
export { SHARE_TAG };
async function setShareTag(env: Env, id: string, on: boolean): Promise<void> {
  const at = nowIso();
  const r = await (on ? addTagStatement(env, id, SHARE_TAG, at) : removeTagStatement(env, id, SHARE_TAG)).run();
  if (!r.meta.changes) return;
  await env.DB.prepare('UPDATE documents SET updated_at = ? WHERE id = ?').bind(at, id).run();
  await queueRaindrop(env, [id]);
}

const SLUG_RE = /^[a-z0-9]{12}$/;

export function newSlug(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  // 256 % 36 有偏差，但差異 < 1%，對猜不到沒有實質影響
  return [...bytes].map((b) => alphabet[b % 36]).join('');
}

// 分享網址的前段：正式環境用分享專用網域，本機用 /s/
export function shareBase(env: Env, origin: string): string {
  return env.SHARE_HOST ? `https://${env.SHARE_HOST}` : `${origin}/s`;
}

// ---- 自己的瀏覽不計入統計（2026-11-26：iPhone 與 Mac 都登入時點自己的分享會算成兩位訪客，所以自己的瀏覽完全不計）----
// 分享網域收不到主網域的登入（Access cookie 只綁主網域，App 點連結交給 Safari 開），所以由已登入的地方發一張
// 短效的「主人記號」：dashboard「打開」（GET /shares/<id>/open）或 JRead 文章資訊面板（POST /api/v1/documents/<id>/share/owner-link）
// 拿到 `<分享網址>?owner=<uid>.<到期>.<簽章>`。分享頁驗過就在那個瀏覽器存長效 cookie `jr_owner=<uid>.<簽章>`、轉回乾淨網址；
// 之後這個瀏覽器打開「自己帳號」的分享頁都不記統計。簽章 HMAC-SHA256，金鑰由 API_TOKEN_HASH 衍生（伺服器才有）
export const OWNER_PARAM = 'owner';
export const OWNER_COOKIE = 'jr_owner';
export const OWNER_LINK_MS = 10 * 60_000;
const OWNER_COOKIE_MAX_AGE = 400 * 86400;
const b64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function ownerSign(env: Env, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`jreader-owner|${env.API_TOKEN_HASH ?? ''}`),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}
function sameStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
export async function ownerLinkToken(env: Env, userId: string, now = Date.now()): Promise<string> {
  const exp = now + OWNER_LINK_MS;
  return `${userId}.${exp}.${await ownerSign(env, `link|${userId}|${exp}`)}`;
}
// 回記號裡的 uid；過期、壞掉、簽章不對回 null。uid 本身不含「.」（ulid / owner）
export async function verifyOwnerLink(env: Env, tok: string | null, now = Date.now()): Promise<string | null> {
  // 沒設 API_TOKEN_HASH（只用 api_tokens 表的部署）時簽章金鑰是公開的固定字串，任何人都算得出來：一律不認
  if (!env.API_TOKEN_HASH) return null;
  const m = /^([^.]+)\.(\d+)\.([\w-]+)$/.exec(tok ?? '');
  if (!m || Number(m[2]) < now) return null;
  return sameStr(m[3], await ownerSign(env, `link|${m[1]}|${m[2]}`)) ? m[1] : null;
}
export async function ownerCookieValue(env: Env, userId: string): Promise<string> {
  return `${userId}.${await ownerSign(env, `cookie|${userId}`)}`;
}
export async function ownerFromCookie(env: Env, req: Request): Promise<string | null> {
  if (!env.API_TOKEN_HASH) return null; // 同 verifyOwnerLink
  const raw = (req.headers.get('Cookie') ?? '').split(/;\s*/).find((c) => c.startsWith(`${OWNER_COOKIE}=`));
  const m = /^([^.]+)\.([\w-]+)$/.exec(raw ? raw.slice(OWNER_COOKIE.length + 1) : '');
  if (!m) return null;
  return sameStr(m[2], await ownerSign(env, `cookie|${m[1]}`)) ? m[1] : null;
}
// 主人專用的打開網址（短效）
export async function ownerShareUrl(env: Env, origin: string, slug: string, userId: string): Promise<string> {
  return `${shareBase(env, origin)}/${slug}?${OWNER_PARAM}=${encodeURIComponent(await ownerLinkToken(env, userId))}`;
}
// POST /api/v1/documents/:id/share/owner-link：JRead 文章資訊面板「打開」用；沒在分享回 404
export async function shareOwnerLink(req: Request, env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare('SELECT share_slug FROM documents WHERE id = ? AND user_id = ? AND deleted_at IS NULL').bind(id, uid(env)).first<{ share_slug: string | null }>();
  if (!row?.share_slug) return json({ error: 'NOT_FOUND' }, 404);
  return json({ url: await ownerShareUrl(env, new URL(req.url).origin, row.share_slug, uid(env)) });
}

// 這個請求是不是分享頁？是就回 slug
export function shareSlugOf(url: URL, env: Env): string | null {
  const m = /^\/s\/([^/]+)$/.exec(url.pathname) ?? (env.SHARE_HOST && url.hostname === env.SHARE_HOST ? /^\/([^/]+)$/.exec(url.pathname) : null);
  return m && SLUG_RE.test(m[1]) ? m[1] : null;
}

// POST /api/v1/documents/:id/share：產生分享連結；已分享就回既有的（同一篇只有一個網址）
export async function shareDocument(req: Request, env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare('SELECT share_slug, deleted_at, status FROM documents WHERE id = ? AND user_id = ?').bind(id, uid(env))
    .first<{ share_slug: string | null; deleted_at: string | null; status: string }>();
  if (!row) return json({ error: 'NOT_FOUND' }, 404);
  if (row.deleted_at) return json({ error: 'IN_TRASH' }, 409);
  // 內容還沒抓好（或抓失敗）：分享出去是空白頁，先擋（同「分享給帳號」的 NOT_READY）。已經分享的照舊回既有網址
  if (!row.share_slug && row.status !== 'ready') return json({ error: 'NOT_READY' }, 409);
  const base = shareBase(env, new URL(req.url).origin);
  if (row.share_slug) return json({ id, slug: row.share_slug, url: `${base}/${row.share_slug}`, created: false });
  for (let i = 0; i < 5; i++) {
    const slug = newSlug();
    const r = await env.DB.prepare('UPDATE documents SET share_slug = ?, share_created_at = ? WHERE id = ? AND share_slug IS NULL')
      .bind(slug, nowIso(), id).run()
      .catch(() => null); // 撞到別篇的 slug（UNIQUE）：換一個再試
    if (r && r.meta.changes) {
      await setShareTag(env, id, true);
      return json({ id, slug, url: `${base}/${slug}`, created: true }, 201);
    }
    // 同時有另一個請求先分享了：回那個
    const again = await env.DB.prepare('SELECT share_slug FROM documents WHERE id = ?').bind(id).first<{ share_slug: string | null }>();
    if (again?.share_slug) return json({ id, slug: again.share_slug, url: `${base}/${again.share_slug}`, created: false });
  }
  return json({ error: 'INTERNAL' }, 500);
}

// DELETE /api/v1/documents/:id/share：撤銷，舊網址立刻 404
export async function unshareDocument(_req: Request, env: Env, id: string): Promise<Response> {
  const r = await env.DB.prepare('UPDATE documents SET share_slug = NULL, share_created_at = NULL WHERE id = ? AND user_id = ?').bind(id, uid(env)).run();
  if (!r.meta.changes) return json({ error: 'NOT_FOUND' }, 404);
  await setShareTag(env, id, false);
  return noContent();
}

// 文章丟進垃圾桶＝一併停止分享：清掉 share_slug、拿掉 jshared 標籤；
// 從垃圾桶還原不會恢復分享（要再分享會是新網址）。分享統計保留（同停止分享）。
// 永久刪除不用呼叫：purgeDocument 整列刪掉，標籤與統計一起刪。呼叫端已確認 ids 都是自己的
export async function stopSharingTrashed(env: Env, ids: string[]): Promise<void> {
  if (!ids.length) return;
  // 一句查出其中有在分享的（多選 500 篇丟垃圾桶時逐篇各打一次 D1 太慢），只對那幾篇拿標籤
  const { results } = await env.DB.prepare(`UPDATE documents SET share_slug = NULL, share_created_at = NULL
    WHERE id IN (SELECT value FROM json_each(?)) AND share_slug IS NOT NULL RETURNING id`).bind(JSON.stringify(ids)).all<{ id: string }>();
  for (const r of results) await setShareTag(env, r.id, false);
}

// ---- 分享頁統計（share_views）----
// 抓預覽卡的機器人（LINE 的是 facebookexternalhit＋line-poker；LINE App 內建瀏覽器的 UA 有「Line/」但那是真人，不算機器人）
const BOT_UA = /facebookexternalhit|line-poker|Twitterbot|Slackbot|Discordbot|TelegramBot|WhatsApp\/|LinkedInBot|Googlebot|bingbot|Applebot|YandexBot|Baiduspider|DuckDuckBot|Embedly|Iframely|SkypeUriPreview|\bbot\b|crawler|spider|curl\/|Wget|python-requests|Go-http-client|HeadlessChrome/i;
export function isPreviewBot(ua: string): boolean {
  return !ua || BOT_UA.test(ua);
}
// 台灣時間的日期（折線圖分日）
export function taipeiDay(ms = Date.now()): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}
// 從哪個網站點進來：只留主機名稱（去 www.）；分享網域自己、沒帶、不是 http(s) 的都當 null（直接開啟 / 未知）
export function referrerHost(ref: string | null, selfHost: string): string | null {
  if (!ref) return null;
  try {
    const u = new URL(ref);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const h = u.hostname.replace(/^www\./, '').toLowerCase();
    return h && h !== selfHost.replace(/^www\./, '').toLowerCase() ? h : null;
  } catch { return null; }
}
export async function recordShareView(req: Request, env: Env, docId: string, slug: string, now = Date.now()): Promise<void> {
  const ua = req.headers.get('User-Agent') || '';
  const bot = isPreviewBot(ua);
  const day = taipeiDay(now);
  const ip = req.headers.get('CF-Connecting-IP') || '';
  // 每天換一次的訪客雜湊：同一天同一台裝置＝同一值；不存 IP，隔天無法對回同一人
  const visitor = bot ? null : (await sha256Hex(`${day}|${ip}|${ua}|${env.API_TOKEN_HASH ?? ''}`)).slice(0, 24);
  const country = (req as Request & { cf?: { country?: string } }).cf?.country ?? req.headers.get('CF-IPCountry') ?? null;
  await env.DB.prepare('INSERT INTO share_views (doc_id, slug, at, day, visitor, referrer, country, bot) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(docId, slug, new Date(now).toISOString(), day, visitor, referrerHost(req.headers.get('Referer'), new URL(req.url).hostname),
      country && country !== 'XX' ? country : null, bot ? 1 : 0).run();
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function notFound(): Response {
  return new Response(`<!doctype html><html lang="${htmlLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">${ICON_LINK}<title>${t('找不到這篇文章')}</title></head>
<body style="font-family:system-ui,sans-serif;margin:2rem"><p>${t('找不到這篇文章，分享可能已經停止。')}</p></body></html>`,
  { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store' } });
}

// GET 分享頁
// ctx：有就用 waitUntil 背景記統計（不拖慢頁面）；沒有（測試）就直接等它寫完
export async function renderSharePage(req: Request, env: Env, slug: string, ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
  // 帳號停用＝他的分享頁一起失效（網址留著，重新啟用就恢復）
  const row = await env.DB.prepare(`SELECT d.* FROM documents d JOIN users u ON u.id = d.user_id
    WHERE d.share_slug = ? AND d.deleted_at IS NULL AND u.disabled_at IS NULL`).bind(slug).first<DocRow>();
  if (!row) return notFound();
  const ownerId = (row as DocRow & { user_id?: string }).user_id ?? null;   // SELECT * 有這欄（0010_users）
  // 主人記號：驗過（且是這篇的帳號）就存 cookie；不論對錯都轉回不帶記號的網址、這一下不記統計
  const reqUrl = new URL(req.url);
  if (reqUrl.searchParams.has(OWNER_PARAM)) {
    const who = await verifyOwnerLink(env, reqUrl.searchParams.get(OWNER_PARAM));
    reqUrl.searchParams.delete(OWNER_PARAM);
    const headers = new Headers({ Location: reqUrl.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    if (who && who === ownerId) {
      headers.append('Set-Cookie', `${OWNER_COOKIE}=${await ownerCookieValue(env, who)}; Max-Age=${OWNER_COOKIE_MAX_AGE}; Path=/; Secure; HttpOnly; SameSite=Lax`);
    }
    return new Response(null, { status: 302, headers });
  }
  if (req.method === 'GET' && (!ownerId || (await ownerFromCookie(env, req)) !== ownerId)) {
    const rec = recordShareView(req, env, row.id, slug).catch((e) => console.error('[jreader] 分享統計寫入失敗', e));
    if (ctx) ctx.waitUntil(rec); else await rec;
  }
  const origin = new URL(req.url).origin;
  const html = absolutizeImages(await readHtml(env, row), origin);
  const { results: hls } = await env.DB.prepare(
    'SELECT id, text, position FROM highlights WHERE doc_id = ? AND deleted_at IS NULL ORDER BY position',
  ).bind(row.id).all<{ id: string; text: string; position: number | null }>();

  const tplRes = await env.ASSETS.fetch(new Request(new URL(`${CORE_BASE}reader/article.html`, req.url), { method: 'GET' }));
  if (!tplRes.ok) return new Response(t('JRead web core 不見了（public/core/）'), { status: 500 });
  const tpl = await tplRes.text();
  const MARKER = '<!-- jread-host-head -->';
  const at = tpl.indexOf(MARKER);
  if (at < 0) return new Response(t('JRead 頁面模板缺 host 標記'), { status: 500 });

  const config = {
    contract: HOST_CONTRACT, coreBase: CORE_BASE, mode: 'public',
    // 與 v3 list 的文件同形（JRead getArticle 回的那種），只放分享頁要用的欄位
    article: {
      id: row.id, title: row.title, author: row.author, site_name: row.site_name, published_date: row.published_date,
      source_url: row.url, image_url: row.image_url, language: row.language, html_content: html,
    },
    highlights: hls.map((h) => ({ id: h.id, text: h.text, offset: h.position })),
  };
  const title = row.title || row.url;
  const desc = (row.summary || htmlToText(html)).replace(/\s+/g, ' ').trim().slice(0, 200);
  const shareUrl = `${shareBase(env, origin)}/${slug}`;
  const head = [
    MARKER,
    // 分享網址不在模板的真實位置，用 <base> 讓模板的相對網址落回 <coreBase>reader/
    `<base href="${CORE_BASE}reader/">`,
    `<script type="application/json" id="jread-host-config">${jsonForScript(config)}</script>`,
    ICON_LINK,
    '<meta name="robots" content="noindex">',
    `<meta property="og:type" content="article">`,
    `<meta property="og:title" content="${esc(title)}">`,
    desc ? `<meta property="og:description" content="${esc(desc)}">` : '',
    `<meta property="og:url" content="${esc(shareUrl)}">`,
    row.site_name ? `<meta property="og:site_name" content="${esc(row.site_name)}">` : '',
    row.image_url && /^https?:\/\//.test(row.image_url) ? `<meta property="og:image" content="${esc(row.image_url)}">` : '',
    `<meta name="twitter:card" content="${row.image_url ? 'summary_large_image' : 'summary'}">`,
    desc ? `<meta name="description" content="${esc(desc)}">` : '',
  ].filter(Boolean);
  const page = tpl.slice(0, at) + head.join('\n') + tpl.slice(at + MARKER.length);
  return new Response(page, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PAGE_CSP,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      // 每次都回伺服器確認：停止分享要立刻生效（原本 max-age=60，實測訪客 60 秒內重新整理還看得到）、重點也是即時的
      'Cache-Control': 'no-cache',
    },
  });
}
