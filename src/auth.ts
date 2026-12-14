// 認證（SPEC §3、§14）：Token header 與 Cloudflare Access JWT 擇一通過，回傳是哪個帳號（多帳號，migration 0010）。
// - Token：`Authorization: Token <token>`，比對 secret API_TOKEN_HASH（＝owner）或 api_tokens 表（SHA-256 hex）
// - Access：`/api/*` 設成略過 Access，所以 Worker 自己驗 JWT——來源是 Access 加的
//   `Cf-Access-Jwt-Assertion` header，或瀏覽器帶的 `CF_Authorization` cookie

import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey, type JSONWebKeySet } from 'jose';
import { sha256Hex, type Env } from './util';

let jwks: { team: string; get: JWTVerifyGetKey } | null = null;
let jwksOverride: JWTVerifyGetKey | null = null;

// 測試用：注入本機 JWKS，不打 Access 的 certs 端點
export function setJwksForTest(set: JSONWebKeySet | null): void {
  jwksOverride = set ? createLocalJWKSet(set) : null;
}

function getJwks(team: string): JWTVerifyGetKey {
  if (jwksOverride) return jwksOverride;
  if (!jwks || jwks.team !== team) {
    jwks = { team, get: createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`)) };
  }
  return jwks.get;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type User = { id: string; name: string; email: string | null; role: 'admin' | 'user' };
export const OWNER_ID = 'owner';

// 舊的單人 token（secret API_TOKEN_HASH）＝owner。users 表還沒有 owner 列（migration 0010 之前的測試環境）也照樣回得出來
async function ownerUser(env: Env): Promise<User> {
  const r = await env.DB.prepare('SELECT id, name, email, role FROM users WHERE id = ?').bind(OWNER_ID).first<User>().catch(() => null);
  return r ?? { id: OWNER_ID, name: 'owner', email: null, role: 'admin' };
}

// Token → 帳號。先比舊的 secret（owner），再查 api_tokens（每個帳號自己的 token）；停用的帳號不算
export async function userFromToken(req: Request, env: Env): Promise<User | null> {
  const h = req.headers.get('Authorization');
  if (!h) return null;
  const m = /^Token\s+(\S+)\s*$/i.exec(h);
  if (!m) return null;
  return userFromTokenValue(m[1], env);
}

// Token 字串本身 → 帳號（Wallabag 相容 API 用：token 放在 OAuth password 欄位或 `Bearer` header，src/wallabag.ts）
export async function userFromTokenValue(token: string, env: Env): Promise<User | null> {
  if (!token) return null;
  const hash = await sha256Hex(token);
  if (env.API_TOKEN_HASH && timingSafeEqualHex(hash, env.API_TOKEN_HASH.trim().toLowerCase())) return ownerUser(env);
  const row = await env.DB.prepare(`SELECT u.id, u.name, u.email, u.role, t.id AS token_id, t.last_used_at FROM api_tokens t
    JOIN users u ON u.id = t.user_id WHERE t.hash = ? AND u.disabled_at IS NULL`).bind(hash)
    .first<User & { token_id: string; last_used_at: string | null }>();
  if (!row) return null;
  // 最後使用時間：一小時最多寫一次（每個請求都寫太浪費）
  const now = Date.now();
  if (!row.last_used_at || now - Date.parse(row.last_used_at) > 3600_000) {
    await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').bind(new Date(now).toISOString(), row.token_id).run().catch(() => {});
  }
  return { id: row.id, name: row.name, email: row.email, role: row.role };
}

export async function checkToken(req: Request, env: Env): Promise<boolean> {
  return !!(await userFromToken(req, env));
}

function readCookie(req: Request, name: string): string | null {
  const c = req.headers.get('Cookie');
  if (!c) return null;
  for (const part of c.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// Access JWT → 帳號。email 在 ACCESS_ALLOWED_EMAILS（secret）＝owner；否則查 users.email（管理頁新增的帳號）。
// 兩邊都對不上＝擋下。沒設白名單也一樣擋：不能只靠 Access policy 把關，政策設寬了（例如整個公司網域）
// 每個通過 Access 的人都會變成 owner。要讓 owner 用網頁版登入就一定要設 ACCESS_ALLOWED_EMAILS
async function userFromAccess(req: Request, env: Env): Promise<User | null> {
  const team = env.ACCESS_TEAM_DOMAIN?.trim();
  const aud = env.ACCESS_AUD?.trim();
  if (!team || !aud) return null;
  const jwt = req.headers.get('Cf-Access-Jwt-Assertion') || readCookie(req, 'CF_Authorization');
  if (!jwt) return null;
  let email: string | null = null;
  try {
    const { payload } = await jwtVerify(jwt, getJwks(team), { issuer: `https://${team}`, audience: aud });
    email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
  } catch {
    return null;
  }
  const allowed = (env.ACCESS_ALLOWED_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (email && allowed.includes(email)) return ownerUser(env);
  if (email) {
    const u = await env.DB.prepare('SELECT id, name, email, role FROM users WHERE email = ? AND disabled_at IS NULL').bind(email).first<User>().catch(() => null);
    if (u) return u;
  }
  return null;
}

function isTrustedLocalDev(req: Request, env: Env): boolean {
  if (env.DEV_TRUST_LOCALHOST !== 'true') return false;
  const host = new URL(req.url).hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

// 這個請求是誰。有 Authorization header 就只看 token（錯了不退回 cookie）
export async function authenticate(req: Request, env: Env): Promise<User | null> {
  if (req.headers.has('Authorization')) return userFromToken(req, env);
  if (isTrustedLocalDev(req, env)) return ownerUser(env);
  return userFromAccess(req, env);
}

export async function isAuthorized(req: Request, env: Env): Promise<boolean> {
  return !!(await authenticate(req, env));
}
