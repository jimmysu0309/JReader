// Readwise 相容端點（SPEC §5.2）：v3 list / update / save（重點）/ delete、v2 export
// 驗：每支端點的參數、回應形狀（欄位以 JRead popup-core / reader/*.js 實際讀的為準）、
//     排序與分頁、D1 實際狀態；export 增量「整篇替換」語意與刪除回報；結尾斜線兩種都收
// 不驗：JRead 端怎麼解讀回應（見 tests/contract/ 用 JRead 真的 popup-core 打真的 Worker）、
//       Readwise 原站的限流行為（JReader 刻意不做）、web 版 cookie 跨來源

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api, BASE, saveDoc } from './helpers';
import { defaultThumbUrl } from '../src/images';

type ListBody = { count: number; nextPageCursor: string | null; results: Record<string, any>[] };
const listJson = async (qs: string) => (await api(`/api/v3/list/?${qs}`)).json<ListBody>();

describe('GET /api/v3/list/', () => {
  it('單篇 id + withHtmlContent：回 JRead 會讀的欄位，html_content 是過濾後的 HTML', async () => {
    const { id } = await saveDoc({
      url: 'https://site.com/x', title: '標題', author: '作者', site_name: '站名', published_date: '2026-01-02',
      image_url: 'https://site.com/c.png', summary: 's', language: 'zh-TW', tags: ['JRead'],
      html: '<p>內文</p>',
    });
    const body = await listJson(`id=${id}&withHtmlContent=true`);
    expect(body.results).toHaveLength(1);
    const d = body.results[0];
    expect(d).toMatchObject({
      id, source_url: 'https://site.com/x', url: `${BASE}/core/reader/article.html?id=${id}`, title: '標題', author: '作者',
      site_name: '站名', published_date: '2026-01-02', image_url: 'https://site.com/c.png', summary: 's',
      language: 'zh-TW', location: 'new', category: 'article', reading_progress: 0, html_content: '<p>內文</p>',
    });
    expect(d.tags).toMatchObject({ jread: { name: 'JRead' } });
    expect(typeof d.created_at).toBe('string');
    expect(typeof d.updated_at).toBe('string');
  });

  it('中英字數分開回傳（cjk_char_count / latin_word_count），word_count＝兩者相加', async () => {
    const { id } = await saveDoc({ html: '<p>中文內容 with English words</p>' });
    const d = (await listJson(`id=${id}`)).results[0];
    expect(d).toMatchObject({ cjk_char_count: 4, latin_word_count: 3, word_count: 7 });
  });

  it('0003 之前存的文件（字數欄位是 NULL）：查單篇時從內文補算並寫回', async () => {
    const { id } = await saveDoc({ html: '<p>舊文件 old doc</p>' });
    await env.DB.prepare('UPDATE documents SET cjk_chars = NULL, latin_words = NULL, word_count = NULL WHERE id = ?').bind(id).run();
    const d = (await listJson(`id=${id}`)).results[0];
    expect(d).toMatchObject({ cjk_char_count: 3, latin_word_count: 2, word_count: 5 });
    const row = await env.DB.prepare('SELECT cjk_chars, latin_words FROM documents WHERE id = ?').bind(id).first();
    expect(row).toEqual({ cjk_chars: 3, latin_words: 2 });
  });

  it('沒縮圖的文章：image_url 回預設縮圖（D1 維持 NULL）', async () => {
    const { id } = await saveDoc({ html: '<p>x</p>' });
    const d = (await listJson(`id=${id}`)).results[0];
    expect(d.image_url).toBe(`${BASE}/img/0123456789abcdef0123456789abcdef.jpg`);
    const row = await env.DB.prepare('SELECT image_url FROM documents WHERE id = ?').bind(id).first();
    expect(row).toEqual({ image_url: null });
  });

  it('沒設 DEFAULT_THUMB：不補預設縮圖；設成完整網址就照用', async () => {
    expect(defaultThumbUrl({ ...env, DEFAULT_THUMB: undefined }, BASE)).toBeNull();
    expect(defaultThumbUrl({ ...env, DEFAULT_THUMB: ' ' }, BASE)).toBeNull();
    expect(defaultThumbUrl({ ...env, DEFAULT_THUMB: '/img/a.jpg' }, BASE)).toBe(`${BASE}/img/a.jpg`);
    expect(defaultThumbUrl({ ...env, DEFAULT_THUMB: 'https://cdn.example.com/t.png' }, BASE)).toBe('https://cdn.example.com/t.png');
  });

  it('每篇都帶 default_image_url（有縮圖的也帶：圖失效時 JRead 換成這張）', async () => {
    const { id } = await saveDoc({ html: '<p>x</p>', image_url: 'http://dead.invalid/c.png' });
    const d = (await listJson(`id=${id}`)).results[0];
    expect(d.image_url).toBe('http://dead.invalid/c.png');
    expect(d.default_image_url).toBe(`${BASE}/img/0123456789abcdef0123456789abcdef.jpg`);
  });

  it('沒帶 withHtmlContent：不回 html_content', async () => {
    const { id } = await saveDoc();
    const d = (await listJson(`id=${id}`)).results[0];
    expect(d).not.toHaveProperty('html_content');
  });

  it('location 篩選；shortlist 對應 later；feed 回空', async () => {
    const a = await saveDoc({ location: 'later' });
    const later = await listJson('location=later');
    expect(later.results.map((d) => d.id)).toContain(a.id);
    expect(later.results.every((d) => d.location === 'later')).toBe(true);
    expect((await listJson('location=shortlist')).results.map((d) => d.id)).toContain(a.id);
    expect((await listJson('location=feed')).results).toEqual([]);
  });

  it('tag 篩選不分大小寫（JRead 送小寫 jread）', async () => {
    const a = await saveDoc({ tags: ['JRead'] });
    const b = await saveDoc({ tags: ['other'] });
    const ids = (await listJson('tag=jread')).results.map((d) => d.id);
    expect(ids).toContain(a.id);
    expect(ids).not.toContain(b.id);
  });

  it('依 updated_at 新到舊；每頁 100 筆；nextPageCursor 翻得完且不重複', async () => {
    const stmts = [];
    for (let i = 0; i < 205; i++) {
      const ts = new Date(Date.UTC(2020, 0, 1, 0, 0, i)).toISOString();
      stmts.push(env.DB.prepare(`INSERT INTO documents (id, url, url_norm, location, status, created_at, updated_at)
        VALUES (?, ?, ?, 'archive', 'ready', ?, ?)`).bind(`p${String(i).padStart(4, '0')}`, `https://p.com/${i}`, `https://p.com/${i}`, ts, ts));
    }
    await env.DB.batch(stmts);
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const body: ListBody = await listJson(`location=archive${cursor ? `&pageCursor=${cursor}` : ''}`);
      expect(body.count).toBe(205);
      expect(body.results.length).toBeLessThanOrEqual(100);
      seen.push(...body.results.map((d) => d.id));
      cursor = body.nextPageCursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(205);
    expect(new Set(seen).size).toBe(205);
    expect(seen[0]).toBe('p0204');
    expect(seen[204]).toBe('p0000');
  });

  it('壞掉的 pageCursor：400', async () => {
    expect((await api('/api/v3/list/?pageCursor=zzz')).status).toBe(400);
  });
});

