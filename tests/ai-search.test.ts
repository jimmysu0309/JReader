// AI 搜尋（2026-11-29，SPEC §15；src/ai-search.ts、src/ai-config.ts、src/admin.ts 的 AI 搜尋卡片；2026-12-01 加 Claude / OpenAI / 相容）
// 驗：GET 狀態（有沒有存 key、伺服器能不能存）；POST 的 key 來源（X-Gemini-Key 優先、沒帶用存的、都沒有 409）；
//     Gemini 收到的請求（model 網址、key header、system prompt、只給唯讀工具且 schema 剝掉 Gemini 不收的欄位）；
//     工具迴圈（functionCall → 同一份 MCP 工具實作 → functionResponse 帶 id、model content 原樣放回、寫入工具不執行、
//     最後一輪 mode NONE、工具結果截斷、垃圾桶的文章不出現）；回應形狀（text / metaById / history / steps，metaById 不含全文）；
//     追問帶 history；Gemini 錯誤一律 502＋碼（不回 401 / 429）；參數檢查；cookie 認證要同源（跨站 403）；
//     key 加解密 round-trip、secret 不同解不開；總覽頁卡片（只顯示末四碼、存之前驗 key、無效不存、清除、跨站表單 403）；
//     帳號隔離（別人的 key 不會被用到）；
//     多供應商：Claude（SDK 送出的請求形狀：預設模型、x-api-key、system、工具 input_schema、cache_control、回應 content 原樣放回含思考區塊、
//     tool_result 帶 tool_use_id、最後一輪 tool_choice none、錯誤類別對映、refusal）；OpenAI / 相容（Chat Completions 形狀、Bearer、
//     tool_calls → role tool、assistant 只放回三個欄位、最後一輪 none、base URL 正規化與只收 https）；header 與存的設定誰優先；
//     換供應商丟掉 history；總覽頁選供應商 / 模型 / 各家 key（驗 key 用各家的 models 清單、無效不存、相容少 base URL 不存）；
//     OpenAI 官方走 Responses API（store false、推理模型 effort low、output 整段放回、function_call_output）、額度不足 AI_QUOTA；
//     文章摘要端點（prompt 同 JRead、結尾句號拿掉、不動 updated_at、各家形狀、錯誤不寫入、帳號隔離 404）；
//     JRead 設定頁同步端點（存供應商 / 模型 / 新 key、空白 key 不清、相同 key 不重驗、無效整份不存、相容與網址檢查、跨站 403）
// 不驗：真的 AI 回答品質與各家真 API 的相容性（JRead 端用真 key 端到端試，見 JRead CHANGELOG）、語意搜尋實際結果（測試環境關閉）

import { env } from 'cloudflare:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SYSTEM_PROMPT, toGeminiSchema, toolDeclarations } from '../src/ai-search';
import { decryptKey, encryptKey, setAiFetchForTest } from '../src/ai-config';
import { setJwksForTest } from '../src/auth';
import { api, BASE, saveDoc } from './helpers';

const TEAM = 'team-test.cloudflareaccess.com';
let cookie: () => Promise<Record<string, string>>;
beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  setJwksForTest({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] });
  cookie = async () => ({
    Cookie: `CF_Authorization=${await new SignJWT({ email: 'me@example.com' }).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(`https://${TEAM}`).setAudience('test-aud').setIssuedAt().setExpirationTime('1h').sign(privateKey)}`,
  });
});

