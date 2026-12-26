// 備份與還原端點（/api/v1/backup/*，tools/backup 用）
// 驗：要認證；status 筆數；rows 依 rowid 分頁讀出全部欄位、不認得的表 400；寫回（只寫目標表有的欄位、上限）；
//     blobs 列出 / 下載 / 上傳（Content-Type 保留）；分享統計與分享紀錄的表讀得出、寫得回；整套往返：讀出 → 清空 → 寫回 → reindex → 列表、
//     搜尋、重點、標籤、筆記、垃圾桶狀態都回來
// 不驗：tools/backup 腳本本身（本機兩個 wrangler dev 之間實跑）、大量資料的時間與 Worker CPU 上限

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, saveDoc } from './helpers';

const getJson = async <T>(path: string) => (await api(path)).json<T>();
type RowsBody = { rows: Record<string, unknown>[]; next: number | null };

async function readAll(table: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let after = 0;
  for (;;) {
    const b = await getJson<RowsBody>(`/api/v1/backup/rows?table=${table}&after=${after}`);
    out.push(...b.rows);
    if (b.next === null) return out;
    after = b.next;
  }
}

describe('備份端點', () => {
  it('要認證；不認得的表 400', async () => {
    expect((await api('/api/v1/backup/status', { token: null })).status).toBe(401);
    expect((await api('/api/v1/backup/rows?table=search_index')).status).toBe(400);
    expect((await api('/api/v1/backup/rows', { method: 'POST', json: { table: 'd1_migrations', rows: [] } })).status).toBe(400);
  });

  it('寫回：只寫目標表有的欄位（舊備份多 / 少欄位都能還原）；一次上限 200 筆', async () => {
    const r = await api('/api/v1/backup/rows', { method: 'POST', json: { table: 'document_tags', rows: [{ doc_id: 'bk-x', name: 'T', created_at: '2020-01-01', gone_column: 1 }] } });
    expect(await r.json()).toEqual({ written: 1 });
    expect(await env.DB.prepare("SELECT name FROM document_tags WHERE doc_id = 'bk-x'").first()).toEqual({ name: 'T' });
    const many = Array.from({ length: 201 }, (_, i) => ({ doc_id: 'bk-y', name: `n${i}`, created_at: 'x' }));
    expect((await api('/api/v1/backup/rows', { method: 'POST', json: { table: 'document_tags', rows: many } })).status).toBe(400);
  });

  it('blob：上傳 → 列出（大小、Content-Type）→ 下載內容相同', async () => {
    const put = await api('/api/v1/backup/blob?key=' + encodeURIComponent('html/bk-blob.html'), {
      method: 'PUT', body: '<p>備份測試</p>', headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    expect(put.status).toBe(200);
    const list = await getJson<{ blobs: { key: string; size: number; contentType: string }[] }>('/api/v1/backup/blobs');
    const b = list.blobs.find((x) => x.key === 'html/bk-blob.html')!;
    expect(b.contentType).toBe('text/html; charset=utf-8');
    expect(b.size).toBe(new TextEncoder().encode('<p>備份測試</p>').length);
    const got = await api('/api/v1/backup/blob?key=' + encodeURIComponent('html/bk-blob.html'));
    expect(await got.text()).toBe('<p>備份測試</p>');
    expect((await api('/api/v1/backup/blob?key=nope')).status).toBe(404);
  });

  it('整套往返：讀出 → 清空 → 寫回 → reindex，文章、重點、標籤、筆記、進度、垃圾桶、搜尋都回來', async () => {
    const a = await saveDoc({ title: '備份往返甲', html: '<p>獨一無二的鴨嘴獸段落</p>', tags: ['備份標籤'], location: 'later' });
    const b = await saveDoc({ title: '備份往返乙', html: '<p>乙的內容</p>' });
    await api('/api/v3/save/', { method: 'POST', json: { parent_id: a.id, content: '鴨嘴獸' } });
    await api(`/api/v3/update/${a.id}/`, { method: 'PATCH', json: { reading_progress: 0.42, notes: '備份筆記' } });
    await api(`/api/v1/documents/${b.id}/trash`, { method: 'POST' });

    const dump: Record<string, Record<string, unknown>[]> = {};
    for (const t of ['documents', 'document_tags', 'highlights', 'images']) dump[t] = await readAll(t);
    const blobs = (await getJson<{ blobs: { key: string; contentType: string }[] }>('/api/v1/backup/blobs')).blobs;
    const bodies = new Map<string, string>();
    for (const x of blobs) bodies.set(x.key, await (await api('/api/v1/backup/blob?key=' + encodeURIComponent(x.key))).text());
    const before = await getJson<{ tables: Record<string, number>; blobs: number }>('/api/v1/backup/status');

    // 清空（模擬全新環境）
    await env.DB.batch(['documents', 'document_tags', 'highlights', 'images', 'search_rows'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    await env.DB.prepare('DELETE FROM search_index').run();
    for (const k of bodies.keys()) await env.BUCKET.delete(k);
    expect((await getJson<{ tables: Record<string, number> }>('/api/v1/backup/status')).tables.documents).toBe(0);

    for (const [t, rows] of Object.entries(dump)) {
      for (let i = 0; i < rows.length; i += 200) {
        const r = await api('/api/v1/backup/rows', { method: 'POST', json: { table: t, rows: rows.slice(i, i + 200) } });
        expect(r.status).toBe(200);
      }
    }
    for (const x of blobs) {
      await api('/api/v1/backup/blob?key=' + encodeURIComponent(x.key), { method: 'PUT', body: bodies.get(x.key)!, headers: { 'Content-Type': x.contentType } });
    }
    let after: string | null = '';
    while (after !== null) after = (await (await api(`/api/v1/backup/reindex?after=${encodeURIComponent(after)}&limit=50`, { method: 'POST' })).json<{ next: string | null }>()).next;

    expect(await getJson('/api/v1/backup/status')).toEqual(before);
    const docA = (await getJson<{ results: Record<string, any>[] }>(`/api/v3/list/?id=${a.id}`)).results[0];
    expect(docA).toMatchObject({ location: 'later', reading_progress: 0.42, notes: '備份筆記', title: '備份往返甲' });
    expect(Object.values(docA.tags).map((t: any) => t.name)).toEqual(['備份標籤']);
    expect((await getJson<{ results: Record<string, any>[] }>(`/api/v3/list/?id=${b.id}`)).results[0].deleted_at).toBeTruthy();
    const s = await getJson<{ results: { id: string }[] }>(`/api/v1/search?q=${encodeURIComponent('鴨嘴獸')}`);
    expect(s.results.map((x) => x.id)).toContain(a.id);
    const ex = await getJson<{ results: { user_book_id?: unknown; highlights: { text: string }[] }[] }>('/api/v2/export/');
    expect(ex.results.flatMap((r) => r.highlights.map((h) => h.text))).toContain('鴨嘴獸');
  });

  it('分享統計、分享對象、分享紀錄也在備份的表裡：讀得出、寫得回', async () => {
    await env.DB.prepare("INSERT INTO share_views (doc_id, slug, at, day, visitor, bot) VALUES ('bk-doc', 'bkslug000001', '2026-12-01T00:00:00Z', '2026-12-01', 'v1', 0)").run();
    const views = await getJson<RowsBody>('/api/v1/backup/rows?table=share_views');
    expect(views.rows.some((r) => r.doc_id === 'bk-doc' && r.slug === 'bkslug000001')).toBe(true);
    const post = (table: string, rows: unknown[]) => api('/api/v1/backup/rows', { method: 'POST', json: { table, rows } });
    expect((await post('send_targets', [{ from_user: 'bk-a', to_user: 'bk-b', created_at: '2026-12-01T00:00:00Z' }])).status).toBe(200);
    expect((await post('doc_sends', [{ id: 'bk-send', doc_id: 'bk-doc', from_user: 'bk-a', to_user: 'bk-b', to_doc_id: 'bk-doc2', note: null, with_highlights: 0, created_at: '2026-12-01T00:00:00Z' }])).status).toBe(200);
    expect((await getJson<RowsBody>('/api/v1/backup/rows?table=doc_sends')).rows.some((r) => r.id === 'bk-send')).toBe(true);
    expect((await getJson<RowsBody>('/api/v1/backup/rows?table=send_targets')).rows.some((r) => r.from_user === 'bk-a')).toBe(true);
    const status = await getJson<{ tables: Record<string, number> }>('/api/v1/backup/status');
    expect(status.tables).toHaveProperty('share_views');
    expect(status.tables).toHaveProperty('doc_sends');
    await env.DB.batch([env.DB.prepare("DELETE FROM share_views WHERE doc_id = 'bk-doc'"), env.DB.prepare("DELETE FROM doc_sends WHERE id = 'bk-send'"), env.DB.prepare("DELETE FROM send_targets WHERE from_user = 'bk-a'")]);
  });
});
