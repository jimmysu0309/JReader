// PATCH /api/v1/documents/:id/meta（改文章資訊：JRead 3.14.0 文章資訊面板「編輯」，SPEC §5.1）
// 驗：六個欄位各自改、沒帶的不動；空字串 / null 清掉（標題不能清）；去頭尾空白；發布日期只收真的 YYYY-MM-DD；
//     封面只收 http(s)、送回本站預設縮圖＝清掉；updated_at 更新；回 v3 list 同形（含標籤、預設縮圖）；
//     改標題 / 作者後搜尋索引換新；內文、網址、資料夾、筆記、標籤不動；400（沒欄位、型別錯、超長）、404
// 不驗：語意搜尋向量重排（Queue，tests/semantic.test.ts 的 embed 工作本身）、別的帳號改不到（tests/users.test.ts）、
//       JRead 端的表單（JRead reader-info spec）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, BASE, saveDoc } from './helpers';
const DEFAULT_THUMB = 'img/0123456789abcdef0123456789abcdef.jpg'; // vitest.config.ts 的 DEFAULT_THUMB

const patch = (id: string, json: unknown) => api(`/api/v1/documents/${id}/meta`, { method: 'PATCH', json });
const row = (id: string) => env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first<Record<string, unknown>>();
type Doc = Record<string, unknown> & { tags: Record<string, unknown> };

describe('PATCH /api/v1/documents/:id/meta', () => {
  it('六個欄位一起改：寫進 D1、去頭尾空白、更新 updated_at，回 v3 list 同形；其他欄位不動', async () => {
    const { id } = await saveDoc({ tags: ['ai'], location: 'later', author: 'Old', site_name: 'Old Site' });
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: '我的筆記' } });
    const before = (await row(id))!;
    await new Promise((r) => setTimeout(r, 5));
    const r = await patch(id, {
      title: ' 新標題 ', author: 'Jane Doe', site_name: 'Example News', published_date: '2024-02-29',
      image_url: 'https://cdn.example.com/cover.jpg', summary: '第一段\n\n第二段',
    });
    expect(r.status).toBe(200);
    const body = await r.json<Doc>();
    expect(body).toMatchObject({
      id, title: '新標題', author: 'Jane Doe', site_name: 'Example News', published_date: '2024-02-29',
      image_url: 'https://cdn.example.com/cover.jpg', summary: '第一段\n\n第二段', location: 'later', notes: '我的筆記',
    });
    expect(Object.keys(body.tags)).toEqual(['ai']);
    const after = (await row(id))!;
    expect(after).toMatchObject({ title: '新標題', author: 'Jane Doe', url: before.url, html_key: before.html_key, location: 'later', notes: '我的筆記' });
    expect(after.updated_at).not.toBe(before.updated_at);
  });

  it('只帶一個欄位：其他不動', async () => {
    const { id } = await saveDoc({ author: 'Amy', site_name: 'Ex', published_date: '2020-01-02' });
    expect((await patch(id, { author: 'Bob' })).status).toBe(200);
    expect(await row(id)).toMatchObject({ title: 'T', author: 'Bob', site_name: 'Ex', published_date: '2020-01-02' });
  });

  it('空字串與 null 清掉（存 NULL）；封面送回本站預設縮圖＝清掉，輸出照舊補預設縮圖', async () => {
    const { id } = await saveDoc({ author: 'Amy', site_name: 'Ex', published_date: '2020-01-02', image_url: 'https://x.com/a.jpg', summary: 's' });
    const r = await patch(id, { author: '', site_name: null, published_date: ' ', image_url: `${BASE}/${DEFAULT_THUMB}`, summary: '' });
    expect(r.status).toBe(200);
    expect(await row(id)).toMatchObject({ author: null, site_name: null, published_date: null, image_url: null, summary: null });
    expect((await r.json<Doc>()).image_url).toBe(`${BASE}/${DEFAULT_THUMB}`);
  });

  it('改標題與作者後搜尋得到新字、搜不到舊標題', async () => {
    const { id } = await saveDoc({ title: '舊的獨角獸標題', author: 'Someone' });
    const find = async (q: string) => (await (await api(`/api/v1/search?q=${encodeURIComponent(q)}`)).json<{ results: { id: string }[] }>()).results.map((x) => x.id);
    expect(await find('獨角獸')).toContain(id);
    expect((await patch(id, { title: '新的鴨嘴獸標題', author: 'Zebediah' })).status).toBe(200);
    expect(await find('獨角獸')).not.toContain(id);
    expect(await find('鴨嘴獸')).toContain(id);
    expect(await find('Zebediah')).toContain(id);
  });

  it('400：沒有可改的欄位、標題空白或過長、型別錯、日期格式或不存在的日期、非 http(s) 封面、作者過長；404', async () => {
    const { id } = await saveDoc();
    const bad = [
      {}, { foo: 1 }, { title: '' }, { title: '   ' }, { title: null }, { title: 'x'.repeat(1001) }, { author: 3 },
      { published_date: '2024/01/02' }, { published_date: '2023-02-29' }, { published_date: '2024-13-01' },
      { image_url: 'javascript:alert(1)' }, { image_url: 'ftp://x.com/a.jpg' }, { author: 'a'.repeat(501) }, { summary: 's'.repeat(20001) },
    ];
    for (const json of bad) expect((await patch(id, json)).status, JSON.stringify(json).slice(0, 60)).toBe(400);
    expect((await row(id))!.title).toBe('T');
    expect((await patch('no-such-doc', { title: 'x' })).status).toBe(404);
  });
});
