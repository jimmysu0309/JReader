// 內文相對網址補成原文網址（存進來的 HTML 有根相對連結時，閱讀頁會把它解析成 JReader 自己的網域，導致無法打開）
// 驗：absolutizeLinks（根相對 / 文件相對 / srcset 補、#錨點 / 絕對 / mailto / 搬好的 /img/ 不動、&amp; 保留、原文網址不是 http(s) 不動）；
//     存檔（/api/v1/save、網頁編輯 PUT content）存進 R2 就是絕對網址；既有文章 fixDocLinks 改 R2、不動 updated_at、重跑不再改、
//     fix-all 分批排工作
// 不驗：搬圖工作同時改同一篇時 etag 不符不寫（R2 onlyIf，測試難以插在讀寫之間）；Queue 實際跑 fix-links（測試環境不跑 consumer，直接呼叫 fixDocLinks）；正式環境既有文章（tools/fix-links.mjs 跑完以 API 掃一次確認）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { absolutizeLinks } from '../src/html';
import { fixDocLinks } from '../src/store';
import { api, saveDoc } from './helpers';

const SRC = 'https://www.example.org/car-review/mercedes-benz/slk-2011-2016';
const REL = '<p><a href="/users/hilton">a</a> <a href="rel/p?x=1&amp;y=2">b</a> <a href="#s2">c</a> <a href="https://x.com/y">d</a> '
  + '<a href="mailto:a@b.c">e</a><img src="/img/0123456789abcdef0123456789abcdef.png"><img src="/p.png" srcset="/p1.png 1x, /p2.png 2x"></p>';
const r2 = async (id: string) => {
  const row = await env.DB.prepare('SELECT html_key FROM documents WHERE id = ?').bind(id).first<{ html_key: string }>();
  return (await env.BUCKET.get(row!.html_key))!.text();
};

describe('absolutizeLinks', () => {
  it('根相對、文件相對、srcset 補成原文網域；#錨點、絕對、mailto、/img/ 不動；&amp; 保留', async () => {
    const r = await absolutizeLinks(REL, SRC);
    expect(r.changed).toBe(4);
    expect(r.html).toContain('href="https://www.example.org/users/hilton"');
    expect(r.html).toContain('href="https://www.example.org/car-review/mercedes-benz/rel/p?x=1&amp;y=2"');
    expect(r.html).toContain('href="#s2"');
    expect(r.html).toContain('href="https://x.com/y"');
    expect(r.html).toContain('href="mailto:a@b.c"');
    // 原站自己的 /img/ 路徑（檔名不是搬圖的 32 碼 hex）照樣補成原站網址
    expect((await absolutizeLinks('<img src="/img/photo.jpg">', SRC)).html).toBe('<img src="https://www.example.org/img/photo.jpg">');
    expect(r.html).toContain('src="/img/0123456789abcdef0123456789abcdef.png"');
    expect(r.html).toContain('src="https://www.example.org/p.png" srcset="https://www.example.org/p1.png 1x, https://www.example.org/p2.png 2x"');
  });
  it('原文網址不是 http(s)、或沒有相對網址：原字串不動', async () => {
    expect(await absolutizeLinks(REL, 'mailto:reader-forwarded-email/abc')).toEqual({ html: REL, changed: 0 });
    expect(await absolutizeLinks(REL, null)).toEqual({ html: REL, changed: 0 });
    const ok = '<p><a href="https://x.com/">x</a></p>';
    expect(await absolutizeLinks(ok, SRC)).toEqual({ html: ok, changed: 0 });
  });
});

describe('存檔就補', () => {
  it('/api/v1/save 存進 R2 的是絕對網址', async () => {
    const { id } = await saveDoc({ url: SRC + '?t=' + crypto.randomUUID(), html: REL });
    const h = await r2(id);
    expect(h).toContain('href="https://www.example.org/users/hilton"');
    expect(h).toContain('href="#s2"');
  });
  it('網頁編輯（PUT content）存回也補', async () => {
    const { id } = await saveDoc({ url: SRC + '?t=' + crypto.randomUUID(), html: '<p>x</p>' });
    const res = await api(`/api/v1/documents/${id}/content`, { method: 'PUT', json: { html: '<p><a href="/edit/link">y</a></p>' } });
    expect(res.status).toBeLessThan(300);
    expect(await r2(id)).toContain('href="https://www.example.org/edit/link"');
  });
});

describe('既有文章：fixDocLinks', () => {
  it('改 R2、不動 updated_at；重跑不再改', async () => {
    const { id } = await saveDoc({ url: SRC + '?t=' + crypto.randomUUID(), html: '<p>x</p>' });
    const row = await env.DB.prepare('SELECT html_key, updated_at FROM documents WHERE id = ?').bind(id).first<{ html_key: string; updated_at: string }>();
    await env.BUCKET.put(row!.html_key, REL); // 模擬修法上線前存的舊內容
    expect((await fixDocLinks(env, id)).changed).toBe(4);
    expect(await r2(id)).toContain('href="https://www.example.org/users/hilton"');
    const after = await env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(id).first<{ updated_at: string }>();
    expect(after!.updated_at).toBe(row!.updated_at);
    expect((await fixDocLinks(env, id)).changed).toBe(0);
    expect((await fixDocLinks(env, 'nope')).changed).toBe(0);
  });
  it('fix-all 分批排工作', async () => {
    const r = await (await api('/api/v1/links/fix-all?limit=1', { method: 'POST' })).json<{ queued: number; next: string | null }>();
    expect(r.queued).toBe(1);
    expect(r.next).toBeTruthy();
  });
});
