// 分享管理與統計（src/share.ts 的 jshared 標籤與 recordShareView、src/shares-admin.ts）
// 驗：分享自動加 jshared、停止分享拿掉（原有標籤不動、大小寫不重複）；整組覆蓋標籤（PUT tags、同網址重存）不加也不刪 jshared；打開分享頁記一筆（來源只留主機名稱、
//     國家、每日訪客雜湊、不存 IP）；主人記號與 jr_owner cookie（自己的瀏覽不記、過期 / 竄改不算、dashboard 打開）；預覽卡機器人另計不算點擊；HEAD 不記；/api/v1/shares 一覽與
//     /api/v1/shares/<id>/stats（30 天補 0、來源、國家）；/shares 頁要登入、列出文章與折線圖；
//     管理頁導覽列與按鈕置中；折線圖日 / 週 / 月（區間切法、加總、切換鈕）；停止分享表單只收同源（含 Origin: null 時看 Sec-Fetch-Site）、也拿掉 jshared；丟進垃圾桶（單篇、批次）＝停止分享、還原不恢復；永久刪除連統計一起刪；工具函式（isPreviewBot、referrerHost、taipeiDay）
// 不驗：真實瀏覽器 / App 送不送 Referer、Cloudflare 實際給的國家、頁面視覺（看截圖）、複製按鈕（瀏覽器剪貼簿）

import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { isPreviewBot, referrerHost, taipeiDay } from '../src/share';
import { bucketsFor, parseResolution, seriesFor } from '../src/shares-admin';
import { api, BASE, saveDoc } from './helpers';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const share = async (id: string) => (await api(`/api/v1/documents/${id}/share`, { method: 'POST' })).json<{ url: string; slug: string }>();
const visit = (url: string, h: Record<string, string> = {}, method = 'GET') =>
  SELF.fetch(url, { method, headers: { 'User-Agent': CHROME, 'CF-Connecting-IP': '203.0.113.7', ...h } });
// tags 的 key 是小寫，name 才是原寫法
const tagsOf = async (id: string) => Object.values((await (await api(`/api/v3/list/?id=${id}`)).json<{ results: { tags: Record<string, { name: string }> }[] }>()).results[0].tags).map((t) => t.name);

// 直接寫一列標籤（存文章與改標籤的路都不收 jshared，要造「原本就有」的狀態只能這樣）
const seedTag = (id: string, name: string) =>
  env.DB.prepare('INSERT INTO document_tags (doc_id, name, created_at) VALUES (?, ?, ?)').bind(id, name, new Date().toISOString()).run();
const putTags = (id: string, tags: string[]) => api(`/api/v1/documents/${id}/tags`, { method: 'PUT', json: { tags } });

describe('jshared 標籤', () => {
  // 2026-12-10：分享後馬上加標籤，JRead 送來的整組清單是分享前的（沒有 jshared），標籤被刪掉
  it('整組覆蓋標籤不動 jshared：分享中的留著、沒分享的加不上', async () => {
    const url = `https://example.com/a/${crypto.randomUUID()}`;
    const { id } = await saveDoc({ url, tags: ['讀書'] });
    await share(id);
    expect((await putTags(id, ['讀書', 'articles'])).status).toBe(200);
    expect((await tagsOf(id)).sort()).toEqual(['articles', 'jshared', '讀書']);
    expect((await putTags(id, [])).status).toBe(200);
    expect(await tagsOf(id)).toEqual(['jshared']);
    // 同一個網址 replace 重存帶 tags（擴充重送）也不刪
    await saveDoc({ url, replace: true, tags: ['再存'] });
    expect((await tagsOf(id)).sort()).toEqual(['jshared', '再存']);
    // 停止分享後手上的清單還帶著 jshared：不加回去
    await api(`/api/v1/documents/${id}/share`, { method: 'DELETE' });
    await putTags(id, ['再存', 'jshared', 'JShared']);
    expect(await tagsOf(id)).toEqual(['再存']);
    // 新存的文章帶 jshared 也不收
    const n = await saveDoc({ tags: ['jshared', 'x'] });
    expect(await tagsOf(n.id)).toEqual(['x']);
  });


  it('分享時加、停止分享時拿掉；原有標籤不動；已有 JShared 不重複加', async () => {
    const { id } = await saveDoc({ tags: ['讀書'] });
    await seedTag(id, 'JShared');
    await share(id);
    expect((await tagsOf(id)).sort()).toEqual(['JShared', '讀書']);
    expect((await api(`/api/v1/documents/${id}/share`, { method: 'DELETE' })).status).toBe(204);
    expect(await tagsOf(id)).toEqual(['讀書']);

    const b = await saveDoc({ tags: ['讀書'] });
    await share(b.id);
    expect((await tagsOf(b.id)).sort()).toEqual(['jshared', '讀書']);
  });
});

