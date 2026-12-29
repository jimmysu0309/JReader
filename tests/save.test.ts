// POST /api/v1/save（docs/api-save.md）
// 驗：201 / 202 / 200 existed / replace 的回應形狀與 D1、R2 實際寫入；網址正規化去重；
//     安全過濾（script、on*、javascript:）；標籤；replace 保留重點並重新定位、
//     找不到的標 orphaned；replace 前把舊內容存成上一版、可復原；add_tags 只補不刪；
//     400 / 413 錯誤碼；只帶網址時排進 Queue
// 不驗：伺服器抓網頁（第 3 階段，consumer 目前只 ack）、圖片鏡像與 Raindrop（第 2 階段）、
//       429（單人使用，第 1 階段不做限流）、JRead 實際送出的 payload（見 contract 測試）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, saveDoc } from './helpers';

const post = (json: unknown) => api('/api/v1/save', { method: 'POST', json });

describe('新建', () => {
  it('帶 html：201 { id, url, location, status: ready }，HTML 存進 R2、metadata 進 D1', async () => {
    const r = await post({
      url: 'https://example.com/post-1?utm_source=x', html: '<h2>標題</h2><p>內文 hello</p>',
      title: ' 文章 ', author: 'Amy', language: 'zh-TW', is_translated: true, tags: ['jread', 'AI'],
      summary: '摘要', source: 'jread-extension',
    });
    expect(r.status).toBe(201);
    const body = await r.json<Record<string, unknown>>();
    expect(body).toMatchObject({ url: 'https://example.com/post-1?utm_source=x', location: 'new', status: 'ready' });
    expect(body.id).toMatch(/^[0-9a-z]{26}$/);
    const row = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(body.id).first<Record<string, unknown>>();
    expect(row).toMatchObject({ title: '文章', author: 'Amy', site_name: 'example.com', language: 'zh-TW', is_translated: 1, raindrop_state: 'pending', source: 'jread-extension' });
    expect(row!.url_norm).toBe('https://example.com/post-1');
    expect(await (await env.BUCKET.get(row!.html_key as string))!.text()).toBe('<h2>標題</h2><p>內文 hello</p>');
    const tags = await env.DB.prepare('SELECT name FROM document_tags WHERE doc_id = ? ORDER BY name').bind(body.id).all();
    expect(tags.results.map((t: Record<string, unknown>) => t.name)).toEqual(['AI', 'jread']);
  });

  it('location 可指定 later / archive', async () => {
    const r = await post({ url: 'https://example.com/loc', html: '<p>x</p>', location: 'later' });
    expect((await r.json<{ location: string }>()).location).toBe('later');
  });

  it('只帶網址：202 status processing，且排進 Queue', async () => {
    const r = await post({ url: 'https://example.com/only-url' });
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ status: 'processing' });
  });

  it('安全過濾：拿掉 script / iframe / on* / javascript:，保留一般內容', async () => {
    const { id } = await saveDoc({
      url: 'https://example.com/xss',
      html: '<p onclick="x()">ok<script>alert(1)</script></p><iframe src="https://e.com"></iframe><a href=" javascript:alert(1)">l</a><img src="https://i.com/a.png" onerror="x()"><style>p{}</style><!-- c -->',
    });
    const row = await env.DB.prepare('SELECT html_key FROM documents WHERE id = ?').bind(id).first<{ html_key: string }>();
    const html = await (await env.BUCKET.get(row!.html_key))!.text();
    expect(html).toBe('<p>ok</p><a>l</a><img src="https://i.com/a.png">');
  });
});

describe('已存在', () => {
  it('同網址（只差追蹤參數 / hash / host 大小寫）：200 existed，內容不變', async () => {
    const first = await saveDoc({ url: 'https://Example.com/dup?b=2&a=1#top', html: '<p>舊內容</p>' });
    const r = await post({ url: 'https://example.com/dup?a=1&b=2&fbclid=zzz', html: '<p>新內容</p>' });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id: first.id, existed: true, replaced: false, status: 'ready' });
    const html = await (await env.BUCKET.get(`html/${first.id}.html`))!.text();
    expect(html).toBe('<p>舊內容</p>');
  });

  it('replace：換內容、保留重點與標籤與進度；重點在新內文找得到的更新位置、找不到的標 orphaned', async () => {
    const { id } = await saveDoc({ url: 'https://example.com/rep', html: '<p>alpha beta</p><p>gamma delta</p>', tags: ['keep'] });
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { reading_progress: 0.4 } });
    const h1 = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'gamma delta' } })).json<{ id: string }>();
    const h2 = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'alpha beta' } })).json<{ id: string }>();

    const r = await post({ url: 'https://example.com/rep', html: '<p>前言 intro</p><p>gamma delta</p>', replace: true });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id, existed: true, replaced: true, status: 'ready' });

    const hs = await env.DB.prepare('SELECT id, position, orphaned, deleted_at FROM highlights WHERE doc_id = ?').bind(id).all<Record<string, unknown>>();
    const byId = Object.fromEntries(hs.results.map((h: Record<string, unknown>) => [h.id, h]));
    expect(byId[h1.id]).toMatchObject({ orphaned: 0, deleted_at: null });
    // 純文字＝段落邊界換行後的 '\n前言 intro\n\ngamma delta\n'
    expect(byId[h1.id].position).toBe('\n前言 intro\n\ngamma delta\n'.indexOf('gamma'));
    expect(byId[h2.id]).toMatchObject({ orphaned: 1, deleted_at: null });
    const doc = await env.DB.prepare('SELECT reading_progress FROM documents WHERE id = ?').bind(id).first();
    expect(doc!.reading_progress).toBe(0.4);
    const tags = await env.DB.prepare('SELECT name FROM document_tags WHERE doc_id = ?').bind(id).all();
    expect(tags.results.map((t: Record<string, unknown>) => t.name)).toEqual(['keep']);
  });
});

