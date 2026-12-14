// MCP 的認證（docs/mcp-plan.md §4）
//
// 兩種憑證擇一：
//   1. `Authorization: Token <API token>`：Claude Code 等能自訂 header 的 client，跟 JRead 用同一個 token
//   2. `Authorization: Bearer <OAuth access token>`：Claude.ai、ChatGPT（不能自訂 header，必須走 OAuth）
// 不收 Access cookie：瀏覽器會自動帶 cookie，MCP 端點收 cookie 就有 CSRF 風險（同 src/index.ts TOKEN_ONLY）
//
// OAuth：這個 Worker 自己當授權伺服器（@cloudflare/workers-oauth-provider），登入交給 Cloudflare Access——
// 同意頁 /oauth/authorize 不在 Access 的略過清單裡，打開時 Access 已經要求 Google 登入，Worker 再驗一次
// Access JWT（src/auth.ts，跟網頁版同一套），所以不用另外設 OIDC。
//
// 路徑（Access 設定要配合，docs/deploy-runbook.md）：
//   /.well-known/oauth-authorization-server、/.well-known/oauth-protected-resource/api/mcp  要略過 Access（AI 伺服器端來讀）
//   /api/oauth/token、/api/oauth/register  在 /api 底下，本來就略過 Access
//   /oauth/authorize                       在 Access 後面（要登入）
//
// 支援 CIMD（ChatGPT、Claude 優先用）與 DCR（舊 client）；PKCE S256、RFC 9207 iss 由函式庫處理

import { AuthorizationError, OAuthAuthorizationServer, OAuthResourceServer, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { authenticate, OWNER_ID, userFromToken, type User } from './auth';
import { handleMcp, MCP_PATH } from './mcp';
import { json, withUser, type Env } from './util';
import { ICON_LINK } from './web';
import { htmlLang, t } from './i18n';

export const SCOPE = 'jreader';
const AUTHORIZE_PATH = '/oauth/authorize';

type Servers = { as: OAuthAuthorizationServer<Env>; rs: OAuthResourceServer<Env, AuthProps> };
// uid：授權的是哪個帳號（多帳號，2026-11-25 起）。之前授權的沒有 uid＝owner（當時只有 owner 一個帳號）
type AuthProps = { email: string; uid?: string };

// issuer 與 resource 依網域而定（本機 http://localhost:8787、正式 https://jreader.example.com），每個 origin 建一組
const cache = new Map<string, Servers>();
function servers(origin: string): Servers {
  let s = cache.get(origin);
  if (s) return s;
  const resource = origin + MCP_PATH;
  const as = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [resource],
    authorizeEndpoint: origin + AUTHORIZE_PATH,
    tokenEndpoint: origin + '/api/oauth/token',
    clientRegistrationEndpoint: origin + '/api/oauth/register',
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE],
    // refresh token 閒置 60 天才失效：常用就一直有效，不用每個月重新授權
    refreshTokenIdleTTL: 60 * 86400,
  });
  const rs = new OAuthResourceServer<Env, AuthProps>({
    resourceMetadata: { resource, authorization_servers: [origin], bearer_methods_supported: ['header'], resource_name: 'JReader' },
    requiredScopes: [SCOPE],
    validateToken: (env) => (res, token) => as.validateToken(res, token, env),
    handler: { fetch: async (req, env, ctx) => {
      const user = await propsUser(env, (ctx as unknown as { props?: AuthProps }).props);
      return user ? handleMcp(req, withUser(env, user), ctx) : json({ error: 'AUTH', detail: t('帳號已停用') }, 401);
    } },
  });
  s = { as, rs };
  cache.set(origin, s);
  return s;
}

// 這支 Worker 處理的 OAuth / MCP 路徑。不是這些就回 null，交給原本的路由
export async function oauthRoute(req: Request, env: Env, ctx: ExecutionContext, path: string): Promise<Response | null> {
  const isMcp = path === MCP_PATH || path === '/api/oauth/token' || path === '/api/oauth/register' || path === AUTHORIZE_PATH
    || path.startsWith('/.well-known/oauth-');
  if (!isMcp) return null;
  if (!env.OAUTH_KV && path !== MCP_PATH) return json({ error: 'OAUTH_OFF' }, 404);
  const origin = new URL(req.url).origin;

  if (path === MCP_PATH) {
    const auth = req.headers.get('Authorization') ?? '';
    if (/^Token\s/i.test(auth)) {
      const user = await userFromToken(req, env);
      return user ? handleMcp(req, withUser(env, user), ctx) : json({ error: 'AUTH' }, 401);
    }
    if (!env.OAUTH_KV) return json({ error: 'AUTH' }, 401);
    return servers(origin).rs.fetch(req, env, ctx); // Bearer：驗 OAuth token；沒帶回 401＋找授權伺服器的指引
  }
  if (path === AUTHORIZE_PATH) return authorize(req, env, origin);
  if (path.startsWith('/.well-known/oauth-protected-resource')) return servers(origin).rs.fetch(req, env, ctx);
  return servers(origin).as.fetch(req, env, ctx); // AS metadata、token、register
}

