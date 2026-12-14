// POST /api/v1/import（tools/import-readwise 專用）
// 驗：保留 Readwise id / 時間戳（含 last_opened_at → last_read_at）/ location / 進度 / 標籤；raindrop_state = skip；
//     重跑匯入只補空欄位、不蓋掉 JReader 裡的修改（資料夾 / 進度 / 標籤 / 筆記 / 最後閱讀時間 / 清空的筆記）、
//     刪掉的重點不復活；網址重複的文件回報 duplicates 不覆蓋；重點沒給 position 時
//     伺服器自己算、找不到標 orphaned；文件不存在的重點列進 missing_doc
//     sync（切換前最後同步）：資料夾 / 進度哪邊晚改用哪邊、標籤 / 筆記不同只列出、Readwise 刪掉的重點跟著刪
//     （JReader 之後動過的不刪）
// 不驗：匯入腳本怎麼從 Readwise 抓資料（tools/import-readwise 另有 count 實跑）、
//       圖片鏡像（第 2 階段）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { api } from './helpers';

const doc = (over: Record<string, unknown> = {}) => ({
  id: '01rwdoc000000000000000000a', url: 'https://old.com/post', title: 'Old', author: 'A', site_name: 'old.com',
  location: 'shortlist', reading_progress: 0.5, html: '<p>Imported body text here.</p>', tags: ['jread', 'x'],
  created_at: '2025-01-01T00:00:00Z', updated_at: '2025-02-01T00:00:00Z', last_moved_at: '2025-01-15T00:00:00Z',
  last_opened_at: '2025-01-20T00:00:00Z', notes: 'The Outpost', ...over,
});

