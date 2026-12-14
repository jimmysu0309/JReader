// 搜尋歷史（2026-11-29，SPEC §16；JRead 3.8.3 起文字搜尋與 AI 搜尋都用）
//
//   GET    /api/v1/search-history?kind=text|ai           → { kind, items: [{ q, at }] }（新到舊）
//   POST   /api/v1/search-history  { kind, q }           → 記一筆（同一個查詢只更新時間），回最新的 { kind, items }
//   DELETE /api/v1/search-history?kind=text|ai&q=<查詢>   → 刪一筆；不帶 q＝清空這一種，回 { kind, items }
//
// 跨裝置同步：存在伺服器、依帳號分開（uid）。Token 或 cookie（網頁版）都收，cookie 寫入走 index.ts 的同源檢查。
// 誰來記：JRead——關鍵字搜尋在使用者按 Enter / 點結果時才記（邊打邊搜的半截字不記），AI 搜尋送出就記。

import { json, uid, type Env } from './util';
import { t } from './i18n';

export const SEARCH_HISTORY_MAX = 20; // 每個帳號每一種最多留幾筆
const Q_MAX = 1000;                   // 跟 AI 搜尋 question 上限一致
const KINDS = new Set(['text', 'ai']);

// 同一個查詢的判定：去頭尾空白、連續空白收成一個、英文不分大小寫
export function normQuery(q: string): string {
  return q.trim().replace(/\s+/g, ' ').toLowerCase();
}

async function items(env: Env, kind: string) {
  const r = await env.DB.prepare('SELECT q, at FROM search_history WHERE user_id = ? AND kind = ? ORDER BY at DESC LIMIT ?')
    .bind(uid(env), kind, SEARCH_HISTORY_MAX).all<{ q: string; at: number }>();
  return json({ kind, items: r.results });
}

function kindOf(v: unknown): string | null {
  return typeof v === 'string' && KINDS.has(v) ? v : null;
}

export async function getSearchHistory(req: Request, env: Env): Promise<Response> {
  const kind = kindOf(new URL(req.url).searchParams.get('kind'));
  if (!kind) return json({ error: 'INVALID_KIND', detail: t('kind 要是 text 或 ai') }, 400);
  return items(env, kind);
}

export async function addSearchHistory(req: Request, env: Env): Promise<Response> {
  let body: any;
  try { body = await req.json(); } catch { return json({ error: 'INVALID_PAYLOAD', detail: t('body 要是 JSON') }, 400); }
  const kind = kindOf(body?.kind);
  if (!kind) return json({ error: 'INVALID_KIND', detail: t('kind 要是 text 或 ai') }, 400);
  const q = typeof body?.q === 'string' ? body.q.trim().replace(/\s+/g, ' ') : '';
  if (!q || q.length > Q_MAX) return json({ error: 'INVALID_PAYLOAD', detail: t('q 要是 1–{n} 字', { n: Q_MAX }) }, 400);
  const u = uid(env);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO search_history (user_id, kind, q, q_norm, at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (user_id, kind, q_norm) DO UPDATE SET q = excluded.q, at = excluded.at`).bind(u, kind, q, normQuery(q), Date.now()),
    // 超過上限：刪掉最舊的
    env.DB.prepare(`DELETE FROM search_history WHERE user_id = ? AND kind = ? AND q_norm NOT IN
      (SELECT q_norm FROM search_history WHERE user_id = ? AND kind = ? ORDER BY at DESC LIMIT ?)`).bind(u, kind, u, kind, SEARCH_HISTORY_MAX),
  ]);
  return items(env, kind);
}

export async function deleteSearchHistory(req: Request, env: Env): Promise<Response> {
  const sp = new URL(req.url).searchParams;
  const kind = kindOf(sp.get('kind'));
  if (!kind) return json({ error: 'INVALID_KIND', detail: t('kind 要是 text 或 ai') }, 400);
  const q = sp.get('q');
  if (q != null && q.trim()) {
    await env.DB.prepare('DELETE FROM search_history WHERE user_id = ? AND kind = ? AND q_norm = ?').bind(uid(env), kind, normQuery(q)).run();
  } else {
    await env.DB.prepare('DELETE FROM search_history WHERE user_id = ? AND kind = ?').bind(uid(env), kind).run();
  }
  return items(env, kind);
}