describe('GET /api/v3/list/?in_progress=true（Progress 分頁）', () => {
  const setProgress = (id: string, v: number) => api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { reading_progress: v } });

  it('進度只收數字或數字字串：空字串、陣列、布林、null 都 400（Number 轉出來是 0，不擋會把進度歸零）', async () => {
    const a = await saveDoc();
    expect((await setProgress(a.id, 0.4)).status).toBe(200);
    for (const bad of ['', '  ', [], [0.5], true, null, 'abc', 1.5]) {
      expect((await api(`/api/v3/update/${a.id}/`, { method: 'PATCH', json: { reading_progress: bad } })).status).toBe(400);
    }
    expect((await api(`/api/v3/update/${a.id}/`, { method: 'PATCH', json: { reading_progress: '0.6' } })).status).toBe(200);
    const row = await env.DB.prepare('SELECT reading_progress FROM documents WHERE id = ?').bind(a.id).first<{ reading_progress: number }>();
    expect(row!.reading_progress).toBe(0.6);
  });

  it('寫進度會記 last_read_at（回成 last_opened_at）；只列打開過、沒讀完的（從沒打開的不列；封存的也列，2026-11-25；封存的讀完也列，2026-11-28），最近讀的在前', async () => {
    const a = await saveDoc();
    const b = await saveDoc();
    const done = await saveDoc();
    const archived = await saveDoc();
    const archivedDone = await saveDoc();
    const archivedUnread = await saveDoc();
    const unread = await saveDoc();
    await setProgress(a.id, 0.3);
    await new Promise((r) => setTimeout(r, 5));
    await setProgress(b.id, 0.5);
    await setProgress(done.id, 0.99);
    await setProgress(archived.id, 0.4);
    await setProgress(archivedDone.id, 1);
    for (const x of [archived.id, archivedDone.id, archivedUnread.id]) {
      await api(`/api/v3/update/${x}/`, { method: 'PATCH', json: { location: 'archive' } });
    }
    const body = await listJson('in_progress=true');
    const ids = body.results.map((d) => d.id);
    expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
    expect(ids).toContain(a.id);
    expect(ids).toContain(archived.id);
    expect(ids).toContain(archivedDone.id);
    expect(body.results.find((d) => d.id === archived.id)!.location).toBe('archive');
    // Inbox / Later 讀完的、從沒打開過的（含封存的）不列
    for (const x of [done.id, unread.id, archivedUnread.id]) expect(ids).not.toContain(x);
    expect(typeof body.results.find((d) => d.id === b.id)!.last_opened_at).toBe('string');
    expect((await listJson(`id=${unread.id}`)).results[0].last_opened_at).toBeNull();
  });

  it('opened: true（剛打開）：只更新最後閱讀時間、不動 updated_at；讀到一半的就排到 Progress 最前面', async () => {
    const a = await saveDoc();
    const b = await saveDoc();
    await setProgress(a.id, 0.2);
    await new Promise((r) => setTimeout(r, 5));
    await setProgress(b.id, 0.3);
    let ids = (await listJson('in_progress=true')).results.map((d) => d.id);
    expect(ids.indexOf(b.id)).toBeLessThan(ids.indexOf(a.id));
    const before = await env.DB.prepare('SELECT updated_at, reading_progress FROM documents WHERE id = ?').bind(a.id).first<Record<string, unknown>>();
    await new Promise((r) => setTimeout(r, 5));
    const res = await api(`/api/v3/update/${a.id}/`, { method: 'PATCH', json: { opened: true } });
    expect(res.status).toBe(200);
    ids = (await listJson('in_progress=true')).results.map((d) => d.id);
    expect(ids.indexOf(a.id)).toBeLessThan(ids.indexOf(b.id));
    const after = await env.DB.prepare('SELECT updated_at, reading_progress FROM documents WHERE id = ?').bind(a.id).first<Record<string, unknown>>();
    expect(after).toEqual(before);
  });

  it('opened：進度 0 的打開了也進 Progress、排最前面（剛看過的就要看得到）；opened 只收 true', async () => {
    const c = await saveDoc();
    await api(`/api/v3/update/${c.id}/`, { method: 'PATCH', json: { opened: true } });
    expect((await listJson('in_progress=true')).results[0].id).toBe(c.id);
    expect((await listJson(`id=${c.id}`)).results[0].last_opened_at).toBeTruthy();
    expect((await api(`/api/v3/update/${c.id}/`, { method: 'PATCH', json: { opened: 'yes' } })).status).toBe(400);
  });

  it('最多 100 篇（2026-11-28）：只給最近讀的 100 篇、count 不超過 100、沒有下一頁游標；帶游標來回空的', async () => {
    const stmts = [];
    for (let i = 0; i < 130; i++) {
      const ts = new Date(Date.UTC(2021, 0, 1, 0, 0, i)).toISOString();
      stmts.push(env.DB.prepare(`INSERT INTO documents (id, url, url_norm, location, status, reading_progress, last_read_at, created_at, updated_at)
        VALUES (?, ?, ?, 'later', 'ready', 0.5, ?, '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`)
        .bind(`rp${String(i).padStart(3, '0')}`, `https://rp.com/${i}`, `https://rp.com/${i}`, ts));
    }
    await env.DB.batch(stmts);
    const body: ListBody = await listJson('in_progress=true&location=later');
    const rp = body.results.map((d) => d.id).filter((x) => x.startsWith('rp'));
    expect(body.results).toHaveLength(100);
    expect(body.count).toBe(100);
    expect(body.nextPageCursor).toBeNull();
    expect(rp[0]).toBe('rp129');
    expect(rp[99]).toBe('rp030');
    const more: ListBody = await listJson('in_progress=true&location=later&pageCursor=x');
    expect(more.results).toHaveLength(0);
    // 其他清單照舊每頁 100 篇、有下一頁
    expect((await listJson('location=later')).nextPageCursor).toBeTruthy();
  });
});