// 假 AI 供應商：各家 script＝依序回的內容（或 { status } 表示錯誤）；models 清單（驗 key）回 validKeys 裡的才 200
// gemini：parts 陣列；claude：Messages 回應的 { content, stop_reason }；openai：Chat Completions 的 message（＋finish_reason）
type Step = any[] | { status: number; body?: string };
type Call = { url: string; key: string | null; body: any; headers: Headers };
function fakeAi(o: { gemini?: Step[]; claude?: any[]; openai?: any[]; responses?: any[] }, validKeys: string[] = ['good-key']) {
  const calls: Call[] = [];
  const idx = { gemini: 0, claude: 0, openai: 0, responses: 0 };
  const next = (k: 'gemini' | 'claude' | 'openai' | 'responses') => { const sc = o[k] ?? [{ status: 500 }]; return sc[Math.min(idx[k]++, sc.length - 1)]; };
  const err = (st: any) => new Response(st.body ?? '{}', { status: st.status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
  setAiFetchForTest((async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : null;
    const url = req ? req.url : String(input);
    const headers = new Headers(init?.headers ?? req?.headers);
    const auth = headers.get('authorization')?.replace(/^Bearer /, '') ?? null;
    const key = headers.get('x-goog-api-key') ?? headers.get('x-api-key') ?? auth;
    const raw = init?.body ?? (req ? await req.text() : null);
    if (/\/models(\?|$)/.test(url) && !url.includes(':generateContent')) {
      if (url.includes('no-models.example')) return new Response('not found', { status: 404 }); // 沒有 /models 的相容服務
      return new Response(JSON.stringify({ data: [], has_more: false, first_id: null, last_id: null }), { status: key && validKeys.includes(key) ? 200 : url.includes('googleapis') ? 400 : 401, headers: { 'content-type': 'application/json' } });
    }
    const body = raw ? JSON.parse(String(raw)) : null;
    calls.push({ url, key, body, headers });
    if (url.includes(':generateContent')) {
      const step = next('gemini');
      if (!Array.isArray(step)) return err(step);
      return Response.json({ candidates: [{ content: { role: 'model', parts: step } }] });
    }
    if (url.startsWith('https://api.anthropic.com/v1/messages')) {
      const step = next('claude');
      if (step.status) return err(step);
      return Response.json({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_reason: step.stop_reason ?? (step.content.some((b: any) => b.type === 'tool_use') ? 'tool_use' : 'end_turn'), stop_sequence: null, content: step.content, usage: { input_tokens: 1, output_tokens: 1 } });
    }
    if (url.endsWith('/responses')) {
      const step = next('responses');
      if (step.status) return err(step);
      return Response.json({ id: 'resp_1', object: 'response', status: 'completed', ...step });
    }
    if (url.endsWith('/chat/completions')) {
      const step = next('openai');
      if (step.status) return err(step);
      const { finish_reason, ...message } = step;
      return Response.json({ id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish_reason ?? (message.tool_calls ? 'tool_calls' : 'stop') }] });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch);
  return calls;
}
const fakeGemini = (script: Step[], validKeys?: string[]) => fakeAi({ gemini: script }, validKeys);
afterEach(() => setAiFetchForTest(null));

const ask = (json: unknown, headers: Record<string, string> = { 'X-Gemini-Key': 'good-key' }, token?: string | null) =>
  api('/api/v1/ai-search', { method: 'POST', json, headers, token });
const word = () => 'zq' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);

async function setStoredKey(userId: string, key: string | null, col = 'gemini_key_enc') {
  const enc = key ? await encryptKey('test-gemini-key-secret', key) : null;
  await env.DB.prepare(`UPDATE users SET ${col} = ? WHERE id = ?`).bind(enc, userId).run();
}
async function resetAi(userId: string) {
  await env.DB.prepare('UPDATE users SET gemini_key_enc = NULL, claude_key_enc = NULL, openai_key_enc = NULL, compat_key_enc = NULL, ai_provider = NULL, ai_models = NULL, ai_compat_base_url = NULL WHERE id = ?').bind(userId).run();
}

describe('AI 搜尋：key 來源與狀態', () => {
  afterEach(() => setStoredKey('owner', null));

  it('GET：沒存 key＝stored_key false；存了＝true；storage＝伺服器有 secret', async () => {
    const r = await api('/api/v1/ai-search');
    expect(await r.json()).toMatchObject({ stored_key: false, storage: true, provider: 'gemini', model: 'gemini-flash-lite-latest' });
    await setStoredKey('owner', 'stored-key');
    expect(await (await api('/api/v1/ai-search')).json()).toMatchObject({ stored_key: true });
  });

  it('都沒有 key：409 NO_AI_KEY，不打 Gemini', async () => {
    const calls = fakeGemini([[{ text: 'x' }]]);
    const r = await ask({ question: '睡眠' }, {});
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'NO_AI_KEY' });
    expect(calls.length).toBe(0);
  });

  it('X-Gemini-Key 優先；沒帶就用存在伺服器的', async () => {
    await setStoredKey('owner', 'stored-key');
    const calls = fakeGemini([[{ text: '沒有相關的文章。' }]]);
    expect((await ask({ question: 'a' })).status).toBe(200);
    expect(calls[0].key).toBe('good-key');
    expect((await ask({ question: 'a' }, {})).status).toBe(200);
    expect(calls[1].key).toBe('stored-key');
    expect(calls[1].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent');
  });

  it('參數檢查：沒有 question、太長、history 不是陣列 → 400', async () => {
    fakeGemini([[{ text: 'x' }]]);
    expect((await ask({})).status).toBe(400);
    expect((await ask({ question: 'x'.repeat(1001) })).status).toBe(400);
    expect((await ask({ question: 'a', history: 'no' })).status).toBe(400);
  });

  it('cookie（網頁版）：同源可以、跨站 403；沒登入 401', async () => {
    await setStoredKey('owner', 'stored-key');
    fakeGemini([[{ text: '沒有相關的文章。' }]]);
    const c = await cookie();
    expect((await ask({ question: 'a' }, { ...c, Origin: BASE }, null)).status).toBe(200);
    expect((await ask({ question: 'a' }, { ...c, Origin: 'https://share.example.com' }, null)).status).toBe(403);
    expect((await ask({ question: 'a' }, {}, null)).status).toBe(401);
    expect(await (await api('/api/v1/ai-search', { token: null, headers: c })).json()).toMatchObject({ stored_key: true });
  });
});

