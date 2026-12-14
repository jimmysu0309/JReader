// 沒封面就取內文第一張圖：src/html.ts leadImageUrl、src/store.ts fillLeadImage
// 驗：挑圖規則（http(s)、srcset 退路、小圖 / svg / 頭像跳過）；save 新建與 replace、匯入、伺服器抓網頁在 image_url
//     是空的時補上；送來的 image_url 與 og:image 優先；內文沒圖維持 NULL；網頁編輯不補（清掉的封面不會長回來）
// 不驗：圖實際多大、是不是主題圖（伺服器沒有版面可量）；圖網址還活不活著（JRead 卡片 onerror 換預設縮圖）；
//       回填時 Queue 實際跑 fill-lead-image（index.ts 的分派只有一行）
// 回填（fillDocLeadImage、POST /api/v1/images/fill-lead-all）驗：已搬到 R2 的圖換回原始網址、外部圖直接用、
//     已有封面不動、不動 updated_at、沒圖不補；fill-lead-all 只列沒封面的、分批

import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { leadImageUrl } from '../src/html';
import { fetchArticleJob } from '../src/fetch-article';
import { fillDocLeadImage } from '../src/store';
import { api, saveDoc } from './helpers';

const imageOf = async (id: string) =>
  (await env.DB.prepare('SELECT image_url FROM documents WHERE id = ?').bind(id).first<{ image_url: string | null }>())!.image_url;

describe('leadImageUrl', () => {
  it('取第一張 http(s) 圖，圖在文章中段也算', async () => {
    expect(await leadImageUrl(`<p>${'長文'.repeat(400)}</p><figure><img src="https://cdn.ex/a.jpg?w=1&amp;h=2"></figure><img src="https://cdn.ex/b.jpg">`))
      .toBe('https://cdn.ex/a.jpg?w=1&h=2');
  });
  it('沒有 src 取 srcset 第一個候選', async () => {
    expect(await leadImageUrl('<img srcset="https://cdn.ex/s.jpg 480w, https://cdn.ex/l.jpg 1200w">')).toBe('https://cdn.ex/s.jpg');
  });
  it('小圖、svg、ico、表情符號、頭像、data: 與相對網址跳過，取下一張', async () => {
    expect(await leadImageUrl([
      '<img src="https://t.ex/pixel.gif" width="1" height="1">',
      '<img src="https://cdn.ex/icon.png" width="48">',
      '<img src="https://cdn.ex/logo.svg">',
      '<img src="https://cdn.ex/favicon.ico">',
      '<img src="https://s.w.org/images/core/emoji/15/72x72/1f600.png">',
      '<img src="https://secure.gravatar.com/abc">',
      '<img src="data:image/png;base64,AAAA">',
      '<img src="/img/0123456789abcdef0123456789abcdef.jpg">',
      '<img src="https://cdn.ex/real.jpg" width="100%" height="600">',
    ].join(''))).toBe('https://cdn.ex/real.jpg');
  });
  it('沒有夠格的圖：null', async () => {
    expect(await leadImageUrl('<p>只有字</p>')).toBeNull();
    expect(await leadImageUrl('<img src="https://cdn.ex/i.png" height="20">')).toBeNull();
    expect(await leadImageUrl('')).toBeNull();
  });
});

describe('存文章時補封面', () => {
  const BODY = '<p>前言</p><p><img src="https://cdn.ex/photo.jpg"></p>';

  it('save 新建：沒帶 image_url 用內文第一張圖', async () => {
    const { id } = await saveDoc({ html: BODY });
    expect(await imageOf(id)).toBe('https://cdn.ex/photo.jpg');
    const list = await (await api(`/api/v3/list/?id=${id}`)).json<{ results: { image_url: string }[] }>();
    expect(list.results[0].image_url).toBe('https://cdn.ex/photo.jpg');
  });

  it('save 新建：有帶 image_url 就用送來的；內文沒圖維持 NULL', async () => {
    const a = await saveDoc({ html: BODY, image_url: 'https://og.ex/cover.jpg' });
    expect(await imageOf(a.id)).toBe('https://og.ex/cover.jpg');
    const b = await saveDoc({ html: '<p>只有字</p>' });
    expect(await imageOf(b.id)).toBeNull();
  });

  it('replace：原本沒封面、新內容有圖就補；原本有封面不換', async () => {
    const a = await saveDoc({ html: '<p>只有字</p>' });
    await saveDoc({ url: a.url, html: BODY, replace: true });
    expect(await imageOf(a.id)).toBe('https://cdn.ex/photo.jpg');
    const b = await saveDoc({ html: '<p>x</p>', image_url: 'https://og.ex/cover.jpg' });
    await saveDoc({ url: b.url, html: BODY, replace: true });
    expect(await imageOf(b.id)).toBe('https://og.ex/cover.jpg');
  });

  it('匯入：新文章與「補空的 HTML」都補', async () => {
    const base = { title: 'T', location: 'new', created_at: '2025-01-01T00:00:00Z', updated_at: '2025-01-01T00:00:00Z' };
    const a = { ...base, id: '01rwlead00000000000000000a', url: 'https://old.com/lead-a', html: BODY };
    const b = { ...base, id: '01rwlead00000000000000000b', url: 'https://old.com/lead-b' };
    await api('/api/v1/import', { method: 'POST', json: { documents: [a, b] } });
    expect(await imageOf(a.id)).toBe('https://cdn.ex/photo.jpg');
    expect(await imageOf(b.id)).toBeNull();
    await api('/api/v1/import', { method: 'POST', json: { documents: [{ ...b, html: BODY }] } });
    expect(await imageOf(b.id)).toBe('https://cdn.ex/photo.jpg');
  });

  it('網頁編輯內文不補：清掉的封面不會長回來', async () => {
    const { id } = await saveDoc({ html: '<p>只有字</p>' });
    const r = await api(`/api/v1/documents/${id}/content`, { method: 'PUT', json: { html: BODY } });
    expect(r.status).toBe(200);
    expect(await imageOf(id)).toBeNull();
  });
});

