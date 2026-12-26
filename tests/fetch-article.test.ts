// 伺服器抓網頁（「+」貼網址）：src/fetch-article.ts
// 驗：Readability 抽主文、相對網址轉絕對、metadata（標題 / 作者 / og:image / lang）；
//     job 成功後文件 ready、HTML 存 R2、進搜尋索引；PDF / 404 標 failed 不重試；
//     5xx 丟例外讓 Queue 重試、最後一次標 failed；不是 processing 的文件不動
// 不驗：真的連外網（fetch 用假的）、Queue 的重試排程本身、各網站實際抽取品質

import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractArticle, fetchArticleJob } from '../src/fetch-article';
import { api } from './helpers';

const PAGE = `<!doctype html><html lang="zh-TW"><head><title>網站標題 | 某站</title>
<meta property="og:image" content="/img/cover.jpg"><meta property="og:site_name" content="某站">
<meta name="author" content="林作者"></head><body><nav>選單 首頁 關於</nav>
<article><h1>貼網址測試文章</h1>
<p>${'這是一段足夠長的主文內容，用來讓 Readability 判斷這裡是文章本體。'.repeat(8)}</p>
<p>第二段提到樹懶，並附一張圖：<img src="pic.png" alt=""></p>
<p>${'更多內文讓字數超過門檻。'.repeat(10)}</p></article>
<footer>版權所有</footer><script>alert(1)</script></body></html>`;

afterEach(() => vi.restoreAllMocks());

describe('extractArticle', () => {
  it('抽出主文、去掉導覽列與 script、相對網址變絕對、帶 metadata', () => {
    const r = extractArticle(PAGE, 'https://site.example/posts/1')!;
    expect(r.html).toContain('樹懶');
    expect(r.html).not.toContain('選單');
    expect(r.html).not.toContain('alert');
    expect(r.html).toContain('https://site.example/posts/pic.png');
    expect(r.site_name).toBe('某站');
    expect(r.author).toBe('林作者');
    expect(r.language).toBe('zh-TW');
    expect(r.image_url).toBe('https://site.example/img/cover.jpg');
    expect(r.title).toBeTruthy();
  });
  it('沒有主文的頁面：null', () => {
    expect(extractArticle('<html><body><p>短</p></body></html>', 'https://e.com/')).toBeNull();
  });
});

async function urlOnlyDoc(url: string): Promise<string> {
  const r = await api('/api/v1/save', { method: 'POST', json: { url, source: 'web' } });
  expect(r.status).toBe(202);
  return (await r.json<{ id: string }>()).id;
}
const row = (id: string) => env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first<Record<string, any>>();
const mockFetch = (res: Response) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(res);

describe('fetchArticleJob', () => {
  it('成功：status ready、HTML 進 R2、metadata 補上、搜得到', async () => {
    const id = await urlOnlyDoc('https://site.example/posts/ok');
    mockFetch(new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
    await fetchArticleJob(env, id, false);
    vi.restoreAllMocks();
    const d = await row(id);
    expect(d).toMatchObject({ status: 'ready', site_name: '某站', author: '林作者' });
    expect(d!.cjk_chars).toBeGreaterThan(100);
    expect(d!.word_count).toBe(d!.cjk_chars + d!.latin_words);
    expect(await (await env.BUCKET.get(d!.html_key))!.text()).toContain('樹懶');
    const s = await (await api(`/api/v1/search?q=${encodeURIComponent('樹懶')}`)).json<{ results: { id: string }[] }>();
    expect(s.results.map((x) => x.id)).toContain(id);
  });

  it('PDF：failed，不丟例外（不重試）', async () => {
    const id = await urlOnlyDoc('https://site.example/paper.pdf');
    mockFetch(new Response('%PDF', { headers: { 'Content-Type': 'application/pdf' } }));
    await fetchArticleJob(env, id, false);
    expect((await row(id))!.status).toBe('failed');
  });

  it('404：failed；5xx：丟例外讓 Queue 重試，最後一次才標 failed', async () => {
    const a = await urlOnlyDoc('https://site.example/gone');
    mockFetch(new Response('no', { status: 404, headers: { 'Content-Type': 'text/html' } }));
    await fetchArticleJob(env, a, false);
    expect((await row(a))!.status).toBe('failed');

    const b = await urlOnlyDoc('https://site.example/flaky');
    mockFetch(new Response('err', { status: 503, headers: { 'Content-Type': 'text/html' } }));
    await expect(fetchArticleJob(env, b, false)).rejects.toThrow();
    expect((await row(b))!.status).toBe('processing');
    mockFetch(new Response('err', { status: 503, headers: { 'Content-Type': 'text/html' } }));
    await fetchArticleJob(env, b, true);
    expect((await row(b))!.status).toBe('failed');
  });

  it('編碼只寫在 <meta charset>、Workers 解不了的：failed，不存亂碼', async () => {
    const id = await urlOnlyDoc('https://site.example/legacy');
    const bytes = new TextEncoder().encode(PAGE.replace('<head>', '<head><meta charset="x-no-such-encoding">'));
    mockFetch(new Response(bytes, { headers: { 'Content-Type': 'text/html' } }));
    await fetchArticleJob(env, id, false);
    const d = await row(id);
    expect(d).toMatchObject({ status: 'failed', html_key: null });
  });

  it('存好內容之後的步驟失敗：還是 processing，重試會整個重做', async () => {
    const id = await urlOnlyDoc('https://site.example/half');
    mockFetch(new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
    const broken = { ...env, DB: new Proxy(env.DB, { get(t, k) {
      if (k !== 'prepare') return Reflect.get(t, k);
      return (sql: string) => { if (/word_count = \?, cjk_chars/.test(sql)) throw new Error('D1 暫時錯誤'); return t.prepare(sql); };
    } }) };
    await expect(fetchArticleJob(broken, id, false)).rejects.toThrow('D1 暫時錯誤');
    expect((await row(id))!.status).toBe('processing');
    mockFetch(new Response(PAGE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
    await fetchArticleJob(env, id, false);
    const d = await row(id);
    expect(d!.status).toBe('ready');
    expect(d!.cjk_chars).toBeGreaterThan(100);
  });

  it('文件已經是 ready（例如 JRead 之後送了 HTML）：不動', async () => {
    const id = await urlOnlyDoc('https://site.example/raced');
    await env.DB.prepare("UPDATE documents SET status = 'ready' WHERE id = ?").bind(id).run();
    const spy = mockFetch(new Response(PAGE, { headers: { 'Content-Type': 'text/html' } }));
    await fetchArticleJob(env, id, false);
    expect(spy).not.toHaveBeenCalled();
  });
});