describe('AI 搜尋：工具迴圈', () => {
  it('functionCall → MCP 工具 → functionResponse（帶 id）→ 回答；回應帶 text / metaById / history / steps', async () => {
    const w = word();
    const d = await saveDoc({ title: `睡眠研究 ${w}`, html: `<p>REM 睡眠鞏固記憶 ${w}。</p>` });
    const calls = fakeGemini([
      [{ functionCall: { id: 'c1', name: 'search', args: { query: w } }, thoughtSignature: 'sig' }],
      [{ functionCall: { id: 'c2', name: 'get_document', args: { id: d.id } } }],
      [{ text: `找到一篇。\n[[${d.id}]] 談 REM 睡眠。` }],
    ]);
    const r = await ask({ question: '睡眠與記憶' });
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body.text).toBe(`找到一篇。\n[[${d.id}]] 談 REM 睡眠。`);
    expect(body.steps).toEqual([{ tool: 'search', args: { query: w } }, { tool: 'get_document', args: { id: d.id } }]);
    expect(body.metaById[d.id]).toMatchObject({ id: d.id, title: `睡眠研究 ${w}` });
    expect(body.metaById[d.id].text).toBeUndefined(); // 全文不回給 JRead
    expect(body.history.map((c: any) => c.role)).toEqual(['user', 'model', 'user', 'model', 'user', 'model']);

    const first = calls[0].body;
    expect(first.systemInstruction.parts[0].text).toBe(SYSTEM_PROMPT);
    expect(first.tools[0].functionDeclarations.map((x: any) => x.name).sort()).toEqual(['get_document', 'list_documents', 'list_tags', 'search', 'semantic_search']);
    const searchDecl = first.tools[0].functionDeclarations.find((x: any) => x.name === 'search');
    expect(searchDecl.parameters.$schema).toBeUndefined();
    expect(searchDecl.parameters.properties.query.minLength).toBeUndefined();
    expect(searchDecl.parameters.properties.offset.maximum).toBeUndefined(); // zod 的 MAX_SAFE_INTEGER 拿掉
    const second = calls[1].body;
    expect(second.contents[1].parts[0].thoughtSignature).toBe('sig');
    const fr = second.contents[2].parts[0].functionResponse;
    expect(fr).toMatchObject({ name: 'search', id: 'c1' });
    expect(fr.response.result).toContain(`睡眠研究 ${w}`);
    expect(second.toolConfig).toBeUndefined();
  });

  it('寫入工具不執行；最後一輪 mode NONE；垃圾桶的文章搜不到', async () => {
    const w = word();
    const d = await saveDoc({ title: `垃圾 ${w}`, html: `<p>${w}</p>` });
    await api(`/api/v1/documents/${d.id}/trash`, { method: 'POST' });
    const call = (name: string, args: Record<string, unknown>) => [{ functionCall: { name, args } }];
    const calls = fakeGemini([call('add_tags', { id: d.id, tags: ['x'] }), call('search', { query: w }), call('search', { query: w }), call('search', { query: w }), call('search', { query: w }), [{ text: '沒有。' }]]);
    const r = await ask({ question: 'x' });
    expect(r.status).toBe(200);
    expect(calls[1].body.contents[2].parts[0].functionResponse.response.result).toMatch(/not available/);
    expect(calls[2].body.contents[4].parts[0].functionResponse.response.result).toContain('"total": 0');
    expect(calls[5].body.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    const tags = await env.DB.prepare('SELECT COUNT(*) AS n FROM document_tags WHERE doc_id = ?').bind(d.id).first<{ n: number }>();
    expect(tags?.n).toBe(0);
  });

  it('工具結果超過 12K 字截斷', async () => {
    const long = Array.from({ length: 900 }, (_, i) => `<p>第 ${i} 段，這是一段用來湊長度的中文內容，大約二十多個字。</p>`).join('');
    const d = await saveDoc({ title: '長文', html: long });
    const calls = fakeGemini([[{ functionCall: { name: 'get_document', args: { id: d.id } } }], [{ text: '好。' }]]);
    await ask({ question: 'x' });
    const result = calls[1].body.contents[2].parts[0].functionResponse.response.result as string;
    expect(result.length).toBeLessThanOrEqual(12_000 + 20);
    expect(result.endsWith('…(truncated)')).toBe(true);
  });

  it('追問：history 原樣接在前面', async () => {
    const calls = fakeGemini([[{ text: '好。' }]]);
    const history = [{ role: 'user', parts: [{ text: '睡眠' }] }, { role: 'model', parts: [{ text: '找到一篇。' }] }];
    await ask({ question: '只要英文的', history });
    expect(calls[0].body.contents).toEqual([...history, { role: 'user', parts: [{ text: '只要英文的' }] }]);
  });

  it('Gemini 錯誤：一律 502＋碼（401 / 403 / key 錯的 400＝AI_AUTH、429＝AI_RATE_LIMIT、模型不存在＝AI_MODEL、空回答＝AI_EMPTY）', async () => {
    const cases: [Step, string][] = [
      [{ status: 403 }, 'AI_AUTH'],
      [{ status: 400, body: '{"error":{"message":"API key not valid","details":[{"reason":"API_KEY_INVALID"}]}}' }, 'AI_AUTH'],
      [{ status: 400, body: '{"error":{"message":"bad schema"}}' }, 'AI_HTTP'],
      [{ status: 404, body: '{"error":{"message":"models/x is not found"}}' }, 'AI_MODEL'],
      [{ status: 429 }, 'AI_RATE_LIMIT'],
      [{ status: 500 }, 'AI_HTTP'],
      [[], 'AI_EMPTY'],
    ];
    for (const [step, code] of cases) {
      fakeGemini([step]);
      const r = await ask({ question: 'x' });
      expect(r.status, code).toBe(502);
      expect(await r.json() as any).toMatchObject({ error: code, provider: 'gemini' });
    }
  });

  it('toolDeclarations：唯讀白名單與 readOnlyHint 兩層各自擋（沒標 annotations 的新工具不在白名單也不給）', () => {
    const t = (name: string, ro?: boolean) => ({ name, inputSchema: { type: 'object', properties: {} }, ...(ro === undefined ? {} : { annotations: { readOnlyHint: ro } }) });
    expect(toolDeclarations([t('search', true), t('purge_all'), t('list_tags', false), t('add_tags', false)]).map((d) => d.name)).toEqual(['search']);
  });

  it('toGeminiSchema：留 type / description / enum / properties / required / items、剝掉其他', () => {
    expect(toGeminiSchema({ type: 'object', $schema: 'x', additionalProperties: false, properties: { a: { type: 'string', minLength: 1, enum: ['x'] }, b: { type: 'array', items: { type: 'string', maxLength: 3 } } }, required: ['a'] }))
      .toEqual({ type: 'object', properties: { a: { type: 'string', enum: ['x'] }, b: { type: 'array', items: { type: 'string' } } }, required: ['a'] });
  });
});

