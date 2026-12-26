// 語意搜尋（docs/mcp-plan.md §5）：文章全文切段 → Workers AI bge-m3 轉向量 → Cloudflare Vectorize。
//
// - 向量 id：`<文件 id>#<段號>`；metadata 存 doc_id、段號、該段文字（回給 AI 當摘錄，不必再讀 R2）
// - 何時算：storeHtml（存文章唯一入口）存完排 'embed' 工作；既有文章用 tools/embed-all.mjs 補
// - 何時刪：永久刪除文章時（api.ts purgeDocument）。垃圾桶裡的不刪，查詢時用 D1 濾掉
// - 沒有 AI / VECTORIZE binding（本機測試、還沒建 index）＝整個關閉：不排工作，查詢回「未啟用」
//
// 費用量過（2026-11-25，§5.1）：約 53K 個向量，每月不到 $1；第一次建索引約 $0.3

import { htmlToText } from './html';
import { readHtml, type DocRow } from './store';
import { json, nowIso, uid, type Env } from './util';

export const EMBED_MODEL = '@cf/baai/bge-m3';
const CHUNK_TOKENS = 450;      // 每段目標長度（估算 token；bge-m3 上限 8K，段落短一點檢索比較準）
const MAX_CHUNKS = 300;        // 單篇上限（目前最長一篇約 110K token ≈ 250 段）
const EMBED_BATCH = 20;        // 一次送幾段給 Workers AI
const META_TEXT_MAX = 2000;    // metadata 裡存的文字上限（Vectorize 每個向量的 metadata 上限 10KiB；中文 3 bytes / 字）
const UPSERT_BATCH = 100;

type AiLike = { run(model: string, input: { text: string[] }): Promise<unknown> };
type VectorLike = Pick<VectorizeIndex, 'upsert' | 'deleteByIds' | 'query'>;
export type SemanticEnv = Env & { AI?: AiLike; VECTORIZE?: VectorLike };

export function semanticEnabled(env: SemanticEnv): boolean {
  return !!env.AI && !!env.VECTORIZE && env.SEMANTIC !== 'off';
}

// token 估算：中日韓 1 字 ≈ 1 token、其他語言 1 詞 ≈ 1.4 token（偏保守；只用來切段，不用精確）
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const WORD = /[\p{L}\p{N}]+/gu;
export function estTokens(s: string): number {
  const cjk = (s.match(CJK) || []).length;
  const words = (s.replace(CJK, ' ').match(WORD) || []).length;
  return cjk + Math.ceil(words * 1.4);
}

// 太長的段落：先依句號切，還是太長就硬切
function splitLong(p: string): string[] {
  if (estTokens(p) <= CHUNK_TOKENS) return [p];
  const sentences = p.split(/(?<=[。！？!?；;.])\s*/u).filter(Boolean);
  const out: string[] = [];
  for (const s of sentences) {
    if (estTokens(s) <= CHUNK_TOKENS) { out.push(s); continue; }
    // 一句就超過：依字元硬切（中文約 CHUNK_TOKENS 字、英文約 CHUNK_TOKENS * 4 字元，取中間值）
    const step = /[\p{Script=Han}]/u.test(s) ? CHUNK_TOKENS : CHUNK_TOKENS * 3;
    for (let i = 0; i < s.length; i += step) out.push(s.slice(i, i + step));
  }
  return out;
}

// 全文 → 段落。相鄰段落合併到接近 CHUNK_TOKENS 為止，保留段落邊界（換行）
export function chunkText(text: string): string[] {
  const pieces = text.split(/\n+/).map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).flatMap(splitLong);
  const chunks: string[] = [];
  let cur: string[] = [];
  let curTokens = 0;
  for (const p of pieces) {
    const t = estTokens(p);
    if (cur.length && curTokens + t > CHUNK_TOKENS) {
      chunks.push(cur.join('\n'));
      cur = []; curTokens = 0;
    }
    cur.push(p); curTokens += t;
  }
  if (cur.length) chunks.push(cur.join('\n'));
  return chunks.slice(0, MAX_CHUNKS);
}

