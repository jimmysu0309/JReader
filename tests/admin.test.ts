// 管理頁（src/admin.ts）與備份 zip（src/zip.ts）
// 驗：/admin（與別名 /dashboard）要登入、顯示自己帳號的數字（管理員另有系統區塊與帳號表）；一般帳號進不了帳號管理、只能看自己的 token 頁；
//     新增帳號（同源表單）當場顯示 token 且能用；別的網站送表單 403；撤銷 token、停用 / 啟用、改名稱與 email（email 不重複、
//     不能用 owner 的）、刪除（有文章拒絕、空帳號可刪）、owner 不能停用；
//     備份 zip：格式正確（中央目錄、CRC、deflate 解得開）、內容是自己帳號的文章 / 重點 / HTML / 目錄頁 / 圖片（只有自己文章引用的）、
//     images=0 只要文字；prefetchOrdered（備份時同時先抓後面的 R2 物件）順序不變、同時數與暫存 bytes 不超過上限、失敗照樣丟出；
//     一般帳號不能下載別人的、管理員可以
// 不驗：頁面視覺（看截圖）、zip64（> 4GB / > 65535 檔，本機用真實 7GB 資料 unzip -t 另外驗）、真實大量資料下 zip 的時間與 CPU（本機 wrangler dev 另外量）、Access 原則加 email（部署設定）

import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { crc32 } from '../src/zip';
import { createToken, prefetchOrdered, whenCell } from '../src/admin';
import { api, BASE, saveDoc } from './helpers';

async function newUser(name = 'Alice', role: 'user' | 'admin' = 'user') {
  const id = 'u' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  await env.DB.prepare('INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)').bind(id, name, role, new Date().toISOString()).run();
  return { id, token: await createToken(env, id, 'test') };
}
const SAME = { Origin: BASE };
const post = (path: string, form: Record<string, string>, token?: string, headers: Record<string, string> = SAME) =>
  api(path, { method: 'POST', token, headers, body: new URLSearchParams(form), redirect: 'manual' });
const tokenIn = (html: string) => /data-copy="([A-Za-z0-9_-]{43})"/.exec(html)?.[1] ?? null;

// 讀 zip：中央目錄 → 每個檔案解壓（deflate-raw）並核對 CRC
async function readZip(buf: ArrayBuffer): Promise<Map<string, string>> {
  const v = new DataView(buf);
  const u8 = new Uint8Array(buf);
  let eocd = buf.byteLength - 22;
  while (eocd >= 0 && v.getUint32(eocd, true) !== 0x06054b50) eocd--;
  expect(eocd).toBeGreaterThanOrEqual(0);
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = new Map<string, string>();
  const dec = new TextDecoder();
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(p, true)).toBe(0x02014b50);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    const csize = v.getUint32(p + 20, true);
    const nlen = v.getUint16(p + 28, true);
    const off = v.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
    expect(v.getUint32(off, true)).toBe(0x04034b50);
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    let data = u8.slice(start, start + csize);
    if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    expect(crc32(data)).toBe(crc);
    out.set(name, dec.decode(data));
    p += 46 + nlen;
  }
  return out;
}

