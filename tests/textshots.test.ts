// PUT /api/v1/documents/:id/textshots（儲存圖卡：JRead 3.21.0 圖卡頁「儲存圖卡」，SPEC §5.1）
// 驗：整組蓋過去、空陣列清成 NULL；每張只留認得的欄位、沒帶 created_at 補現在時間；不動 updated_at；
//     v3 list 的每篇帶 textshots（沒存過＝空陣列，欄位壞掉也當空陣列）；400（不是陣列、超過 50 張、缺 id / text、
//     id 重複、型別錯、超長）、404
// 不驗：別的帳號改不到（tests/users.test.ts）、JRead 端怎麼畫與面板（JRead reader-textshot / reader-info spec）、
//       備份還原帶不帶這欄（backup 走 SELECT 全欄位，tests/backup.test.ts）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, saveDoc } from './helpers';

const put = (id: string, json: unknown) => api(`/api/v1/documents/${id}/textshots`, { method: 'PUT', json });
const row = (id: string) => env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first<Record<string, unknown>>();
const listed = async (id: string) => {
  const r = await api(`/api/v3/list/?id=${id}`);
  return (await r.json<{ results: Record<string, unknown>[] }>()).results[0];
};
const card = (o: Record<string, unknown> = {}) => ({ id: 'c1', text: '一段重點', title: '標題', byline: '作者 · example.com', style: 'gradientBg', ratio: 'square', created_at: '2026-12-06T01:02:03.000Z', ...o });

describe('PUT /api/v1/documents/:id/textshots', () => {
  it('存兩張：寫進 D1、回同一組、v3 list 帶出來；不動 updated_at', async () => {
    const { id } = await saveDoc({});
    const before = (await row(id))!;
    await new Promise((r) => setTimeout(r, 5));
    const r = await put(id, { textshots: [card(), card({ id: 'c2', text: '第二張', extra: 'x' })] });
    expect(r.status).toBe(200);
    const body = await r.json<{ id: string; textshots: Record<string, unknown>[] }>();
    expect(body.id).toBe(id);
    expect(body.textshots).toEqual([card(), card({ id: 'c2', text: '第二張' })]);
    const after = (await row(id))!;
    expect(JSON.parse(after.textshots as string)).toEqual(body.textshots);
    expect(after.updated_at).toBe(before.updated_at);
    expect((await listed(id)).textshots).toEqual(body.textshots);
  });

  it('整組蓋過去；空陣列清成 NULL、list 回空陣列', async () => {
    const { id } = await saveDoc({});
    await put(id, { textshots: [card(), card({ id: 'c2' })] });
    expect((await (await put(id, { textshots: [card({ id: 'c2' })] })).json<{ textshots: unknown[] }>()).textshots).toHaveLength(1);
    expect((await put(id, { textshots: [] })).status).toBe(200);
    expect((await row(id))!.textshots).toBeNull();
    expect((await listed(id)).textshots).toEqual([]);
  });

  it('選用欄位沒帶補空字串、created_at 補現在時間', async () => {
    const { id } = await saveDoc({});
    const r = await put(id, { textshots: [{ id: 'a', text: 't' }] });
    const c = (await r.json<{ textshots: Record<string, string>[] }>()).textshots[0];
    expect(c).toMatchObject({ id: 'a', text: 't', title: '', byline: '', style: '', ratio: '' });
    expect(Number.isNaN(Date.parse(c.created_at))).toBe(false);
  });

  it('沒存過的文章 list 回空陣列；欄位內容壞掉也當空陣列', async () => {
    const { id } = await saveDoc({});
    expect((await listed(id)).textshots).toEqual([]);
    await env.DB.prepare('UPDATE documents SET textshots = ? WHERE id = ?').bind('{壞掉', id).run();
    expect((await listed(id)).textshots).toEqual([]);
  });

  it('400：不是陣列、超過 50 張、缺 id / text、空白 text、id 重複、型別錯、超長', async () => {
    const { id } = await saveDoc({});
    const bad = async (textshots: unknown) => expect((await put(id, { textshots })).status).toBe(400);
    await bad(undefined);
    await bad('x');
    await bad(Array.from({ length: 51 }, (_, i) => card({ id: `c${i}` })));
    await bad([{ text: 't' }]);
    await bad([{ id: 'a' }]);
    await bad([card({ text: '   ' })]);
    await bad([card(), card()]);
    await bad([card({ title: 5 })]);
    await bad(['x']);
    await bad([card({ text: 'x'.repeat(5001) })]);
    await bad([card({ byline: 'x'.repeat(1001) })]);
    expect((await row(id))!.textshots).toBeNull();
  });

  it('404：沒有這篇', async () => {
    expect((await put('nope', { textshots: [] })).status).toBe(404);
  });
});
