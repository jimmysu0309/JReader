// PUT /api/v1/documents/:id/content（網頁上修改文章：JRead 編輯模式，SPEC §5.1）
// 驗：改內文存進 R2（安全過濾照做）、字數與 updated_at 更新；只改標題不動內文；網址、作者、網站、翻譯旗標、資料夾、
//     標籤都不變；重點在新內文重新定位、找不到的標 orphaned 不刪；全文搜尋換成新內容；送回來的本站 /img/ 絕對網址
//     改回相對路徑（不會被當外部圖再搬一次）；highlights 一起送：改到的重點換新文字、照樣定位（不 orphaned），別篇的重點
//     id 不動；400（沒欄位、空內文、空標題、型別錯、highlights 沒帶 html 或形狀不對）、404、413
//     base_updated_at（版本前提）：原稿比最近一次修改舊 → 409 CONFLICT、內容不動；修改後重新拿到的 updated_at 可以再改；
//     沒改過的文章帶舊的也過；沒帶不檢查；格式不對 400；只改標題不檢查
// 不驗：JRead 端怎麼組出送回來的 HTML（JRead 的 reader-edit spec）、語意搜尋向量重算（Queue，tests/semantic.test.ts）、
//       別的帳號改不到（tests/users.test.ts）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, BASE, saveDoc } from './helpers';

const put = (id: string, json: unknown) => api(`/api/v1/documents/${id}/content`, { method: 'PUT', json });
const row = (id: string) => env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first<Record<string, unknown>>();
const stored = async (id: string) => (await (await env.BUCKET.get((await row(id))!.html_key as string))!.text());

