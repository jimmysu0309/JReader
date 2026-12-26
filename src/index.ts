// JReader Worker 進入點：路由、認證、CORS、Queue consumer

import { listVersions, restoreVersion } from './versions';
import {
  batchDocuments, del, emptyTrash, exportHighlights, folderStats, importBatch, list, listTags, purgeDocumentRoute, purgeExpiredTrash, restoreDocument, save, setTags, setTextshots, updateContent, updateMeta,
  trashDocument, update, v3Save, fixLinksAll, fillLeadAll,
} from './api';
import { fillDocLeadImage, fixDocLinks } from './store';
import { search } from './search';
import { aiSearch, aiSearchStatus } from './ai-search';
import { summarizeDocument } from './ai-summary';
import { aiSettingsPut } from './ai-config';
import { addSearchHistory, deleteSearchHistory, getSearchHistory } from './search-history';
import { backupBlob, backupBlobs, backupRows, backupStatus, reindex, restoreBlob, restoreRows } from './backup';
import { fetchArticleJob } from './fetch-article';
import { extractFileJob, getFile, upload } from './upload';
import { imagesStatus, mirrorAll, mirrorDocImages, serveImage } from './images';
import { renderSharePage, shareDocument, shareOwnerLink, shareSlugOf, unshareDocument } from './share';
import { apiListShares, apiShareStats, sharesRoute } from './shares-admin';
import { markRaindropFailed, raindropSync } from './raindrop';
import { sendDocument, sendInfo } from './send';
import { version } from './version';
import { oauthRoute } from './oauth';
import { wallabagRoute } from './wallabag';
import { embedAll, embedDocument, embedStatus } from './semantic';

// 與 wrangler.jsonc queues.consumers.max_retries（5）對齊：第 6 次是最後一次
const MAX_ATTEMPTS = 6;
import { authenticate } from './auth';
import { adminRoute } from './admin';
import { apiListRuns, apiStartRun, apiUpdateRun } from './backup-log';
import { coreStaticPage, loginRequired, pageFor, renderPage } from './web';
import { CORS_HEADERS, json, noContent, safeDecode, withUser, type Env, type Job } from './util';
import { langFromAcceptLanguage, t, withLang } from './i18n';