describe('丟進垃圾桶＝停止分享', () => {
  it('單篇丟垃圾桶：連結失效、jshared 拿掉、原有標籤不動；還原後不恢復分享', async () => {
    const { id } = await saveDoc({ tags: ['讀書'] });
    const { url } = await share(id);
    expect((await api(`/api/v1/documents/${id}/trash`, { method: 'POST' })).status).toBe(200);
    const row = await env.DB.prepare('SELECT share_slug FROM documents WHERE id = ?').bind(id).first<{ share_slug: string | null }>();
    expect(row?.share_slug).toBeNull();
    expect((await api(`/api/v1/documents/${id}/restore`, { method: 'POST' })).status).toBe(200);
    expect(await tagsOf(id)).toEqual(['讀書']);
    expect((await visit(url)).status).toBe(404);
  });

  it('批次丟垃圾桶：分享中的停止、沒分享的標籤不動', async () => {
    const a = await saveDoc();
    const b = await saveDoc();
    await seedTag(b.id, 'jshared'); // 沒分享卻有同名標籤（舊資料）：不在這次處理範圍
    await share(a.id);
    const r = await api('/api/v1/documents/batch', { method: 'POST', json: { ids: [a.id, b.id], action: 'trash' } });
    expect(await r.json()).toEqual({ action: 'trash', updated: 2 });
    await api('/api/v1/documents/batch', { method: 'POST', json: { ids: [a.id, b.id], action: 'restore' } });
    expect(await tagsOf(a.id)).toEqual([]);
    expect(await tagsOf(b.id)).toEqual(['jshared']);
    expect((await (await api('/api/v1/shares')).json<{ shares: { id: string }[] }>()).shares.some((s) => s.id === a.id)).toBe(false);
  });
});

