// 文章的舊版本（src/versions.ts；JRead 3.11.0「復原上一版」「回到原文」）
// 驗：第一次修改前存原文、每次修改前存上一版；原文之後不被覆寫；只改標題也存；版本清單；復原上一版（HTML、標題、
//     重點文字都換回、重點照樣定位、搜尋索引跟著換）；復原後目前的內容變成上一版（可以再復原回來）；回到原文；
//     沒有舊版 404 NO_VERSION、種類不對 400、別的帳號 404（tests/users.test.ts）；永久刪除文章時舊版一起刪；
//     備份還原回來的舊版（R2 沒有 customMetadata）時間讀檔案內容的 saved_at
// 不驗：向量重算（Queue）、備份工具往返（舊版就是 R2 的一般物件，tests/backup.test.ts 驗列出與上傳）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { versionKey } from '../src/versions';
import { api, saveDoc } from './helpers';

const put = (id: string, json: unknown) => api(`/api/v1/documents/${id}/content`, { method: 'PUT', json });
const versions = async (id: string) => (await api(`/api/v1/documents/${id}/versions`)).json<Record<string, { saved_at: string } | null>>();
const restore = (id: string, kind: string) => api(`/api/v1/documents/${id}/versions/${kind}/restore`, { method: 'POST' });
const doc = (id: string) => env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first<Record<string, unknown>>();
const html = async (id: string) => (await (await env.BUCKET.get((await doc(id))!.html_key as string))!.text());
const hl = (id: string) => env.DB.prepare('SELECT text, orphaned FROM highlights WHERE id = ?').bind(id).first<{ text: string; orphaned: number }>();
const search = async (q: string) => (await (await api(`/api/v1/search?q=${encodeURIComponent(q)}`)).json<{ results: { id: string }[] }>()).results.map((r) => r.id);

describe('舊版本', () => {
  it('沒改過：兩個都是 null；改一次：原文＝上一版＝改之前；再改：原文不動、上一版換成第二次之前', async () => {
    const { id } = await saveDoc({ html: '<p>第一版內容</p>', title: '第一版' });
    expect(await versions(id)).toEqual({ original: null, previous: null });
    await put(id, { html: '<p>第二版內容</p>', title: '第二版' });
    const v1 = await versions(id);
    expect(v1.original).toBeTruthy();
    expect(v1.previous).toBeTruthy();
    const orig1 = await (await env.BUCKET.get(versionKey(id, 'original')))!.json<{ html: string; title: string }>();
    expect(orig1).toMatchObject({ html: '<p>第一版內容</p>', title: '第一版' });
    await put(id, { html: '<p>第三版內容</p>' });
    const orig2 = await (await env.BUCKET.get(versionKey(id, 'original')))!.json<{ html: string }>();
    const prev2 = await (await env.BUCKET.get(versionKey(id, 'previous')))!.json<{ html: string; title: string }>();
    expect(orig2.html).toBe('<p>第一版內容</p>');
    expect(prev2).toMatchObject({ html: '<p>第二版內容</p>', title: '第二版' });
  });

  it('只改標題也存舊版', async () => {
    const { id } = await saveDoc({ title: '舊標題' });
    await put(id, { title: '新標題' });
    const prev = await (await env.BUCKET.get(versionKey(id, 'previous')))!.json<{ title: string }>();
    expect(prev.title).toBe('舊標題');
  });

  it('復原上一版：HTML、標題、重點文字換回且照樣定位、搜尋跟著換；目前的內容變成上一版，可以再復原回來', async () => {
    const { id } = await saveDoc({ html: '<p>錯誤譯名蝙蝠俠在這裡</p>', title: '舊' });
    const h = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '錯誤譯名蝙蝠俠' } })).json<{ id: string }>();
    await put(id, { html: '<p>正確譯名蜘蛛人在這裡</p>', title: '新', highlights: [{ id: h.id, text: '正確譯名蜘蛛人' }] });
    expect(await hl(h.id)).toMatchObject({ text: '正確譯名蜘蛛人', orphaned: 0 });

    const r = await restore(id, 'previous');
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id, restored: 'previous', title: '舊' });
    expect(await html(id)).toBe('<p>錯誤譯名蝙蝠俠在這裡</p>');
    expect((await doc(id))!.title).toBe('舊');
    expect(await hl(h.id)).toMatchObject({ text: '錯誤譯名蝙蝠俠', orphaned: 0 });
    expect(await search('蝙蝠俠')).toContain(id);
    expect(await search('蜘蛛人')).not.toContain(id);

    // 再復原一次＝回到修改後的版本
    await restore(id, 'previous');
    expect(await html(id)).toBe('<p>正確譯名蜘蛛人在這裡</p>');
    expect((await doc(id))!.title).toBe('新');
    expect(await hl(h.id)).toMatchObject({ text: '正確譯名蜘蛛人', orphaned: 0 });
  });

  it('回到原文：改兩次後一鍵回第一版；原文本身不變、上一版變成回原文之前的內容', async () => {
    const { id } = await saveDoc({ html: '<p>原文</p>' });
    await put(id, { html: '<p>改一</p>' });
    await put(id, { html: '<p>改二</p>' });
    expect((await restore(id, 'original')).status).toBe(200);
    expect(await html(id)).toBe('<p>原文</p>');
    const prev = await (await env.BUCKET.get(versionKey(id, 'previous')))!.json<{ html: string }>();
    const orig = await (await env.BUCKET.get(versionKey(id, 'original')))!.json<{ html: string }>();
    expect(prev.html).toBe('<p>改二</p>');
    expect(orig.html).toBe('<p>原文</p>');
  });

  it('沒有舊版 404 NO_VERSION；種類不對 400；文章不存在 404', async () => {
    const { id } = await saveDoc();
    const r = await restore(id, 'previous');
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: 'NO_VERSION' });
    expect((await restore(id, 'latest')).status).toBe(400);
    expect((await api('/api/v1/documents/nope/versions')).status).toBe(404);
  });

  it('永久刪除文章：舊版一起刪', async () => {
    const { id } = await saveDoc();
    await put(id, { html: '<p>改過</p>' });
    expect(await env.BUCKET.head(versionKey(id, 'original'))).toBeTruthy();
    expect((await api(`/api/v1/documents/${id}`, { method: 'DELETE' })).status).toBe(204);
    expect(await env.BUCKET.head(versionKey(id, 'original'))).toBeNull();
    expect(await env.BUCKET.head(versionKey(id, 'previous'))).toBeNull();
  });

  it('備份還原回來的舊版沒有 customMetadata：時間讀內容裡的 saved_at，不是還原那一刻的上傳時間', async () => {
    const { id } = await saveDoc({ html: '<p>第一版內容</p>' });
    await put(id, { html: '<p>第二版內容</p>' });
    const before = await versions(id);
    // 模擬備份還原：同樣的內容重新 PUT，不帶 customMetadata
    for (const k of ['original', 'previous'] as const) {
      const body = await (await env.BUCKET.get(versionKey(id, k)))!.text();
      await env.BUCKET.put(versionKey(id, k), body);
      expect((await env.BUCKET.head(versionKey(id, k)))!.customMetadata?.saved_at).toBeUndefined();
    }
    expect(await versions(id)).toEqual(before);
  });
});
