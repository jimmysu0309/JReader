// 認證（SPEC §3）
// 驗：Token header 對 / 錯 / 缺；Access JWT（header 或 CF_Authorization cookie）的簽章、
//     aud、iss、過期、email 白名單；v1 與 v2 兩支 auth 端點；401 的錯誤形狀；
//     CORS preflight 不需認證；API 回應 Cache-Control: no-store；用 cookie / Access JWT（非 token）時：寫入要同源（Origin 或 Sec-Fetch-Site）、
//     工具端點（備份、匯入、全部搬圖）只收 token、讀取照常；帶 token 不受同源限制
// 不驗：真的 Cloudflare Access（certs 端點用本機 JWKS 取代）、Access policy 本身、
//       `/api/*` 略過 Access 的 Zero Trust 設定（部署時手動設）

import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { env } from 'cloudflare:test';
import { authenticate, setJwksForTest } from '../src/auth';
import { api } from './helpers';

const TEAM = 'team-test.cloudflareaccess.com';
let sign: (claims: Record<string, unknown>, opts?: { aud?: string; iss?: string; exp?: string }) => Promise<string>;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  setJwksForTest({ keys: [jwk] });
  sign = (claims, opts = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(opts.iss ?? `https://${TEAM}`)
      .setAudience(opts.aud ?? 'test-aud')
      .setIssuedAt()
      .setExpirationTime(opts.exp ?? '1h')
      .sign(privateKey);
});

describe('Token', () => {
  it('正確 token：v1/auth 與 v2/auth/ 都回 204', async () => {
    expect((await api('/api/v1/auth')).status).toBe(204);
    expect((await api('/api/v2/auth/')).status).toBe(204);
  });
  it('錯的 token：401，v1 回 { error: AUTH }、Readwise 端點回 { detail }', async () => {
    const r1 = await api('/api/v1/auth', { token: 'wrong' });
    expect(r1.status).toBe(401);
    expect(await r1.json()).toEqual({ error: 'AUTH' });
    const r2 = await api('/api/v3/list/', { token: 'wrong' });
    expect(r2.status).toBe(401);
    expect(await r2.json()).toHaveProperty('detail');
  });
  it('沒帶憑證：401', async () => {
    expect((await api('/api/v1/auth', { token: null })).status).toBe(401);
  });
  it('Bearer 之類的別種格式：401', async () => {
    expect((await api('/api/v1/auth', { token: null, headers: { Authorization: 'Bearer test-token-0123456789' } })).status).toBe(401);
  });
  it('帶了錯 token 又帶有效 Access cookie：不放行（有 Authorization 就只看 token）', async () => {
    const jwt = await sign({ email: 'me@example.com' });
    expect((await api('/api/v1/auth', { token: 'wrong', headers: { Cookie: `CF_Authorization=${jwt}` } })).status).toBe(401);
  });
});

describe('Cloudflare Access JWT', () => {
  it('cookie CF_Authorization 有效：204', async () => {
    const jwt = await sign({ email: 'me@example.com' });
    expect((await api('/api/v1/auth', { token: null, headers: { Cookie: `a=b; CF_Authorization=${jwt}` } })).status).toBe(204);
  });
  it('Cf-Access-Jwt-Assertion header 有效：204', async () => {
    const jwt = await sign({ email: 'ME@example.com' });
    expect((await api('/api/v3/list/', { token: null, headers: { 'Cf-Access-Jwt-Assertion': jwt } })).status).toBe(200);
  });
  it('aud 不對、iss 不對、已過期、email 不在白名單：都 401', async () => {
    const cases = [
      await sign({ email: 'me@example.com' }, { aud: 'other' }),
      await sign({ email: 'me@example.com' }, { iss: 'https://evil.cloudflareaccess.com' }),
      await sign({ email: 'me@example.com' }, { exp: '-1m' }),
      await sign({ email: 'someone@example.com' }),
    ];
    for (const jwt of cases) {
      expect((await api('/api/v1/auth', { token: null, headers: { Cookie: `CF_Authorization=${jwt}` } })).status).toBe(401);
    }
  });
  it('沒設 email 白名單：通過 Access 的人不會被當成 owner（設寬的 Access 政策不能讓人人變管理員）', async () => {
    const jwt = await sign({ email: 'me@example.com' });
    const req = () => new Request('https://jreader.test/api/v1/auth', { headers: { Cookie: `CF_Authorization=${jwt}` } });
    expect((await authenticate(req(), env))?.id).toBe('owner');
    expect(await authenticate(req(), { ...env, ACCESS_ALLOWED_EMAILS: '' })).toBeNull();
    expect(await authenticate(req(), { ...env, ACCESS_ALLOWED_EMAILS: undefined })).toBeNull();
  });
  it('亂碼 JWT：401', async () => {
    expect((await api('/api/v1/auth', { token: null, headers: { Cookie: 'CF_Authorization=abc.def.ghi' } })).status).toBe(401);
  });
});