describe('PATCH /api/v3/update/:id/', () => {
  it('location：搬資料夾、更新 last_moved_at / updated_at，回 { id, url }', async () => {
    const { id } = await saveDoc();
    const before = await env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(id).first<{ updated_at: string }>();
    await new Promise((r) => setTimeout(r, 5));
    const r = await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { location: 'archive' } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id, url: `${BASE}/core/reader/article.html?id=${id}` });
    const row = await env.DB.prepare('SELECT location, updated_at, last_moved_at FROM documents WHERE id = ?').bind(id).first<Record<string, string>>();
    expect(row!.location).toBe('archive');
    expect(row!.updated_at > before!.updated_at).toBe(true);
    expect(row!.last_moved_at).toBe(row!.updated_at);
  });

  it('reading_progress：寫入 0–1，可以往回寫', async () => {
    const { id } = await saveDoc();
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { reading_progress: 0.03 } });
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { reading_progress: 0.02 } });
    expect((await listJson(`id=${id}`)).results[0].reading_progress).toBe(0.02);
  });

  it('不合法的值、空 body：400；文件不存在：404', async () => {
    const { id } = await saveDoc();
    for (const json of [{ reading_progress: 1.5 }, { reading_progress: 'x' }, { location: 'feed' }, {}]) {
      expect((await api(`/api/v3/update/${id}/`, { method: 'PATCH', json })).status).toBe(400);
    }
    expect((await api('/api/v3/update/nope/', { method: 'PATCH', json: { location: 'archive' } })).status).toBe(404);
  });
});

