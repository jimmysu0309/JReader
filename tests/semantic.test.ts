// 語意搜尋（src/semantic.ts）
// 驗：切段（段落合併、長段落切開、上限）；embedDocument 寫向量（id、metadata、標題放進輸入）、記 embed_chunks、
//     重算時段數變少會刪多的舊段、垃圾桶與沒綁 binding 時不算；removeEmbeddings 刪全部段；
//     semanticSearch 每篇取最像的一段、濾掉垃圾桶、location / tag 篩選；embedAll 只排沒算過的（redo 全部）、只收 token；
//     沒綁 AI / Vectorize 時 storeHtml 不排 embed 工作
// 不驗：真的 Workers AI / Vectorize（本機跑不了，用假的代替）、檢索品質、token 估算的準確度、實際費用
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { chunkText, embedAll, embedDocument, estTokens, removeEmbeddings, semanticSearch, type SemanticEnv } from '../src/semantic';
import { api, saveDoc } from './helpers';

function fakes() {
  const store = new Map<string, { values: number[]; metadata: any }>();
  const inputs: string[] = [];
  const sent: any[] = [];
  let matches: { id: string; score: number; metadata: any }[] = [];
  const AI = { async run(_m: string, { text }: { text: string[] }) { inputs.push(...text); return { data: text.map(() => [0.1, 0.2]) }; } };
  const VECTORIZE = {
    async upsert(items: any[]) { for (const v of items) store.set(v.id, v); return { mutationId: 'm' }; },
    async deleteByIds(ids: string[]) { for (const id of ids) store.delete(id); return { mutationId: 'm' }; },
    async query() { return { count: matches.length, matches }; },
  };
  const JOBS = { async send(b: any) { sent.push(b); }, async sendBatch(bs: any[]) { sent.push(...bs.map((b) => b.body)); } };
  const e = { ...env, AI, VECTORIZE, JOBS, UID: 'owner' } as unknown as SemanticEnv;
  return { e, store, inputs, sent, setMatches: (m: typeof matches) => { matches = m; } };
}

describe('切段', () => {
  it('短段落合併、長段落切開、空白不算一段', () => {
    expect(chunkText('')).toEqual([]);
    expect(chunkText('第一段\n\n第二段')).toEqual(['第一段\n第二段']);
    const long = '這是很長的句子。'.repeat(200); // 約 1,600 字
    const chunks = chunkText(long);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(estTokens(c)).toBeLessThanOrEqual(460);
    expect(chunks.join('').replace(/\n/g, '')).toBe(long); // 不掉字（句子之間用換行接）
  });
  it('英文以詞估算', () => {
    expect(estTokens('hello world')).toBe(3);
    expect(estTokens('台灣 hello')).toBe(4);
  });
  it('單篇最多 300 段', () => {
    expect(chunkText(Array.from({ length: 2000 }, () => '一'.repeat(400)).join('\n')).length).toBe(300);
  });
});