async function embed(env: SemanticEnv, texts: string[]): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const r = await env.AI!.run(EMBED_MODEL, { text: texts.slice(i, i + EMBED_BATCH) }) as { data?: number[][] };
    if (!Array.isArray(r?.data) || r.data.length !== Math.min(EMBED_BATCH, texts.length - i)) throw new Error('embedding 回傳格式不對');
    out.push(...r.data);
  }
  return out;
}

const vectorId = (docId: string, i: number) => `${docId}#${i}`;

async function deleteVectors(env: SemanticEnv, docId: string, from: number, to: number): Promise<void> {
  const ids: string[] = [];
  for (let i = from; i < to; i++) ids.push(vectorId(docId, i));
  for (let i = 0; i < ids.length; i += UPSERT_BATCH) await env.VECTORIZE!.deleteByIds(ids.slice(i, i + UPSERT_BATCH));
}

// Queue 'embed' 工作：算（或重算）一篇的向量。垃圾桶裡的、沒有內文的不算
export async function embedDocument(env: SemanticEnv, id: string): Promise<{ chunks: number } | { skipped: string }> {
  if (!semanticEnabled(env)) return { skipped: 'off' };
  const row = await env.DB.prepare('SELECT id, title, html_key, deleted_at, embed_chunks FROM documents WHERE id = ?')
    .bind(id).first<Pick<DocRow, 'id' | 'title' | 'html_key' | 'deleted_at'> & { embed_chunks: number | null }>();
  if (!row) return { skipped: 'not-found' };
  if (row.deleted_at) return { skipped: 'trash' };
  const chunks = chunkText(htmlToText(await readHtml(env, row)));
  // 標題放進每段的 embedding 輸入（段落常不提主題，帶標題比較找得到）；metadata 只存段落本身
  const title = (row.title ?? '').trim();
  const vectors = chunks.length ? await embed(env, chunks.map((c) => (title ? `${title}\n${c}` : c))) : [];
  const items = vectors.map((values, i) => ({ id: vectorId(id, i), values, metadata: { doc_id: id, i, text: chunks[i].slice(0, META_TEXT_MAX) } }));
  for (let i = 0; i < items.length; i += UPSERT_BATCH) await env.VECTORIZE!.upsert(items.slice(i, i + UPSERT_BATCH));
  // 段數變少：刪掉多出來的舊段
  if (row.embed_chunks && row.embed_chunks > chunks.length) await deleteVectors(env, id, chunks.length, row.embed_chunks);
  await env.DB.prepare('UPDATE documents SET embed_chunks = ?, embedded_at = ? WHERE id = ?').bind(chunks.length, nowIso(), id).run();
  return { chunks: chunks.length };
}

// 從垃圾桶還原時呼叫：還沒有向量的補排 embed 工作。存入後、embed 工作跑到之前就丟進垃圾桶的文章當時被略過
//（上面的 skipped: 'trash'），還原後沒有別的地方會再排，會一直不在語意搜尋裡
export async function queueMissingEmbeds(env: Env, ids: string[]): Promise<void> {
  if (!semanticEnabled(env) || !ids.length) return;
  const { results } = await env.DB.prepare(`SELECT id FROM documents WHERE id IN (SELECT value FROM json_each(?))
    AND deleted_at IS NULL AND html_key IS NOT NULL AND embed_chunks IS NULL`).bind(JSON.stringify(ids)).all<{ id: string }>();
  for (let i = 0; i < results.length; i += 100) {
    await env.JOBS.sendBatch(results.slice(i, i + 100).map((r) => ({ body: { type: 'embed' as const, id: r.id } })));
  }
}

// 永久刪除文章時呼叫（api.ts purgeDocument）。count＝刪除前的 embed_chunks
export async function removeEmbeddings(env: SemanticEnv, id: string, count: number | null): Promise<void> {
  if (!semanticEnabled(env) || !count) return;
  await deleteVectors(env, id, 0, count);
}

