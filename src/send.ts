// 帳號之間分享文章（SPEC §19；2026-12-07，JRead 3.22.0 文章資訊面板「分享給帳號」）。
// 把自己存在 JReader 的文章分享給另一個帳號：
// 送一份副本（之後各管各的）、可以連同重點、不做通知。誰能分享給誰：原本由管理員在帳號頁指定，同日改成
// 預設帳號之間可以互相分享 → 所有沒停用的帳號互相可以分享，不必設定（send_targets 表留著沒用）。
// 跟「公開分享」（src/share.ts，產生任何人都能看的網址）是兩件事：這裡是把文章放進另一個帳號的 Inbox。
//
//   GET  /api/v1/documents/:id/send   { targets: [{ id, name }], sent: [{ to, name, note, highlights, at }] }
//   POST /api/v1/documents/:id/send   body { to, note?, highlights? } → 201 { created: true, highlights＝帶出的重點數, to, name, at, sent }
//
// 回應不透露對方那邊的狀況：不論對方原本有沒有這個網址、有沒有丟進垃圾桶，回的都一樣，也不回對方那篇的 id。
// 否則任何帳號都能拿網址逐一探測別的帳號存過什麼
//
// 副本怎麼建在 src/store.ts copyDocumentTo（寫入文件只有那一條路）

import { indexDocument } from './search';
import { queueRaindrop, raindropInitialState } from './raindrop';
import { FILE_URL_PREFIX } from './files';
import { copyDocumentTo, type DocRow } from './store';
import { json, nowIso, uid, ulid, type Env } from './util';
import { t } from './i18n';

export const SEND_NOTE_MAX = 500;

// 這個帳號可以分享給誰：自己以外、沒停用的所有帳號
export async function sendTargets(env: Env, fromUser: string): Promise<{ id: string; name: string }[]> {
  const { results } = await env.DB.prepare('SELECT id, name FROM users WHERE id != ? AND disabled_at IS NULL ORDER BY name COLLATE NOCASE, id').bind(fromUser).all<{ id: string; name: string }>();
  return results;
}

async function sentList(env: Env, docId: string, fromUser: string) {
  const { results } = await env.DB.prepare(`SELECT s.to_user AS "to", COALESCE(u.name, '') AS name, COALESCE(s.note, '') AS note, s.with_highlights AS highlights, s.created_at AS at
    FROM doc_sends s LEFT JOIN users u ON u.id = s.to_user WHERE s.doc_id = ? AND s.from_user = ? ORDER BY s.created_at DESC LIMIT 50`)
    .bind(docId, fromUser).all<{ to: string; name: string; note: string; highlights: number; at: string }>();
  return results.map((r) => ({ ...r, highlights: !!r.highlights }));
}

export async function sendInfo(_req: Request, env: Env, id: string): Promise<Response> {
  const me = uid(env);
  const doc = await env.DB.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').bind(id, me).first();
  if (!doc) return json({ error: 'NOT_FOUND' }, 404);
  return json({ targets: await sendTargets(env, me), sent: await sentList(env, id, me) });
}

export async function sendDocument(req: Request, env: Env, id: string): Promise<Response> {
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: 'INVALID_PAYLOAD' }, 400); }
  if (!b || typeof b !== 'object' || typeof b.to !== 'string' || !b.to) return json({ error: 'INVALID_PAYLOAD' }, 400);
  if (b.note != null && typeof b.note !== 'string') return json({ error: 'INVALID_PAYLOAD' }, 400);
  if (b.highlights != null && typeof b.highlights !== 'boolean') return json({ error: 'INVALID_PAYLOAD' }, 400);
  const note = String(b.note ?? '').replace(/\s+/g, ' ').trim();
  if (note.length > SEND_NOTE_MAX) return json({ error: 'INVALID_PAYLOAD', detail: t('附言最多 {n} 字', { n: SEND_NOTE_MAX }) }, 400);

  const me = uid(env);
  const src = await env.DB.prepare('SELECT * FROM documents WHERE id = ? AND user_id = ?').bind(id, me).first<DocRow>();
  if (!src) return json({ error: 'NOT_FOUND' }, 404);
  if (src.deleted_at) return json({ error: 'IN_TRASH', detail: t('垃圾桶裡的文章不能分享') }, 409);
  if (src.status !== 'ready' || !src.html_key) return json({ error: 'NOT_READY', detail: t('這篇文章還沒抓好內容，稍後再分享') }, 409);
  const target = (await sendTargets(env, me)).find((u) => u.id === b.to);
  if (!target) return json({ error: 'NOT_ALLOWED', detail: t('不能分享給這個帳號') }, 403);
  const sender = await env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(me).first<{ name: string }>();

  const at = nowIso();
  const withHighlights = b.highlights === true;
  const r = await copyDocumentTo(env, src, target.id, { user: me, name: sender?.name ?? '', note, at }, {
    highlights: withHighlights,
    // 上傳的檔案沒有網址，不送 Raindrop（src/upload.ts）
    raindropState: src.url.startsWith(FILE_URL_PREFIX) ? 'skip' : raindropInitialState(target.id),
  });
  if (r.created || r.highlights) await indexDocument(env, r.id, r.text);
  if (r.created) await queueRaindrop(env, [r.id]);
  await env.DB.prepare('INSERT INTO doc_sends (id, doc_id, from_user, to_user, to_doc_id, note, with_highlights, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(ulid(), id, me, target.id, r.id, note || null, withHighlights ? 1 : 0, at).run();
  return json({ created: true, highlights: r.sent, to: target.id, name: target.name, at, sent: await sentList(env, id, me) }, 201);
}
