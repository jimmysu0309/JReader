// 公開分享頁（src/share.ts，SPEC §8）
// 驗：產生連結（12 碼、同一篇只一個網址、垃圾桶裡不能分享、內容還沒抓好不能分享）、清單帶 share_url；分享頁不用登入、
//     是 JRead article.html 模板＋公開唯讀 host 設定（文章、重點文字與位置）、有 Open Graph 與 noindex、
//     不含標籤 / 筆記 / 進度；分享網域只開分享頁、圖片與功能選單浮層（公開設定）；撤銷、移到垃圾桶、永久刪除後 404；帳號停用時分享頁 404、重新啟用恢復；本機 /s/<slug> 也能開
// 不驗：JRead 在瀏覽器裡套版與標重點（JRead 的 spec＋本機 e2e）、LINE / X 實際抓預覽卡

import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { shareSlugOf } from '../src/share';
import { api, saveDoc } from './helpers';

const SHARE = 'https://share.jread.test';
const share = async (id: string) => api(`/api/v1/documents/${id}/share`, { method: 'POST' });
const open = (url: string) => SELF.fetch(url);
function hostConfig(html: string): any {
  const m = /<script type="application\/json" id="jread-host-config">([\s\S]*?)<\/script>/.exec(html);
  return m ? JSON.parse(m[1]) : null;
}

