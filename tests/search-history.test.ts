// 搜尋歷史（src/search-history.ts、migration 0012，SPEC §16）
// 驗：記一筆後 GET 讀得回來、新到舊；同一個查詢（大小寫、空白不同）只留一列、再記一次排到最前；text / ai 分開；
//     每串最多 SEARCH_HISTORY_MAX 筆、超過刪最舊；刪一筆、清空一種；kind / q 不合法 400；帳號隔離（別人看不到、刪不到）
// 不驗：網頁版 cookie 的同源檢查（index.ts cookieGuard 對所有 /api 寫入一體適用，tests/auth.test.ts 驗）、JRead 端 UI

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createToken } from '../src/admin';
import { SEARCH_HISTORY_MAX } from '../src/search-history';
import { api } from './helpers';

type Items = { kind: string; items: { q: string; at: number }[] };
const add = async (kind: string, q: string, token?: string) =>
  (await api('/api/v1/search-history', { method: 'POST', json: { kind, q }, token })).json<Items>();
const get = async (kind: string, token?: string) => (await api(`/api/v1/search-history?kind=${kind}`, { token })).json<Items>();
const qs = (r: Items) => r.items.map((i) => i.q);

async function newUser() {
  const id = 'u' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  await env.DB.prepare('INSERT INTO users (id, name, email, role, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, 'B', null, 'user', new Date().toISOString()).run();
  return createToken(env, id, 'test');
}

describe('搜尋歷史', () => {
  it('記下來讀得回來，新到舊；同一個查詢只留一列、再記排到最前', async () => {
    const t = await newUser();
    await add('text', 'mazda', t);
    await new Promise((r) => setTimeout(r, 5));
    await add('text', '高速公路', t);
    await new Promise((r) => setTimeout(r, 5));
    const r = await add('text', '  MAZDA  ', t);
    expect(qs(r)).toEqual(['MAZDA', '高速公路']);
    expect(qs(await get('text', t))).toEqual(['MAZDA', '高速公路']);
  });
  it('text 與 ai 分開', async () => {
    const t = await newUser();
    await add('text', 'a', t);
    await add('ai', '有哪些講睡眠的文章', t);
    expect(qs(await get('text', t))).toEqual(['a']);
    expect(qs(await get('ai', t))).toEqual(['有哪些講睡眠的文章']);
  });
  it(`最多 ${SEARCH_HISTORY_MAX} 筆，超過刪最舊`, async () => {
    const t = await newUser();
    for (let i = 0; i < SEARCH_HISTORY_MAX + 3; i++) { await add('text', 'q' + i, t); await new Promise((r) => setTimeout(r, 2)); }
    const list = qs(await get('text', t));
    expect(list.length).toBe(SEARCH_HISTORY_MAX);
    expect(list[0]).toBe('q' + (SEARCH_HISTORY_MAX + 2));
    expect(list).not.toContain('q0');
  });
  it('刪一筆（大小寫不同也算同一個）、清空一種', async () => {
    const t = await newUser();
    await add('text', 'Alpha', t); await add('text', 'beta', t); await add('ai', 'gamma', t);
    const r1 = await (await api('/api/v1/search-history?kind=text&q=ALPHA', { method: 'DELETE', token: t })).json<Items>();
    expect(qs(r1)).toEqual(['beta']);
    const r2 = await (await api('/api/v1/search-history?kind=text', { method: 'DELETE', token: t })).json<Items>();
    expect(r2.items).toEqual([]);
    expect(qs(await get('ai', t))).toEqual(['gamma']);
  });
  it('kind / q 不合法 400', async () => {
    expect((await api('/api/v1/search-history?kind=x')).status).toBe(400);
    expect((await api('/api/v1/search-history', { method: 'POST', json: { kind: 'text', q: '  ' } })).status).toBe(400);
    expect((await api('/api/v1/search-history', { method: 'POST', json: { kind: 'web', q: 'a' } })).status).toBe(400);
    expect((await api('/api/v1/search-history', { method: 'POST', json: { kind: 'ai', q: 'x'.repeat(1001) } })).status).toBe(400);
  });
  it('帳號隔離：別人看不到、刪不到', async () => {
    const a = await newUser();
    const b = await newUser();
    await add('text', 'secret topic', a);
    expect(qs(await get('text', b))).toEqual([]);
    await api('/api/v1/search-history?kind=text', { method: 'DELETE', token: b });
    expect(qs(await get('text', a))).toEqual(['secret topic']);
  });
});
