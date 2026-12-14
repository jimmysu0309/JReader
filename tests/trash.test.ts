// 垃圾桶（POST /api/v1/documents/:id/trash、/restore、DELETE /api/v1/documents/:id、POST /api/v1/trash/empty）
// 驗：移到垃圾桶後從一般清單 / 搜尋 / Progress / 標籤統計消失、出現在 location=trash（依刪除時間新到舊）、
//     id 查詢仍看得到（帶 deleted_at）；還原回刪除前的資料夾；PATCH location 也會拿出垃圾桶；
//     永久刪除拿掉 D1 列、標籤、R2、索引，重點軟刪除；清空垃圾桶只刪垃圾桶裡的；
//     同一網址在垃圾桶時再存＝救回 Inbox（201 restored），帶 HTML 就換內容；404；
//     30 天自動清空：只刪超過 30 天的、排程進入點會呼叫；文件帶 trash_keep_days（JRead 顯示天數用）
// 不驗：JRead 端的確認對話框與畫面（JRead spec）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, saveDoc } from './helpers';
import { purgeExpiredTrash, TRASH_KEEP_DAYS } from '../src/api';
import worker from '../src/index';

type ListBody = { count: number; nextPageCursor: string | null; results: Record<string, any>[] };
const listJson = async (qs: string) => (await api(`/api/v3/list/?${qs}`)).json<ListBody>();
const ids = (b: ListBody) => b.results.map((d) => d.id);
const post = (path: string) => api(path, { method: 'POST' });