describe('伺服器抓網頁', () => {
  afterEach(() => vi.unstubAllGlobals());
  const page = (head: string) => `<!doctype html><html lang="zh-TW"><head><title>標題</title>${head}</head><body><article><h1>標題</h1>
    <p>${'這是一段夠長的主文內容，讓 Readability 判定為文章。'.repeat(12)}</p>
    <p><img src="https://cdn.ex/inline.jpg" alt=""></p><p>${'後面還有一段文字。'.repeat(12)}</p></article></body></html>`;
  const fetchOnce = async (html: string, url: string) => {
    const r = await api('/api/v1/save', { method: 'POST', json: { url } });
    const { id } = await r.json<{ id: string }>();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })));
    await fetchArticleJob(env, id, false);
    return id;
  };

  it('沒有 og:image：用內文第一張圖', async () => {
    expect(await imageOf(await fetchOnce(page(''), 'https://site.example/no-og'))).toBe('https://cdn.ex/inline.jpg');
  });
  it('有 og:image：og:image 優先', async () => {
    expect(await imageOf(await fetchOnce(page('<meta property="og:image" content="https://site.example/og.jpg">'), 'https://site.example/has-og')))
      .toBe('https://site.example/og.jpg');
  });
});

describe('既有文章回填', () => {
  // 模擬修法上線前存的文章：封面是空的，內文直接寫進 R2
  const old = async (html: string, image_url: string | null = null) => {
    const { id } = await saveDoc({ html: '<p>只有字</p>', ...(image_url ? { image_url } : {}) });
    const row = await env.DB.prepare('SELECT html_key, updated_at FROM documents WHERE id = ?').bind(id).first<{ html_key: string; updated_at: string }>();
    await env.BUCKET.put(row!.html_key, html);
    return { id, updated_at: row!.updated_at };
  };

  it('已搬到 R2 的圖：換回 images 表的原始網址；不動 updated_at', async () => {
    const key = `img/${'ab'.repeat(16)}.jpg`;
    const { id, updated_at } = await old(`<p>前言</p><img src="/${key}"><img src="https://cdn.ex/second.jpg">`);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO images (r2_key, original_url, doc_id, status) VALUES (?, ?, ?, 'ready')").bind(key, 'https://orig.ex/a.jpg?x=1&y=2', id),
      env.DB.prepare('INSERT INTO image_refs (doc_id, r2_key) VALUES (?, ?)').bind(id, key),
    ]);
    expect(await fillDocLeadImage(env, id)).toEqual({ filled: true });
    expect(await imageOf(id)).toBe('https://orig.ex/a.jpg?x=1&y=2');
    const after = await env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(id).first<{ updated_at: string }>();
    expect(after!.updated_at).toBe(updated_at);
  });

  it('外部圖直接用；已有封面、沒圖、不存在的文章不動', async () => {
    const a = await old('<p>x</p><img src="https://cdn.ex/ext.jpg">');
    expect(await fillDocLeadImage(env, a.id)).toEqual({ filled: true });
    expect(await imageOf(a.id)).toBe('https://cdn.ex/ext.jpg');
    const b = await old('<img src="https://cdn.ex/ext.jpg">', 'https://og.ex/cover.jpg');
    expect(await fillDocLeadImage(env, b.id)).toEqual({ filled: false });
    expect(await imageOf(b.id)).toBe('https://og.ex/cover.jpg');
    const c = await old('<p>只有字</p><img src="/img/unknown.jpg">');
    expect(await fillDocLeadImage(env, c.id)).toEqual({ filled: false });
    expect(await imageOf(c.id)).toBeNull();
    expect(await fillDocLeadImage(env, 'nope')).toEqual({ filled: false });
  });

  it('fill-lead-all：只列沒封面的，分批', async () => {
    const withCover = await old('<p>x</p>', 'https://og.ex/cover.jpg');
    await old('<p>x</p>'); await old('<p>y</p>');
    const post = (q: string) => api(`/api/v1/images/fill-lead-all${q}`, { method: 'POST' });
    const first = await (await post('?limit=1')).json<{ queued: number; next: string | null }>();
    expect(first.queued).toBe(1);
    expect(first.next).toBeTruthy();
    const { results } = await env.DB.prepare("SELECT id FROM documents WHERE html_key IS NOT NULL AND image_url IS NULL").all<{ id: string }>();
    expect(results.map((r) => r.id)).not.toContain(withCover.id);
    const all = await (await post('?limit=500')).json<{ queued: number; next: string | null }>();
    expect(all.queued).toBe(results.length);
    expect(all.next).toBeNull();
  });
});