type Handler = (req: Request, env: Env, ...params: string[]) => Promise<Response>;
const ROUTES: [string, RegExp, Handler][] = [
  ['GET', /^\/api\/v1\/auth$/, async () => noContent()],
  ['GET', /^\/api\/v2\/auth$/, async () => noContent()],
  ['GET', /^\/api\/v1\/version$/, version],
  ['POST', /^\/api\/v1\/save$/, save],
  ['POST', /^\/api\/v1\/import$/, importBatch],
  // 上傳檔案存成文章（src/upload.ts）
  ['POST', /^\/api\/v1\/upload$/, upload],
  ['GET', /^\/api\/v1\/documents\/([^/]+)\/file$/, getFile],
  ['GET', /^\/api\/v3\/list$/, list],
  ['PATCH', /^\/api\/v3\/update\/([^/]+)$/, update],
  ['POST', /^\/api\/v3\/save$/, v3Save],
  ['DELETE', /^\/api\/v3\/delete\/([^/]+)$/, del],
  ['GET', /^\/api\/v2\/export$/, exportHighlights],
  ['GET', /^\/api\/v1\/search$/, search],
  ['GET', /^\/api\/v1\/ai-search$/, aiSearchStatus],
  ['POST', /^\/api\/v1\/ai-search$/, aiSearch],
  ['PUT', /^\/api\/v1\/ai-settings$/, aiSettingsPut],
  ['GET', /^\/api\/v1\/search-history$/, getSearchHistory],
  ['POST', /^\/api\/v1\/search-history$/, addSearchHistory],
  ['DELETE', /^\/api\/v1\/search-history$/, deleteSearchHistory],
  ['GET', /^\/api\/v1\/folder-stats$/, folderStats],
  ['GET', /^\/api\/v1\/tags$/, listTags],
  ['PUT', /^\/api\/v1\/documents\/([^/]+)\/tags$/, setTags],
  ['PUT', /^\/api\/v1\/documents\/([^/]+)\/content$/, updateContent],
  ['PATCH', /^\/api\/v1\/documents\/([^/]+)\/meta$/, updateMeta],
  ['PUT', /^\/api\/v1\/documents\/([^/]+)\/textshots$/, setTextshots],
  ['GET', /^\/api\/v1\/documents\/([^/]+)\/versions$/, listVersions],
  ['POST', /^\/api\/v1\/documents\/([^/]+)\/versions\/([^/]+)\/restore$/, restoreVersion],
  ['POST', /^\/api\/v1\/documents\/batch$/, batchDocuments],
  ['POST', /^\/api\/v1\/documents\/([^/]+)\/share$/, shareDocument],
  ['DELETE', /^\/api\/v1\/documents\/([^/]+)\/share$/, unshareDocument],
  ['POST', /^\/api\/v1\/documents\/([^/]+)\/share\/owner-link$/, shareOwnerLink],
  ['GET', /^\/api\/v1\/documents\/([^/]+)\/send$/, sendInfo],
  ['POST', /^\/api\/v1\/documents\/([^/]+)\/send$/, sendDocument],
  ['GET', /^\/api\/v1\/shares$/, apiListShares],
  ['GET', /^\/api\/v1\/shares\/([^/]+)\/stats$/, apiShareStats],
  ['POST', /^\/api\/v1\/documents\/([^/]+)\/summary$/, summarizeDocument],
  ['POST', /^\/api\/v1\/documents\/([^/]+)\/trash$/, trashDocument],
  ['POST', /^\/api\/v1\/documents\/([^/]+)\/restore$/, restoreDocument],
  ['DELETE', /^\/api\/v1\/documents\/([^/]+)$/, purgeDocumentRoute],
  ['POST', /^\/api\/v1\/trash\/empty$/, emptyTrash],
  // 圖片搬到 R2（tools/mirror-images.mjs）
  ['POST', /^\/api\/v1\/images\/mirror-all$/, mirrorAll],
  // 既有文章的相對網址補成原文網址（tools/fix-links.mjs）
  ['POST', /^\/api\/v1\/links\/fix-all$/, fixLinksAll],
  // 既有沒封面的文章用內文第一張圖補（tools/fill-lead-images.mjs）
  ['POST', /^\/api\/v1\/images\/fill-lead-all$/, fillLeadAll],
  ['GET', /^\/api\/v1\/images\/status$/, imagesStatus],
  // 備份與還原（tools/backup）
  ['GET', /^\/api\/v1\/backup\/status$/, backupStatus],
  ['GET', /^\/api\/v1\/backup\/rows$/, backupRows],
  ['POST', /^\/api\/v1\/backup\/rows$/, restoreRows],
  ['GET', /^\/api\/v1\/backup\/blobs$/, backupBlobs],
  ['GET', /^\/api\/v1\/backup\/blob$/, backupBlob],
  ['PUT', /^\/api\/v1\/backup\/blob$/, restoreBlob],
  ['POST', /^\/api\/v1\/backup\/reindex$/, reindex],
  // 備份紀錄（src/backup-log.ts，SPEC §18）：讀＝診斷用；寫＝本機增量備份回報開始 / 進度 / 結束
  ['GET', /^\/api\/v1\/backup\/runs$/, apiListRuns],
  ['POST', /^\/api\/v1\/backup\/runs$/, apiStartRun],
  ['POST', /^\/api\/v1\/backup\/runs\/([^/]+)$/, apiUpdateRun],
  // 語意搜尋：既有文章補算向量（tools/embed-all.mjs）、看進度
  ['POST', /^\/api\/v1\/embed\/all$/, embedAll],
  ['GET', /^\/api\/v1\/embed\/status$/, embedStatus],
];

// API 回應一律不讓快取（端點自己有設 Cache-Control 的照它的）。沒有這個標頭時，iOS App 的原生
// URLSession（JRead 用 URLSession.shared 轉送 fetch）會依預設快取規則重用舊的 GET 結果：
// 搬資料夾後下拉更新，`/api/v3/list/?location=archive` 還是拿到搬之前那份
function withCors(res: Response): Response {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS_HEADERS)) r.headers.set(k, v);
  if (!r.headers.has('Cache-Control')) r.headers.set('Cache-Control', 'no-store');
  return r;
}