describe('分享頁統計', () => {
  it('打開記一筆：來源主機名稱、國家、訪客雜湊；不存 IP；機器人另計；HEAD 不記', async () => {
    const { id } = await saveDoc({ title: '統計測試' });
    const { url } = await share(id);
    await visit(url, { Referer: 'https://www.facebook.com/some/post?x=1', 'CF-IPCountry': 'TW' });
    await visit(url, { 'CF-IPCountry': 'TW' }); // 同一人重新整理、沒帶來源
    await visit(url, { 'CF-Connecting-IP': '198.51.100.9', 'CF-IPCountry': 'JP', Referer: `${new URL(url).origin}/x` }); // 另一人；自己網域的來源不算
    await visit(url, { 'User-Agent': 'facebookexternalhit/1.1;line-poker/1.0' }); // LINE 抓預覽卡
    await visit(url, {}, 'HEAD');

    const rows = (await env.DB.prepare('SELECT * FROM share_views WHERE doc_id = ? ORDER BY id').bind(id).all<Record<string, unknown>>()).results;
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => [r.referrer, r.bot])).toEqual([['facebook.com', 0], [null, 0], [null, 0], [null, 1]]);
    expect(rows[0].visitor).toBe(rows[1].visitor);
    expect(rows[2].visitor).not.toBe(rows[0].visitor);
    expect(rows[3].visitor).toBeNull();
    expect(JSON.stringify(rows)).not.toContain('203.0.113.7');

    const stats = await (await api(`/api/v1/shares/${id}/stats`)).json<any>();
    expect(stats).toMatchObject({ shared: true, share_url: url, totals: { views: 3, uniques: 2, bots: 1 } });
    expect(stats.daily).toHaveLength(30);
    expect(stats.daily.at(-1)).toEqual({ day: taipeiDay(), views: 3, uniques: 2 });
    expect(stats.daily[0]).toMatchObject({ views: 0, uniques: 0 });
    expect(stats.referrers).toEqual(expect.arrayContaining([{ key: null, n: 2 }, { key: 'facebook.com', n: 1 }]));
    expect(stats.countries.length).toBeGreaterThan(0);

    const list = await (await api('/api/v1/shares')).json<{ tag: string; shares: any[] }>();
    expect(list.tag).toBe('jshared');
    expect(list.shares.find((s) => s.id === id)).toMatchObject({ views: 3, uniques: 2, views7: 3, bots: 1, share_url: url });
  });

  // 自己的瀏覽完全不計入：主人記號 → 分享頁存 jr_owner cookie → 之後不記
  it('主人打開：owner-link 帶短效記號 → 302 回乾淨網址並存 cookie、不記；帶 cookie 再開不記；別人照記', async () => {
    const { id } = await saveDoc();
    const { url } = await share(id);
    const r = await api(`/api/v1/documents/${id}/share/owner-link`, { method: 'POST' });
    expect(r.status).toBe(200);
    const { url: ownerUrl } = await r.json<{ url: string }>();
    expect(ownerUrl.startsWith(`${url}?owner=`)).toBe(true);
    const first = await SELF.fetch(ownerUrl, { headers: { 'User-Agent': CHROME }, redirect: 'manual' });
    expect(first.status).toBe(302);
    expect(first.headers.get('Location')).toBe(url);
    const setCookie = first.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toMatch(/^jr_owner=[^;]+; Max-Age=\d+; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
    const cookie = setCookie.split(';')[0];
    expect((await visit(url, { Cookie: cookie })).status).toBe(200);
    await visit(url, { Cookie: cookie, 'CF-Connecting-IP': '198.51.100.20' });   // 換網路（另一台）也認 cookie
    await visit(url);                                                                 // 別人
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM share_views WHERE doc_id = ? AND bot = 0').bind(id).first<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it('主人記號：過期、竄改、別的帳號的 cookie 都不算；壞記號照樣轉回乾淨網址、不存 cookie', async () => {
    const { id } = await saveDoc();
    const { url } = await share(id);
    const expired = `user.${Date.now() - 1000}.abc`;
    const bad = await SELF.fetch(`${url}?owner=${encodeURIComponent(expired)}`, { headers: { 'User-Agent': CHROME }, redirect: 'manual' });
    expect(bad.status).toBe(302);
    expect(bad.headers.get('Set-Cookie')).toBeNull();
    await visit(url, { Cookie: 'jr_owner=owner.forgedsig' });
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM share_views WHERE doc_id = ? AND bot = 0').bind(id).first<{ n: number }>();
    expect(n?.n).toBe(1);
    expect((await api('/api/v1/documents/nope/share/owner-link', { method: 'POST' })).status).toBe(404);
  });

  it('dashboard「打開」走 /shares/<id>/open：302 到帶記號的分享網址', async () => {
    const { id } = await saveDoc();
    const { url } = await share(id);
    const r = await api(`/shares/${id}/open`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('Location')!.startsWith(`${url}?owner=`)).toBe(true);
    const html = await (await api('/shares')).text();
    expect(html).toContain(`href="/shares/${id}/open"`);
  });

  it('停止分享：從一覽消失、統計保留；永久刪除：統計一起刪', async () => {
    const { id } = await saveDoc();
    const { url } = await share(id);
    await visit(url);
    await api(`/api/v1/documents/${id}/share`, { method: 'DELETE' });
    const list = await (await api('/api/v1/shares')).json<{ shares: { id: string }[] }>();
    expect(list.shares.some((s) => s.id === id)).toBe(false);
    expect(await (await api(`/api/v1/shares/${id}/stats`)).json()).toMatchObject({ shared: false, totals: { views: 1 } });

    await api(`/api/v1/documents/${id}/trash`, { method: 'POST' });
    expect((await api(`/api/v1/documents/${id}`, { method: 'DELETE' })).status).toBe(204);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM share_views WHERE doc_id = ?').bind(id).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe('/shares 管理頁', () => {
  it('要登入；列出分享中的文章、折線圖、網址；單篇頁有來源與國家', async () => {
    expect((await SELF.fetch(`${BASE}/shares`)).status).toBe(401);
    const { id } = await saveDoc({ title: '管理頁 <測試>' });
    const { url } = await share(id);
    await visit(url, { Referer: 'https://t.co/abc' });
    const res = await api('/shares');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
    const html = await res.text();
    expect(html).toContain('管理頁 &lt;測試&gt;');
    expect(html).not.toContain('管理頁 <測試>');
    expect(html).toContain(`value="${url}"`);
    expect(html).toContain('<svg class="chart"');
    expect(html).toContain(`/shares/${id}/stop`);

    const detail = await (await api(`/shares/${id}`)).text();
    expect(detail).toContain('t.co');
    expect(detail).toContain('<svg class="chart"');
    expect((await api(`/shares/${id}/stop`)).status).toBe(200);
  });

  // 2026-11-26：到了分享頁要有回到 dashboard 的方法——分享頁與 dashboard 同一個外框、上方導覽列一律顯示
  it('分享一覽、單篇統計、停止分享確認頁都有管理頁導覽列（總覽 / 分享 / 備份 / 回到 JReader）；按鈕文字 flex 置中', async () => {
    const { id } = await saveDoc();
    await share(id);
    for (const path of ['/shares', `/shares/${id}`, `/shares/${id}/stop`]) {
      const html = await (await api(path)).text();
      expect(html, path).toContain('<nav class="nav"><a href="/dashboard">總覽</a>');
      expect(html, path).toContain('<a href="/shares">分享</a><a href="/admin/backups">備份</a><a href="/">回到 JReader</a>');
    }
    const css = await (await api('/shares')).text();
    expect(css).toMatch(/\.btn, button \{ display: inline-flex; align-items: center;/);
  });

  it('停止分享表單只收同源', async () => {
    const { id } = await saveDoc();
    await share(id);
    const evil = await api(`/shares/${id}/stop`, { method: 'POST', headers: { Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect((await api('/api/v1/shares')).ok).toBe(true);
    expect((await (await api('/api/v1/shares')).json<{ shares: { id: string }[] }>()).shares.some((s) => s.id === id)).toBe(true);
    const ok = await api(`/shares/${id}/stop`, { method: 'POST', headers: { Origin: BASE }, redirect: 'manual' });
    expect(ok.status).toBe(303);
    expect(ok.headers.get('Location')).toBe(`${BASE}/shares`);
    expect((await (await api('/api/v1/shares')).json<{ shares: { id: string }[] }>()).shares.some((s) => s.id === id)).toBe(false);
    expect(await tagsOf(id)).toEqual([]); // 管理頁停止分享一樣拿掉 jshared
  });

  // 2026-11-26 dashboard 停止分享跳 Forbidden：管理頁 Referrer-Policy: no-referrer → 瀏覽器送 Origin: null
  it('Origin: null（no-referrer 頁面送出的表單）看 Sec-Fetch-Site：同源放行、跨站擋', async () => {
    const { id } = await saveDoc();
    await share(id);
    const cross = await api(`/shares/${id}/stop`, { method: 'POST', headers: { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' } });
    expect(cross.status).toBe(403);
    const noSite = await api(`/shares/${id}/stop`, { method: 'POST', headers: { Origin: 'null' } });
    expect(noSite.status).toBe(403);
    const ok = await api(`/shares/${id}/stop`, { method: 'POST', headers: { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }, redirect: 'manual' });
    expect(ok.status).toBe(303);
    expect((await (await api('/api/v1/shares')).json<{ shares: { id: string }[] }>()).shares.some((s) => s.id === id)).toBe(false);
  });

  it('分享網域打不到管理頁', async () => {
    expect((await SELF.fetch('https://share.jread.test/shares')).status).toBe(404);
  });
});

// dashboard 折線圖解析度能切換日、週、月
describe('折線圖解析度', () => {
  it('bucketsFor：日 30 點、週 12 點（週一起算）、月 12 點（跨年）', () => {
    expect(bucketsFor('day', '2026-11-26')).toHaveLength(30);
    expect(bucketsFor('day', '2026-11-26').at(-1)).toBe('2026-11-26');
    const w = bucketsFor('week', '2026-11-26');   // 2026-11-26 是週四
    expect(w).toHaveLength(12);
    expect(w.at(-1)).toBe('2026-11-23');
    expect(w[0]).toBe('2026-09-07');
    const m = bucketsFor('month', '2026-02-10');
    expect(m).toHaveLength(12);
    expect(m[0]).toBe('2025-03');
    expect(m.at(-1)).toBe('2026-02');
    expect(parseResolution('week')).toBe('week');
    expect(parseResolution('x')).toBe('day');
    expect(parseResolution(null)).toBe('day');
  });

  it('seriesFor：週 / 月把每天的點擊與不重複訪客加總到所屬區間', async () => {
    const { id } = await saveDoc();
    const { slug } = await share(id);
    const now = Date.parse('2026-11-26T04:00:00Z');   // 台灣 11/26 中午
    const ins = (day: string, visitor: string) => env.DB.prepare('INSERT INTO share_views (doc_id, slug, at, day, visitor, referrer, country, bot) VALUES (?, ?, ?, ?, ?, NULL, NULL, 0)')
      .bind(id, slug, `${day}T01:00:00.000Z`, day, visitor).run();
    await ins('2026-11-24', 'a'); await ins('2026-11-24', 'a'); await ins('2026-11-25', 'a');   // 本週：3 點擊、每日訪客 1+1
    await ins('2026-11-17', 'b');                                                                // 上週
    await ins('2026-10-03', 'c');                                                                // 10 月
    const wk = await seriesFor(env, id, 'week', now);
    expect(wk.at(-1)).toMatchObject({ day: '2026-11-23', label: '11/23', views: 3, uniques: 2 });
    expect(wk.at(-2)).toMatchObject({ day: '2026-11-16', views: 1, uniques: 1 });
    const mo = await seriesFor(env, id, 'month', now);
    expect(mo.at(-1)).toMatchObject({ day: '2026-11', label: '11月', views: 4, uniques: 3 });
    expect(mo.at(-2)).toMatchObject({ day: '2026-10', views: 1 });
    const dy = await seriesFor(env, id, 'day', now);
    expect(dy).toHaveLength(30);
    expect(dy.at(-2)).toMatchObject({ label: '11/25', views: 1 });
  });

  it('頁面：日 / 週 / 月切換鈕（目前那個標記）、標題跟著變、圖例註明每日加總；單篇統計頁也有', async () => {
    const { id } = await saveDoc();
    await share(id);
    const day = await (await api('/shares')).text();
    expect(day).toContain('<nav class="seg" aria-label="解析度"><span class="on" aria-current="true">日</span><a href="/shares?by=week">週</a><a href="/shares?by=month">月</a></nav>');
    expect(day).toContain('近 30 天（全部分享文章）');
    const wk = await (await api('/shares?by=week')).text();
    expect(wk).toContain('近 12 週（全部分享文章）');
    expect(wk).toContain('<a href="/shares">日</a><span class="on" aria-current="true">週</span>');
    expect(wk).toContain('不重複訪客（每日加總）');
    const detail = await (await api(`/shares/${id}?by=month`)).text();
    expect(detail).toContain('近 12 個月');
    expect(detail).toContain(`<a href="/shares/${id}?by=week">週</a>`);
  });
});

describe('工具函式', () => {
  it('isPreviewBot：預覽卡與爬蟲是機器人；LINE / FB App 內建瀏覽器是人', () => {
    expect(isPreviewBot('facebookexternalhit/1.1;line-poker/1.0')).toBe(true);
    expect(isPreviewBot('Twitterbot/1.0')).toBe(true);
    expect(isPreviewBot('')).toBe(true);
    expect(isPreviewBot('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari Line/14.20.0')).toBe(false);
    expect(isPreviewBot('Mozilla/5.0 (iPhone) Mobile/15E148 [FBAN/FBIOS;FBAV/480.0]')).toBe(false);
    expect(isPreviewBot(CHROME)).toBe(false);
  });
  it('referrerHost：只留主機名稱、去 www.；自己網域與非 http 當 null', () => {
    expect(referrerHost('https://www.Google.com/search?q=x', 'share.example.com')).toBe('google.com');
    expect(referrerHost('https://share.example.com/abc', 'share.example.com')).toBeNull();
    expect(referrerHost('android-app://com.slack', 'share.example.com')).toBeNull();
    expect(referrerHost('亂碼', 'share.example.com')).toBeNull();
    expect(referrerHost(null, 'share.example.com')).toBeNull();
  });
  it('taipeiDay：UTC 16:00 以後算隔天', () => {
    expect(taipeiDay(Date.parse('2026-11-24T15:59:00Z'))).toBe('2026-11-24');
    expect(taipeiDay(Date.parse('2026-11-24T16:00:00Z'))).toBe('2026-11-25');
  });
});