// OAuth 授權紀錄裡的帳號 → 目前的帳號資料（停用的回 null）
async function propsUser(env: Env, props: AuthProps | undefined): Promise<User | null> {
  const id = props?.uid || OWNER_ID;
  const u = await env.DB.prepare('SELECT id, name, email, role FROM users WHERE id = ? AND disabled_at IS NULL').bind(id).first<User>().catch(() => null);
  if (u) return u;
  // users 表沒有 owner 列（migration 0010 之前）也照樣是 owner
  return id === OWNER_ID ? { id: OWNER_ID, name: 'owner', email: null, role: 'admin' } : null;
}

// ---- 同意頁 ----

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string, headers = new Headers()): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Robots-Tag', 'noindex');
  const html = `<!doctype html><html lang="${htmlLang()}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>${ICON_LINK}
<style>
:root{--bg:#fff;--fg:#1d1d1f;--muted:#6e6e73;--line:#d2d2d7;--brand:#0a66c2}
@media (prefers-color-scheme:dark){:root{--bg:#1c1c1e;--fg:#f5f5f7;--muted:#a1a1a6;--line:#3a3a3c;--brand:#4da3ff}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 -apple-system,BlinkMacSystemFont,"PingFang TC","Noto Sans TC",sans-serif}
main{max-width:440px;margin:48px auto;padding:0 16px}
h1{font-size:20px;margin:0 0 12px}
p,li{color:var(--fg)} .muted{color:var(--muted);font-size:14px}
ul{padding-left:20px} .warn{border:1px solid var(--line);border-radius:8px;padding:8px 12px;font-size:14px}
.actions{display:flex;gap:8px;margin-top:20px}
button{flex:1;font:inherit;padding:10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg);cursor:pointer}
button.primary{background:var(--brand);border-color:var(--brand);color:#fff;font-weight:600}
</style><main>${body}</main></html>`;
  return new Response(html, { headers });
}

function consentPage(d: ConsentDescription, handle: string): string {
  const who = d.clientDomain
    ? `<p class="muted">${t('發行者：')}<strong>${esc(d.clientDomain)}</strong></p>`
    : `<p class="muted">${t('這個應用程式是自行註冊的，名稱沒有經過驗證。')}</p>`;
  const loopback = d.redirectIsLoopback
    ? `<p class="warn">${t('授權會交給<strong>這台電腦上的程式</strong>。只有在你剛從那個程式發起連線時才允許。')}</p>`
    : '';
  return `<h1>${t('允許「{name}」連接 JReader？', { name: esc(d.clientName) })}</h1>
${who}
<p>${t('允許後，它可以：')}</p>
<ul><li>${t('搜尋、閱讀你存的所有文章、重點與筆記')}</li><li>${t('替文章加標籤（不會移除既有標籤）')}</li><li>${t('在文章筆記後面加字（不會修改或刪除既有內容）')}</li></ul>
<p class="muted">${t('它不能搬資料夾、刪除文章或改閱讀進度。授權結果會送到 <strong>{host}</strong>。', { host: esc(d.redirectHost) })}</p>
${loopback}
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<div class="actions"><button name="decision" value="deny">${t('拒絕')}</button><button class="primary" name="decision" value="approve">${t('允許')}</button></div></form>`;
}

const errorPage = (msg: string) => page(t('無法授權'), `<h1>${t('無法授權')}</h1><p>${esc(msg)}</p><p class="muted">${t('請回到 AI 那邊重新連線。')}</p>`);

async function authorize(req: Request, env: Env, origin: string): Promise<Response> {
  // 要先登入：正式環境 Access 在 Worker 之前就擋了，這裡再驗一次 Access JWT（不收 token：這是瀏覽器頁面）
  const user = req.headers.has('Authorization') ? null : await authenticate(req, env);
  if (!user) {
    const r = page(t('需要登入'), `<h1>${t('需要登入')}</h1><p>${t('請先登入 JReader 再回來授權。')}</p>`);
    return new Response(r.body, { status: 401, headers: r.headers });
  }
  const oauth = servers(origin).as.getOAuthApi(env);
  try {
    if (req.method === 'GET') {
      const request = await oauth.parseAuthRequest(req);
      const details = await oauth.describeConsent(request);
      const consent = await oauth.beginConsent(request);
      return page(t('授權 JReader'), consentPage(details, consent.handle), consent.headers);
    }
    if (req.method === 'POST') {
      const form = await req.formData();
      const handle = String(form.get('handle') ?? '');
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(req, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(req, handle, { scope: [SCOPE] });
      const email = await accessEmail(req, env);
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: user.id,
        metadata: { client: approved.request.clientId },
        scope: [SCOPE],
        props: { email, uid: user.id },
      });
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    return new Response('Method not allowed', { status: 405 });
  } catch (e) {
    if (e instanceof AuthorizationError) {
      // client 與 redirect URI 都驗過才能導回去，否則只在這裡顯示
      if (e.redirectTo) return Response.redirect(e.redirectTo, 302);
      return errorPage(e.description || e.code);
    }
    throw e;
  }
}

// 授權紀錄要記是誰：Access JWT 裡的 email（本機開發沒有 Access，記 'local'）
async function accessEmail(req: Request, env: Env): Promise<string> {
  const jwt = req.headers.get('Cf-Access-Jwt-Assertion') || /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(req.headers.get('Cookie') ?? '')?.[1];
  if (!jwt) return 'local';
  try {
    const payload = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.email === 'string' ? payload.email : 'access';
  } catch {
    return 'access';
  }
}
