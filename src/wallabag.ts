// Wallabag 相容 API（Kobo 上的 KOReader Wallabag 外掛用，SPEC §21、docs/kobo-plan.md）。
//
// KOReader 的伺服器網址填 `https://<JReader>/api/wallabag`，外掛自己接上下面的路徑，所以全部落在 /api/ 底下
//（Cloudflare Access 本來就略過 /api/*）。只做外掛真的會打的、而且是唯讀的（Kobo 讀完不回寫）：
//
//   POST /api/wallabag/oauth/v2/token                 password＝JReader API token；access_token 回同一個 token
//   GET  /api/wallabag/api/entries.json               Later 資料夾（不含垃圾桶），依 updated_at 新到舊，Wallabag 格式
//   GET  /api/wallabag/api/entries/:id/export.epub    單篇 EPUB（src/epub.ts）
//   其他（PATCH / DELETE / POST entries、tags…）    404
//
// 認證：`Authorization: Bearer <JReader API token>`。不另存 OAuth token，每個請求都重驗 API token——在 /dashboard
// 撤銷那個 token 立刻失效。這組路由在 src/index.ts 一般 /api/ 認證之前處理（一般那段只收 `Token` header 與 cookie）。
// 不收 cookie，所以沒有 CSRF 問題（Bearer 不是瀏覽器會自動帶的憑證）。多帳號：一律 uid(env) 篩。

import { userFromTokenValue } from './auth';
import { epubResponse } from './epub';
import { readHtml, tagsFor, type DocRow } from './store';
import { json, safeDecode, uid, withUser, type Env } from './util';
import { t } from './i18n';

export const WALLABAG_PREFIX = '/api/wallabag';
// 外掛把 expires_in 加上現在時間當成到期時間，到期才重新登入；token 本身每個請求都重驗，這裡給 30 天
const TOKEN_EXPIRES_IN = 30 * 86400;
const PER_PAGE_DEFAULT = 30;
const PER_PAGE_MAX = 500;
// 閱讀時間：跟 JRead reader-info.js readingMinutes 同一組速度
const CJK_CHARS_PER_MIN = 380;
const LATIN_WORDS_PER_MIN = 238;

export async function wallabagRoute(req: Request, env: Env, ctx: ExecutionContext | undefined, path: string): Promise<Response | null> {
  if (path !== WALLABAG_PREFIX && !path.startsWith(WALLABAG_PREFIX + '/')) return null;
  const sub = path.slice(WALLABAG_PREFIX.length);
  if (sub === '/oauth/v2/token') {
    if (req.method !== 'POST') return json({ error: 'invalid_request' }, 405);
    return token(req, env);
  }
  const entries = sub === '/api/entries.json' || sub === '/api/entries';
  const epub = /^\/api\/entries\/([^/]+)\/export\.epub$/.exec(sub);
  if (!entries && !epub) return notFound();
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound();
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get('Authorization') ?? '');
  const user = m ? await userFromTokenValue(m[1], env) : null;
  if (!user) return json({ error: 'invalid_grant', error_description: t('token 不對或已撤銷') }, 401, { 'WWW-Authenticate': 'Bearer' });
  const e = withUser(env, user);
  if (entries) return listEntries(req, e);
  const id = safeDecode(epub![1]);
  if (id == null) return notFound(); // % 編碼壞掉＝沒有這篇
  return exportEpub(req, e, ctx, id);
}

function notFound(): Response {
  return json({ error: { code: 404, message: 'Not Found' } }, 404);
}