describe('PUT /api/v1/documents/:id/content', () => {
  it('改內文與標題：R2、標題、字數、updated_at 更新，其他 metadata 與標籤不變', async () => {
    const { id } = await saveDoc({ author: 'Amy', site_name: 'Ex', is_translated: true, tags: ['ai'], location: 'later', language: 'zh-TW' });
    const before = await row(id);
    await new Promise((r) => setTimeout(r, 5));
    const r = await put(id, { html: '<p>修正後的譯文<script>x()</script></p><p>第二段 second paragraph.</p>', title: ' 新標題 ' });
    expect(r.status).toBe(200);
    const body = await r.json<Record<string, unknown>>();
    expect(body).toMatchObject({ id, title: '新標題' });
    expect(await stored(id)).toBe('<p>修正後的譯文</p><p>第二段 second paragraph.</p>');
    const after = (await row(id))!;
    expect(after).toMatchObject({ title: '新標題', author: 'Amy', site_name: 'Ex', is_translated: 1, location: 'later', language: 'zh-TW', url: before!.url });
    expect(after.updated_at).not.toBe(before!.updated_at);
    expect(after.word_count).not.toBe(before!.word_count);
    const tags = await env.DB.prepare('SELECT name FROM document_tags WHERE doc_id = ?').bind(id).all<{ name: string }>();
    expect(tags.results.map((t) => t.name)).toEqual(['ai']);
  });

  it('只改標題：內文不動', async () => {
    const { id } = await saveDoc();
    const html = await stored(id);
    const r = await put(id, { title: '只改標題' });
    expect(r.status).toBe(200);
    expect((await row(id))!.title).toBe('只改標題');
    expect(await stored(id)).toBe(html);
  });

  it('重點：同一段字出現好幾次時，改內文後留在離原位置最近的那一處（JRead review E-11）', async () => {
    const { id } = await saveDoc({ html: '<p>生成式 AI 第一次。</p><p>中間一段很長的文字，用來把兩處拉開距離。</p><p>生成式 AI 第二次。</p>' });
    const save = (occurrence: number) => api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '生成式 AI', occurrence, occurrence_total: 2 } });
    const second = await (await save(1)).json<{ id: string; position: number }>();
    expect((await put(id, { html: '<p>生成式 AI 第一次。</p><p>中間一段很長的文字，用來把兩處拉開距離，多幾個字。</p><p>生成式 AI 第二次。</p>' })).status).toBe(200);
    const after = await env.DB.prepare('SELECT position, orphaned FROM highlights WHERE id = ?').bind(second.id).first<{ position: number; orphaned: number }>();
    expect(after!.orphaned).toBe(0);
    expect(after!.position).toBeGreaterThan(second.position - 1);
    expect(after!.position).toBeGreaterThan(10);
  });

  it('重點：新內文找得到的重新定位，找不到的標 orphaned、不刪', async () => {
    const { id } = await saveDoc({ html: '<p>alpha beta</p><p>gamma delta</p>' });
    const h1 = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'gamma delta' } })).json<{ id: string }>();
    const h2 = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'alpha beta' } })).json<{ id: string }>();
    expect((await put(id, { html: '<p>前面加一句。gamma delta</p><p>alpha 改掉了</p>' })).status).toBe(200);
    const hs = await env.DB.prepare('SELECT id, position, orphaned, deleted_at FROM highlights WHERE doc_id = ?').bind(id).all<Record<string, unknown>>();
    const by = new Map(hs.results.map((h) => [h.id, h]));
    expect(by.get(h1.id)).toMatchObject({ orphaned: 0, deleted_at: null });
    expect(by.get(h1.id)!.position).toBeGreaterThan(0);
    expect(by.get(h2.id)).toMatchObject({ orphaned: 1, deleted_at: null });
  });

  it('highlights 一起送：改到的重點換成新文字、照樣定位；別篇的重點 id 不動', async () => {
    const { id } = await saveDoc({ html: '<p>錯誤的譯文在這裡</p><p>其他段落</p>' });
    const h = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '錯誤的譯文' } })).json<{ id: string }>();
    const other = await saveDoc({ html: '<p>別篇文字</p>' });
    const ho = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: other.id, content: '別篇文字' } })).json<{ id: string }>();
    const r = await put(id, { html: '<p>正確的翻譯在這裡</p><p>其他段落</p>', highlights: [{ id: h.id, text: ' 正確的翻譯 ' }, { id: ho.id, text: '偷改' }] });
    expect(r.status).toBe(200);
    const row1 = await env.DB.prepare('SELECT text, orphaned, position FROM highlights WHERE id = ?').bind(h.id).first<Record<string, unknown>>();
    expect(row1).toMatchObject({ text: '正確的翻譯', orphaned: 0 });
    expect(row1!.position).not.toBeNull();
    const row2 = await env.DB.prepare('SELECT text FROM highlights WHERE id = ?').bind(ho.id).first<{ text: string }>();
    expect(row2!.text).toBe('別篇文字');
    // export 增量拿得到新文字（JRead 的重點快取靠它更新）
    const ex = await (await api('/api/v2/export/?updatedAfter=2000-01-01T00:00:00Z')).json<{ results: { external_id: string; highlights: { external_id: string; text: string }[] }[] }>();
    const book = ex.results.find((b) => b.external_id === id)!;
    expect(book.highlights.find((x) => x.external_id === h.id)!.text).toBe('正確的翻譯');
  });

  it('全文搜尋換成新內容', async () => {
    const { id } = await saveDoc({ html: '<p>錯誤譯名蝙蝠俠</p>' });
    await put(id, { html: '<p>正確譯名蜘蛛人</p>' });
    const q = async (w: string) => (await (await api(`/api/v1/search?q=${encodeURIComponent(w)}`)).json<{ results: { id: string }[] }>()).results.map((x) => x.id);
    expect(await q('蜘蛛人')).toContain(id);
    expect(await q('蝙蝠俠')).not.toContain(id);
  });

  it('送回來的本站 /img/ 絕對網址改回相對路徑；外部圖照舊', async () => {
    const { id } = await saveDoc();
    await put(id, { html: `<p>x</p><img src="${BASE}/img/0123456789abcdef0123456789abcdef.webp"><img src="https://other.example/a.png">` });
    expect(await stored(id)).toBe('<p>x</p><img src="/img/0123456789abcdef0123456789abcdef.webp"><img src="https://other.example/a.png">');
  });

  it('400 / 404 / 413', async () => {
    const { id } = await saveDoc();
    for (const bad of [{}, { html: '' }, { html: '   ' }, { title: '' }, { title: 1 }, { html: 3 }, { title: 'x'.repeat(1001) },
      { title: 'x', highlights: [] }, { html: '<p>x</p>', highlights: {} }, { html: '<p>x</p>', highlights: [{ id: 'a', text: ' ' }] }, { html: '<p>x</p>', highlights: [{ id: 1, text: 'x' }] }]) {
      expect((await put(id, bad)).status).toBe(400);
    }
    expect((await put('nope', { title: 'x' })).status).toBe(404);
    expect((await put(id, { html: '<p>' + 'x'.repeat(10 * 1024 * 1024) + '</p>' })).status).toBe(413);
  });
  it('base_updated_at：原稿比最近一次修改舊 → 409 CONFLICT、內容不動；用修改後的 updated_at 可以再改', async () => {
    const { id } = await saveDoc({ html: '<p>第一版</p>' });
    const stale = (await row(id))!.updated_at as string;
    await new Promise((r) => setTimeout(r, 5));
    // 沒改過的文章：帶開頁當時的 updated_at 可以改（另一台裝置 A 存檔）
    const a = await put(id, { html: '<p>A 裝置改的</p>', base_updated_at: stale });
    expect(a.status).toBe(200);
    const fresh = (await a.json<{ updated_at: string }>()).updated_at;
    await new Promise((r) => setTimeout(r, 5));
    // B 裝置還拿著舊快取（stale）存檔 → 拒絕
    const b = await put(id, { html: '<p>B 裝置用舊稿改的</p>', base_updated_at: stale });
    expect(b.status).toBe(409);
    expect(await b.json()).toMatchObject({ error: 'CONFLICT' });
    expect(await stored(id)).toBe('<p>A 裝置改的</p>');
    // 重新抓取後（拿到新的 updated_at）可以改
    expect((await put(id, { html: '<p>B 重新抓取後改的</p>', base_updated_at: fresh })).status).toBe(200);
    expect(await stored(id)).toBe('<p>B 重新抓取後改的</p>');
  });

  it('base_updated_at：沒帶不檢查（舊版 JRead）；只改標題不檢查；格式不對 400', async () => {
    const { id } = await saveDoc({ html: '<p>第一版</p>' });
    const stale = (await row(id))!.updated_at as string;
    await new Promise((r) => setTimeout(r, 5));
    expect((await put(id, { html: '<p>第二版</p>' })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 5));
    expect((await put(id, { html: '<p>第三版</p>' })).status).toBe(200);
    expect((await put(id, { title: '只改標題', base_updated_at: stale })).status).toBe(200);
    expect((await put(id, { html: '<p>x</p>', base_updated_at: 'not-a-date' })).status).toBe(400);
    expect((await put(id, { html: '<p>x</p>', base_updated_at: 123 })).status).toBe(400);
    expect(await stored(id)).toBe('<p>第三版</p>');
  });
});
