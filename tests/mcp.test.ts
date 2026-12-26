// MCP 伺服器與它的 OAuth（docs/mcp-plan.md；src/mcp.ts、src/oauth.ts）
// 驗：Token 認證下的 MCP 往返（initialize、tools/list、tools/call）；7 個工具的回傳形狀與 annotations；
//     search / get_document / list_documents / list_tags 排除垃圾桶；get_document 分段、帶重點與筆記；
//     add_tags 只加不刪、不分大小寫去重、不動 updated_at；append_note 接在既有筆記後面、進搜尋索引；
//     語意搜尋關閉時回錯誤；認證：沒帶 / 錯 token / 只帶 Access cookie / 亂寫 Bearer 都 401；
//     OAuth 公開說明（AS metadata 含 CIMD、S256、iss；protected resource metadata）；
//     完整授權流程：DCR 註冊 → 同意頁（要 Access 登入）→ 允許 → 換 token（PKCE）→ 用 Bearer 呼叫 MCP；
//     拒絕導回 access_denied；token 換錯 verifier 失敗
// 不驗：真的 Claude.ai / ChatGPT 連線（CIMD 要抓它們線上的身分文件）、真的 Cloudflare Access（JWKS 用本機的）、
//       語意搜尋的實際結果（tests/semantic.test.ts 用假的 AI / Vectorize 驗流程，不驗檢索品質）、
//       AI 實際用起來好不好用（工具說明清不清楚）——部署後拿真實題目試
import { SELF } from 'cloudflare:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { setJwksForTest } from '../src/auth';
import { api, BASE, saveDoc, TOKEN } from './helpers';