describe('AI key：加密與總覽頁', () => {
  afterEach(() => resetAi('owner'));
  const form = (fields: Record<string, string>, headers: Record<string, string> = { Origin: BASE }) =>
    api('/admin/ai', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString(), redirect: 'manual' });

  it('加解密 round-trip；secret 不同解不開；格式壞掉回 null', async () => {
    const enc = await encryptKey('s1', 'AIza-secret-1234');
    expect(enc.startsWith('v1.')).toBe(true);
    expect(enc).not.toContain('AIza');
    expect(await decryptKey('s1', enc)).toBe('AIza-secret-1234');
    expect(await decryptKey('s2', enc)).toBeNull();
    expect(await decryptKey('s1', 'garbage')).toBeNull();
  });

  it('總覽頁：存之前驗 key（無效不存）、存了只顯示末四碼、D1 只有密文、清除', async () => {
    fakeGemini([[{ text: 'x' }]], ['good-key-ABCD']);
    let r = await form({ action: 'save', provider: 'gemini', key_gemini: 'bad' });
    expect(r.status).toBe(303);
    expect(r.headers.get('Location')).toContain('ai=invalid&p=gemini');
    expect((await env.DB.prepare("SELECT gemini_key_enc FROM users WHERE id = 'owner'").first<{ gemini_key_enc: string | null }>())?.gemini_key_enc).toBeNull();
    r = await form({ action: 'save', provider: 'gemini', key_gemini: '  good-key-ABCD ' });
    expect(r.headers.get('Location')).toContain('ai=saved');
    const enc = (await env.DB.prepare("SELECT gemini_key_enc FROM users WHERE id = 'owner'").first<{ gemini_key_enc: string }>())!.gemini_key_enc;
    expect(enc).not.toContain('good-key');
    const page = await (await api('/admin?ai=saved')).text();
    expect(page).toContain('AI 搜尋');
    expect(page).toContain('ABCD');
    expect(page).not.toContain('good-key-ABCD');
    expect(page).toContain('已儲存');
    r = await form({ action: 'clear', provider: 'gemini' });
    expect(r.headers.get('Location')).toContain('ai=cleared');
    expect(await (await api('/api/v1/ai-search')).json()).toMatchObject({ stored_key: false });
  });

  it('跨站表單 403', async () => {
    const r = await form({ action: 'save', provider: 'gemini', key_gemini: 'good-key' }, { Origin: 'https://evil.example' });
    expect(r.status).toBe(403);
  });

  it('帳號隔離：別的帳號存的 key 不會被用到', async () => {
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, 'B', 'user', ?)").bind(id, new Date().toISOString()).run();
    const tokenB = 'tok-b-' + crypto.randomUUID();
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(tokenB)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('INSERT INTO api_tokens (id, user_id, hash, created_at) VALUES (?, ?, ?, ?)').bind(crypto.randomUUID(), id, hash, new Date().toISOString()).run();
    await setStoredKey(id, 'b-key');
    fakeGemini([[{ text: 'x' }]]);
    expect((await ask({ question: 'a' }, {})).status).toBe(409); // owner 沒存
    expect((await ask({ question: 'a' }, {}, tokenB)).status).toBe(200);
  });
});