// ---- 用登入 cookie（不是 token）呼叫 API 時的 CSRF 防護（2026-11-24 資安檢查）----
// `/api/*` 略過 Access、回 `Access-Control-Allow-Origin: *`，但也收 Access 的 CF_Authorization cookie（網頁版用）。
// 瀏覽器在別的網站送出的表單 / fetch 仍會把 cookie 帶過來（cookie 沒設 SameSite，且分享網域等同一個註冊網域底下的子網域
// 跟主網域是同一個 site，SameSite 也擋不住），寫入端點又不看 Content-Type，所以：
//   - 寫入（非 GET / HEAD / OPTIONS）要是同源請求：Origin＝自己，沒有 Origin 時 Sec-Fetch-Site＝same-origin；都沒有就拒絕
//   - 工具專用端點（備份、匯入、全部搬圖）只收 token：網頁版用不到，cookie 不該打得到
// Token 不是瀏覽器自動帶的憑證，帶 token 的請求不受影響（JRead 擴充、iOS App、RSS、tools/*）
const COOKIE_SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const TOKEN_ONLY = /^\/api\/v1\/(backup\/|import$|images\/mirror-all$|images\/fill-lead-all$|links\/fix-all$|embed\/all$)/;
export function isSameOriginRequest(req: Request): boolean {
  const own = new URL(req.url).origin;
  const origin = req.headers.get('Origin');
  if (origin) return origin === own;
  return req.headers.get('Sec-Fetch-Site') === 'same-origin';
}
// 只有管理員能用的端點：整個資料庫的備份還原、全部搬圖、全部補相對網址、全部算向量（不分帳號的維運工具）
const ADMIN_ONLY = /^\/api\/v1\/(backup\/|images\/mirror-all$|images\/fill-lead-all$|images\/status$|links\/fix-all$|embed\/)/;
function cookieGuard(req: Request, path: string): Response | null {
  if (req.headers.has('Authorization')) return null;
  if (TOKEN_ONLY.test(path)) return json({ error: 'AUTH', detail: t('這支端點只收 token') }, 401);
  if (!COOKIE_SAFE_METHODS.has(req.method) && !isSameOriginRequest(req)) return json({ error: 'CROSS_ORIGIN' }, 403);
  return null;
}

async function route(req: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);
  // Readwise 端點有結尾斜線、JReader 原生端點沒有；兩種都收
  const path = url.pathname.replace(/\/+$/, '') || '/';
  // 已搬到 R2 的文章圖片：不用登入（src/images.ts serveImage）
  const img = /^\/img\/([^/]+)$/.exec(path);
  if (img && (req.method === 'GET' || req.method === 'HEAD')) return serveImage(req, env, img[1]);
  // 公開分享頁（不用登入）：本機 /s/<slug>；正式環境分享網域的 /<slug>
  const slug = shareSlugOf(url, env);
  if (slug && (req.method === 'GET' || req.method === 'HEAD')) return renderSharePage(req, env, slug, ctx);
  // 分享頁的「功能選單」浮層（JRead popup.html?panel=1，同源 iframe）：訪客沒登入也要能開，用公開設定
  //（不帶憑證）。分享網域一律公開；主網域有登入照舊給私人設定（src/web.ts renderPage）
  const onShareHost = !!env.SHARE_HOST && url.hostname === env.SHARE_HOST;
  if (pageFor(url.pathname) === 'panel' && (req.method === 'GET' || req.method === 'HEAD')) {
    const signedIn = !onShareHost && !!(await authenticate(req, env));
    return renderPage('panel', req, env, signedIn ? 'private' : 'public');
  }
  // 分享網域只開分享頁、圖片與上面的浮層（JRead core 的 js / css 由 Static Assets 直接回，不經這裡）
  if (onShareHost) return new Response('Not found', { status: 404 });
  // MCP 與它的 OAuth（src/oauth.ts、src/mcp.ts）：認證自己處理（Token 或 OAuth Bearer，不收 cookie）
  if (ctx) {
    const r = await oauthRoute(req, env, ctx, path);
    if (r) return r;
  }
  // 分享管理與統計頁（src/shares-admin.ts）：同網頁版要登入
  if (path === '/shares' || path.startsWith('/shares/')) {
    const user = await authenticate(req, env);
    if (!user) return loginRequired();
    return (await sharesRoute(req, withUser(env, user), path, user)) ?? new Response('Not found', { status: 404 });
  }
  // 管理頁（src/admin.ts）：dashboard、帳號管理、下載備份。要登入；帳號管理只有管理員
  // /dashboard＝/admin 總覽的別名（2026-11-26：每個人都有自己的 dashboard，一般帳號叫 /admin 很怪）；子頁仍在 /admin/*
  if (path === '/admin' || path === '/dashboard' || path.startsWith('/admin/')) {
    const user = await authenticate(req, env);
    if (!user) return loginRequired();
    return (await adminRoute(req, withUser(env, user), path === '/dashboard' ? '/admin' : path, user, ctx)) ?? new Response('Not found', { status: 404 });
  }
  if (!path.startsWith('/api/')) {
    // 網頁版頁面（其餘 /core/* 靜態檔由 Workers Static Assets 直接回，不經過這裡）
    const page = pageFor(url.pathname);
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Not found', { status: 404 });
    if (!page) {
      // web core 自帶的獨立頁面（圖卡頁等，清單在 core-manifest.json 的 assets）：一樣要登入
      if (!url.pathname.startsWith('/core/') || !url.pathname.endsWith('.html')) return new Response('Not found', { status: 404 });
      if (!(await authenticate(req, env))) return loginRequired();
      return (await coreStaticPage(url.pathname, req, env)) ?? new Response('Not found', { status: 404 });
    }
    if (!(await authenticate(req, env))) return loginRequired();
    return renderPage(page, req, env);
  }
  if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
  // Wallabag 相容 API（Kobo 的 KOReader，src/wallabag.ts）：收 `Bearer <API token>`，自己認證，排在一般 /api/ 認證之前
  const wb = await wallabagRoute(req, env, ctx, path);
  if (wb) return wb;

  let pathMatched = false;
  for (const [method, re, handler] of ROUTES) {
    const m = re.exec(path);
    if (!m) continue;
    pathMatched = true;
    if (method !== req.method) continue;
    const user = await authenticate(req, env);
    if (!user) {
      return json(path.startsWith('/api/v1/') ? { error: 'AUTH' } : { detail: 'Invalid token.' }, 401);
    }
    const blocked = cookieGuard(req, path);
    if (blocked) return blocked;
    if (ADMIN_ONLY.test(path) && user.role !== 'admin') return json({ error: 'FORBIDDEN', detail: t('只有管理員能用') }, 403);
    // 路徑參數的 % 編碼壞掉（decodeURIComponent 丟 URIError）＝沒有這個東西，不是伺服器錯誤
    const params = m.slice(1).map(safeDecode);
    if (params.includes(null)) return json({ detail: 'Not found.' }, 404);
    return handler(req, withUser(env, user), ...(params as string[]));
  }
  return json({ detail: pathMatched ? 'Method not allowed.' : 'Not found.' }, pathMatched ? 405 : 404);
}