describe('/admin 總覽', () => {
  it('沒登入 401；管理員看到自己的數字、系統、帳號表', async () => {
    expect((await api('/admin', { token: null })).status).toBe(401);
    await saveDoc({ title: '總覽測試' });
    const r = await api('/admin');
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('JReader 總覽');
    expect(html).toContain('系統');
    expect(html).toContain('近 30 天存入');
    expect(html).toContain('總覽測試');
  });
  it('一般帳號：只看自己的，沒有系統區塊；帳號管理 403；自己的 token 頁 200、別人的 403', async () => {
    const b = await newUser('乙');
    await saveDoc({ title: '乙的文章' }, b.token);
    const html = await (await api('/admin', { token: b.token })).text();
    expect(html).toContain('乙的文章');
    expect(html).not.toContain('總覽測試');
    expect(html).not.toContain('<h2>系統</h2>');
    expect((await api('/admin/users', { token: b.token })).status).toBe(403);
    expect((await api(`/admin/users/${b.id}`, { token: b.token })).status).toBe(200);
    expect((await api('/admin/users/owner', { token: b.token })).status).toBe(403);
  });
  it('/dashboard＝/admin 總覽：沒登入 401、一般帳號看自己的、分享網域 404', async () => {
    expect((await api('/dashboard', { token: null })).status).toBe(401);
    const b = await newUser('丙');
    await saveDoc({ title: '丙的文章' }, b.token);
    const r = await api('/dashboard', { token: b.token });
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain('丙的文章');
    expect(html).not.toContain('<h2>系統</h2>');
    expect(html).toContain('<a href="/dashboard">總覽</a>');
    expect((await api('/dashboard/x', { token: b.token })).status).not.toBe(200);
    expect((await SELF.fetch('https://share.jread.test/dashboard')).status).toBe(404);
  });
});

