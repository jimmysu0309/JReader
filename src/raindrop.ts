// Raindrop 同步（SPEC §9，2026-11-24 實作）
//
// - 新存的文章（/api/v1/save 新建；replace、從垃圾桶救回不算）→ 在 Raindrop 建一筆書籤，不指定 collection＝進 Unsorted
// - 改標籤（PUT tags、批次加標籤）→ 整組標籤蓋過去（以 JReader 為準）；還沒建過就順便建
// - 其他都不同步：封存、刪除、重點、進度；Raindrop 那邊的修改也不回寫
// - 從 Readwise 匯入的文章 raindrop_state = 'skip'，不送（避免一次灌幾千筆、跟既有書籤重複）
// - 在 Raindrop 刪掉的書籤（PUT 回 404）：尊重使用者，標 'skip'、不再重建
// - 沒設 RAINDROP_TOKEN（Worker secret）＝整個功能關閉，不排工作
//
// 狀態 raindrop_state：pending（還沒送）→ synced；網路錯誤 / 429 / 5xx 丟例外讓 Queue 重試，
// 重試用完標 failed（JRead 文章資訊面板顯示小提示）；其他 4xx（格式不對、token 錯）直接標 failed
// API：https://developer.raindrop.io/v1/raindrops/single

import type { Env, Job } from './util';
import { OWNER_ID } from './auth';

const API = 'https://api.raindrop.io/rest/v1';
const TIMEOUT_MS = 15_000; // 逾時當網路錯誤，交給 Queue 重試
type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

export class RaindropRetry extends Error {}

export function raindropEnabled(env: Env): boolean {
  return !!env.RAINDROP_TOKEN;
}

// 多帳號（migration 0010）：RAINDROP_TOKEN 是 owner 個人的 Raindrop，只有 owner 的新文章送過去；
// 其他帳號的文章一律 'skip'（同步工作看到 skip 就不送，改標籤也不會送）
export function raindropInitialState(userId: string): 'pending' | 'skip' {
  return userId === OWNER_ID ? 'pending' : 'skip';
}

// 排同步工作（沒開功能就不排）
export async function queueRaindrop(env: Env, ids: string[]): Promise<void> {
  if (!raindropEnabled(env) || !ids.length) return;
  for (let i = 0; i < ids.length; i += 100) {
    await env.JOBS.sendBatch(ids.slice(i, i + 100).map((id) => ({ body: { type: 'raindrop', id } as Job })));
  }
}

export type RaindropResult = 'created' | 'updated' | 'skip' | 'off' | 'gone' | 'failed' | 'deleted-there';

export async function raindropSync(env: Env, id: string, deps: { fetchImpl?: FetchImpl } = {}): Promise<RaindropResult> {
  if (!raindropEnabled(env)) return 'off';
  const doc = await env.DB.prepare('SELECT id, url, title, raindrop_id, raindrop_state FROM documents WHERE id = ?')
    .bind(id).first<{ id: string; url: string; title: string | null; raindrop_id: number | null; raindrop_state: string | null }>();
  if (!doc) return 'gone';
  if (doc.raindrop_state === 'skip') return 'skip';
  const { results } = await env.DB.prepare('SELECT name FROM document_tags WHERE doc_id = ? ORDER BY created_at, name').bind(id).all<{ name: string }>();
  const tags = results.map((r) => r.name);
  const f = deps.fetchImpl ?? fetch;
  const headers = { Authorization: `Bearer ${env.RAINDROP_TOKEN}`, 'Content-Type': 'application/json' };
  const update = doc.raindrop_id != null;
  let res: Response;
  try {
    res = update
      ? await f(`${API}/raindrop/${doc.raindrop_id}`, { method: 'PUT', headers, body: JSON.stringify({ tags }), signal: AbortSignal.timeout(TIMEOUT_MS) })
      // pleaseParse：讓 Raindrop 自己補標題、封面（伺服器還在抓網頁時標題可能是空的）
      : await f(`${API}/raindrop`, { method: 'POST', headers, body: JSON.stringify({ link: doc.url, title: doc.title || undefined, tags, pleaseParse: {} }), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new RaindropRetry(`network: ${String((e as Error)?.message ?? e)}`);
  }
  if (res.status === 429 || res.status >= 500) throw new RaindropRetry(`HTTP ${res.status}`);
  if (update && res.status === 404) {
    await env.DB.prepare("UPDATE documents SET raindrop_id = NULL, raindrop_state = 'skip' WHERE id = ?").bind(id).run();
    return 'deleted-there';
  }
  if (!res.ok) {
    console.error('[jreader] Raindrop 拒收', id, res.status, (await res.text()).slice(0, 200));
    await markRaindropFailed(env, id);
    return 'failed';
  }
  if (!update) {
    let rid: number | null = null;
    try { rid = Number(((await res.json()) as { item?: { _id?: number } }).item?._id) || null; } catch { rid = null; }
    if (!rid) throw new RaindropRetry('建立成功但回應沒有書籤 id');
    await env.DB.prepare("UPDATE documents SET raindrop_id = ?, raindrop_state = 'synced' WHERE id = ?").bind(rid, id).run();
    return 'created';
  }
  await env.DB.prepare("UPDATE documents SET raindrop_state = 'synced' WHERE id = ?").bind(id).run();
  return 'updated';
}

export async function markRaindropFailed(env: Env, id: string): Promise<void> {
  await env.DB.prepare("UPDATE documents SET raindrop_state = 'failed' WHERE id = ? AND raindrop_state != 'skip'").bind(id).run();
}