async function handle(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  let res: Response;
  try {
    res = await route(req, env, ctx);
  } catch (e) {
    console.error('[jreader] 未預期錯誤', req.method, new URL(req.url).pathname, e);
    res = json({ error: 'INTERNAL', detail: 'Internal error' }, 500);
  }
  return new URL(req.url).pathname.startsWith('/api/') ? withCors(res) : res;
}

export default {
  // 整個請求在它自己的語言裡處理（Accept-Language，src/i18n.ts）：之後各處的 t() 都拿到這個語言
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return withLang(langFromAcceptLanguage(req.headers.get('Accept-Language')), () => handle(req, env, ctx));
  },

  // 每天一次：垃圾桶超過 30 天的永久刪除
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const n = await purgeExpiredTrash(env);
    if (n) console.log(`[jreader] 垃圾桶自動清除 ${n} 篇`);
  },

  async queue(batch: MessageBatch<Job>, env: Env): Promise<void> {
    for (const msg of batch.messages) {
      try {
        if (msg.body.type === 'fetch-article') await fetchArticleJob(env, msg.body.id, msg.attempts >= MAX_ATTEMPTS);
        else if (msg.body.type === 'raindrop') await raindropSync(env, msg.body.id);
        else if (msg.body.type === 'embed') await embedDocument(env, msg.body.id);
        else if (msg.body.type === 'fix-links') await fixDocLinks(env, msg.body.id);
        else if (msg.body.type === 'fill-lead-image') await fillDocLeadImage(env, msg.body.id);
        else if (msg.body.type === 'extract-file') await extractFileJob(env, msg.body.id, msg.attempts);
        else if (msg.body.type === 'mirror-images') {
          // 一次搬一部分，還有剩就再排一次同一篇
          const r = await mirrorDocImages(env, msg.body.id);
          if (r.more) await env.JOBS.send({ type: 'mirror-images', id: msg.body.id });
        }
        msg.ack();
      } catch (e) {
        // Raindrop 重試用完：標成同步失敗（JRead 顯示小提示），不再重試
        if (msg.body.type === 'raindrop' && msg.attempts >= MAX_ATTEMPTS) {
          console.error('[jreader] Raindrop 同步重試用完', msg.body, e);
          await markRaindropFailed(env, msg.body.id);
          msg.ack();
          continue;
        }
        // 語意搜尋向量重試用完：放棄這篇（embed_chunks 仍是舊值或 NULL，tools/embed-all.mjs 重跑會補）
        if (msg.body.type === 'embed' && msg.attempts >= MAX_ATTEMPTS) {
          console.error('[jreader] 向量計算重試用完', msg.body, e);
          msg.ack();
          continue;
        }
        console.error('[jreader] queue job 失敗，稍後重試', msg.body, e);
        msg.retry({ delaySeconds: Math.min(300, 15 * msg.attempts) });
      }
    }
  },
} satisfies ExportedHandler<Env, Job>;
