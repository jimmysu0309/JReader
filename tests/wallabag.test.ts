// Wallabag 相容 API（src/wallabag.ts，SPEC §21、docs/kobo-plan.md §3）——照 KOReader Wallabag 外掛實際的呼叫方式打
// 驗：token 端點（JSON 與表單都收；對的 API token 回同一個 token 當 access_token、錯的 401、grant_type 不是 password 400）；
//     清單要 Bearer、錯的 / 撤銷的 token 401、一般 `Token` header 不收；只回 Later、不含 Inbox / Archive / 垃圾桶 / 還沒抓好的、
//     依 updated_at 新到舊、Wallabag 格式欄位（id 字串、tags 物件、is_archived、updated_at 可解析）、分頁與超頁 404、
//     tags 篩選不分大小寫且多個要全符合、starred=1 / archive=1 回空；export.epub 回合法 EPUB（mimetype 第一個）、
//     不在 Later 也給、不存在 404；寫入類端點（PATCH / DELETE / POST）一律 404、沒有寫到資料
// 不驗：帳號隔離（tests/users.test.ts）、EPUB 內容細節（tests/epub.test.ts）、KOReader 實機（kobo-plan §7）

import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createToken } from '../src/admin';
import { api, BASE, saveDoc } from './helpers';

const WB = `${BASE}/api/wallabag`;

async function newUser() {
  const id = 'u' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  await env.DB.prepare("INSERT INTO users (id, name, email, role, created_at) VALUES (?, 'Kobo', NULL, 'user', ?)").bind(id, new Date().toISOString()).run();
  return { id, token: await createToken(env, id, 'Kobo') };
}
const wb = (path: string, token: string | null, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return SELF.fetch(`${WB}${path}`, { ...init, headers });
};
type List = { page: number; limit: number; pages: number; total: number; _embedded: { items: Record<string, any>[] } };
const list = async (token: string, q = 'archive=0&page=1&perPage=100') => (await wb(`/api/entries.json?${q}`, token)).json<List>();
const setUpdated = (id: string, at: string) => env.DB.prepare('UPDATE documents SET updated_at = ? WHERE id = ?').bind(at, id).run();

describe('POST /oauth/v2/token', () => {
  it('password＝API token：回同一個 token；JSON 與表單都收', async () => {
    const u = await newUser();
    const body = { grant_type: 'password', client_id: 'x', client_secret: 'y', username: 'z', password: u.token };
    const r = await SELF.fetch(`${WB}/oauth/v2/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect(r.status).toBe(200);
    const j = await r.json<Record<string, unknown>>();
    expect(j).toMatchObject({ access_token: u.token, token_type: 'bearer', refresh_token: '' });
    expect(j.expires_in).toBeGreaterThan(0);
    const f = await SELF.fetch(`${WB}/oauth/v2/token`, { method: 'POST', body: new URLSearchParams(body as Record<string, string>) });
    expect((await f.json<{ access_token: string }>()).access_token).toBe(u.token);
  });
  it('錯的 token 401、沒填 401、grant_type 不是 password 400、GET 405', async () => {
    const post = (b: unknown) => SELF.fetch(`${WB}/oauth/v2/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
    expect((await post({ grant_type: 'password', password: 'wrong' })).status).toBe(401);
    expect((await post({ grant_type: 'password' })).status).toBe(401);
    expect((await post({ grant_type: 'client_credentials', password: 'x' })).status).toBe(400);
    expect((await SELF.fetch(`${WB}/oauth/v2/token`)).status).toBe(405);
  });
});

describe('GET /api/entries.json', () => {
  it('要 Bearer：沒帶 / 錯的 / 一般 Token header 都 401；撤銷 token 後 401', async () => {
    const u = await newUser();
    expect((await wb('/api/entries.json', null)).status).toBe(401);
    expect((await wb('/api/entries.json', 'wrong')).status).toBe(401);
    expect((await SELF.fetch(`${WB}/api/entries.json`, { headers: { Authorization: `Token ${u.token}` } })).status).toBe(401);
    expect((await wb('/api/entries.json', u.token)).status).toBe(200);
    await env.DB.prepare('DELETE FROM api_tokens WHERE user_id = ?').bind(u.id).run();
    expect((await wb('/api/entries.json', u.token)).status).toBe(401);
  });

  it('只回 Later（不含 Inbox / Archive / 垃圾桶 / 還沒抓好的），依 updated_at 新到舊，Wallabag 欄位', async () => {
    const u = await newUser();
    const old = await saveDoc({ title: '舊的', location: 'later', author: '作者甲', tags: ['Kobo', '長文'], image_url: 'https://example.com/p.jpg' }, u.token);
    const fresh = await saveDoc({ title: '新的', location: 'later' }, u.token);
    const inbox = await saveDoc({ title: 'Inbox', location: 'new' }, u.token);
    const arch = await saveDoc({ title: 'Archive', location: 'archive' }, u.token);
    const trashed = await saveDoc({ title: '垃圾桶', location: 'later' }, u.token);
    expect((await api(`/api/v1/documents/${trashed.id}/trash`, { method: 'POST', token: u.token })).status).toBe(200);
    const processing = await saveDoc({ title: '處理中', location: 'later' }, u.token);
    await env.DB.prepare("UPDATE documents SET status = 'processing' WHERE id = ?").bind(processing.id).run();
    await setUpdated(old.id, '2026-12-01T00:00:00.000Z');
    await setUpdated(fresh.id, '2026-12-10T00:00:00.000Z');

    const j = await list(u.token);
    expect(j._embedded.items.map((x) => x.id)).toEqual([fresh.id, old.id]);
    expect(j).toMatchObject({ page: 1, limit: 100, pages: 1, total: 2 });
    for (const id of [inbox.id, arch.id, trashed.id, processing.id]) expect(j._embedded.items.map((x) => x.id)).not.toContain(id);
    const item = j._embedded.items[1];
    expect(item).toMatchObject({ id: old.id, title: '舊的', url: old.url, mimetype: 'text/html', is_archived: 0, is_starred: 0, domain_name: 'example.com', preview_picture: 'https://example.com/p.jpg' });
    expect(typeof item.id).toBe('string');
    expect(item.updated_at).toBe('2026-12-01T00:00:00+0000');
    expect(Number.isNaN(Date.parse(item.updated_at))).toBe(false);
    expect(item.tags.map((t: { label: string }) => t.label).sort()).toEqual(['Kobo', '長文']);
    expect(item.tags[0]).toEqual({ id: expect.any(Number), label: expect.any(String), slug: expect.any(String) });
    expect(item.reading_time).toEqual(expect.any(Number));
  });

  it('分頁：pages / total 正確，超過最後一頁 404（外掛靠 404 判斷到底）；沒有文章時第 1 頁 200 空清單', async () => {
    const u = await newUser();
    expect((await list(u.token))._embedded.items).toEqual([]);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const d = await saveDoc({ title: `第 ${i} 篇`, location: 'later' }, u.token);
      await setUpdated(d.id, `2026-12-0${i + 1}T00:00:00.000Z`);
      ids.unshift(d.id);
    }
    const p1 = await list(u.token, 'archive=0&page=1&perPage=2');
    expect(p1).toMatchObject({ page: 1, limit: 2, pages: 3, total: 5 });
    const p3 = await list(u.token, 'archive=0&page=3&perPage=2');
    expect([...p1._embedded.items, ...(await list(u.token, 'archive=0&page=2&perPage=2'))._embedded.items, ...p3._embedded.items].map((x) => x.id)).toEqual(ids);
    expect((await wb('/api/entries.json?archive=0&page=4&perPage=2', u.token)).status).toBe(404);
  });

  it('tags 篩選不分大小寫、多個（逗號）要全符合；starred=1、archive=1 回空', async () => {
    const u = await newUser();
    const a = await saveDoc({ location: 'later', tags: ['Kobo', '科學'] }, u.token);
    await saveDoc({ location: 'later', tags: ['kobo'] }, u.token);
    await saveDoc({ location: 'later' }, u.token);
    expect((await list(u.token, 'archive=0&tags=KOBO'))._embedded.items).toHaveLength(2);
    expect((await list(u.token, `archive=0&tags=${encodeURIComponent('kobo,科學')}`))._embedded.items.map((x) => x.id)).toEqual([a.id]);
    expect((await list(u.token, 'archive=0&starred=1'))).toMatchObject({ total: 0, _embedded: { items: [] } });
    expect((await list(u.token, 'archive=1'))).toMatchObject({ total: 0, _embedded: { items: [] } });
  });
});

