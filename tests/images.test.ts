// 文章圖片搬到 R2（src/images.ts）
// 驗：找外部圖片網址（去重、略過 data: 與已搬的）；搬圖：存 R2、改寫 src 成 /img/、拿掉 srcset / sizes / <picture><source>、
//     記 images 與 image_refs、不動 updated_at；API 輸出補成絕對網址；同一網址跨文章只抓一次；失敗記次數、到上限不再試、讀內文逾時也算失敗（不丟例外）、
//     HTML 留原網址；imgproxy 抓不到改抓原圖；非圖片、太大的拒收；一次最多 30 張、還有剩回 more；搬圖期間文章被換內容就放棄；
//     永久刪除時沒人用的圖才刪；/img/ 不用登入、只回圖片、有 CSP sandbox；mirror-all 分批排工作、status 統計
// 不驗：真的對外抓圖（假 fetch）、queue 實際執行搬圖（測試環境 MIRROR_IMAGES=off；本機 wrangler dev 實跑）、Cloudflare 上的子請求上限

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { externalImageUrls, fetchImage, MAX_ATTEMPTS, mirrorDocImages, rewriteImages, wikimediaStandardThumb } from '../src/images';
import { api, BASE, saveDoc } from './helpers';

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
function fakeFetch(table: Record<string, { status?: number; type?: string; body?: Uint8Array } | ((u: string) => Promise<Response>)>) {
  const calls: string[] = [];
  const f = async (u: string) => {
    calls.push(u);
    const t = table[u];
    if (typeof t === 'function') return t(u);
    if (!t) return new Response('nope', { status: 404 });
    return new Response(t.body ?? PNG, { status: t.status ?? 200, headers: { 'Content-Type': t.type ?? 'image/png' } });
  };
  return { f, calls };
}
const html = async (id: string) => (await (await env.BUCKET.get(`html/${id}.html`))!.text());
const docRow = (id: string) => env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(id).first<{ updated_at: string }>();

describe('externalImageUrls', () => {
  it('只取 http(s) 的 <img src>、去重、略過 data: 與已搬的 /img/', async () => {
    const u = await externalImageUrls('<p><img src="https://a.com/1.png"><img src="https://a.com/1.png"><img src="data:image/png;base64,xx"><img src="/img/abc.png"><img src="http://b.com/2.jpg?x=1&amp;y=2"></p>');
    expect(u).toEqual(['https://a.com/1.png', 'http://b.com/2.jpg?x=1&y=2']);
  });
});

describe('維基百科縮圖寬度', () => {
  it('非標準寬度換成不小於原寬度的下一個標準寬度；標準寬度、非縮圖、別的網站不動；400 時自動改抓', async () => {
    const base = 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b1/A%E5%9C%96.jpg';
    expect(wikimediaStandardThumb(`${base}/700px-A%E5%9C%96.jpg`)).toBe(`${base}/960px-A%E5%9C%96.jpg`);
    expect(wikimediaStandardThumb(`${base}/18px-A.jpg`)).toBe(`${base}/20px-A.jpg`);
    expect(wikimediaStandardThumb(`${base}/5000px-A.jpg`)).toBe(`${base}/3840px-A.jpg`);
    expect(wikimediaStandardThumb(`${base}/page1-362px-A.pdf.jpg`)).toBe(`${base}/page1-500px-A.pdf.jpg`);
    expect(wikimediaStandardThumb(`${base}/960px-A.jpg`)).toBeNull();
    expect(wikimediaStandardThumb('https://upload.wikimedia.org/wikipedia/commons/b/b1/A.jpg')).toBeNull();
    expect(wikimediaStandardThumb('https://example.com/thumb/x/700px-A.jpg')).toBeNull();
    const seen: string[] = [];
    const r = await fetchImage(`${base}/700px-A.jpg`, null, async (u) => {
      seen.push(u);
      return u.includes('/960px-') ? new Response(PNG, { headers: { 'Content-Type': 'image/jpeg' } }) : new Response('Use thumbnail sizes', { status: 400 });
    });
    expect(r.ok).toBe(true);
    expect(seen).toEqual([`${base}/700px-A.jpg`, `${base}/960px-A.jpg`]);
  });
});

