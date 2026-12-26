// POST /api/v1/documents/batch（JRead 清單多選）
// 驗：move（搬資料夾、拿出垃圾桶、last_moved_at）、trash / restore / purge、tag（加一個標籤、不分大小寫不重複、
//     不動其他標籤）；updated 只算實際有變動的；不存在的 id 略過；格式不對 400
// 不驗：JRead 端多選畫面（JRead spec）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, saveDoc } from './helpers';

const batch = async (body: Record<string, unknown>) => {
  const r = await api('/api/v1/documents/batch', { method: 'POST', json: body });
  return { status: r.status, body: await r.json<any>() };
};
const row = (id: string) => env.DB.prepare('SELECT location, deleted_at, last_moved_at FROM documents WHERE id = ?').bind(id).first<any>();

describe('POST /api/v1/documents/batch', () => {
  it('move：搬資料夾（同資料夾的不算變動 last_moved_at）、拿出垃圾桶；不存在的 id 略過', async () => {
    const a = await saveDoc({ location: 'new' });
    const b = await saveDoc({ location: 'archive' });
    const c = await saveDoc({ location: 'later' });
    await api(`/api/v1/documents/${c.id}/trash`, { method: 'POST' });
    const before = await row(b.id);
    const r = await batch({ ids: [a.id, b.id, c.id, 'nope'], action: 'move', location: 'archive' });
    expect(r).toEqual({ status: 200, body: { action: 'move', updated: 3 } });
    expect((await row(a.id)).location).toBe('archive');
    expect((await row(b.id)).last_moved_at).toBe(before.last_moved_at);
    expect(await row(c.id)).toMatchObject({ location: 'archive', deleted_at: null });
  });

  it('trash / restore / purge：只算實際有變動的', async () => {
    const a = await saveDoc();
    const b = await saveDoc();
    expect((await batch({ ids: [a.id, b.id], action: 'trash' })).body.updated).toBe(2);
    expect((await batch({ ids: [a.id, b.id], action: 'trash' })).body.updated).toBe(0);
    expect((await row(a.id)).deleted_at).toBeTruthy();
    expect((await batch({ ids: [a.id], action: 'restore' })).body.updated).toBe(1);
    expect((await row(a.id)).deleted_at).toBeNull();
    expect((await batch({ ids: [b.id, 'nope'], action: 'purge' })).body.updated).toBe(1);
    expect(await row(b.id)).toBeNull();
    expect(await env.BUCKET.get(`html/${b.id}.html`)).toBeNull();
  });

  it('tag：加一個標籤，已有同名（不分大小寫）的不重複、其他標籤不動；更新 updated_at', async () => {
    const a = await saveDoc({ tags: ['舊', 'ai'] });
    const b = await saveDoc();
    const t0 = (await env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(b.id).first<{ updated_at: string }>())!.updated_at;
    await new Promise((r) => setTimeout(r, 5));
    const r = await batch({ ids: [a.id, b.id], action: 'tag', tag: 'AI' });
    expect(r.body.updated).toBe(1);
    const tags = async (id: string) => (await env.DB.prepare('SELECT name FROM document_tags WHERE doc_id = ? ORDER BY name').bind(id).all<{ name: string }>()).results.map((x) => x.name);
    expect(await tags(a.id)).toEqual(['ai', '舊']);
    expect(await tags(b.id)).toEqual(['AI']);
    const t1 = (await env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(b.id).first<{ updated_at: string }>())!.updated_at;
    expect(t1 > t0).toBe(true);
  });

  it('格式不對 400：沒有 ids、超過上限、不認得的 action / location / 空標籤', async () => {
    const a = await saveDoc();
    expect((await batch({ ids: [], action: 'trash' })).status).toBe(400);
    expect((await batch({ ids: Array.from({ length: 501 }, (_, i) => `x${i}`), action: 'trash' })).status).toBe(400);
    expect((await batch({ ids: [a.id], action: 'explode' })).status).toBe(400);
    expect((await batch({ ids: [a.id], action: 'move', location: 'feed' })).status).toBe(400);
    expect((await batch({ ids: [a.id], action: 'tag', tag: '  ' })).status).toBe(400);
    // jshared 跟著分享狀態走，手動加上去會拿不掉（整組覆蓋標籤的路不刪它）
    expect((await batch({ ids: [a.id], action: 'tag', tag: 'JShared' })).status).toBe(400);
  });
});