describe('文章筆記（PATCH notes）', () => {
  it('寫入、list 讀回；不動 updated_at；空字串清掉；型別不對 / 太長 400', async () => {
    const { id } = await saveDoc();
    const before = await env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(id).first<{ updated_at: string }>();
    await new Promise((r) => setTimeout(r, 5));
    expect((await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: '出處：影響雜誌\n第二行' } })).status).toBe(200);
    expect((await listJson(`id=${id}`)).results[0].notes).toBe('出處：影響雜誌\n第二行');
    const after = await env.DB.prepare('SELECT updated_at FROM documents WHERE id = ?').bind(id).first<{ updated_at: string }>();
    expect(after!.updated_at).toBe(before!.updated_at);
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: '   ' } });
    expect((await listJson(`id=${id}`)).results[0].notes).toBe('');
    expect((await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: 5 } })).status).toBe(400);
    expect((await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: 'x'.repeat(20001) } })).status).toBe(400);
  });

  it('筆記進搜尋索引：搜筆記裡的字找得到這篇', async () => {
    const { id } = await saveDoc({ html: '<p>內文沒有那個詞</p>' });
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: '記一下：穿山甲' } });
    const r = await (await api(`/api/v1/search?q=${encodeURIComponent('穿山甲')}`)).json<{ results: { id: string }[] }>();
    expect(r.results.map((d) => d.id)).toContain(id);
  });
});