describe('分享連結', () => {
  it('產生：12 碼、分享網域網址；再按一次回同一個；清單帶 share_url', async () => {
    const { id } = await saveDoc({ title: '分享測試' });
    const r1 = await share(id);
    expect(r1.status).toBe(201);
    const b1 = await r1.json<{ slug: string; url: string; created: boolean }>();
    expect(b1.slug).toMatch(/^[a-z0-9]{12}$/);
    expect(b1.url).toBe(`${SHARE}/${b1.slug}`);
    const r2 = await share(id);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ slug: b1.slug, created: false });
    const list = await (await api(`/api/v3/list/?id=${id}`)).json<{ results: { share_url: string | null }[] }>();
    expect(list.results[0].share_url).toBe(b1.url);
    const other = await saveDoc();
    expect((await (await api(`/api/v3/list/?id=${other.id}`)).json<{ results: { share_url: string | null }[] }>()).results[0].share_url).toBeNull();
  });

  it('分享頁：不用登入；JRead 模板＋公開唯讀設定（文章、重點）；Open Graph、noindex；不含標籤與筆記', async () => {
    const { id } = await saveDoc({ title: '鯨豚觀察 <手記>', author: '王小明', site_name: '海洋站', summary: '一段摘要', image_url: 'https://img.example/c.jpg',
      html: '<p>藍鯨是地球上最大的動物。</p><p>座頭鯨會唱歌。</p>', tags: ['私人標籤'] });
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: '私人筆記內容', reading_progress: 0.5 } });
    const h1 = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '座頭鯨會唱歌' } })).json<{ id: string }>();
    const h2 = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '藍鯨' } })).json<{ id: string }>();
    await api(`/api/v3/delete/${h2.id}/`, { method: 'DELETE' });
    const { url } = await (await share(id)).json<{ url: string }>();
    const res = await open(url);
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
    expect(res.headers.get('Cache-Control')).toBe('no-cache'); // 停止分享要立刻生效，瀏覽器不能拿快取頂著
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
    const html = await res.text();
    expect(html).toContain('<base href="/core/reader/">');
    expect(html).toContain('<meta property="og:title" content="鯨豚觀察 &lt;手記&gt;">');
    expect(html).toContain('<meta property="og:description" content="一段摘要">');
    expect(html).toContain('<meta property="og:image" content="https://img.example/c.jpg">');
    expect(html).toContain(`<meta property="og:url" content="${url}">`);
    const cfg = hostConfig(html);
    expect(cfg).toMatchObject({ contract: 1, mode: 'public', coreBase: '/core/' });
    expect(cfg.article).toMatchObject({ id, title: '鯨豚觀察 <手記>', author: '王小明', source_url: expect.stringContaining('https://example.com/') });
    expect(cfg.article.html_content).toContain('座頭鯨會唱歌');
    expect(cfg.highlights).toEqual([{ id: h1.id, text: '座頭鯨會唱歌', offset: expect.any(Number) }]);
    expect(cfg.auth).toBeUndefined();
    expect(html).not.toContain('私人標籤');
    expect(html).not.toContain('私人筆記內容');
    expect(JSON.stringify(cfg)).not.toContain('reading_progress');
  });

  it('分享網域只開分享頁與圖片；本機路徑 /s/<slug> 也能開；格式不對的 slug 404', async () => {
    const { id } = await saveDoc();
    const { slug } = await (await share(id)).json<{ slug: string }>();
    expect((await open(`${SHARE}/`)).status).toBe(404);
    expect((await open(`${SHARE}/api/v1/auth`)).status).toBe(404);
    expect((await open(`${SHARE}/core/reader/reader.html`)).status).toBe(404);
    expect((await open(`https://jreader.example.com/s/${slug}`)).status).toBe(200);
    expect((await open(`${SHARE}/ABCDEFGHIJKL`)).status).toBe(404);
    expect(shareSlugOf(new URL('https://x.com/s/abc'), {} as never)).toBeNull();
    expect(shareSlugOf(new URL(`https://other.com/${slug}`), { SHARE_HOST: 'share.jread.test' } as never)).toBeNull();
  });

  it('分享頁的功能選單浮層（popup.html?panel=1）：分享網域與沒登入都能開、公開設定不帶憑證；分享網域的其他頁仍 404', async () => {
    for (const url of [`${SHARE}/core/popup/popup.html?panel=1`, 'https://jreader.example.com/core/popup/popup.html?panel=1']) {
      const res = await open(url);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(hostConfig(html)).toEqual({ contract: 1, coreBase: '/core/', mode: 'public' });
      expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
    }
    expect((await open(`${SHARE}/core/reader/article.html?id=x`)).status).toBe(404);
    expect((await open(`${SHARE}/core/popup/other.html`)).status).toBe(404);
  });

  it('撤銷、移到垃圾桶、永久刪除後 404；垃圾桶裡不能分享；還原後不恢復（2026-11-26 起丟垃圾桶＝停止分享）', async () => {
    const { id } = await saveDoc();
    const { url } = await (await share(id)).json<{ url: string }>();
    await api(`/api/v1/documents/${id}/trash`, { method: 'POST' });
    expect((await open(url)).status).toBe(404);
    expect((await share(id)).status).toBe(409);
    await api(`/api/v1/documents/${id}/restore`, { method: 'POST' });
    expect((await open(url)).status).toBe(404);
    const again = await (await share(id)).json<{ url: string }>();
    expect(again.url).not.toBe(url); // 重新分享是新網址，舊的不會復活
    expect((await open(again.url)).status).toBe(200);
    expect((await api(`/api/v1/documents/${id}/share`, { method: 'DELETE' })).status).toBe(204);
    expect((await open(again.url)).status).toBe(404);
    const third = await (await share(id)).json<{ url: string }>();
    expect(third.url).not.toBe(again.url);
    await api(`/api/v1/documents/${id}`, { method: 'DELETE' });
    expect((await open(third.url)).status).toBe(404);
    expect((await api('/api/v1/documents/nope/share', { method: 'POST' })).status).toBe(404);
  });

  it('內容還沒抓好（processing / failed）不能分享：409 NOT_READY；已經分享的照舊回既有網址', async () => {
    const { id } = await saveDoc({ title: '還在抓' });
    await env.DB.prepare("UPDATE documents SET status = 'processing' WHERE id = ?").bind(id).run();
    const r = await share(id);
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'NOT_READY' });
    await env.DB.prepare("UPDATE documents SET status = 'ready' WHERE id = ?").bind(id).run();
    expect((await share(id)).status).toBe(201);
    await env.DB.prepare("UPDATE documents SET status = 'failed' WHERE id = ?").bind(id).run();
    expect((await share(id)).status).toBe(200);
  });

  it('帳號停用：他的分享頁 404；重新啟用就恢復（網址不變）', async () => {
    const { id } = await saveDoc({ title: '停用測試' });
    const { url } = await (await share(id)).json<{ url: string }>();
    expect((await open(url)).status).toBe(200);
    const owner = await env.DB.prepare('SELECT user_id FROM documents WHERE id = ?').bind(id).first<string>('user_id');
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(new Date().toISOString(), owner).run();
    try {
      expect((await open(url)).status).toBe(404);
    } finally {
      await env.DB.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(owner).run();
    }
    expect((await open(url)).status).toBe(200);
  });
});