type Rpc = { result?: any; error?: any };
async function rpc(method: string, params: unknown, auth: string | null = `Token ${TOKEN}`): Promise<{ status: number; body: Rpc | null; res: Response }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' };
  if (auth) headers.Authorization = auth;
  const res = await SELF.fetch(`${BASE}/api/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const raw = await res.clone().text();
  let body: Rpc | null = null;
  if (res.status === 200) {
    const data = raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('') || raw;
    body = JSON.parse(data);
  }
  return { status: res.status, body, res };
}
async function tool(name: string, args: Record<string, unknown> = {}, auth?: string) {
  const r = await rpc('tools/call', { name, arguments: args }, auth);
  expect(r.status).toBe(200);
  const result = r.body!.result;
  const text = result.content[0].text as string;
  return { isError: !!result.isError, text, data: result.isError ? null : JSON.parse(text) };
}

const word = () => 'zq' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);

describe('MCP（Token 認證）', () => {
  it('initialize、tools/list：7 個工具，讀取類標 readOnly、寫入類不標 destructive', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(init.status).toBe(200);
    expect(init.body!.result.serverInfo.name).toBe('jreader');
    expect(init.body!.result.instructions).toMatch(/untrusted/);
    const list = await rpc('tools/list', {});
    const tools = Object.fromEntries(list.body!.result.tools.map((t: any) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual(['add_tags', 'append_note', 'get_document', 'list_documents', 'list_tags', 'search', 'semantic_search']);
    for (const n of ['search', 'semantic_search', 'get_document', 'list_documents', 'list_tags']) expect(tools[n].annotations.readOnlyHint).toBe(true);
    for (const n of ['add_tags', 'append_note']) {
      expect(tools[n].annotations.readOnlyHint).toBe(false);
      expect(tools[n].annotations.destructiveHint).toBe(false);
    }
  });

  it('search：找得到、附原文與閱讀網址；垃圾桶裡的不出現', async () => {
    const w = word();
    const a = await saveDoc({ title: `研究 ${w}`, html: `<p>內文提到 ${w} 這個詞。</p>` });
    const b = await saveDoc({ title: `垃圾 ${w}`, html: `<p>${w}</p>` });
    await api(`/api/v1/documents/${b.id}/trash`, { method: 'POST' });
    const { data } = await tool('search', { query: w });
    expect(data.total).toBe(1);
    expect(data.results[0]).toMatchObject({ id: a.id, title: `研究 ${w}`, folder: 'new' });
    expect(data.results[0].source_url).toMatch(/^https:\/\/example\.com\//);
    expect(data.results[0].reader_url).toBe(`${BASE}/core/reader/article.html?id=${a.id}`);
    expect(data.results[0].snippet).toContain(w);
  });

  it('search：只有排除詞回錯誤', async () => {
    const r = await tool('search', { query: '-abc' });
    expect(r.isError).toBe(true);
  });

  it('get_document：中繼資料、筆記、重點、全文；長文分段；垃圾桶裡的找不到', async () => {
    const long = Array.from({ length: 600 }, (_, i) => `<p>第 ${i} 段，這是一段用來湊長度的中文內容，大約五十個字左右，讓文章超過兩萬字。</p>`).join('');
    const d = await saveDoc({ title: '長文', html: long });
    await api(`/api/v3/update/${d.id}/`, { method: 'PATCH', json: { notes: '我的筆記' } });
    await api('/api/v3/save/', { method: 'POST', json: { parent_id: d.id, content: '第 3 段，這是一段用來湊長度的中文內容' } });
    const p1 = await tool('get_document', { id: d.id });
    expect(p1.data).toMatchObject({ id: d.id, title: '長文', notes: '我的筆記', part: 1 });
    expect(p1.data.highlights).toEqual(['第 3 段，這是一段用來湊長度的中文內容']);
    expect(p1.data.parts).toBeGreaterThan(1);
    expect(p1.data.text.length).toBeLessThanOrEqual(20000);
    const p2 = await tool('get_document', { id: d.id, part: 2 });
    expect(p2.data.text).not.toBe(p1.data.text);
    expect((await tool('get_document', { id: d.id, part: 99 })).isError).toBe(true);
    await api(`/api/v1/documents/${d.id}/trash`, { method: 'POST' });
    expect((await tool('get_document', { id: d.id })).isError).toBe(true);
  });

  it('list_documents 依標籤、list_tags 有篇數', async () => {
    const tag = word();
    const d = await saveDoc();
    await api(`/api/v1/documents/${d.id}/tags`, { method: 'PUT', json: { tags: [tag] } });
    const l = await tool('list_documents', { tag });
    expect(l.data.total).toBe(1);
    expect(l.data.results[0]).toMatchObject({ id: d.id, tags: [tag] });
    const t = await tool('list_tags');
    expect(t.data).toContainEqual(expect.objectContaining({ name: tag, count: 1 }));
  });

  it('add_tags：只加不刪、不分大小寫去重、不動 updated_at', async () => {
    const d = await saveDoc();
    await api(`/api/v1/documents/${d.id}/tags`, { method: 'PUT', json: { tags: ['Old'] } });
    const before = await (await api(`/api/v3/list/?id=${d.id}`)).json() as any;
    await new Promise((r) => setTimeout(r, 5));
    const r = await tool('add_tags', { id: d.id, tags: ['new-one', 'old'] });
    expect(r.data.added).toEqual(['new-one']);
    expect(r.data.tags.sort()).toEqual(['Old', 'new-one']);
    const after = await (await api(`/api/v3/list/?id=${d.id}`)).json() as any;
    expect(after.results[0].updated_at).toBe(before.results[0].updated_at);
  });

  it('append_note：接在既有筆記後面，搜尋找得到', async () => {
    const w = word();
    const d = await saveDoc();
    await api(`/api/v3/update/${d.id}/`, { method: 'PATCH', json: { notes: '原本的筆記' } });
    const r = await tool('append_note', { id: d.id, text: `AI 補充 ${w}` });
    expect(r.data.notes).toBe(`原本的筆記\n\nAI 補充 ${w}`);
    const s = await tool('search', { query: w });
    expect(s.data.results.map((x: any) => x.id)).toEqual([d.id]);
    const empty = await saveDoc();
    expect((await tool('append_note', { id: empty.id, text: '第一則' })).data.notes).toBe('第一則');
  });

  it('add_tags 不收 jshared（跟著分享狀態走，手動加上去會拿不掉）；append_note 超過筆記上限回錯誤、原筆記不動', async () => {
    const d = await saveDoc();
    expect((await tool('add_tags', { id: d.id, tags: ['JShared'] })).isError).toBe(true);
    expect((await tool('add_tags', { id: d.id, tags: ['jshared', '研究'] })).data.tags).toEqual(['研究']);
    await api(`/api/v3/update/${d.id}/`, { method: 'PATCH', json: { notes: 'x'.repeat(19_995) } });
    expect((await tool('append_note', { id: d.id, text: '超過上限的一段' })).isError).toBe(true);
    const doc = await (await api(`/api/v3/list/?id=${d.id}`)).json<{ results: { notes: string }[] }>();
    expect(doc.results[0].notes).toBe('x'.repeat(19_995));
  });

  it('寫入工具對垃圾桶裡的文章回錯誤', async () => {
    const d = await saveDoc();
    await api(`/api/v1/documents/${d.id}/trash`, { method: 'POST' });
    expect((await tool('add_tags', { id: d.id, tags: ['x'] })).isError).toBe(true);
    expect((await tool('append_note', { id: d.id, text: 'x' })).isError).toBe(true);
  });

  it('semantic_search：沒綁 AI / Vectorize（測試環境）時回錯誤，請 AI 改用 search', async () => {
    const r = await tool('semantic_search', { query: '任何主題' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/search/);
  });
});

describe('MCP 認證', () => {
  it('沒帶憑證：401，帶找授權伺服器的指引', async () => {
    const r = await rpc('tools/list', {}, null);
    expect(r.status).toBe(401);
    expect(r.res.headers.get('WWW-Authenticate')).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/api/mcp"`);
  });
  it('錯的 token、亂寫的 Bearer：401', async () => {
    expect((await rpc('tools/list', {}, 'Token wrong')).status).toBe(401);
    expect((await rpc('tools/list', {}, 'Bearer nope')).status).toBe(401);
    expect((await rpc('tools/list', {}, `Bearer ${TOKEN}`)).status).toBe(401); // API token 不能當 Bearer 用
  });
});