describe('POST /api/v1/import', () => {
  it('文件：保留 id、時間、location（shortlist→later）、進度、標籤；source / raindrop_state 標成匯入', async () => {
    const r = await api('/api/v1/import', { method: 'POST', json: { documents: [doc()] } });
    expect(await r.json()).toMatchObject({ documents: { imported: 1, duplicates: [] } });
    const row = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind('01rwdoc000000000000000000a').first<Record<string, unknown>>();
    expect(row).toMatchObject({
      location: 'later', reading_progress: 0.5, created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-02-01T00:00:00.000Z',
      source: 'readwise-import', raindrop_state: 'skip', status: 'ready', cjk_chars: 0, latin_words: 4, word_count: 4,
      last_read_at: '2025-01-20T00:00:00.000Z', notes: 'The Outpost',
    });
    const list = await (await api('/api/v3/list/?id=01rwdoc000000000000000000a&withHtmlContent=true')).json<{ results: any[] }>();
    expect(list.results[0].html_content).toBe('<p>Imported body text here.</p>');
    expect(Object.keys(list.results[0].tags).sort()).toEqual(['jread', 'x']);
  });

  it('重跑匯入不蓋掉 JReader 裡的修改：資料夾、進度、標籤、筆記、最後閱讀時間都留著；只補空欄位', async () => {
    const id = '01rwdoc000000000000000000b';
    const first = doc({ id, url: 'https://old.com/b', title: 'Old', summary: undefined, notes: undefined, last_opened_at: undefined });
    await api('/api/v1/import', { method: 'POST', json: { documents: [first] } });
    // 在 JReader 裡改：搬資料夾、讀進度（會記 last_read_at）、改標籤、寫筆記
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { location: 'archive', reading_progress: 0.7, notes: '我的筆記' } });
    await api(`/api/v1/documents/${id}/tags`, { method: 'PUT', json: { tags: ['我加的'] } });
    const mine = await env.DB.prepare('SELECT location, reading_progress, notes, last_read_at FROM documents WHERE id = ?').bind(id).first();
    // 重跑：Readwise 的舊資料（另一個標題、資料夾、進度、標籤、筆記），外加原本沒有的摘要
    const r = await api('/api/v1/import', { method: 'POST', json: { documents: [doc({ id, url: 'https://old.com/b', title: 'New', summary: '補上的摘要', notes: 'Readwise 的筆記', location: 'new', reading_progress: 0.1, tags: ['readwise'], last_opened_at: '2020-01-01T00:00:00Z' })] } });
    expect(await r.json()).toMatchObject({ documents: { imported: 0, filled: 1 } });
    const after = await env.DB.prepare('SELECT title, summary, location, reading_progress, notes, last_read_at FROM documents WHERE id = ?').bind(id).first();
    expect(after).toEqual({ title: 'Old', summary: '補上的摘要', ...mine });
    const tags = await env.DB.prepare('SELECT name FROM document_tags WHERE doc_id = ?').bind(id).all();
    expect(tags.results).toEqual([{ name: '我加的' }]);
  });

  it('在 JReader 清空的筆記，重跑匯入不會被 Readwise 的補回來', async () => {
    const id = 'notes-cleared';
    await api('/api/v1/import', { method: 'POST', json: { documents: [doc({ id, url: 'https://old.com/nc', notes: 'Readwise 的筆記' })] } });
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: '' } });
    await api('/api/v1/import', { method: 'POST', json: { documents: [doc({ id, url: 'https://old.com/nc', notes: 'Readwise 的筆記' })] } });
    expect((await (await api(`/api/v3/list/?id=${id}`)).json<{ results: any[] }>()).results[0].notes).toBe('');
  });

  it('重跑匯入不讓 JReader 裡刪掉的重點復活，也不改既有重點', async () => {
    await api('/api/v1/import', { method: 'POST', json: { documents: [doc({ id: 'hl-keep', url: 'https://old.com/hk' })], highlights: [{ id: 'hk1', doc_id: 'hl-keep', text: 'body text' }] } });
    await api('/api/v3/delete/hk1/', { method: 'DELETE' });
    const r = await api('/api/v1/import', { method: 'POST', json: { highlights: [{ id: 'hk1', doc_id: 'hl-keep', text: 'body text' }, { id: 'hk2', doc_id: 'hl-keep', text: 'Imported' }] } });
    expect(await r.json()).toMatchObject({ highlights: { imported: 1, existing: 1 } });
    const h = await env.DB.prepare('SELECT deleted_at FROM highlights WHERE id = ?').bind('hk1').first<{ deleted_at: string | null }>();
    expect(h!.deleted_at).toBeTruthy();
  });

  it('不同 id 但網址相同：回報 duplicates，不覆蓋既有文件', async () => {
    await api('/api/v1/import', { method: 'POST', json: { documents: [doc({ id: 'd1', url: 'https://old.com/same' })] } });
    const r = await api('/api/v1/import', { method: 'POST', json: { documents: [doc({ id: 'd2', url: 'https://old.com/same?utm_source=rss' })] } });
    expect(await r.json()).toMatchObject({ documents: { imported: 0, duplicates: [{ id: 'd2', existing_id: 'd1' }] } });
  });

  it('轉寄電子報（mailto: 網址）可以匯入；/api/v1/save 仍只收 http(s)', async () => {
    const url = 'mailto:reader-forwarded-email/fb29aee6c7fe66d3d68b25d3764194';
    const r = await api('/api/v1/import', { method: 'POST', json: { documents: [doc({ id: 'mail1', url })] } });
    expect(await r.json()).toMatchObject({ documents: { imported: 1, invalid: [] } });
    const list = await (await api('/api/v3/list/?id=mail1')).json<{ results: any[] }>();
    expect(list.results[0].source_url).toBe(url);
    expect((await api('/api/v1/save', { method: 'POST', json: { url, html: '<p>x</p>' } })).status).toBe(400);
  });

  it('重點：給 position 就用、沒給就自己算、對不上標 orphaned；文件不存在列 missing_doc', async () => {
    await api('/api/v1/import', { method: 'POST', json: { documents: [doc({ id: 'hd', url: 'https://old.com/h' })] } });
    const r = await api('/api/v1/import', {
      method: 'POST',
      json: {
        highlights: [
          { id: 'h1', doc_id: 'hd', text: 'body text', position: 42, created_at: '2025-03-01T00:00:00Z' },
          { id: 'h2', doc_id: 'hd', text: 'Imported body' },
          { id: 'h3', doc_id: 'hd', text: '完全不在文章裡' },
          { id: 'h4', doc_id: 'missing', text: 'x' },
        ],
      },
    });
    expect(await r.json()).toMatchObject({ highlights: { imported: 3, missing_doc: ['h4'] } });
    const hs = await env.DB.prepare('SELECT id, position, orphaned FROM highlights WHERE doc_id = ? ORDER BY id').bind('hd').all();
    expect(hs.results).toEqual([
      { id: 'h1', position: 42, orphaned: 0 },
      { id: 'h2', position: 1, orphaned: 0 },
      { id: 'h3', position: null, orphaned: 1 },
    ]);
  });
});