describe('POST /api/v3/save/（重點）', () => {
  it('有 parent_id：201 { id }，position 是純文字中的字元位置', async () => {
    const { id } = await saveDoc({ html: '<p>第一段文字。Hello world.</p><p>第二段 second paragraph.</p>' });
    const r = await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '第二段 second', saved_using: 'JRead' } });
    expect(r.status).toBe(201);
    const { id: hid } = await r.json<{ id: string }>();
    const h = await env.DB.prepare('SELECT * FROM highlights WHERE id = ?').bind(hid).first<Record<string, unknown>>();
    expect(h).toMatchObject({ doc_id: id, text: '第二段 second', orphaned: 0 });
    expect(h!.position).toBe('\n第一段文字。Hello world.\n\n第二段'.indexOf('第二段'));
  });

  it('跨段落用換行分隔的文字也找得到', async () => {
    const { id } = await saveDoc({ html: '<p>first para end.</p><p>Second para start</p>' });
    const r = await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'para end.\n\nSecond para' } });
    const { id: hid } = await r.json<{ id: string }>();
    const h = await env.DB.prepare('SELECT position FROM highlights WHERE id = ?').bind(hid).first<{ position: number }>();
    expect(h!.position).not.toBeNull();
  });

  it('同一段文字重送：回既有那筆（200），不重複建立', async () => {
    const { id } = await saveDoc();
    const a = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'Hello world' } })).json<{ id: string }>();
    const r = await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'hello  world' } });
    expect(r.status).toBe(200);
    expect((await r.json<{ id: string }>()).id).toBe(a.id);
  });

  // JRead review 2026-12-03 E-11：同一段字出現好幾次
  const REPEAT = '<p>生成式 AI 的第一段。</p><p>這裡再談生成式 AI 一次。</p><p>最後又提到生成式 AI。</p>';
  const posOf = async (hid: string) => (await env.DB.prepare('SELECT position FROM highlights WHERE id = ?').bind(hid).first<{ position: number | null }>())!.position;

  it('帶 occurrence：定位在那一處、回應帶 position；同一處重送回既有那筆，別處另建一筆', async () => {
    const { id } = await saveDoc({ html: REPEAT });
    const save = (occurrence?: number) => api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '生成式 AI', ...(occurrence == null ? {} : { occurrence, occurrence_total: 3 }) } });
    const r3 = await save(2);
    expect(r3.status).toBe(201);
    const h3 = await r3.json<{ id: string; position: number }>();
    const r1 = await save(0);
    expect(r1.status).toBe(201);
    const h1 = await r1.json<{ id: string; position: number }>();
    expect(h1.id).not.toBe(h3.id);
    expect(h1.position).toBeLessThan(h3.position);
    expect(await posOf(h3.id)).toBe(h3.position);
    const again = await save(2);
    expect(again.status).toBe(200);
    expect((await again.json<{ id: string }>()).id).toBe(h3.id);
    const mid = await save(1);
    expect(mid.status).toBe(201);
    const hm = await mid.json<{ position: number }>();
    expect(hm.position).toBeGreaterThan(h1.position);
    expect(hm.position).toBeLessThan(h3.position);
  });

  it('occurrence 超出範圍夾到最後一處；兩邊數到的處數不同按比例換算；沒帶 occurrence 照舊回同文字的既有那筆', async () => {
    const { id } = await saveDoc({ html: REPEAT });
    const post = (extra: Record<string, unknown>) => api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '生成式 AI', ...extra } });
    const last = await (await post({ occurrence: 9, occurrence_total: 3 })).json<{ id: string; position: number }>();
    const first = await (await post({ occurrence: 0, occurrence_total: 3 })).json<{ id: string; position: number }>();
    expect(last.position).toBeGreaterThan(first.position);
    // JRead 那邊數到 5 處、畫的是最後一處（4）→ 伺服器 3 處裡的最後一處＝既有那筆
    const scaled = await post({ occurrence: 4, occurrence_total: 5 });
    expect(scaled.status).toBe(200);
    expect((await scaled.json<{ id: string }>()).id).toBe(last.id);
    const legacy = await post({});
    expect(legacy.status).toBe(200);
    expect([first.id, last.id]).toContain((await legacy.json<{ id: string }>()).id);
    // 亂七八糟的值當沒帶
    expect((await post({ occurrence: -1 })).status).toBe(200);
    expect((await post({ occurrence: '2' })).status).toBe(200);
  });

  it('沒有 parent_id：400 並引導改用 /api/v1/save；空內容 400；文件不存在 404', async () => {
    const r = await api('/api/v3/save/', { method: 'POST', json: { url: 'https://e.com', html: '<p>x</p>' } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(await r.json())).toContain('/api/v1/save');
    const { id } = await saveDoc();
    expect((await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: '  ' } })).status).toBe(400);
    expect((await api('/api/v3/save/', { method: 'POST', json: { parent_id: 'nope', content: 'x' } })).status).toBe(404);
  });
});