describe('embedDocument', () => {
  it('寫向量、metadata 有文字、輸入帶標題；記 embed_chunks', async () => {
    const f = fakes();
    const d = await saveDoc({ title: '標題甲', html: '<p>第一段內容。</p><p>第二段內容。</p>' });
    expect(await embedDocument(f.e, d.id)).toEqual({ chunks: 1 });
    expect([...f.store.keys()]).toEqual([`${d.id}#0`]);
    expect(f.store.get(`${d.id}#0`)!.metadata).toMatchObject({ doc_id: d.id, i: 0 });
    expect(f.store.get(`${d.id}#0`)!.metadata.text).toContain('第一段內容');
    expect(f.inputs[0].startsWith('標題甲\n')).toBe(true);
    const row = await env.DB.prepare('SELECT embed_chunks, embedded_at FROM documents WHERE id = ?').bind(d.id).first<any>();
    expect(row.embed_chunks).toBe(1);
    expect(row.embedded_at).toBeTruthy();
  });
  it('重算時段數變少：刪掉多的舊段', async () => {
    const f = fakes();
    const d = await saveDoc({ html: '<p>短</p>' });
    await env.DB.prepare('UPDATE documents SET embed_chunks = 3 WHERE id = ?').bind(d.id).run();
    for (const i of [1, 2]) f.store.set(`${d.id}#${i}`, { values: [], metadata: {} });
    await embedDocument(f.e, d.id);
    expect([...f.store.keys()]).toEqual([`${d.id}#0`]);
  });
  it('垃圾桶裡的、沒綁 binding 的不算', async () => {
    const f = fakes();
    const d = await saveDoc();
    await api(`/api/v1/documents/${d.id}/trash`, { method: 'POST' });
    expect(await embedDocument(f.e, d.id)).toEqual({ skipped: 'trash' });
    expect(await embedDocument(env as SemanticEnv, d.id)).toEqual({ skipped: 'off' });
    expect(f.store.size).toBe(0);
  });
  it('removeEmbeddings 刪全部段', async () => {
    const f = fakes();
    for (const i of [0, 1, 2]) f.store.set(`x#${i}`, { values: [], metadata: {} });
    await removeEmbeddings(f.e, 'x', 3);
    expect(f.store.size).toBe(0);
  });
});

describe('semanticSearch', () => {
  it('每篇取最像的一段、依分數排；濾掉垃圾桶；tag / location 篩選', async () => {
    const f = fakes();
    const a = await saveDoc({ title: 'A' });
    const b = await saveDoc({ title: 'B' });
    const c = await saveDoc({ title: 'C' });
    await api(`/api/v1/documents/${c.id}/trash`, { method: 'POST' });
    await api(`/api/v1/documents/${b.id}/tags`, { method: 'PUT', json: { tags: ['Keep'] } });
    f.setMatches([
      { id: `${b.id}#2`, score: 0.9, metadata: { doc_id: b.id, i: 2, text: 'B 最像的段' } },
      { id: `${c.id}#0`, score: 0.85, metadata: { doc_id: c.id, i: 0, text: 'C' } },
      { id: `${a.id}#0`, score: 0.8, metadata: { doc_id: a.id, i: 0, text: 'A 的段' } },
      { id: `${b.id}#0`, score: 0.7, metadata: { doc_id: b.id, i: 0, text: 'B 次像' } },
    ]);
    const hits = await semanticSearch(f.e, '問題');
    expect(hits.map((h) => [h.doc.id, h.passage])).toEqual([[b.id, 'B 最像的段'], [a.id, 'A 的段']]);
    expect((await semanticSearch(f.e, '問題', { tag: 'keep' })).map((h) => h.doc.id)).toEqual([b.id]);
    expect(await semanticSearch(f.e, '問題', { location: 'archive' })).toEqual([]);
  });
});

describe('embedAll', () => {
  it('只排還沒算過的；redo=1 全部；分頁', async () => {
    const f = fakes();
    await saveDoc();
    await env.DB.prepare('UPDATE documents SET embed_chunks = 1').run();
    const fresh = await saveDoc();
    f.sent.length = 0;
    const r = await (await embedAll(new Request('https://x/api/v1/embed/all?limit=1000'), f.e)).json() as any;
    expect(f.sent).toEqual([{ type: 'embed', id: fresh.id }]);
    expect(r).toEqual({ queued: 1, next: null });
    f.sent.length = 0;
    await embedAll(new Request('https://x/api/v1/embed/all?redo=1&limit=1000'), f.e);
    expect(f.sent.length).toBeGreaterThan(1);
  });
  it('端點只收 token（不收 cookie）；沒綁 binding 回 409', async () => {
    expect((await api('/api/v1/embed/all', { method: 'POST', token: null })).status).toBe(401);
    expect((await api('/api/v1/embed/all', { method: 'POST' })).status).toBe(409);
    expect(await (await api('/api/v1/embed/status')).json()).toMatchObject({ enabled: false });
  });
});