describe('POST /api/v1/import sync（切換前最後同步）', () => {
  const imp = async (body: Record<string, unknown>) => (await api('/api/v1/import', { method: 'POST', json: body })).json<any>();

  it('資料夾：Readwise 比較晚搬就跟著搬；JReader 比較晚搬就不動；沒帶 sync 照舊不動', async () => {
    const id = '01rwsync00000000000000000a';
    await imp({ documents: [doc({ id, url: 'https://sync.com/a', location: 'new', last_moved_at: '2025-01-01T00:00:00Z' })] });
    // 沒帶 sync：照舊只補空欄位
    await imp({ documents: [doc({ id, url: 'https://sync.com/a', location: 'archive', last_moved_at: '2030-01-01T00:00:00Z' })] });
    expect((await env.DB.prepare('SELECT location FROM documents WHERE id = ?').bind(id).first())!.location).toBe('new');
    // sync、Readwise 比較晚：跟著搬
    const r = await imp({ sync: true, documents: [doc({ id, url: 'https://sync.com/a', location: 'archive', last_moved_at: '2030-01-01T00:00:00Z' })] });
    expect(r.documents.moved).toBe(1);
    expect(await env.DB.prepare('SELECT location, last_moved_at FROM documents WHERE id = ?').bind(id).first())
      .toEqual({ location: 'archive', last_moved_at: '2030-01-01T00:00:00.000Z' });
    // JReader 之後又搬（現在時間 < 2030，所以用更晚的時間比 Readwise 舊的）：在 JReader 搬，再 sync 一筆比 JReader 舊的 Readwise 搬動
    await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { location: 'later' } });
    const mine = (await env.DB.prepare('SELECT last_moved_at FROM documents WHERE id = ?').bind(id).first<{ last_moved_at: string }>())!.last_moved_at;
    const older = new Date(Date.parse(mine) - 60_000).toISOString();
    const r2 = await imp({ sync: true, documents: [doc({ id, url: 'https://sync.com/a', location: 'new', last_moved_at: older })] });
    expect(r2.documents.moved).toBe(0);
    expect((await env.DB.prepare('SELECT location FROM documents WHERE id = ?').bind(id).first())!.location).toBe('later');
  });

  it('進度：Readwise 比較晚打開就用 Readwise 的進度；比較早就不動', async () => {
    const id = '01rwsync00000000000000000b';
    await imp({ documents: [doc({ id, url: 'https://sync.com/b', reading_progress: 0.1, last_opened_at: '2025-01-01T00:00:00Z' })] });
    const r = await imp({ sync: true, documents: [doc({ id, url: 'https://sync.com/b', reading_progress: 0.6, last_opened_at: '2025-03-01T00:00:00Z' })] });
    expect(r.documents.progressed).toBe(1);
    expect(await env.DB.prepare('SELECT reading_progress, last_read_at FROM documents WHERE id = ?').bind(id).first())
      .toEqual({ reading_progress: 0.6, last_read_at: '2025-03-01T00:00:00.000Z' });
    const r2 = await imp({ sync: true, documents: [doc({ id, url: 'https://sync.com/b', reading_progress: 0.9, last_opened_at: '2025-02-01T00:00:00Z' })] });
    expect(r2.documents.progressed).toBe(0);
    expect((await env.DB.prepare('SELECT reading_progress FROM documents WHERE id = ?').bind(id).first())!.reading_progress).toBe(0.6);
  });

  it('標籤、筆記：不同的只列出、不覆蓋；相同（大小寫不計）不列', async () => {
    const id = '01rwsync00000000000000000c';
    await imp({ documents: [doc({ id, url: 'https://sync.com/c', tags: ['AI', 'x'], notes: '舊筆記' })] });
    const same = await imp({ sync: true, documents: [doc({ id, url: 'https://sync.com/c', tags: ['ai', 'X'], notes: '舊筆記' })] });
    expect(same.documents.tags_differ).toEqual([]);
    expect(same.documents.notes_differ).toEqual([]);
    const diff = await imp({ sync: true, documents: [doc({ id, url: 'https://sync.com/c', tags: ['AI'], notes: '新筆記' })] });
    expect(diff.documents.tags_differ).toEqual([id]);
    expect(diff.documents.notes_differ).toEqual([id]);
    expect((await env.DB.prepare('SELECT notes FROM documents WHERE id = ?').bind(id).first())!.notes).toBe('舊筆記');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM document_tags WHERE doc_id = ?').bind(id).first())!.n).toBe(2);
  });

  it('Readwise 刪掉的重點：JReader 沒動過就跟著刪；JReader 之後動過不刪；已刪的不重複算', async () => {
    const id = '01rwsync00000000000000000d';
    await imp({ documents: [doc({ id, url: 'https://sync.com/d', html: '<p>alpha beta gamma</p>' })] });
    await imp({ highlights: [
      { id: 'sync-h1', doc_id: id, text: 'alpha', created_at: '2025-01-01T00:00:00Z', updated_at: '2025-01-01T00:00:00Z' },
      { id: 'sync-h2', doc_id: id, text: 'beta', created_at: '2025-01-01T00:00:00Z', updated_at: '2026-06-01T00:00:00Z' },
    ] });
    const r = await imp({ sync: true, highlights: [
      { id: 'sync-h1', doc_id: id, text: 'alpha', deleted: true, updated_at: '2025-05-01T00:00:00Z' },
      { id: 'sync-h2', doc_id: id, text: 'beta', deleted: true, updated_at: '2025-05-01T00:00:00Z' },
    ] });
    expect(r.highlights.deleted).toBe(1);
    const rows = await env.DB.prepare('SELECT id, deleted_at FROM highlights WHERE doc_id = ? ORDER BY id').bind(id).all<{ id: string; deleted_at: string | null }>();
    expect(rows.results.map((x) => [x.id, !!x.deleted_at])).toEqual([['sync-h1', true], ['sync-h2', false]]);
    const again = await imp({ sync: true, highlights: [{ id: 'sync-h1', doc_id: id, text: 'alpha', deleted: true, updated_at: '2025-06-01T00:00:00Z' }] });
    expect(again.highlights.deleted).toBe(0);
  });
});
