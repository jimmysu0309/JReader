// 資料夾狀態（GET /api/v1/folder-stats，migration 0014 prev_location）
// 驗：篇數與未讀 / 讀到一半 / 讀完三分（門檻 0.98、垃圾桶不算）；近 7 天進來＝新存入或搬進來的，7 天前進來的不算；
//     離開＝搬去別的資料夾或移到垃圾桶，搬回同一個資料夾不重複記、7 天前離開的不算；最舊一篇的存入時間、空資料夾是 null；
//     location 不對 400；要認證
// 不驗：JRead 端浮層怎麼顯示（JRead spec）；多帳號隔離（tests/users.test.ts）；已永久刪除的文章（算不到，設計如此）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, saveDoc } from './helpers';

type Stats = { location: string; count: number; unread: number; reading: number; done: number; days: number; added: number; left: number; oldest_saved_at: string | null };
const stats = async (loc: string) => (await api(`/api/v1/folder-stats?location=${loc}`)).json<Stats>();
const patch = (id: string, json: unknown) => api(`/api/v3/update/${id}/`, { method: 'PATCH', json });
const daysAgo = (n: number) => new Date(Date.now() - n * 86400000).toISOString();

describe('資料夾狀態', () => {
  it('location 不對 400；沒帶 token 401', async () => {
    expect((await api('/api/v1/folder-stats?location=trash')).status).toBe(400);
    expect((await api('/api/v1/folder-stats')).status).toBe(400);
    expect((await api('/api/v1/folder-stats?location=new', { token: null })).status).toBe(401);
  });

  it('篇數與閱讀狀態三分；垃圾桶不算', async () => {
    const before = await stats('later');
    const a = await saveDoc({ location: 'later' });
    const b = await saveDoc({ location: 'later' });
    const c = await saveDoc({ location: 'later' });
    const d = await saveDoc({ location: 'later' });
    const e = await saveDoc({ location: 'later' });
    await patch(b.id, { reading_progress: 0.4 });
    await patch(c.id, { reading_progress: 0.98 });
    await patch(d.id, { opened: true }); // 打開過但進度 0＝未讀
    await api(`/api/v1/documents/${e.id}/trash`, { method: 'POST' });
    const s = await stats('later');
    expect(s.location).toBe('later');
    expect(s.days).toBe(7);
    expect(s.count - before.count).toBe(4);
    expect(s.unread - before.unread).toBe(2);
    expect(s.reading - before.reading).toBe(1);
    expect(s.done - before.done).toBe(1);
    expect(s.unread + s.reading + s.done).toBe(s.count);
    void a;
  });

  it('近 7 天進來：新存入與搬進來的算，7 天前進來的不算', async () => {
    const before = await stats('archive');
    const fresh = await saveDoc({ location: 'archive' });
    const moved = await saveDoc({ location: 'new' });
    await patch(moved.id, { location: 'archive' });
    const old = await saveDoc({ location: 'archive' });
    await env.DB.prepare('UPDATE documents SET created_at = ?, last_moved_at = ? WHERE id = ?').bind(daysAgo(30), daysAgo(8), old.id).run();
    const s = await stats('archive');
    expect(s.count - before.count).toBe(3);
    expect(s.added - before.added).toBe(2);
    void fresh;
  });

  it('離開：搬走與移到垃圾桶都算；搬回來就不算；7 天前離開的不算', async () => {
    const before = await stats('new');
    const laterBefore = await stats('later');
    const [a, b, c, d] = await Promise.all([saveDoc(), saveDoc(), saveDoc(), saveDoc()]);
    await patch(a.id, { location: 'later' });                                    // 離開 Inbox
    await api(`/api/v1/documents/${b.id}/trash`, { method: 'POST' });             // 移到垃圾桶＝離開
    await patch(c.id, { location: 'later' });
    await patch(c.id, { location: 'new' });                                      // 搬走又搬回來：Inbox 不算離開，Later 算離開
    await api('/api/v1/documents/batch', { method: 'POST', json: { ids: [d.id], action: 'move', location: 'archive' } });
    await env.DB.prepare('UPDATE documents SET last_moved_at = ? WHERE id = ?').bind(daysAgo(8), d.id).run(); // 8 天前搬走的
    const s = await stats('new');
    expect(s.left - before.left).toBe(2);
    expect((await stats('later')).left - laterBefore.left).toBe(1);
    // 搬到同一個資料夾：不動 prev_location
    await patch(a.id, { location: 'later' });
    expect((await env.DB.prepare('SELECT prev_location FROM documents WHERE id = ?').bind(a.id).first<string>('prev_location'))).toBe('new');
  });

  it('最舊一篇的存入時間', async () => {
    const a = await saveDoc({ location: 'archive' });
    const at = '2001-02-03T04:05:06.000Z';
    await env.DB.prepare('UPDATE documents SET created_at = ? WHERE id = ?').bind(at, a.id).run();
    expect((await stats('archive')).oldest_saved_at).toBe(at);
    // 在垃圾桶的不算
    await api(`/api/v1/documents/${a.id}/trash`, { method: 'POST' });
    expect((await stats('archive')).oldest_saved_at).not.toBe(at);
  });
});