describe('mirrorDocImages', () => {
  it('rewriteImages：只拿掉圖搬好了的那個 <picture> 的 <source>，沒搬成的留著', async () => {
    const html = '<picture><source srcset="https://a.com/1.webp"><img src="https://a.com/1.png"></picture>'
      + '<picture><source srcset="https://a.com/2.webp"><img src="https://a.com/2.png"></picture>';
    expect(await rewriteImages(html, new Map([['https://a.com/1.png', 'img/x.png']]))).toBe(
      '<picture><img src="/img/x.png"></picture><picture><source srcset="https://a.com/2.webp"><img src="https://a.com/2.png"></picture>');
  });

  it('fetchImage：沒有 Content-Length 的超大回應邊讀邊停（TOO_LARGE）；上傳檔案的 jreader-file: 不當 Referer 送', async () => {
    const big = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(1024 * 1024)); } }); // 永遠讀不完
    let referer: string | null = 'unset';
    const r = await fetchImage('https://a.com/huge.png', 'jreader-file:abc', async (_u, init) => {
      referer = new Headers(init?.headers).get('Referer');
      return new Response(big, { headers: { 'Content-Type': 'image/png' } });
    });
    expect(r).toEqual({ ok: false, error: 'TOO_LARGE' });
    expect(referer).toBeNull();
  });

  it('存 R2、改寫 src、拿掉 srcset 與 <picture><source>、記引用、不動 updated_at；API 輸出絕對網址；/img/ 不用登入', async () => {
    const { id } = await saveDoc({ html: '<p>文<picture><source srcset="https://a.com/1.webp"><img src="https://a.com/1.png" srcset="https://a.com/1@2x.png 2x" sizes="100vw"></picture><img src="https://a.com/2.jpg"></p>' });
    const before = await docRow(id);
    const { f } = fakeFetch({ 'https://a.com/1.png': {}, 'https://a.com/2.jpg': { type: 'image/jpeg' } });
    const r = await mirrorDocImages(env, id, { fetchImpl: f });
    expect(r).toMatchObject({ mirrored: 2, failed: 0, more: false });
    const h = await html(id);
    expect(h).not.toContain('https://a.com');
    expect(h).not.toContain('srcset');
    expect(h).not.toContain('<source');
    const keys = [...h.matchAll(/src="\/(img\/[0-9a-f]{32}\.(png|jpg))"/g)].map((m) => m[1]);
    expect(keys.length).toBe(2);
    expect((await docRow(id))!.updated_at).toBe(before!.updated_at);
    const refs = await env.DB.prepare('SELECT r2_key FROM image_refs WHERE doc_id = ? ORDER BY r2_key').bind(id).all<{ r2_key: string }>();
    expect(refs.results.map((x) => x.r2_key).sort()).toEqual([...keys].sort());
    // API 輸出補成絕對網址
    const list = await (await api(`/api/v3/list/?id=${id}&withHtmlContent=true`)).json<{ results: { html_content: string }[] }>();
    expect(list.results[0].html_content).toContain(`src="${BASE}/img/`);
    // /img/ 不用登入；只回圖片；CSP sandbox
    const img = await api('/' + keys[0], { token: null });
    expect(img.status).toBe(200);
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(PNG);
    expect(img.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(img.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect((await api('/img/../html/x.html', { token: null })).status).toBe(404);
    expect((await api('/img/zzz.png', { token: null })).status).toBe(404);
  });

  it('同一網址跨文章只抓一次；第二篇直接沿用', async () => {
    const a = await saveDoc({ html: '<img src="https://shared.com/x.png">' });
    const b = await saveDoc({ html: '<img src="https://shared.com/x.png">' });
    const { f, calls } = fakeFetch({ 'https://shared.com/x.png': {} });
    await mirrorDocImages(env, a.id, { fetchImpl: f });
    const r = await mirrorDocImages(env, b.id, { fetchImpl: f });
    expect(r).toMatchObject({ mirrored: 0, reused: 1 });
    expect(calls).toEqual(['https://shared.com/x.png']);
    expect(await html(b.id)).toContain('src="/img/');
  });

  it('失敗：記次數、HTML 留原網址；到上限不再試', async () => {
    const { id } = await saveDoc({ html: '<img src="https://broken.com/x.png">' });
    const { f, calls } = fakeFetch({});
    for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await mirrorDocImages(env, id, { fetchImpl: f });
    expect(calls.length).toBe(MAX_ATTEMPTS);
    expect(await html(id)).toContain('https://broken.com/x.png');
    const row = await env.DB.prepare("SELECT status, attempts, error FROM images WHERE original_url = 'https://broken.com/x.png'").first<any>();
    expect(row).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS, error: 'HTTP 404' });
  });

  it('讀內文時逾時：當作這張圖失敗（記 failed、計次），不丟例外，同篇其他圖照搬', async () => {
    const stalled = () => new Response(new ReadableStream({
      pull() { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
    }), { headers: { 'Content-Type': 'image/png' } });
    const r1 = await fetchImage('https://slow.com/a.png', null, async () => stalled());
    expect(r1.ok).toBe(false);
    expect((r1 as { error: string }).error).toMatch(/^TIMEOUT /);

    const { id } = await saveDoc({ html: '<img src="https://slow.com/x.png"><img src="https://fine.com/y.png">' });
    const { f } = fakeFetch({ 'https://slow.com/x.png': async () => stalled(), 'https://fine.com/y.png': {} });
    const r = await mirrorDocImages(env, id, { fetchImpl: f });
    expect(r).toMatchObject({ mirrored: 1, failed: 1 });
    const row = await env.DB.prepare("SELECT status, attempts, error FROM images WHERE original_url = 'https://slow.com/x.png'").first<any>();
    expect(row).toMatchObject({ status: 'failed', attempts: 1 });
    expect(row.error).toMatch(/^TIMEOUT /);
    const h = await html(id);
    expect(h).toContain('https://slow.com/x.png');
    expect(h).not.toContain('https://fine.com/y.png');
  });

  it('imgproxy 抓不到改抓原圖（帶文章網址當 Referer）；非圖片、太大的拒收', async () => {
    const proxy = 'https://imgproxy.readwise.io/?url=https%3A%2F%2Forigin.com%2Fp.png&w=100';
    let referer: string | null = null;
    const { f } = fakeFetch({
      [proxy]: { status: 502 },
      'https://origin.com/p.png': async () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } }),
    });
    const wrapped = async (u: string, init?: RequestInit) => {
      if (u === 'https://origin.com/p.png') referer = new Headers(init?.headers).get('Referer');
      return f(u);
    };
    const r = await fetchImage(proxy, 'https://site.com/article', wrapped);
    expect(r.ok).toBe(true);
    expect(referer).toBe('https://site.com/article');
    const html1 = await fetchImage('https://x.com/a', null, async () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } }));
    expect(html1).toMatchObject({ ok: false, error: 'NOT_IMAGE text/html' });
    const big = await fetchImage('https://x.com/b', null, async () => new Response('x', { headers: { 'Content-Type': 'image/png', 'Content-Length': String(20 * 1024 * 1024) } }));
    expect(big).toMatchObject({ ok: false, error: 'TOO_LARGE' });
  });

  it('一次最多 30 張，還有剩回 more；下一次接著搬完', async () => {
    const imgs = Array.from({ length: 35 }, (_, i) => `<img src="https://many.com/${i}.png">`).join('');
    const { id } = await saveDoc({ html: `<p>${imgs}</p>` });
    const { f } = fakeFetch(Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`https://many.com/${i}.png`, {}])));
    expect(await mirrorDocImages(env, id, { fetchImpl: f })).toMatchObject({ mirrored: 30, more: true });
    expect(await mirrorDocImages(env, id, { fetchImpl: f })).toMatchObject({ mirrored: 5, reused: 0, more: false }); // 前 30 張已改寫成 /img/，第二次只剩 5 個外部網址
    expect(await html(id)).not.toContain('https://many.com');
  });

  it('搬圖期間文章被換內容：放棄改寫，不蓋掉新內容', async () => {
    const url = `https://example.com/race/${crypto.randomUUID()}`;
    const { id } = await saveDoc({ url, html: '<img src="https://race.com/x.png">' });
    const f = async () => {
      // 抓圖的同時文章被 replace
      await api('/api/v1/save', { method: 'POST', json: { url, html: '<p>新內容</p>', replace: true } });
      return new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
    };
    const r = await mirrorDocImages(env, id, { fetchImpl: f });
    expect(r.skipped).toBe('changed');
    expect(await html(id)).toBe('<p>新內容</p>');
  });

  it('永久刪除：還有別篇用的圖留著，沒人用了才刪 R2 與 images 列', async () => {
    const a = await saveDoc({ html: '<img src="https://purge.com/x.png">' });
    const b = await saveDoc({ html: '<img src="https://purge.com/x.png">' });
    const { f } = fakeFetch({ 'https://purge.com/x.png': {} });
    await mirrorDocImages(env, a.id, { fetchImpl: f });
    await mirrorDocImages(env, b.id, { fetchImpl: f });
    const key = (await env.DB.prepare("SELECT r2_key FROM images WHERE original_url = 'https://purge.com/x.png'").first<{ r2_key: string }>())!.r2_key;
    await api(`/api/v1/documents/${a.id}`, { method: 'DELETE' });
    expect(await env.BUCKET.head(key)).toBeTruthy();
    await api(`/api/v1/documents/${b.id}`, { method: 'DELETE' });
    expect(await env.BUCKET.head(key)).toBeNull();
    expect(await env.DB.prepare('SELECT 1 FROM images WHERE r2_key = ?').bind(key).first()).toBeNull();
  });

  it('mirror-all 一次超過 100 篇也能排（Queues sendBatch 上限 100 則）', async () => {
    for (let i = 0; i < 105; i++) await env.DB.prepare(`INSERT INTO documents (id, url, url_norm, location, status, html_key, created_at, updated_at)
      VALUES (?, ?, ?, 'new', 'ready', ?, '2026-01-01', '2026-01-01')`).bind(`zz-mirror-${String(i).padStart(3, '0')}`, `https://m.com/${i}`, `https://m.com/${i}`, `html/zz-${i}.html`).run();
    const r = await api('/api/v1/images/mirror-all?after=zz-mirror-&limit=150', { method: 'POST' });
    expect(r.status).toBe(200);
    expect((await r.json<{ queued: number }>()).queued).toBe(105);
  });

  it('mirror-all 分批排工作；status 統計搬好 / 失敗', async () => {
    const r = await (await api('/api/v1/images/mirror-all?limit=2', { method: 'POST' })).json<{ queued: number; next: string | null }>();
    expect(r.queued).toBe(2);
    expect(r.next).toBeTruthy();
    const s = await (await api('/api/v1/images/status')).json<{ ready: number; failed: number; bytes: number; given_up: number }>();
    expect(s.ready).toBeGreaterThan(0);
    expect(s.bytes).toBeGreaterThan(0);
    expect(s.failed).toBeGreaterThan(0);
    expect((await api('/api/v1/images/status', { token: null })).status).toBe(401);
  });
});