describe('DELETE /api/v3/delete/:id/', () => {
  it('重點：軟刪除（deleted_at），204；再刪一次 404', async () => {
    const { id } = await saveDoc();
    const { id: hid } = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'Hello' } })).json<{ id: string }>();
    expect((await api(`/api/v3/delete/${hid}/`, { method: 'DELETE' })).status).toBe(204);
    const h = await env.DB.prepare('SELECT deleted_at FROM highlights WHERE id = ?').bind(hid).first<{ deleted_at: string }>();
    expect(h!.deleted_at).toBeTruthy();
    expect((await api(`/api/v3/delete/${hid}/`, { method: 'DELETE' })).status).toBe(404);
  });

  it('文件：刪 D1 列、標籤、R2 HTML，底下的重點軟刪除', async () => {
    const { id } = await saveDoc({ tags: ['t'] });
    await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'Hello' } });
    expect((await api(`/api/v3/delete/${id}/`, { method: 'DELETE' })).status).toBe(204);
    expect(await env.DB.prepare('SELECT 1 FROM documents WHERE id = ?').bind(id).first()).toBeNull();
    expect(await env.DB.prepare('SELECT 1 FROM document_tags WHERE doc_id = ?').bind(id).first()).toBeNull();
    expect(await env.BUCKET.get(`html/${id}.html`)).toBeNull();
    const h = await env.DB.prepare('SELECT deleted_at FROM highlights WHERE doc_id = ?').bind(id).first<{ deleted_at: string }>();
    expect(h!.deleted_at).toBeTruthy();
  });

  it('找不到：404（JRead 當成已刪除）', async () => {
    expect((await api('/api/v3/delete/nope/', { method: 'DELETE' })).status).toBe(404);
  });
});