describe('AI 搜尋：Claude', () => {
  const H = { 'X-AI-Provider': 'claude', 'X-AI-Key': 'good-key' };
  const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ content: [{ type: 'tool_use', id, name, input }] });

  it('SDK 請求形狀；tool_use → MCP 工具 → tool_result（帶 tool_use_id）；回應 content 原樣放回（含思考區塊）', async () => {
    const w = word();
    const d = await saveDoc({ title: `Claude 測試 ${w}`, html: `<p>${w} 的內容。</p>` });
    const calls = fakeAi({ claude: [
      { content: [{ type: 'thinking', thinking: '', signature: 'sig-1' }, { type: 'tool_use', id: 'tu1', name: 'search', input: { query: w } }] },
      { content: [{ type: 'text', text: `找到一篇。\n[[${d.id}]] 符合。` }] },
    ] });
    const r = await ask({ question: '找測試' }, H);
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body).toMatchObject({ text: `找到一篇。\n[[${d.id}]] 符合。`, provider: 'claude', model: 'claude-haiku-5-5', steps: [{ tool: 'search', args: { query: w } }] });
    expect(body.metaById[d.id]).toMatchObject({ title: `Claude 測試 ${w}` });
    expect(body.history.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);

    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].key).toBe('good-key');
    const first = calls[0].body;
    expect(first).toMatchObject({ model: 'claude-haiku-5-5', system: SYSTEM_PROMPT, tool_choice: { type: 'auto' }, cache_control: { type: 'ephemeral' } });
    expect(first.messages).toEqual([{ role: 'user', content: '找測試' }]);
    expect(first.tools.map((t: any) => t.name).sort()).toEqual(['get_document', 'list_documents', 'list_tags', 'search', 'semantic_search']);
    const st = first.tools.find((t: any) => t.name === 'search');
    expect(st.input_schema.type).toBe('object');
    expect(st.input_schema.$schema).toBeUndefined();
    const second = calls[1].body;
    expect(second.messages[1]).toEqual({ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig-1' }, { type: 'tool_use', id: 'tu1', name: 'search', input: { query: w } }] });
    expect(second.messages[2].content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu1' });
    expect(second.messages[2].content[0].content).toContain(`Claude 測試 ${w}`);
  });

  it('自訂模型名照送；寫入工具回 is_error；最後一輪 tool_choice none', async () => {
    const calls = fakeAi({ claude: [toolUse('a', 'add_tags', { id: 'x', tags: ['t'] }), toolUse('b', 'search', { query: 'x' }), toolUse('c', 'search', { query: 'x' }), toolUse('d', 'search', { query: 'x' }), toolUse('e', 'search', { query: 'x' }), { content: [{ type: 'text', text: '沒有。' }] }] });
    const r = await ask({ question: 'x' }, { ...H, 'X-AI-Model': ' claude-sonnet-9-9 ' });
    expect(r.status).toBe(200);
    expect(calls[0].body.model).toBe('claude-sonnet-9-9');
    expect(calls[1].body.messages[2].content[0]).toMatchObject({ tool_use_id: 'a', is_error: true });
    expect(calls[4].body.tool_choice).toEqual({ type: 'auto' });
    expect(calls[5].body.tool_choice).toEqual({ type: 'none' });
  });

  it('錯誤：401＝AI_AUTH、429＝AI_RATE_LIMIT、404＝AI_MODEL、500＝AI_HTTP、refusal＝AI_REFUSED、空＝AI_EMPTY（一律 502）', async () => {
    const cases: [any, string][] = [
      [{ status: 401, body: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' }, 'AI_AUTH'],
      [{ status: 429, body: '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}' }, 'AI_RATE_LIMIT'],
      [{ status: 404, body: '{"type":"error","error":{"type":"not_found_error","message":"model: nope"}}' }, 'AI_MODEL'],
      [{ status: 400, body: '{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}' }, 'AI_HTTP'],
      [{ content: [], stop_reason: 'refusal' }, 'AI_REFUSED'],
      [{ content: [{ type: 'text', text: '  ' }] }, 'AI_EMPTY'],
    ];
    for (const [step, code] of cases) {
      fakeAi({ claude: [step] });
      const r = await ask({ question: 'x' }, H);
      expect(r.status, code).toBe(502);
      expect(await r.json() as any, code).toMatchObject({ error: code, provider: 'claude' });
    }
  });
});

describe('AI 搜尋：OpenAI（Responses API）與相容服務（Chat Completions）', () => {
  it('OpenAI：走 Responses API（store false、推理模型 effort low、扁平 function 工具）；output 整段放回、function_call_output 帶 call_id、最後一輪 none', async () => {
    const w = word();
    const d = await saveDoc({ title: `OpenAI 測試 ${w}`, html: `<p>${w}</p>` });
    const call = (cid: string) => ({ output: [
      { type: 'reasoning', id: 'rs_' + cid, summary: [], encrypted_content: 'enc-' + cid },
      { type: 'function_call', id: 'fc_' + cid, call_id: cid, name: 'search', arguments: JSON.stringify({ query: w }) },
    ] });
    const calls = fakeAi({ responses: [call('c1'), call('c2'), call('c3'), call('c4'), call('c5'),
      { output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `[[${d.id}]] 符合。` }] }] }] });
    const r = await ask({ question: '找' }, { 'X-AI-Provider': 'openai', 'X-AI-Key': 'good-key' });
    expect(r.status).toBe(200);
    const body = await r.json() as any;
    expect(body).toMatchObject({ text: `[[${d.id}]] 符合。`, provider: 'openai', model: 'gpt-6-luna' });
    expect(calls[0].url).toBe('https://api.openai.com/v1/responses');
    expect(calls[0].headers.get('authorization')).toBe('Bearer good-key');
    const first = calls[0].body;
    expect(first).toMatchObject({ model: 'gpt-6-luna', instructions: SYSTEM_PROMPT, tool_choice: 'auto', store: false, reasoning: { effort: 'low' } });
    expect(first.input).toEqual([{ role: 'user', content: '找' }]);
    expect(first.tools[0]).toMatchObject({ type: 'function', name: expect.any(String), parameters: { type: 'object' } });
    expect(first.tools[0].function).toBeUndefined();
    const second = calls[1].body.input;
    expect(second.slice(1, 3)).toEqual(call('c1').output);
    expect(second[3]).toMatchObject({ type: 'function_call_output', call_id: 'c1' });
    expect(second[3].output).toContain(`OpenAI 測試 ${w}`);
    expect(calls[5].body.tool_choice).toBe('none');
    expect(body.history.at(-1)).toMatchObject({ type: 'message' });
  });

  it('OpenAI：非推理模型不帶 reasoning；額度不足（insufficient_quota）＝AI_QUOTA、一般 429＝AI_RATE_LIMIT；refusal＝AI_REFUSED', async () => {
    const calls = fakeAi({ responses: [{ output: [{ type: 'message', content: [{ type: 'output_text', text: '沒有。' }] }] }] });
    await ask({ question: 'x' }, { 'X-AI-Provider': 'openai', 'X-AI-Key': 'good-key', 'X-AI-Model': 'gpt-4.1-mini' });
    expect(calls[0].body.reasoning).toBeUndefined();
    const H = { 'X-AI-Provider': 'openai', 'X-AI-Key': 'good-key' };
    const cases: [any, string][] = [
      [{ status: 429, body: '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}' }, 'AI_QUOTA'],
      [{ status: 429, body: '{"error":{"code":"rate_limit_exceeded"}}' }, 'AI_RATE_LIMIT'],
      [{ output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }, 'AI_REFUSED'],
    ];
    for (const [step, code] of cases) {
      fakeAi({ responses: [step] });
      expect(await (await ask({ question: 'x' }, H)).json() as any, code).toMatchObject({ error: code, provider: 'openai' });
    }
  });

  it('Claude 餘額不足（400 credit balance）＝AI_QUOTA', async () => {
    fakeAi({ claude: [{ status: 400, body: '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}' }] });
    expect(await (await ask({ question: 'x' }, { 'X-AI-Provider': 'claude', 'X-AI-Key': 'good-key' })).json()).toMatchObject({ error: 'AI_QUOTA' });
  });

  it('相容服務：base URL 正規化（貼整段端點也行）、模型必填、只收 https；錯誤碼同 OpenAI', async () => {
    const calls = fakeAi({ openai: [{ content: '沒有。' }] });
    const H = { 'X-AI-Provider': 'compatible', 'X-AI-Key': 'good-key', 'X-AI-Model': 'deepseek-chat' };
    let r = await ask({ question: 'x' }, { ...H, 'X-AI-Base-URL': 'https://api.example.ai/v1/chat/completions/' });
    expect(r.status).toBe(200);
    expect(calls[0].url).toBe('https://api.example.ai/v1/chat/completions');
    expect(calls[0].body.model).toBe('deepseek-chat');
    expect((await ask({ question: 'x' }, { ...H, 'X-AI-Base-URL': 'http://api.example.ai/v1' })).status).toBe(400);
    expect((await ask({ question: 'x' }, H)).status).toBe(400);
    r = await ask({ question: 'x' }, { ...H, 'X-AI-Model': '', 'X-AI-Base-URL': 'https://api.example.ai/v1' });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: 'AI_CONFIG' });
    for (const [st, code] of [[401, 'AI_AUTH'], [429, 'AI_RATE_LIMIT'], [404, 'AI_MODEL'], [500, 'AI_HTTP']] as const) {
      fakeAi({ openai: [{ status: st }] });
      const e = await ask({ question: 'x' }, { ...H, 'X-AI-Base-URL': 'https://api.example.ai/v1' });
      expect(await e.json() as any, code).toMatchObject({ error: code, provider: 'compatible' });
    }
  });

  it('history：同一家原樣接上；換了供應商（沒帶 history_provider＝舊版 JRead 的 Gemini）就從頭問', async () => {
    const calls = fakeAi({ openai: [{ content: '好。' }] });
    const H = { 'X-AI-Provider': 'compatible', 'X-AI-Key': 'good-key', 'X-AI-Model': 'm', 'X-AI-Base-URL': 'https://api.example.ai/v1' };
    const history = [{ role: 'user', content: '睡眠' }, { role: 'assistant', content: '找到一篇。' }];
    await ask({ question: '只要英文的', history, history_provider: 'compatible' }, H);
    expect(calls[0].body.messages.slice(1)).toEqual([...history, { role: 'user', content: '只要英文的' }]);
    await ask({ question: '只要英文的', history }, H);
    expect(calls[1].body.messages.slice(1)).toEqual([{ role: 'user', content: '只要英文的' }]);
  });
});