describe('帳號管理', () => {
  it('新增帳號：顯示一次 token、能用；別的網站送表單 403', async () => {
    expect((await post('/admin/users', { name: 'X' }, undefined, { Origin: 'https://evil.example' })).status).toBe(403);
    // Origin: null（管理頁 no-referrer）只認 Sec-Fetch-Site: same-origin（2026-11-26 dashboard 停止分享 Forbidden 同一個根因）
    expect((await post('/admin/users', { name: 'X' }, undefined, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403);
    const r = await post('/admin/users', { name: '丙', email: 'bing@example.com' });
    expect(r.status).toBe(200);
    const token = tokenIn(await r.text());
    expect(token).toBeTruthy();
    expect((await api('/api/v1/auth', { token: token! })).status).toBe(204);
    // 同一個 email 不能再建；owner 的 email 不能用
    expect(await (await post('/admin/users', { name: '丙2', email: 'BING@example.com' })).text()).toContain('已經有帳號');
    expect(await (await post('/admin/users', { name: 'X', email: 'me@example.com' })).text()).toContain('管理員（owner）');
  });

  it('一般帳號可以替自己產生 / 撤銷 token；不能停用自己', async () => {
    const b = await newUser();
    const r = await post(`/admin/users/${b.id}/tokens`, { label: 'iPhone' }, b.token);
    const t2 = tokenIn(await r.text());
    expect((await api('/api/v1/auth', { token: t2! })).status).toBe(204);
    const tid = (await env.DB.prepare("SELECT id FROM api_tokens WHERE user_id = ? AND label = 'iPhone'").bind(b.id).first<{ id: string }>())!.id;
    expect((await post(`/admin/users/${b.id}/tokens/${tid}/revoke`, {}, b.token)).status).toBe(303);
    expect((await api('/api/v1/auth', { token: t2! })).status).toBe(401);
    expect((await post(`/admin/users/${b.id}/disable`, {}, b.token)).status).toBe(403);
    expect((await api('/api/v1/auth', { token: b.token })).status).toBe(204);
  });

  it('停用 / 啟用 / 改資料 / 刪除；owner 不能停用；有文章不能刪', async () => {
    const b = await newUser();
    expect((await post(`/admin/users/${b.id}/disable`, {})).status).toBe(303);
    expect((await api('/api/v1/auth', { token: b.token })).status).toBe(401);
    expect((await post(`/admin/users/${b.id}/enable`, {})).status).toBe(303);
    expect((await api('/api/v1/auth', { token: b.token })).status).toBe(204);
    expect((await post(`/admin/users/${b.id}/update`, { name: '新名字', email: 'new@example.com' })).status).toBe(303);
    expect(await env.DB.prepare('SELECT name, email FROM users WHERE id = ?').bind(b.id).first()).toEqual({ name: '新名字', email: 'new@example.com' });
    expect(await (await post('/admin/users/owner/disable', {})).text()).toContain('不能停用');
    await saveDoc({}, b.token);
    expect(await (await post(`/admin/users/${b.id}/delete`, {})).text()).toContain('不能刪除');
    const c = await newUser();
    expect((await post(`/admin/users/${c.id}/delete`, {})).status).toBe(303);
    expect(await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(c.id).first()).toBeNull();
    expect((await api('/api/v1/auth', { token: c.token })).status).toBe(401);
  });
});

describe('prefetchOrdered', () => {
  // 每個 load 隨機延遲完成，記錄同時進行數與「已開始、還沒交出」的 bytes
  async function run(sizes: number[], opts: { max: number; budget?: number }) {
    let active = 0, maxActive = 0, held = 0, maxHeld = 0;
    const out: number[] = [];
    const gen = prefetchOrdered(sizes.map((s, i) => ({ i, s })), async (x) => {
      active++; maxActive = Math.max(maxActive, active); held += x.s; maxHeld = Math.max(maxHeld, held);
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      active--;
      return x;
    }, { ...opts, size: (x) => x.s });
    for await (const x of gen) { out.push(x.i); held -= x.s; }
    return { out, maxActive, maxHeld };
  }
  it('照原順序交出、同時數不超過 max', async () => {
    const r = await run(Array(50).fill(1), { max: 8 });
    expect(r.out).toEqual([...Array(50).keys()]);
    expect(r.maxActive).toBeLessThanOrEqual(8);
    expect(r.maxActive).toBeGreaterThan(1);
  });
  it('暫存不超過 budget；單一項目超過 budget 仍會抓', async () => {
    const r = await run([10, 10, 10, 10, 50, 10, 10], { max: 16, budget: 25 });
    expect(r.out).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(r.maxHeld).toBeLessThanOrEqual(25 + 50); // budget＋正在寫進 zip 的那一個
    const r2 = await run(Array(20).fill(10), { max: 16, budget: 25 });
    expect(r2.maxHeld).toBeLessThanOrEqual(25 + 10);
  });
  it('load 失敗時，輪到那一個才丟出', async () => {
    const got: number[] = [];
    const gen = prefetchOrdered([0, 1, 2, 3], async (i) => { if (i === 2) throw new Error('boom'); return i; }, { max: 4 });
    await expect((async () => { for await (const i of gen) got.push(i); })()).rejects.toThrow('boom');
    expect(got).toEqual([0, 1]);
  });
});

describe('下載備份 zip', () => {
  it('內容是自己的文章、重點、HTML、目錄頁；格式正確', async () => {
    const b = await newUser('丁');
    const d = await saveDoc({ title: '丁的第一篇', tags: ['讀書'], html: '<p>第一段文字。</p><img src="/img/0123456789abcdef0123456789abcdef.jpg">' }, b.token);
    await saveDoc({ title: '丁的第二篇' }, b.token);
    await api('/api/v3/save/', { token: b.token, method: 'POST', json: { parent_id: d.id, content: '第一段文字' } });
    const r = await api(`/admin/backup?user=${b.id}`, { token: b.token });
    expect(r.status).toBe(200);
    expect(r.headers.get('Content-Type')).toBe('application/zip');
    expect(r.headers.get('Content-Disposition')).toMatch(new RegExp(`JReader-${b.id}-.*\\.zip`));
    const files = await readZip(await r.arrayBuffer());
    expect([...files.keys()].sort()).toEqual(expect.arrayContaining(['README.txt', 'documents.jsonl', 'highlights.jsonl', 'index.html', 'manifest.json', `html/${d.id}.html`]));
    const docs = files.get('documents.jsonl')!.trim().split('\n').map((l) => JSON.parse(l));
    expect(docs).toHaveLength(2);
    const first = docs.find((x) => x.id === d.id);
    expect(first.tags).toEqual(['讀書']);
    expect(first.html_file).toBe(`html/${d.id}.html`);
    expect(first).not.toHaveProperty('html_key');
    expect(files.get('highlights.jsonl')!.trim().split('\n')).toHaveLength(1);
    expect(files.get(`html/${d.id}.html`)).toContain('src="../img/0123456789abcdef0123456789abcdef.jpg"'); // 含圖片：改成 zip 內的相對路徑
    expect(files.get('index.html')).toContain('丁的第二篇');
    expect(JSON.parse(files.get('manifest.json')!).counts).toEqual({ documents: 2, highlights: 1, images: 0 });
  });

  it('含圖片：這個帳號文章引用的 R2 圖片放進 img/；別人的圖不放；images=0 只要文字、HTML 補絕對網址', async () => {
    const b = await newUser('戊');
    const c = await newUser('己');
    const mine = await saveDoc({ html: '<p>x</p>' }, b.token);
    const other = await saveDoc({ html: '<p>y</p>' }, c.token);
    const pic = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
    const k1 = `img/t${crypto.randomUUID().replace(/-/g, '')}.png`;
    const k2 = `img/t${crypto.randomUUID().replace(/-/g, '')}.png`;
    for (const [k, doc] of [[k1, mine.id], [k2, other.id]]) {
      await env.BUCKET.put(k, pic);
      await env.DB.batch([
        env.DB.prepare("INSERT INTO images (r2_key, original_url, doc_id, status, bytes, attempts) VALUES (?, ?, ?, 'ready', 9, 1)").bind(k, `https://ex.com/${k}`, doc),
        env.DB.prepare('INSERT INTO image_refs (doc_id, r2_key) VALUES (?, ?)').bind(doc, k),
      ]);
    }
    const page = await (await api(`/admin/users/${b.id}`, { token: b.token })).text();
    expect(page).toContain('含 1 張圖片');
    const files = await readZip(await (await api(`/admin/backup?user=${b.id}`, { token: b.token })).arrayBuffer());
    expect(files.has(k1)).toBe(true);
    expect(files.has(k2)).toBe(false);
    expect(JSON.parse(files.get('manifest.json')!).counts.images).toBe(1);
    const r = await api(`/admin/backup?user=${b.id}&images=0`, { token: b.token });
    expect(r.headers.get('Content-Disposition')).toContain('-text.zip');
    const text = await readZip(await r.arrayBuffer());
    expect([...text.keys()].some((k) => k.startsWith('img/'))).toBe(false);
    expect(text.get('README.txt')).toContain('不含：圖片檔');
  });
  it('一般帳號不能下載別人的；管理員可以', async () => {
    const b = await newUser();
    const c = await newUser();
    expect((await api(`/admin/backup?user=${c.id}`, { token: b.token })).status).toBe(403);
    expect((await api(`/admin/backup?user=${c.id}`)).status).toBe(200);
    // 空帳號也是合法的 zip
    const files = await readZip(await (await api(`/admin/backup?user=${c.id}`)).arrayBuffer());
    expect(files.get('documents.jsonl')).toBe('');
  });
});

// 2027-01-02：總覽「最近存入」的日期欄——手機上一個日期折成三行（Jimmy 裁定：窄螢幕短寫法＋不折行）
describe('總覽頁日期欄 whenCell', () => {
  it('完整與短寫法各一份（CSS 依寬度切換），時區照 fmtDate 的台灣時間', () => {
    const h = whenCell('2026-12-29T18:05:00Z'); // 台灣 12-30 02:05
    expect(h).toContain('<span class="d-long">2026-12-30 02:05</span>');
    expect(h).toContain('<span class="d-short" title="2026-12-30 02:05">12/30</span>');
    expect(whenCell('2026-01-05T00:00:00Z')).toContain('>1/5</span>');
  });
  it('沒有日期或不是日期：原樣的「—」，不出兩份', () => {
    expect(whenCell(null)).toBe('—');
    expect(whenCell('not a date')).toBe('—');
  });
});