describe('GET /api/v2/export/', () => {
  type ExportBody = { nextPageCursor: string | null; results: { external_id: string; is_deleted: boolean; highlights: Record<string, any>[] }[] };
  const exp = async (qs = '') => (await api(`/api/v2/export/${qs ? `?${qs}` : ''}`)).json<ExportBody>();

  it('全量：每篇文件一筆，highlights 帶 external_id / text / location(offset) / is_deleted；不含已刪除', async () => {
    const { id } = await saveDoc();
    const keep = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'Hello world' } })).json<{ id: string }>();
    const gone = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'second paragraph' } })).json<{ id: string }>();
    await api(`/api/v3/delete/${gone.id}/`, { method: 'DELETE' });
    const book = (await exp()).results.find((b) => b.external_id === id)!;
    expect(book.is_deleted).toBe(false);
    expect(book.highlights.map((h) => h.external_id)).toEqual([keep.id]);
    expect(book.highlights[0]).toMatchObject({ text: 'Hello world', location_type: 'offset', is_deleted: false });
    expect(typeof book.highlights[0].location).toBe('number');
  });

  it('增量 updatedAfter + includeDeleted：只回有變動的文件，但回該篇全部重點（含已刪除）', async () => {
    const a = await saveDoc();
    const b = await saveDoc();
    const a1 = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: a.id, content: 'Hello' } })).json<{ id: string }>();
    await api('/api/v3/save/', { method: 'POST', json: { parent_id: b.id, content: 'Hello' } });
    await new Promise((r) => setTimeout(r, 5));
    const since = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 5));
    const a2 = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: a.id, content: 'second' } })).json<{ id: string }>();
    await api(`/api/v3/delete/${a2.id}/`, { method: 'DELETE' });

    const body = await exp(`updatedAfter=${encodeURIComponent(since)}&includeDeleted=true`);
    expect(body.results.map((r) => r.external_id)).toEqual([a.id]);
    const hs = body.results[0].highlights;
    expect(hs.map((h) => [h.external_id, h.is_deleted]).sort()).toEqual([[a1.id, false], [a2.id, true]].sort());
  });

  it('文件被刪：增量回 is_deleted 的 book，重點都標刪除', async () => {
    const { id } = await saveDoc();
    await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'Hello' } });
    const since = new Date(Date.now() - 1000).toISOString();
    await api(`/api/v3/delete/${id}/`, { method: 'DELETE' });
    const book = (await exp(`updatedAfter=${encodeURIComponent(since)}&includeDeleted=true`)).results.find((b) => b.external_id === id)!;
    expect(book.is_deleted).toBe(true);
    expect(book.highlights.every((h) => h.is_deleted)).toBe(true);
  });

  it('分頁：每頁 100 篇，nextPageCursor 翻完', async () => {
    const stmts = [];
    const ts = new Date().toISOString();
    for (let i = 0; i < 150; i++) {
      stmts.push(env.DB.prepare('INSERT INTO highlights (id, doc_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .bind(`h${i}`, `zdoc${String(i).padStart(3, '0')}`, 'x', ts, ts));
    }
    await env.DB.batch(stmts);
    // 同一檔前面的測試也留有重點，所以只看 zdoc*：全部翻完、每頁 ≤ 100、不重複
    const p1 = await exp();
    expect(p1.results).toHaveLength(100);
    expect(p1.nextPageCursor).toBeTruthy();
    const all = [...p1.results];
    let cursor = p1.nextPageCursor;
    while (cursor) {
      const p = await exp(`pageCursor=${cursor}`);
      expect(p.results.length).toBeLessThanOrEqual(100);
      all.push(...p.results);
      cursor = p.nextPageCursor;
    }
    const z = all.map((b) => b.external_id).filter((id) => id.startsWith('zdoc'));
    expect(z).toHaveLength(150);
    expect(new Set(all.map((b) => b.external_id)).size).toBe(all.length);
  });

  it('book 帶文章資訊（JRead 重點頁）：標題、作者、網站、摘要、發布日期、文章筆記、存入時間；在垃圾桶的帶 trashed_at', async () => {
    const { id } = await saveDoc({ title: '標題', author: '作者', site_name: '網站', summary: '摘要一段', published_date: '2026-11-30' });
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: '我的筆記' } });
    await api('/api/v3/save/', { method: 'POST', json: { parent_id: id, content: 'Hello world' } });
    let book: Record<string, any> = (await exp()).results.find((b) => b.external_id === id)!;
    expect(book).toMatchObject({ title: '標題', author: '作者', site_name: '網站', summary: '摘要一段', document_note: '我的筆記', trashed_at: null });
    expect(String(book.published_date)).toContain('2026-11-30');
    expect(typeof book.saved_at).toBe('string');
    expect(book.reader_url).toBe(`${BASE}/core/reader/article.html?id=${id}`);
    expect(book.highlights[0].highlighted_at).toBeTruthy();
    await api(`/api/v1/documents/${id}/trash`, { method: 'POST' });
    book = (await exp()).results.find((b) => b.external_id === id)!;
    expect(typeof book.trashed_at).toBe('string');
    expect(book.is_deleted).toBe(false);
  });

  it('updatedAfter 格式不對：400', async () => {
    expect((await api('/api/v2/export/?updatedAfter=garbage')).status).toBe(400);
  });
});