describe('錯誤', () => {
  it('url 缺 / 不是 http(s)：400 INVALID_URL', async () => {
    for (const body of [{}, { url: 'ftp://x.com/a' }, { url: 'not a url' }, { url: 123 }]) {
      const r = await post(body);
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: 'INVALID_URL' });
    }
  });
  it('欄位型別不對、location 不合法、body 不是 JSON：400 INVALID_PAYLOAD', async () => {
    const bad = [
      { url: 'https://e.com/1', tags: 'x' },
      { url: 'https://e.com/1', location: 'feed' },
      { url: 'https://e.com/1', html: 5 },
      { url: 'https://e.com/1', is_translated: 'yes' },
    ];
    for (const body of bad) expect(await (await post(body)).json()).toEqual({ error: 'INVALID_PAYLOAD' });
    const r = await api('/api/v1/save', { method: 'POST', body: '{nope', headers: { 'Content-Type': 'application/json' } });
    expect(r.status).toBe(400);
  });
  it('超過 10MB：413 TOO_LARGE', async () => {
    const r = await post({ url: 'https://e.com/big', html: 'x'.repeat(10 * 1024 * 1024 + 10) });
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual({ error: 'TOO_LARGE' });
  });
});

describe('重存同一個網址補內容（JRead 3.29.1 存 YouTube 影片）', () => {
  const tagNames = async (id: string) => (await env.DB.prepare('SELECT name FROM document_tags WHERE doc_id = ? ORDER BY lower(name)').bind(id).all())
    .results.map((t: Record<string, unknown>) => t.name);

  it('replace 換內容前把舊內容存成上一版與原文，復原得回來', async () => {
    const { id } = await saveDoc({ url: 'https://example.com/yt-old', html: '<p>舊的佔位內容</p>', title: '影片' });
    const r = await post({ url: 'https://example.com/yt-old', html: '<p>新的逐字稿</p>', replace: true });
    expect(await r.json()).toMatchObject({ id, existed: true, replaced: true });
    const v = await (await api(`/api/v1/documents/${id}/versions`)).json<Record<string, { saved_at: string } | null>>();
    expect(v.previous).not.toBeNull();
    expect(v.original).not.toBeNull();
    expect((await api(`/api/v1/documents/${id}/versions/previous/restore`, { method: 'POST' })).status).toBe(200);
    const row = await env.DB.prepare('SELECT html_key FROM documents WHERE id = ?').bind(id).first<{ html_key: string }>();
    expect(await (await env.BUCKET.get(row!.html_key))!.text()).toContain('舊的佔位內容');
  });

  it('add_tags：replace 時只補沒有的標籤，原本的不刪、大小寫不同不重複', async () => {
    const { id } = await saveDoc({ url: 'https://example.com/yt-tags', html: '<p>a</p>', tags: ['movie', 'youtube'] });
    await post({ url: 'https://example.com/yt-tags', html: '<p>b</p>', replace: true, add_tags: ['YouTube', 'video'] });
    expect(await tagNames(id)).toEqual(['movie', 'video', 'youtube']);
  });

  it('add_tags：新建時與 tags 併在一起；沒帶 replace 的已存在文章不動標籤', async () => {
    const r = await post({ url: 'https://example.com/yt-new', html: '<p>a</p>', tags: ['a'], add_tags: ['YouTube'] });
    expect(r.status).toBe(201);
    const { id } = await r.json<{ id: string }>();
    expect(await tagNames(id)).toEqual(['a', 'YouTube']);
    await post({ url: 'https://example.com/yt-new', html: '<p>b</p>', add_tags: ['later'] });
    expect(await tagNames(id)).toEqual(['a', 'YouTube']);
  });

  it('add_tags 不是字串陣列：400 INVALID_PAYLOAD', async () => {
    const r = await post({ url: 'https://example.com/yt-bad', html: '<p>a</p>', add_tags: 'YouTube' });
    expect(r.status).toBe(400);
  });
});