describe('GET /api/entries/:id/export.epub', () => {
  it('回 EPUB（mimetype 第一個）；不在 Later 也給；不存在 404', async () => {
    const u = await newUser();
    const d = await saveDoc({ title: '要匯出的文章', location: 'archive', html: '<p>內文&nbsp;一段</p>' }, u.token);
    const r = await wb(`/api/entries/${d.id}/export.epub`, u.token);
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('application/epub+zip');
    const buf = new Uint8Array(await r.arrayBuffer());
    expect(new DataView(buf.buffer).getUint32(0, true)).toBe(0x04034b50);
    expect(new TextDecoder().decode(buf.subarray(30, 38))).toBe('mimetype');
    expect(new TextDecoder().decode(buf.subarray(38, 58))).toBe('application/epub+zip');
    expect((await wb('/api/entries/nope/export.epub', u.token)).status).toBe(404);
    expect((await wb(`/api/entries/${d.id}/export.epub`, null)).status).toBe(401);
  });
});

describe('寫入類端點 v1 不做', () => {
  it('PATCH / DELETE entries/:id.json、POST entries.json、POST tags 都 404，文章沒變', async () => {
    const u = await newUser();
    const d = await saveDoc({ location: 'later' }, u.token);
    const json = { 'Content-Type': 'application/json' };
    expect((await wb(`/api/entries/${d.id}.json`, u.token, { method: 'PATCH', headers: json, body: '{"archive":1}' })).status).toBe(404);
    expect((await wb(`/api/entries/${d.id}.json`, u.token, { method: 'DELETE' })).status).toBe(404);
    expect((await wb('/api/entries.json', u.token, { method: 'POST', headers: json, body: '{"url":"https://example.com/x"}' })).status).toBe(404);
    expect((await wb(`/api/entries/${d.id}/tags.json`, u.token, { method: 'POST', headers: json, body: '{"tags":"x"}' })).status).toBe(404);
    const row = await env.DB.prepare('SELECT location, deleted_at FROM documents WHERE id = ?').bind(d.id).first<{ location: string; deleted_at: string | null }>();
    expect(row).toEqual({ location: 'later', deleted_at: null });
  });
});
