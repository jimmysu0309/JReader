// 文章資訊「產生摘要／重新產生摘要」（2026-12-01；SPEC §15）
//
// 文章資訊的摘要處：本來沒有摘要的顯示「產生摘要」按鈕，有摘要的顯示「重新產生摘要」。
//
//   POST /api/v1/documents/<id>/summary → { id, summary, provider, model }
//
// - 在伺服器跑：網頁版沒有本機 AI key，跟 AI 搜尋同一套供應商設定與優先序（requestConfig：header 的 key 優先、沒帶用帳號存的）
// - prompt 與「結尾不加句號」同 JRead 送出時的摘要（src/summary-prompt.ts，contract 測試逐字比對）
// - 寫入走 src/store.ts setDocumentSummary（不動 updated_at：補摘要不該讓文章跳到 Inbox 最上面，同筆記）
// - 錯誤碼同 AI 搜尋：沒 key 409 NO_AI_KEY、相容設定不完整 400 AI_CONFIG、AI 供應商錯誤 502 AI_*；沒有內文 409 NO_TEXT

import { NOTES_MAX } from './api';
import { generateText, requestConfig } from './ai-search';
import { htmlToText } from './html';
import { readHtml, setDocumentSummary } from './store';
import { buildSummaryPrompt, trimSummaryEnd } from './summary-prompt';
import { json, uid, type Env } from './util';
import { t } from './i18n';

export async function summarizeDocument(req: Request, env: Env, id: string): Promise<Response> {
  const row = await env.DB.prepare('SELECT id, title, author, url, html_key FROM documents WHERE id = ? AND user_id = ?')
    .bind(id, uid(env)).first<{ id: string; title: string | null; author: string | null; url: string | null; html_key: string | null }>();
  if (!row) return json({ detail: 'Not found.' }, 404);
  const cfg = await requestConfig(req, env);
  if (!cfg) return json({ error: 'NO_AI_KEY', detail: t('沒有 AI API key：JRead 設定頁填入，或在 JReader 總覽頁設定') }, 409);
  if ('error' in cfg) return json({ error: cfg.error, detail: t('OpenAI 相容服務要有 https 的 base URL 與模型名') }, 400);
  const text = htmlToText(await readHtml(env, row)).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return json({ error: 'NO_TEXT', detail: t('這篇沒有內文') }, 409);
  let domain = '';
  try { domain = row.url ? new URL(row.url).hostname : ''; } catch { domain = ''; }
  const r = await generateText(cfg, buildSummaryPrompt({ title: row.title, author: row.author, domain, text }));
  if ('error' in r) return json({ error: r.error, status: r.status ?? null, provider: cfg.provider, model: cfg.model }, 502);
  // 模型不照 prompt 回一大段時截到摘要上限（同 PATCH meta 的 summary）
  const summary = trimSummaryEnd(r.text).slice(0, NOTES_MAX);
  if (!summary) return json({ error: 'AI_EMPTY', provider: cfg.provider, model: cfg.model }, 502);
  await setDocumentSummary(env, id, summary);
  return json({ id, summary, provider: cfg.provider, model: cfg.model });
}