describe('AI 搜尋：存在伺服器的供應商設定（總覽頁）', () => {
  afterEach(() => resetAi('owner'));
  const form = (fields: Record<string, string>) =>
    api('/admin/ai', { method: 'POST', headers: { Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString(), redirect: 'manual' });

  it('選 Claude＋存 key（先驗，無效不存）＋自訂模型 → GET 狀態與沒帶 header 的請求都用它', async () => {
    fakeAi({ claude: [{ content: [{ type: 'text', text: '好。' }] }] }, ['claude-key-WXYZ']);
    let r = await form({ action: 'save', provider: 'claude', key_claude: 'bad' });
    expect(r.headers.get('Location')).toContain('ai=invalid&p=claude');
    r = await form({ action: 'save', provider: 'claude' });
    expect(r.headers.get('Location')).toContain('ai=nokey&p=claude');
    r = await form({ action: 'save', provider: 'claude', key_claude: 'claude-key-WXYZ', model_claude: 'claude-sonnet-5-5' });
    expect(r.headers.get('Location')).toContain('ai=saved');
    expect(await (await api('/api/v1/ai-search')).json()).toMatchObject({ stored_key: true, provider: 'claude', model: 'claude-sonnet-5-5' });
    const calls = fakeAi({ claude: [{ content: [{ type: 'text', text: '好。' }] }] });
    const res = await ask({ question: 'x' }, {});
    expect(await res.json()).toMatchObject({ provider: 'claude', model: 'claude-sonnet-5-5' });
    expect(calls[0].key).toBe('claude-key-WXYZ');
    const page = await (await api('/admin')).text();
    expect(page).toContain('WXYZ');
    expect(page).not.toContain('claude-key-WXYZ');
    expect(page).toContain('value="claude-sonnet-5-5"');
  });

  it('header 的 key 優先於存的；header 只帶 provider 沒帶 key＝用存的', async () => {
    await setStoredKey('owner', 'stored-claude', 'claude_key_enc');
    await env.DB.prepare("UPDATE users SET ai_provider = 'claude' WHERE id = 'owner'").run();
    const calls = fakeAi({ claude: [{ content: [{ type: 'text', text: '好。' }] }], gemini: [[{ text: '好。' }]] });
    expect(await (await ask({ question: 'x' }, { 'X-Gemini-Key': 'g-key' })).json()).toMatchObject({ provider: 'gemini' });
    expect(calls[0].key).toBe('g-key');
    expect(await (await ask({ question: 'x' }, { 'X-AI-Provider': 'openai' })).json()).toMatchObject({ provider: 'claude' });
    expect(calls[1].key).toBe('stored-claude');
  });

  it('相容服務：少 base URL 或模型不存；/models 404 當作驗不了照存', async () => {
    fakeAi({}, []);
    let r = await form({ action: 'save', provider: 'compatible', key_compatible: 'k1', model_compatible: 'm' });
    expect(r.headers.get('Location')).toContain('ai=nobase');
    r = await form({ action: 'save', provider: 'compatible', key_compatible: 'k1', base_url: 'ftp://x.example' });
    expect(r.headers.get('Location')).toContain('ai=nobase');
    r = await form({ action: 'save', provider: 'compatible', key_compatible: 'k1', base_url: 'https://no-models.example/v1', model_compatible: 'my-model' });
    expect(r.headers.get('Location')).toContain('ai=saved');
    expect(await (await api('/api/v1/ai-search')).json()).toMatchObject({ stored_key: true, provider: 'compatible', model: 'my-model' });
  });
});

describe('文章摘要：POST /api/v1/documents/<id>/summary', () => {
  afterEach(() => resetAi('owner'));
  const summarize = (id: string, headers: Record<string, string> = { 'X-AI-Provider': 'claude', 'X-AI-Key': 'good-key' }) =>
    api(`/api/v1/documents/${id}/summary`, { method: 'POST', headers });

  it('用設定的那家產生、prompt 同 JRead、結尾句號拿掉、存進文件（不動 updated_at）', async () => {
    const w = word();
    const d = await saveDoc({ url: `https://news.example.com/${w}`, title: `摘要測試 ${w}`, author: '某人', html: `<p>第一段 ${w}。</p><p>第二段。</p>` });
    const before = await env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(d.id).first<{ updated_at: string }>();
    const calls = fakeAi({ claude: [{ content: [{ type: 'text', text: ' 第一句。第二句。第三句。 ' }] }] });
    const r = await summarize(d.id);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: d.id, summary: '第一句。第二句。第三句', provider: 'claude', model: 'claude-haiku-5-5' });
    const prompt = calls[0].body.messages[0].content as string;
    expect(prompt).toContain(`Title: 摘要測試 ${w}`);
    expect(prompt).toContain('Author: 某人');
    expect(prompt).toContain('Domain: news.example.com');
    expect(prompt).toContain(`第一段 ${w}。`);
    expect(calls[0].body.tools).toBeUndefined();
    const row = await env.DB.prepare('SELECT summary, updated_at FROM documents WHERE id = ?').bind(d.id).first<{ summary: string; updated_at: string }>();
    expect(row?.summary).toBe('第一句。第二句。第三句');
    expect(row?.updated_at).toBe(before?.updated_at);
  });

  it('OpenAI 走 Responses（input＝prompt、不帶工具）；Gemini；相容走 Chat Completions', async () => {
    const d = await saveDoc({ title: '各家', html: '<p>內文。</p>' });
    let calls = fakeAi({ responses: [{ output: [{ type: 'message', content: [{ type: 'output_text', text: '摘要。' }] }] }] });
    expect(await (await summarize(d.id, { 'X-AI-Provider': 'openai', 'X-AI-Key': 'good-key' })).json()).toMatchObject({ summary: '摘要' });
    expect(calls[0].url).toBe('https://api.openai.com/v1/responses');
    expect(typeof calls[0].body.input).toBe('string');
    expect(calls[0].body.tools).toBeUndefined();
    calls = fakeAi({ gemini: [[{ text: 'G 摘要.' }]] });
    expect(await (await summarize(d.id, { 'X-Gemini-Key': 'good-key' })).json()).toMatchObject({ summary: 'G 摘要', provider: 'gemini' });
    calls = fakeAi({ openai: [{ content: 'C 摘要' }] });
    await summarize(d.id, { 'X-AI-Provider': 'compatible', 'X-AI-Key': 'k', 'X-AI-Model': 'm', 'X-AI-Base-URL': 'https://x.example/v1' });
    expect(calls[0].url).toBe('https://x.example/v1/chat/completions');
  });

  it('錯誤：沒 key 409、AI 錯誤 502＋碼＋provider（不寫入）、別人的文章 404', async () => {
    const d = await saveDoc({ title: '錯誤', html: '<p>內文。</p>' });
    expect((await summarize(d.id, {})).status).toBe(409);
    fakeAi({ claude: [{ status: 401, body: '{"type":"error","error":{"type":"authentication_error","message":"bad"}}' }] });
    const r = await summarize(d.id);
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ error: 'AI_AUTH', provider: 'claude' });
    expect((await env.DB.prepare('SELECT summary FROM documents WHERE id = ?').bind(d.id).first<{ summary: string | null }>())?.summary ?? null).toBeNull();
    expect((await summarize('no-such-doc')).status).toBe(404);
  });
});