export type SemanticHit = { doc: DocRow; score: number; passage: string };

// 語意查詢：回依相似度排序的文章（每篇取最像的那段）。垃圾桶裡的濾掉；location / tag 在 D1 篩，
// 所以有篩選時可能少於 limit（Vectorize 一次最多回 20 段附文字）
export async function semanticSearch(env: SemanticEnv, query: string, opts: { limit?: number; location?: string | null; tag?: string | null } = {}): Promise<SemanticHit[]> {
  const [vec] = await embed(env, [query]);
  const res = await env.VECTORIZE!.query(vec, { topK: 20, returnMetadata: 'all' });
  const best = new Map<string, { score: number; passage: string }>();
  for (const m of res.matches) {
    const docId = String(m.metadata?.doc_id ?? m.id.split('#')[0]);
    if (!best.has(docId)) best.set(docId, { score: m.score, passage: String(m.metadata?.text ?? '') }); // matches 已依分數排序
  }
  if (!best.size) return [];
  const ids = [...best.keys()];
  // 多帳號：向量是全部帳號共用一個 index，在 D1 篩掉別人的（所以文章很少的帳號可能少於 limit）
  const where = [`d.id IN (${ids.map(() => '?').join(', ')})`, 'd.user_id = ?', 'd.deleted_at IS NULL'];
  const args: unknown[] = [...ids, uid(env)];
  if (opts.location) { where.push('d.location = ?'); args.push(opts.location); }
  if (opts.tag) { where.push('EXISTS (SELECT 1 FROM document_tags t WHERE t.doc_id = d.id AND lower(t.name) = lower(?))'); args.push(opts.tag); }
  const { results } = await env.DB.prepare(`SELECT d.* FROM documents d WHERE ${where.join(' AND ')}`).bind(...args).all<DocRow>();
  return results
    .map((doc) => ({ doc, ...best.get(doc.id)! }))
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit ?? 10);
}

// POST /api/v1/embed/all?after=&limit=（tools/embed-all.mjs 專用，只收 token）：替還沒算過的文章排工作。
// redo=1：全部重算（換模型、改切段方式時）
export async function embedAll(req: Request, env: SemanticEnv): Promise<Response> {
  if (!semanticEnabled(env)) return json({ error: 'SEMANTIC_OFF' }, 409);
  const u = new URL(req.url);
  const after = u.searchParams.get('after') ?? '';
  const limit = Math.min(1000, Math.max(1, Number(u.searchParams.get('limit')) || 200));
  const redo = u.searchParams.get('redo') === '1';
  const { results } = await env.DB.prepare(
    `SELECT id FROM documents WHERE id > ? AND deleted_at IS NULL AND html_key IS NOT NULL${redo ? '' : ' AND embed_chunks IS NULL'} ORDER BY id LIMIT ?`,
  ).bind(after, limit).all<{ id: string }>();
  for (let i = 0; i < results.length; i += 100) {
    await env.JOBS.sendBatch(results.slice(i, i + 100).map((r) => ({ body: { type: 'embed' as const, id: r.id } })));
  }
  return json({ queued: results.length, next: results.length === limit ? results[results.length - 1].id : null });
}

// GET /api/v1/embed/status：算好幾篇、還沒算幾篇、共幾段
export async function embedStatus(_req: Request, env: SemanticEnv): Promise<Response> {
  const r = await env.DB.prepare(`SELECT
      SUM(CASE WHEN embed_chunks IS NOT NULL THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN embed_chunks IS NULL THEN 1 ELSE 0 END) AS pending,
      COALESCE(SUM(embed_chunks), 0) AS chunks
    FROM documents WHERE deleted_at IS NULL AND html_key IS NOT NULL`).first<{ done: number; pending: number; chunks: number }>();
  return json({ enabled: semanticEnabled(env), done: r?.done ?? 0, pending: r?.pending ?? 0, chunks: r?.chunks ?? 0 });
}