describe('CORS / 路由', () => {
  it('OPTIONS preflight 不需認證，回 CORS header', async () => {
    const r = await api('/api/v3/list/', { method: 'OPTIONS', token: null });
    expect(r.status).toBe(204);
    expect(r.headers.get('Access-Control-Allow-Headers')).toContain('Authorization');
  });
  it('一般 API 回應帶 Access-Control-Allow-Origin: *', async () => {
    expect((await api('/api/v1/auth')).headers.get('Access-Control-Allow-Origin')).toBe('*');
  });
  it('API 回應帶 Cache-Control: no-store（iOS App 的 URLSession 才不會重用舊清單）', async () => {
    expect((await api('/api/v3/list/?location=archive')).headers.get('Cache-Control')).toBe('no-store');
    expect((await api('/api/v9/nope')).headers.get('Cache-Control')).toBe('no-store');
  });
  it('不存在的路徑 404、方法不對 405', async () => {
    expect((await api('/api/v9/nope')).status).toBe(404);
    expect((await api('/api/v3/list/', { method: 'POST' })).status).toBe(405);
  });
});

describe('用 cookie 呼叫 API 的 CSRF 防護', () => {
  const cookie = async () => ({ Cookie: `CF_Authorization=${await sign({ email: 'me@example.com' })}` });
  it('寫入：別的網站（Origin 不同）403；沒有 Origin 也沒有 Sec-Fetch-Site 403；同源才過', async () => {
    const h = await cookie();
    const evil = await api('/api/v1/trash/empty', { method: 'POST', token: null, headers: { ...h, Origin: 'https://share.example.com' } });
    expect(evil.status).toBe(403);
    expect(await evil.json()).toEqual({ error: 'CROSS_ORIGIN' });
    expect((await api('/api/v1/trash/empty', { method: 'POST', token: null, headers: h })).status).toBe(403);
    expect((await api('/api/v1/trash/empty', { method: 'POST', token: null, headers: { ...h, 'Sec-Fetch-Site': 'same-site' } })).status).toBe(403);
    expect((await api('/api/v1/trash/empty', { method: 'POST', token: null, headers: { ...h, Origin: 'https://jreader.example.com' } })).status).toBe(200);
    expect((await api('/api/v1/trash/empty', { method: 'POST', token: null, headers: { ...h, 'Sec-Fetch-Site': 'same-origin' } })).status).toBe(200);
  });
  it('備份下載（耗資源的 GET）：文章裡的圖片請求 403，自己點連結才過', async () => {
    const h = await cookie();
    const get = (extra: Record<string, string>) => api('/admin/backup?images=0', { token: null, headers: { ...h, ...extra } });
    expect((await get({ 'Sec-Fetch-Dest': 'image', 'Sec-Fetch-Site': 'same-origin' })).status).toBe(403);
    expect((await get({})).status).toBe(403);
    const ok = await get({ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'same-origin' });
    expect(ok.status).toBe(200);
    await ok.arrayBuffer();
  });
  it('讀取不受影響；帶 token 時別的來源也能寫（token 不是瀏覽器自動帶的）', async () => {
    expect((await api('/api/v3/list/', { token: null, headers: await cookie() })).status).toBe(200);
    expect((await api('/api/v1/trash/empty', { method: 'POST', headers: { Origin: 'https://evil.example' } })).status).toBe(200);
  });
  it('工具端點只收 token：cookie 即使同源也 401', async () => {
    const h = { ...(await cookie()), Origin: 'https://jreader.example.com' };
    expect((await api('/api/v1/backup/status', { token: null, headers: h })).status).toBe(401);
    expect((await api('/api/v1/backup/rows', { method: 'POST', token: null, headers: h, json: { table: 'documents', rows: [] } })).status).toBe(401);
    expect((await api('/api/v1/import', { method: 'POST', token: null, headers: h, json: { documents: [] } })).status).toBe(401);
    expect((await api('/api/v1/images/mirror-all', { method: 'POST', token: null, headers: h })).status).toBe(401);
    expect((await api('/api/v1/links/fix-all', { method: 'POST', token: null, headers: h })).status).toBe(401);
    expect((await api('/api/v1/images/fill-lead-all', { method: 'POST', token: null, headers: h })).status).toBe(401);
    expect((await api('/api/v1/backup/status')).status).toBe(200);
  });
});