describe('垃圾桶', () => {
  it('移到垃圾桶：一般清單 / 搜尋 / Progress / 標籤統計都看不到；trash 看得到；id 查得到', async () => {
    const { id } = await saveDoc({ title: '要刪的海獺文章', html: '<p>海獺內文</p>', location: 'later', tags: ['垃圾桶標籤'] });
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { reading_progress: 0.4 } });
    const r = await post(`/api/v1/documents/${id}/trash`);
    expect(r.status).toBe(200);
    expect((await r.json<{ deleted_at: string }>()).deleted_at).toBeTruthy();
    expect(ids(await listJson('location=later'))).not.toContain(id);
    expect(ids(await listJson('in_progress=true'))).not.toContain(id);
    const s = await (await api(`/api/v1/search?q=${encodeURIComponent('海獺')}`)).json<ListBody>();
    expect(ids(s)).not.toContain(id);
    const t = await (await api('/api/v1/tags')).json<{ tags: { name: string }[] }>();
    expect(t.tags.map((x) => x.name)).not.toContain('垃圾桶標籤');
    expect(ids(await listJson('location=trash'))).toContain(id);
    const one = (await listJson(`id=${id}`)).results[0];
    expect(one.deleted_at).toBeTruthy();
    // 預定自動刪除時間＝移進垃圾桶 + 30 天；不在垃圾桶的是 null
    expect(Date.parse(one.purge_at) - Date.parse(one.deleted_at)).toBe(TRASH_KEEP_DAYS * 86400000);
    expect(one.trash_keep_days).toBe(TRASH_KEEP_DAYS); // JRead 讀這個顯示天數，不寫死 30
    expect(one.location).toBe('later');
  });

  it('trash 依刪除時間新到舊', async () => {
    const a = await saveDoc();
    const b = await saveDoc();
    await post(`/api/v1/documents/${a.id}/trash`);
    await new Promise((r) => setTimeout(r, 5));
    await post(`/api/v1/documents/${b.id}/trash`);
    const t = ids(await listJson('location=trash'));
    expect(t.indexOf(b.id)).toBeLessThan(t.indexOf(a.id));
  });

  it('還原：回到刪除前的資料夾；PATCH location 也會拿出垃圾桶', async () => {
    const { id } = await saveDoc({ location: 'archive' });
    await post(`/api/v1/documents/${id}/trash`);
    const r = await post(`/api/v1/documents/${id}/restore`);
    expect(await r.json()).toEqual({ id, location: 'archive' });
    expect(ids(await listJson('location=archive'))).toContain(id);
    expect(ids(await listJson('location=trash'))).not.toContain(id);
    expect((await listJson(`id=${id}`)).results[0].purge_at).toBeNull();
    await post(`/api/v1/documents/${id}/trash`);
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { location: 'new' } });
    expect(ids(await listJson('location=new'))).toContain(id);
    expect(ids(await listJson('location=trash'))).not.toContain(id);
  });

  it('永久刪除：D1、標籤、R2、索引都拿掉，重點軟刪除；不存在 404', async () => {
    const { id } = await saveDoc({ tags: ['x'], html: '<p>Hello 永久刪除</p>' });
    await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'Hello' } });
    await post(`/api/v1/documents/${id}/trash`);
    expect((await api(`/api/v1/documents/${id}`, { method: 'DELETE' })).status).toBe(204);
    expect(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ?').bind(id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT 1 FROM document_tags WHERE doc_id = ?').bind(id).first()).toBeNull();
    expect(await env.BUCKET.get(`html/${id}.html`)).toBeNull();
    expect(await env.DB.prepare('SELECT 1 FROM search_rows WHERE doc_id = ?').bind(id).first()).toBeNull();
    const h = await env.DB.prepare('SELECT deleted_at FROM highlights WHERE doc_id = ?').bind(id).first<{ deleted_at: string }>();
    expect(h!.deleted_at).toBeTruthy();
    expect((await api(`/api/v1/documents/${id}`, { method: 'DELETE' })).status).toBe(404);
    expect((await post('/api/v1/documents/nope/trash')).status).toBe(404);
    expect((await post('/api/v1/documents/nope/restore')).status).toBe(404);
  });

  it('清空垃圾桶：只刪垃圾桶裡的', async () => {
    const keep = await saveDoc();
    const gone = await saveDoc();
    await post(`/api/v1/documents/${gone.id}/trash`);
    const r = await post('/api/v1/trash/empty');
    expect((await r.json<{ deleted: number }>()).deleted).toBeGreaterThanOrEqual(1);
    expect(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ?').bind(gone.id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ?').bind(keep.id).first()).toBeTruthy();
    expect(ids(await listJson('location=trash'))).toEqual([]);
  });

  it('同一網址在垃圾桶時再存：救回 Inbox（201 restored）；帶 HTML 就換成這次的內容', async () => {
    const url = `https://example.com/trash-resave/${crypto.randomUUID()}`;
    const { id } = await saveDoc({ url, html: '<p>舊</p>', location: 'archive' });
    await post(`/api/v1/documents/${id}/trash`);
    const r = await api('/api/v1/save', { method: 'POST', json: { url, html: '<p>新內容</p>' } });
    expect(r.status).toBe(201);
    expect(await r.json()).toMatchObject({ id, location: 'new', restored: true });
    expect(ids(await listJson('location=new'))).toContain(id);
    expect(await (await env.BUCKET.get(`html/${id}.html`))!.text()).toBe('<p>新內容</p>');
    // 不在垃圾桶時照舊回 200 existed
    expect((await api('/api/v1/save', { method: 'POST', json: { url, html: '<p>x</p>' } })).status).toBe(200);
  });

  it('30 天自動清空：只永久刪除在垃圾桶超過 30 天的；排程進入點會跑', async () => {
    const old = await saveDoc();
    const recent = await saveDoc();
    const keep = await saveDoc();
    await post(`/api/v1/documents/${old.id}/trash`);
    await post(`/api/v1/documents/${recent.id}/trash`);
    const day = 86400000;
    await env.DB.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').bind(new Date(Date.now() - (TRASH_KEEP_DAYS + 1) * day).toISOString(), old.id).run();
    await env.DB.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').bind(new Date(Date.now() - (TRASH_KEEP_DAYS - 1) * day).toISOString(), recent.id).run();
    await worker.scheduled({} as ScheduledController, env as never);
    expect(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ?').bind(old.id).first()).toBeNull();
    expect(await env.BUCKET.get(`html/${old.id}.html`)).toBeNull();
    expect(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ?').bind(recent.id).first()).toBeTruthy();
    expect(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ?').bind(keep.id).first()).toBeTruthy();
    // 兩天後再跑：recent 也超過了
    expect(await purgeExpiredTrash(env as never, Date.now() + 2 * day)).toBe(1);
    expect(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ?').bind(recent.id).first()).toBeNull();
  });
});