// OAuth password grant：外掛送 JSON（真的 Wallabag 用戶端也有送表單的，兩種都收）。client_id / client_secret / username 不看
async function token(req: Request, env: Env): Promise<Response> {
  let b: Record<string, unknown> = {};
  const type = (req.headers.get('Content-Type') ?? '').toLowerCase();
  try {
    if (type.includes('application/x-www-form-urlencoded') || type.includes('multipart/form-data')) {
      b = Object.fromEntries([...(await req.formData()).entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']));
    } else {
      b = await req.json();
    }
  } catch {
    return json({ error: 'invalid_request', error_description: t('body 要是 JSON') }, 400);
  }
  if (!b || typeof b !== 'object') return json({ error: 'invalid_request' }, 400);
  if (b.grant_type !== 'password') return json({ error: 'unsupported_grant_type', error_description: t('只支援 grant_type=password') }, 400);
  const password = typeof b.password === 'string' ? b.password.trim() : '';
  const user = password ? await userFromTokenValue(password, env) : null;
  if (!user) return json({ error: 'invalid_grant', error_description: t('密碼要填 JReader 的 API token') }, 401);
  return json({ access_token: password, token_type: 'bearer', expires_in: TOKEN_EXPIRES_IN, refresh_token: '', scope: '' });
}

// Wallabag 的日期格式（2026-12-14T03:04:05+0000）。KOReader 用 newsdownloader 的 dateparser 解析，ISO 8601 都吃
function wbDate(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace(/\.\d{3}Z$/, '+0000');
}

function readingTime(r: DocRow): number {
  let min: number;
  if (r.cjk_chars != null && r.latin_words != null) min = r.cjk_chars / CJK_CHARS_PER_MIN + r.latin_words / LATIN_WORDS_PER_MIN;
  else min = (r.word_count ?? 0) / LATIN_WORDS_PER_MIN;
  return Math.max(0, Math.round(min));
}

function hostOf(url: string): string | null {
  try { return new URL(url).hostname || null; } catch { return null; }
}

// 標籤 id：JReader 的標籤沒有數字 id，用名稱（小寫）算一個穩定的正整數（FNV-1a）。外掛只看 label
function tagId(name: string): number {
  let h = 0x811c9dc5;
  for (const c of name.toLowerCase()) { h ^= c.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; }
  return h & 0x7fffffff;
}

function absUrl(v: string | null, origin: string): string | null {
  const s = v?.trim();
  if (!s) return null;
  if (s.startsWith('/')) return origin + s;
  return /^https?:\/\//i.test(s) ? s : null;
}

function toEntry(r: DocRow, tags: { name: string }[], origin: string) {
  return {
    // 字串（JReader 文件 id）。外掛只拿它組檔名 `[w-id_<id>] 標題.epub` 與 export 網址，字串可以
    id: r.id,
    title: r.title?.trim() || r.url,
    url: r.url,
    mimetype: 'text/html',
    language: r.language,
    tags: tags.map((x) => ({ id: tagId(x.name), label: x.name, slug: x.name.toLowerCase().trim().replace(/\s+/g, '-') })),
    is_archived: 0,
    is_starred: 0,
    is_public: false,
    reading_time: readingTime(r),
    domain_name: hostOf(r.url),
    preview_picture: absUrl(r.image_url, origin),
    published_by: r.author ? [r.author] : [],
    published_at: wbDate(r.published_date),
    created_at: wbDate(r.created_at),
    updated_at: wbDate(r.updated_at),
    _links: { self: { href: `${origin}${WALLABAG_PREFIX}/api/entries/${encodeURIComponent(r.id)}` } },
  };
}

// GET entries.json?archive=0&page=&perPage=&tags=&starred=
// 只回 Later（Inbox 當收件匣）。archive=1 / starred=1 回空（JReader 的 Kobo 同步沒有「已封存」與星號）。
// 依 updated_at 新到舊——跟 JRead Later 清單同一個順序（舊文章剛移進 Later 也會排到最上面）。頁數超過回 404：外掛靠 404 判斷到底
const TAGS_MAX = 20;
async function listEntries(req: Request, env: Env): Promise<Response> {
  const u = new URL(req.url);
  const p = u.searchParams;
  const page = Math.max(1, Math.floor(Number(p.get('page')) || 1));
  const perPage = Math.min(PER_PAGE_MAX, Math.max(1, Math.floor(Number(p.get('perPage') ?? p.get('limit')) || PER_PAGE_DEFAULT)));
  const empty = p.get('archive') === '1' || p.get('starred') === '1';

  const where = ["d.user_id = ?", "d.location = 'later'", 'd.deleted_at IS NULL', "d.status = 'ready'", 'd.html_key IS NOT NULL'];
  const args: unknown[] = [uid(env)];
  // tags：逗號分隔，每個都要有（Wallabag 的語意），不分大小寫
  // 最多 TAGS_MAX 個：每個標籤一個綁定參數，D1 單一查詢上限 100 個
  const tags = (p.get('tags') ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, TAGS_MAX);
  for (const tag of tags) {
    where.push('EXISTS (SELECT 1 FROM document_tags t WHERE t.doc_id = d.id AND lower(t.name) = lower(?))');
    args.push(tag);
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const total = empty ? 0 : ((await env.DB.prepare(`SELECT COUNT(*) AS n FROM documents d ${whereSql}`).bind(...args).first<{ n: number }>())?.n ?? 0);
  const pages = Math.max(1, Math.ceil(total / perPage));
  if (page > pages) return notFound();
  const rows = empty ? [] : (await env.DB.prepare(`SELECT d.* FROM documents d ${whereSql} ORDER BY d.updated_at DESC, d.id DESC LIMIT ? OFFSET ?`)
    .bind(...args, perPage, (page - 1) * perPage).all<DocRow>()).results;
  const tagMap = await tagsFor(env, rows.map((r) => r.id));
  const base = `${u.origin}${WALLABAG_PREFIX}/api/entries.json`;
  const link = (n: number) => {
    const q = new URLSearchParams(p);
    q.set('page', String(n));
    q.set('perPage', String(perPage));
    return { href: `${base}?${q}` };
  };
  return json({
    page, limit: perPage, pages, total,
    _links: { self: link(page), first: link(1), last: link(pages), ...(page < pages ? { next: link(page + 1) } : {}) },
    _embedded: { items: rows.map((r) => toEntry(r, tagMap.get(r.id) ?? [], u.origin)) },
  });
}

// GET entries/:id/export.epub：文章不在 Later 也照樣給（外掛可能拿舊清單來抓）；別人帳號的、沒有內文的回 404
async function exportEpub(req: Request, env: Env, ctx: ExecutionContext | undefined, id: string): Promise<Response> {
  const row = await env.DB.prepare('SELECT * FROM documents WHERE id = ? AND user_id = ?').bind(id, uid(env)).first<DocRow>();
  if (!row || !row.html_key) return notFound();
  if (req.method === 'HEAD') return new Response(null, { headers: { 'Content-Type': 'application/epub+zip' } });
  const html = await readHtml(env, row);
  if (!html) return notFound();
  return epubResponse(env, { ...row, html }, new URL(req.url).origin, ctx);
}