describe('JRead 設定頁同步：PUT /api/v1/ai-settings', () => {
  afterEach(() => resetAi('owner'));
  const put = (body: unknown) => api('/api/v1/ai-settings', { method: 'PUT', json: body });

  it('存供應商、模型、新 key（先驗）；之後沒帶 header 的 AI 搜尋與 GET 狀態都用它', async () => {
    fakeAi({ claude: [{ content: [{ type: 'text', text: '好。' }] }] }, ['ck-1234']);
    const r = await put({ provider: 'claude', models: { claude: 'claude-x', openai: '' }, keys: { claude: 'ck-1234', gemini: '' } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, provider: 'claude', model: 'claude-x', stored: { gemini: false, claude: true, openai: false, compatible: false } });
    expect(await (await api('/api/v1/ai-search')).json()).toMatchObject({ stored_key: true, provider: 'claude', model: 'claude-x' });
    const enc = (await env.DB.prepare("SELECT claude_key_enc FROM users WHERE id = 'owner'").first<{ claude_key_enc: string }>())!.claude_key_enc;
    expect(enc).not.toContain('ck-1234');
  });

  it('空白的 key 不清伺服器上的；跟伺服器相同的 key 不再驗', async () => {
    await setStoredKey('owner', 'stored-g');
    const calls = fakeAi({}, []);
    const r = await put({ provider: 'gemini', keys: { gemini: '' }, models: {} });
    expect(await r.json()).toMatchObject({ ok: true, stored: { gemini: true } });
    await put({ provider: 'gemini', keys: { gemini: 'stored-g' } });
    expect(calls.length).toBe(0);
  });

  it('無效 key 400 INVALID_KEY＋provider、整份不存；相容少 base URL 400；不收 http base URL', async () => {
    fakeAi({}, ['good-key']);
    let r = await put({ provider: 'openai', keys: { openai: 'bad', claude: 'good-key' } });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: 'INVALID_KEY', provider: 'openai' });
    expect((await env.DB.prepare("SELECT ai_provider, claude_key_enc FROM users WHERE id = 'owner'").first<any>())).toMatchObject({ ai_provider: null, claude_key_enc: null });
    r = await put({ provider: 'compatible', keys: { compatible: 'k' }, models: { compatible: 'm' } });
    expect(r.status).toBe(400);
    expect((await put({ provider: 'compatible', base_url: 'http://x.example/v1' })).status).toBe(400);
    expect((await put({ provider: 'nope' })).status).toBe(400);
  });

  it('cookie（網頁版）跨站 403', async () => {
    const c = await cookie();
    const r = await api('/api/v1/ai-settings', { method: 'PUT', json: { provider: 'gemini' }, headers: { ...c, Origin: 'https://evil.example' }, token: null });
    expect(r.status).toBe(403);
  });
});