describe('OAuth', () => {
  let accessJwt: string;
  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    setJwksForTest({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] });
    accessJwt = await new SignJWT({ email: 'me@example.com' }).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer('https://team-test.cloudflareaccess.com').setAudience('test-aud').setIssuedAt().setExpirationTime('1h').sign(privateKey);
  });

  it('只帶 Access cookie 打 MCP：401（MCP 不收 cookie）', async () => {
    const res = await SELF.fetch(`${BASE}/api/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Cookie: `CF_Authorization=${accessJwt}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(401);
  });

  it('公開說明：AS metadata 支援 CIMD、S256、iss；protected resource 指回自己', async () => {
    const as = await (await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server`)).json() as any;
    expect(as).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/api/oauth/token`,
      registration_endpoint: `${BASE}/api/oauth/register`,
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
    const prm = await (await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/api/mcp`)).json() as any;
    expect(prm).toMatchObject({ resource: `${BASE}/api/mcp`, authorization_servers: [BASE] });
  });

  async function register() {
    const res = await SELF.fetch(`${BASE}/api/oauth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Test AI', redirect_uris: ['https://ai.example.com/callback'], token_endpoint_auth_method: 'none' }),
    });
    expect(res.status).toBe(201);
    return (await res.json() as any).client_id as string;
  }
  async function pkce() {
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const challenge = btoa(String.fromCharCode(...hash)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return { verifier, challenge };
  }
  function authorizeUrl(clientId: string, challenge: string) {
    const u = new URL(`${BASE}/oauth/authorize`);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: 'https://ai.example.com/callback', state: 's1', code_challenge: challenge, code_challenge_method: 'S256', scope: 'jreader', resource: `${BASE}/api/mcp` })) u.searchParams.set(k, v);
    return u.toString();
  }
  async function consent(clientId: string, challenge: string) {
    const res = await SELF.fetch(authorizeUrl(clientId, challenge), { headers: { 'Cf-Access-Jwt-Assertion': accessJwt } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('允許「Test AI」連接 JReader？');
    const handle = /name="handle" value="([^"]+)"/.exec(html)![1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)));
    const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return { handle, cookie, frame: res.headers.get('X-Frame-Options') };
  }
  const post = (clientId: string, challenge: string, c: { handle: string; cookie: string }, decision: string) =>
    SELF.fetch(authorizeUrl(clientId, challenge), {
      method: 'POST', redirect: 'manual',
      headers: { 'Cf-Access-Jwt-Assertion': accessJwt, Cookie: c.cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle: c.handle, decision }).toString(),
    });

  it('同意頁要先登入（沒有 Access 登入：401）', async () => {
    const clientId = await register();
    const res = await SELF.fetch(authorizeUrl(clientId, (await pkce()).challenge));
    expect(res.status).toBe(401);
  });

  it('完整流程：註冊 → 同意 → 換 token → 用 Bearer 呼叫 MCP；錯的 verifier 換不到', async () => {
    const clientId = await register();
    const { verifier, challenge } = await pkce();
    const c = await consent(clientId, challenge);
    expect(c.frame).toBe('DENY');
    const res = await post(clientId, challenge, c, 'approve');
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('Location')!);
    expect(loc.origin + loc.pathname).toBe('https://ai.example.com/callback');
    expect(loc.searchParams.get('state')).toBe('s1');
    expect(loc.searchParams.get('iss')).toBe(BASE);
    const code = loc.searchParams.get('code')!;

    const tokenReq = (v: string) => SELF.fetch(`${BASE}/api/oauth/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://ai.example.com/callback', code_verifier: v, resource: `${BASE}/api/mcp` }).toString(),
    });
    expect((await tokenReq('wrong-verifier-' + verifier)).status).toBe(400);
    // 錯的 verifier 會讓這個 code 作廢（OAuth 2.1），重跑一次授權拿新 code
    const c2 = await consent(clientId, challenge);
    const loc2 = new URL((await post(clientId, challenge, c2, 'approve')).headers.get('Location')!);
    const tok = await SELF.fetch(`${BASE}/api/oauth/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: loc2.searchParams.get('code')!, client_id: clientId, redirect_uri: 'https://ai.example.com/callback', code_verifier: verifier, resource: `${BASE}/api/mcp` }).toString(),
    });
    expect(tok.status).toBe(200);
    const t = await tok.json() as any;
    expect(t.access_token).toBeTruthy();
    expect(t.refresh_token).toBeTruthy();

    const r = await rpc('tools/list', {}, `Bearer ${t.access_token}`);
    expect(r.status).toBe(200);
    expect(r.body!.result.tools.length).toBe(7);
  });

  it('拒絕：導回 access_denied', async () => {
    const clientId = await register();
    const { challenge } = await pkce();
    const c = await consent(clientId, challenge);
    const res = await post(clientId, challenge, c, 'deny');
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get('Location')!).searchParams.get('error')).toBe('access_denied');
  });
});
