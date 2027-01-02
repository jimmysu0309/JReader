// 管理頁（2026-11-25）：顯示 dashboard、管理帳號、讓使用者下載備份資料包（壓縮檔）
//
//   GET  /dashboard（＝/admin，2026-11-26 起）   總覽：自己帳號的文章數、資料夾、重點、標籤、近 30 天存入、來源、最近存入；
//                                            管理員另看系統狀態（版本、資料庫大小、圖片、語意搜尋、Raindrop、各帳號）
//   GET  /admin/users                        帳號一覽＋新增帳號（管理員）
//   POST /admin/users                        新增帳號，當場顯示第一個 token（只顯示這一次）
//   GET  /admin/users/<id>                   單一帳號：token 清單、新增 / 撤銷 token、改名稱與 email、停用 / 啟用 / 刪除
//                                            （一般帳號只能看自己的，而且只能管 token）
//   POST /admin/users/<id>/tokens            新 token（只顯示這一次）
//   POST /admin/users/<id>/tokens/<tid>/revoke
//   POST /admin/users/<id>/update|disable|enable|delete   （管理員；owner 不能停用、刪除；有文章的帳號不能刪，先停用）
//   GET  /admin/backup?user=<id>[&images=0]  下載備份 zip（自己的；管理員可下載任何帳號的）。預設含圖片；images=0 只要文字
//   GET  /admin/backups                      備份狀態與歷史（2026-12-06，SPEC §18）：自己帳號的下載紀錄；管理員另看本機增量備份與全部帳號
//   POST /admin/ai                           AI 搜尋：自己帳號的供應商、模型與各家 API key（2026-11-29 Gemini；2026-12-01 加 Claude /
//                                            OpenAI / 相容，SPEC §15；action=save|clear，clear 帶 provider）
//
// 頁面由伺服器產生（不用 JavaScript，複製按鈕沿用 /jreader/shares.js）。表單只收同源 POST（同 /shares 停止分享）。
// 帳號模型與認證在 migration 0010、src/auth.ts。

import { OWNER_ID, type User } from './auth';
import { adminPage, esc, fmtDate, fmtNum } from './shares-admin';

// 日期欄的兩種寫法：寬螢幕完整「YYYY-MM-DD HH:mm」、窄螢幕「M/D」（CSS 依寬度切換，見 td.when）
export function whenCell(iso: string | null): string {
  const full = fmtDate(iso);
  const m = /^\d{4}-(\d{2})-(\d{2}) /.exec(full);
  if (!m) return esc(full);
  return `<span class="d-long">${esc(full)}</span><span class="d-short" title="${esc(full)}">${Number(m[1])}/${Number(m[2])}</span>`;
}
import { publicFile } from './files';
import { parseSharedFrom, readHtml, type DocRow } from './store';
import { absolutizeImages } from './images';
import { semanticEnabled } from './semantic';
import { raindropEnabled } from './raindrop';
import { ZipSinkError, ZipWriter } from './zip';
import { finishRun, listRuns, RunLog, startRun, viewState, type RunRow, type RunState } from './backup-log';
import {
  AI_LABELS, AI_PROVIDER_IDS, aiKeyStorageEnabled, cleanModel, compatKeyOrphaned, DEFAULT_MODELS, getStoredAi, normalizeBaseUrl, parseProvider, setAiKey, setAiPrefs,
  storedConfig, validateAiKey, type AiProvider,
} from './ai-config';
import { isAdmin, isSameOriginForm, isTopLevelNavigation, safeDecode, sha256Hex, ulid, uid, type Env } from './util';
import { htmlLang, isEn, t } from './i18n';

const DAYS = 30;
const DAY_MS = 86400_000;

// ---------------------------------------------------------------------------
// 共用

const page = (title: string, body: string, user: User, status = 200): Response => adminPage(title, body, user, status, ADMIN_CSS);

const ADMIN_CSS = `
.kpis { grid-template-columns: repeat(5, minmax(0, 1fr)); }
@media (max-width: 640px) { .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; }
.grid2 > .card { margin: 0; }
form.inline { display: inline; }
.form { display: grid; grid-template-columns: 90px minmax(0, 1fr); gap: 8px 10px; align-items: baseline; max-width: 480px; }
.form label { color: var(--muted); font-size: 13px; }
.form input, .form select { width: 100%; height: 30px; padding: 0 8px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg); color: var(--text); font: inherit; font-size: 14px; }
.form .full { grid-column: 1 / -1; }
.form .ai-h { margin-top: 8px; font-size: 13px; font-weight: 600; }
.token { font: 13px ui-monospace,Menlo,monospace; word-break: break-all; }
.tag { display: inline-block; font-size: 11px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--line); color: var(--muted); }
.tag.off { color: var(--danger); border-color: var(--danger); }
.ok { color: var(--muted); }
.warn { border: 1px solid var(--line); border-left: 3px solid var(--danger); border-radius: 8px; padding: 10px 12px; font-size: 13px; margin: 0 0 12px; }
dl.sys { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; margin: 0; font-size: 14px; }
dl.sys dt { color: var(--muted); } dl.sys dd { margin: 0; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
/* 備份歷史：窄螢幕讓外層 .scroll 橫向捲，不把結果欄擠成一行幾個字 */
table.runs { min-width: 680px; } table.runs td.meta { white-space: nowrap; }
/* 最近存入（2027-01-02）：日期欄不折行；窄螢幕只顯示「月/日」，完整時間放 title。原本手機上一個日期折成三行 */
td.when, td.nowrap, th.nowrap { white-space: nowrap; }
td.when .d-short { display: none; }
@media (max-width: 640px) { td.when .d-long { display: none; } td.when .d-short { display: inline; } }
.live + .live { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--line); }
.live-h { display: flex; align-items: baseline; gap: 8px; margin-bottom: 10px; } .live-h .tag { margin-left: auto; }
.pbar { height: 8px; border-radius: 4px; background: var(--line); overflow: hidden; margin-bottom: 12px; } .pbar > div { height: 100%; background: var(--accent); }
table.runs details > summary { cursor: pointer; list-style: none; } table.runs details > summary::-webkit-details-marker { display: none; }
.run-d { font-size: 12px; color: var(--muted); margin-top: 6px; max-width: 420px; overflow-wrap: anywhere; line-height: 1.5; }
svg.bars30 { width: 100%; height: auto; display: block; color: var(--muted); }
`;

function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function taipeiDay(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

// email 唯一索引擋下來的（其他資料庫錯誤照樣往上丟，不要全部顯示成「email 已有帳號」）
const isUniqueError = (e: unknown) => /UNIQUE/i.test(String((e as Error)?.message ?? e));
const forbidden = (user: User) => page(t('沒有權限 · JReader'), `<p class="empty">${t('沒有權限')}</p>`, user, 403);
const notFound = (user: User) => page(t('找不到 · JReader'), `<p class="empty">${t('找不到這個帳號')}</p>`, user, 404);
const redirect = (req: Request, to: string) => Response.redirect(new URL(to, req.url).toString(), 303);

// 伺服器產生的長條圖（SVG）：近 30 天每天幾篇，每根有 <title>
function barChart(series: { day: string; n: number }[], what: string): string {
  const W = 640, H = 170, L = 30, R = 8, T = 10, B = 24;
  const max = Math.max(1, ...series.map((d) => d.n));
  const step = max <= 4 ? 1 : Math.ceil(max / 4);
  const top = step * Math.ceil(max / step);
  const bw = (W - L - R) / series.length;
  const y = (v: number) => T + (H - T - B) * (1 - v / top);
  const grid = Array.from({ length: Math.floor(top / step) + 1 }, (_, k) => k * step)
    .map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="currentColor" stroke-opacity=".18"/><text x="${L - 5}" y="${y(v) + 4}" text-anchor="end" font-size="10" fill="currentColor">${v}</text>`).join('');
  const last = series.length - 1;
  const bars = series.map((d, i) => {
    const x = L + i * bw;
    const label = i === last || (i % 7 === 0 && last - i >= 4)
      ? `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 7}" text-anchor="middle" font-size="10" fill="currentColor">${d.day.slice(5).replace('-', '/')}</text>` : '';
    return `<rect x="${(x + bw * 0.15).toFixed(1)}" y="${y(d.n).toFixed(1)}" width="${(bw * 0.7).toFixed(1)}" height="${(H - B - y(d.n)).toFixed(1)}" rx="2" fill="var(--accent)" opacity=".8"><title>${t('{d}：{what} {n} 篇', { d: d.day, what, n: d.n })}</title></rect>${label}`;
  }).join('');
  return `<svg class="bars30" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('近 {n} 天{what}篇數', { n: series.length, what }))}">${grid}${bars}</svg>`;
}

function hbars(rows: { key: string; n: number }[]): string {
  if (!rows.length) return `<p class="empty">${t('還沒有資料')}</p>`;
  const max = Math.max(...rows.map((r) => r.n));
  return `<table class="bars">${rows.map((r) => `<tr><td>${esc(r.key)}</td><td class="bar"><div class="b" style="width:${Math.max(3, (r.n / max) * 100).toFixed(0)}%"></div></td><td class="num">${fmtNum(r.n)}</td></tr>`).join('')}</table>`;
}

// 帳號的 email 說明：owner 的登入 email 在 secret ACCESS_ALLOWED_EMAILS，不在 users 表
const emailNote = (u: { id: string; email: string | null }) =>
  u.email ?? (u.id === OWNER_ID ? t('（登入 email 設在伺服器 secret）') : t('（沒有 email，只能用 token）'));

// 值是繁中鍵，顯示時過 t()（userStats 在請求範圍內呼叫）
const SOURCE_LABEL: Record<string, string> = {
  'jread-extension': 'JRead 擴充 / App', web: '網頁版貼網址', 'readwise-import': 'Readwise 匯入',
};

// ---------------------------------------------------------------------------
// 統計（頁面與測試共用）

export async function userStats(env: Env, userId: string, now = Date.now()) {
  const c = await env.DB.prepare(`SELECT
      SUM(deleted_at IS NULL) AS total,
      SUM(deleted_at IS NULL AND location = 'new') AS inbox,
      SUM(deleted_at IS NULL AND location = 'later') AS later,
      SUM(deleted_at IS NULL AND location = 'archive') AS archive,
      SUM(deleted_at IS NOT NULL) AS trash,
      SUM(deleted_at IS NULL AND share_slug IS NOT NULL) AS shared,
      SUM(deleted_at IS NULL AND notes IS NOT NULL AND notes != '') AS noted,
      SUM(deleted_at IS NULL AND last_read_at IS NOT NULL AND reading_progress < 0.98) AS in_progress,
      SUM(deleted_at IS NULL AND status = 'failed') AS failed,
      SUM(deleted_at IS NULL AND status = 'processing') AS processing
    FROM documents WHERE user_id = ?`).bind(userId).first<Record<string, number | null>>();
  const n = (k: string) => Number(c?.[k] ?? 0);
  const from = taipeiDay(now - (DAYS - 1) * DAY_MS);
  const [hl, tags, daily, sources, topTags, recent] = await Promise.all([
    env.DB.prepare('SELECT COUNT(*) AS n FROM highlights WHERE user_id = ? AND deleted_at IS NULL').bind(userId).first<{ n: number }>(),
    env.DB.prepare(`SELECT COUNT(DISTINCT lower(t.name)) AS n FROM document_tags t JOIN documents d ON d.id = t.doc_id
      WHERE d.user_id = ? AND d.deleted_at IS NULL`).bind(userId).first<{ n: number }>(),
    // 台灣時間分日：created_at 是 UTC ISO，加 8 小時再取日期
    env.DB.prepare(`SELECT substr(strftime('%Y-%m-%dT%H:%M:%S', created_at, '+8 hours'), 1, 10) AS day, COUNT(*) AS n FROM documents
      WHERE user_id = ? AND created_at >= ? GROUP BY day`).bind(userId, new Date(Date.parse(from + 'T00:00:00+08:00')).toISOString())
      .all<{ day: string; n: number }>(),
    env.DB.prepare(`SELECT COALESCE(source, '（未記錄）') AS key, COUNT(*) AS n FROM documents WHERE user_id = ? AND deleted_at IS NULL
      GROUP BY key ORDER BY n DESC LIMIT 8`).bind(userId).all<{ key: string; n: number }>(),
    env.DB.prepare(`SELECT MIN(t.name) AS key, COUNT(DISTINCT t.doc_id) AS n FROM document_tags t JOIN documents d ON d.id = t.doc_id
      WHERE d.user_id = ? AND d.deleted_at IS NULL GROUP BY lower(t.name) ORDER BY n DESC, key LIMIT 12`).bind(userId).all<{ key: string; n: number }>(),
    env.DB.prepare(`SELECT id, title, url, site_name, location, created_at FROM documents WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT 10`).bind(userId).all<{ id: string; title: string | null; url: string; site_name: string | null; location: string; created_at: string }>(),
  ]);
  const byDay = new Map(daily.results.map((r) => [r.day, r.n]));
  return {
    total: n('total'), inbox: n('inbox'), later: n('later'), archive: n('archive'), trash: n('trash'),
    shared: n('shared'), noted: n('noted'), in_progress: n('in_progress'), failed: n('failed'), processing: n('processing'),
    highlights: hl?.n ?? 0, tags: tags?.n ?? 0,
    saved_daily: Array.from({ length: DAYS }, (_, i) => {
      const day = taipeiDay(now - (DAYS - 1 - i) * DAY_MS);
      return { day, n: byDay.get(day) ?? 0 };
    }),
    sources: sources.results.map((r) => ({ key: SOURCE_LABEL[r.key] ? t(SOURCE_LABEL[r.key]) : r.key === '（未記錄）' ? t('（未記錄）') : r.key, n: r.n })),
    top_tags: topTags.results,
    recent: recent.results,
  };
}

export async function systemStats(req: Request, env: Env) {
  let webCore: string | null = null;
  try {
    const res = await env.ASSETS.fetch(new Request(new URL('/core/core-manifest.json', req.url), { method: 'GET' }));
    if (res.ok) webCore = ((await res.json()) as { version?: string }).version ?? null;
  } catch {}
  const [mig, ping, img, emb, rd, users] = await Promise.all([
    env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1').first<{ name: string }>().catch(() => null),
    env.DB.prepare('SELECT 1').run(), // meta.size_after＝資料庫目前大小
    env.DB.prepare(`SELECT SUM(status = 'ready') AS ready, SUM(status = 'failed') AS failed, COALESCE(SUM(CASE WHEN status = 'ready' THEN bytes END), 0) AS bytes FROM images`)
      .first<{ ready: number | null; failed: number | null; bytes: number }>(),
    env.DB.prepare(`SELECT SUM(embed_chunks IS NOT NULL) AS done, SUM(embed_chunks IS NULL) AS pending FROM documents WHERE deleted_at IS NULL AND html_key IS NOT NULL`)
      .first<{ done: number | null; pending: number | null }>(),
    env.DB.prepare(`SELECT COALESCE(raindrop_state, '—') AS key, COUNT(*) AS n FROM documents WHERE user_id = ? GROUP BY key ORDER BY n DESC`)
      .bind(OWNER_ID).all<{ key: string; n: number }>(),
    env.DB.prepare(`SELECT u.id, u.name, u.email, u.role, u.disabled_at, u.created_at,
        (SELECT COUNT(*) FROM documents d WHERE d.user_id = u.id AND d.deleted_at IS NULL) AS docs,
        (SELECT MAX(created_at) FROM documents d WHERE d.user_id = u.id) AS last_saved
      FROM users u ORDER BY u.created_at`).all<{ id: string; name: string; email: string | null; role: string; disabled_at: string | null; created_at: string; docs: number; last_saved: string | null }>(),
  ]);
  const meta = env.CF_VERSION_METADATA;
  return {
    commit: meta?.tag || null, deployed_at: meta?.timestamp || null, web_core: webCore, migration: mig?.name ?? null,
    db_bytes: Number((ping.meta as { size_after?: number }).size_after ?? 0),
    images: { ready: img?.ready ?? 0, failed: img?.failed ?? 0, bytes: img?.bytes ?? 0 },
    semantic: { enabled: semanticEnabled(env), done: emb?.done ?? 0, pending: emb?.pending ?? 0 },
    raindrop: { enabled: raindropEnabled(env), states: rd.results },
    users: users.results,
  };
}

// ---------------------------------------------------------------------------
// 總覽

async function dashboard(req: Request, env: Env, user: User): Promise<Response> {
  const s = await userStats(env, user.id);
  const saved30 = s.saved_daily.reduce((a, d) => a + d.n, 0);
  const kpi = (v: number, label: string, href?: string) =>
    `<div class="kpi"><b>${href ? `<a href="${href}" style="color:inherit;text-decoration:none">${fmtNum(v)}</a>` : fmtNum(v)}</b><span>${label}</span></div>`;
  const loc: Record<string, string> = { new: 'Inbox', later: 'Later', archive: 'Archive' };
  let body = `<h1>${t('JReader 總覽')}</h1><p class="sub">${t('{name} 的書庫', { name: esc(user.name) })}</p>
<div class="kpis">${kpi(s.total, t('文章（不含垃圾桶）'))}${kpi(s.inbox, 'Inbox', '/core/reader/reader.html?tab=inbox')}${kpi(s.later, 'Later')}${kpi(s.archive, 'Archive')}${kpi(s.highlights, t('重點'))}${kpi(s.tags, t('標籤'))}${kpi(s.in_progress, t('讀到一半'))}${kpi(s.shared, t('分享中'), '/shares')}${kpi(s.noted, t('有筆記'))}${kpi(s.trash, t('垃圾桶'))}</div>
${s.failed || s.processing ? `<p class="warn">${s.processing ? t('{n} 篇還在抓取中。', { n: fmtNum(s.processing) }) : ''}${s.failed ? t('{n} 篇抓取失敗（沒有內文），可在 JRead 打開原文後重新送出', { n: fmtNum(s.failed) }) : ''}</p>` : ''}
<section class="card"><h2>${t('近 {n} 天存入（共 {total} 篇）', { n: DAYS, total: fmtNum(saved30) })}</h2>${barChart(s.saved_daily, t('存入'))}</section>
<div class="grid2"><section class="card"><h2>${t('來源')}</h2>${hbars(s.sources)}</section>
<section class="card"><h2>${t('最常用的標籤')}</h2>${hbars(s.top_tags)}</section></div>
<section class="card" style="margin-top:16px"><h2>${t('最近存入')}</h2>${s.recent.length ? `<div class="scroll"><table><tr><th>${t('文章')}</th><th class="nowrap">${t('資料夾')}</th><th class="nowrap">${t('存入')}</th></tr>
${s.recent.map((r) => `<tr><td class="title"><a href="/core/reader/article.html?id=${encodeURIComponent(r.id)}">${esc(r.title || r.url)}</a><div class="meta">${esc(r.site_name || '')}</div></td>
<td class="nowrap">${esc(loc[r.location] ?? r.location)}</td><td class="meta when">${whenCell(r.created_at)}</td></tr>`).join('')}</table></div>` : `<p class="empty">${t('還沒有文章')}</p>`}</section>
${await aiCard(req, env, user)}
${await backupCard(env, user.id, user.name)}`;

  if (user.role === 'admin') {
    const sys = await systemStats(req, env);
    const rdTotal = sys.raindrop.states.map((r) => `${r.key} ${fmtNum(r.n)}`).join(t('、'));
    body += `<section class="card"><h2>${t('系統')}</h2><dl class="sys">
<dt>${t('部署')}</dt><dd>${sys.commit ? `<span class="token">${esc(sys.commit.slice(0, 12))}</span>　${fmtDate(sys.deployed_at)}` : t('本機（沒有部署資訊）')}</dd>
<dt>JRead web core</dt><dd>${esc(sys.web_core ?? '—')}</dd>
<dt>${t('資料庫')}</dt><dd>${fmtBytes(sys.db_bytes)}${isEn() ? ' (' : '（'}migration ${esc(sys.migration ?? '—')}${isEn() ? ')' : '）'}</dd>
<dt>${t('圖片（R2）')}</dt><dd>${t('{n} 張、{size}；搬不到 {f} 張', { n: fmtNum(sys.images.ready), size: fmtBytes(sys.images.bytes), f: fmtNum(sys.images.failed) })}</dd>
<dt>${t('語意搜尋')}</dt><dd>${sys.semantic.enabled ? t('已算 {d} 篇、還沒算 {p} 篇', { d: fmtNum(sys.semantic.done), p: fmtNum(sys.semantic.pending) }) : t('關閉（本機）')}</dd>
<dt>Raindrop</dt><dd>${sys.raindrop.enabled ? esc(rdTotal) : t('關閉（沒設 token）')}</dd>
</dl></section>
<section class="card"><h2>${t('帳號（{n}）', { n: sys.users.length })}</h2><div class="scroll"><table><tr><th>${t('帳號')}</th><th class="num">${t('文章')}</th><th>${t('最近存入')}</th><th></th></tr>
${sys.users.map((u) => `<tr><td class="title"><a href="/admin/users/${encodeURIComponent(u.id)}">${esc(u.name)}</a> ${u.role === 'admin' ? `<span class="tag">${t('管理員')}</span>` : ''}${u.disabled_at ? ` <span class="tag off">${t('停用')}</span>` : ''}
<div class="meta">${esc(emailNote(u))}</div></td><td class="num">${fmtNum(u.docs)}</td><td class="meta">${fmtDate(u.last_saved)}</td>
<td><a class="btn" href="/admin/backup?user=${encodeURIComponent(u.id)}">${t('備份')}</a></td></tr>`).join('')}</table></div>
<p class="note"><a href="/admin/users">${t('管理帳號 →')}</a></p></section>`;
  }
  return page(t('總覽 · JReader'), body, user);
}

// ---------------------------------------------------------------------------
// 帳號

type UserRow = { id: string; name: string; email: string | null; role: 'admin' | 'user'; created_at: string; disabled_at: string | null };
type TokenRow = { id: string; label: string | null; created_at: string; last_used_at: string | null };

async function getUser(env: Env, id: string): Promise<UserRow | null> {
  return env.DB.prepare('SELECT id, name, email, role, created_at, disabled_at FROM users WHERE id = ?').bind(id).first<UserRow>();
}

// 產生 token：32 bytes 隨機（base64url，43 字），只存 SHA-256
export async function createToken(env: Env, userId: string, label: string | null): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await env.DB.prepare('INSERT INTO api_tokens (id, user_id, hash, label, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(ulid(), userId, await sha256Hex(token), label, new Date().toISOString()).run();
  return token;
}

// email：Access 登入用；空白＝沒有。owner 的 email 在 secret ACCESS_ALLOWED_EMAILS，其他帳號不能用同一個
function cleanEmail(env: Env, raw: unknown): { email: string | null; error?: string } {
  const e = String(raw ?? '').trim().toLowerCase();
  if (!e) return { email: null };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return { email: null, error: t('email 格式不對') };
  const ownerEmails = (env.ACCESS_ALLOWED_EMAILS || '').split(',').map((s) => s.trim().toLowerCase());
  if (ownerEmails.includes(e)) return { email: null, error: t('這個 email 是管理員（owner）登入用的') };
  return { email: e };
}

function tokenShown(token: string, who: string, back: string): string {
  return `<section class="card"><h2>${t('{who} 的新 token', { who: esc(who) })}</h2>
<p class="warn">${t('只會顯示這一次，離開這頁就看不到了。請現在複製，貼到 JRead（擴充或 App 的設定 → 儲存服務選 JReader，網址填這個網站）')}</p>
<div class="url"><input type="text" readonly value="${esc(token)}" aria-label="token"><button type="button" data-copy="${esc(token)}">${t('複製')}</button></div>
<div class="actions" style="margin-top:12px"><a class="btn" href="${back}">${t('完成')}</a></div></section>`;
}

async function usersPage(req: Request, env: Env, user: User, error = ''): Promise<Response> {
  const sys = await systemStats(req, env);
  const body = `<h1>${t('帳號')}</h1><p class="sub">${t('每個帳號有自己的書庫（文章、重點、標籤、分享各自分開）。圖片在伺服器上共用，同一張圖只存一份')}</p>
<section class="card"><div class="scroll"><table><tr><th>${t('帳號')}</th><th>${t('角色')}</th><th class="num">${t('文章')}</th><th>${t('建立')}</th><th></th></tr>
${sys.users.map((u) => `<tr><td class="title"><a href="/admin/users/${encodeURIComponent(u.id)}">${esc(u.name)}</a>${u.disabled_at ? ` <span class="tag off">${t('停用')}</span>` : ''}
<div class="meta">${esc(emailNote(u))}</div></td><td>${u.role === 'admin' ? t('管理員') : t('一般')}</td>
<td class="num">${fmtNum(u.docs)}</td><td class="meta">${fmtDate(u.created_at)}</td><td><a class="btn" href="/admin/users/${encodeURIComponent(u.id)}">${t('管理')}</a></td></tr>`).join('')}</table></div></section>
<section class="card"><h2>${t('新增帳號')}</h2>${error ? `<p class="warn">${esc(error)}</p>` : ''}
<form method="post" action="/admin/users" class="form">
<label for="n">${t('名稱')}</label><input id="n" name="name" required maxlength="50">
<label for="e">email</label><input id="e" name="email" type="email" maxlength="200" placeholder="${t('網頁版登入用，可以先空著')}">
<label for="r">${t('角色')}</label><select id="r" name="role"><option value="user">${t('一般（只看得到自己的書庫）')}</option><option value="admin">${t('管理員（可以管理帳號、看系統狀態）')}</option></select>
<div class="full actions"><button type="submit">${t('新增並產生 token')}</button></div></form>
<p class="note">${t('App 與擴充只要 token 就能用。網頁版（{host}）要用 email 登入的話，還要到 Cloudflare Zero Trust → Access → 應用程式「JReader」的原則把這個 email 加進去，不然會被擋在登入頁', { host: esc(new URL(req.url).host) })}</p></section>`;
  return page(t('帳號 · JReader'), body, user);
}

async function userPage(env: Env, user: User, target: UserRow, extra = '', error = ''): Promise<Response> {
  const admin = user.role === 'admin';
  const { results: tokens } = await env.DB.prepare('SELECT id, label, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC')
    .bind(target.id).all<TokenRow>();
  const docs = await env.DB.prepare('SELECT COUNT(*) AS n FROM documents WHERE user_id = ?').bind(target.id).first<{ n: number }>();
  const base = `/admin/users/${encodeURIComponent(target.id)}`;
  const isOwner = target.id === OWNER_ID;
  const nDocs = docs?.n ?? 0;
  let body = `${admin ? `<a class="back" href="/admin/users">${t('← 帳號')}</a>` : ''}<h1>${esc(target.name)}</h1>
<p class="sub">${target.role === 'admin' ? t('管理員') : t('一般帳號')}　·　${esc(emailNote(target))}　·　${t('建立於 {d}', { d: fmtDate(target.created_at) })}　·　${t('文章 {n} 篇', { n: fmtNum(nDocs) })}${target.disabled_at ? `　·　<strong>${t('已停用（{d}）', { d: fmtDate(target.disabled_at) })}</strong>` : ''}</p>
${error ? `<p class="warn">${esc(error)}</p>` : ''}${extra}
<section class="card"><h2>Token</h2><p class="sub" style="margin-bottom:10px">${t('JRead 擴充、iOS App、RSS 等程式用 token 連進來。每台裝置各用一個，弄丟或不用了就撤銷那一個')}</p>
${tokens.length ? `<div class="scroll"><table><tr><th>${t('名稱')}</th><th>${t('建立')}</th><th>${t('最近使用')}</th><th></th></tr>
${tokens.map((tk) => `<tr><td>${esc(tk.label || t('（沒有名稱）'))}</td><td class="meta">${fmtDate(tk.created_at)}</td><td class="meta">${fmtDate(tk.last_used_at)}</td>
<td><form class="inline" method="post" action="${base}/tokens/${encodeURIComponent(tk.id)}/revoke"><button type="submit" class="danger">${t('撤銷')}</button></form></td></tr>`).join('')}</table></div>`
    : `<p class="empty">${t('還沒有 token')}</p>`}
${isOwner ? `<p class="note">${t('另外還有部署時設定的那一組（伺服器 secret API_TOKEN_HASH，JRead 與 tools 目前用的），不在這張表裡；要換照 docs/deploy-runbook.md 11.1')}</p>` : ''}
<form method="post" action="${base}/tokens" class="form" style="margin-top:12px"><label for="l">${t('名稱')}</label><input id="l" name="label" maxlength="50" placeholder="${t('例如 iPhone、Mac Chrome')}">
<div class="full actions"><button type="submit">${t('產生新 token')}</button></div></form></section>
${await backupCard(env, target.id, target.name)}`;
  if (admin) {
    body += `<section class="card"><h2>${t('帳號資料')}</h2><form method="post" action="${base}/update" class="form">
<label for="n">${t('名稱')}</label><input id="n" name="name" required maxlength="50" value="${esc(target.name)}">
${isOwner ? '' : `<label for="e">email</label><input id="e" name="email" type="email" maxlength="200" value="${esc(target.email ?? '')}">`}
<div class="full actions"><button type="submit">${t('儲存')}</button></div></form>
${isOwner ? `<p class="note">${t('管理員本人的登入 email 在伺服器 secret ACCESS_ALLOWED_EMAILS，不在這裡改')}</p>` : `
<div class="actions" style="margin-top:14px">${target.disabled_at
      ? `<form class="inline" method="post" action="${base}/enable"><button type="submit">${t('重新啟用')}</button></form>`
      : `<form class="inline" method="post" action="${base}/disable"><button type="submit" class="danger">${t('停用帳號')}</button></form>`}
${nDocs === 0 ? `<form class="inline" method="post" action="${base}/delete"><button type="submit" class="danger">${t('刪除帳號')}</button></form>` : ''}</div>
<p class="note">${t('停用：這個帳號的 token 與登入立刻失效，資料保留，可以重新啟用。')}${nDocs === 0 ? '' : t('有文章的帳號不能直接刪除（先下載備份、停用即可）')}</p>`}</section>`;
  }
  return page(`${target.name} · JReader`, body, user);
}

// ---------------------------------------------------------------------------
// AI 搜尋：自己帳號的供應商、模型與各家 API key（SPEC §15；加密存 users.<供應商>_key_enc，src/ai-config.ts）
// 網頁版的 AI 搜尋用這裡的；JRead 擴充 / App 設定頁有填 key 時優先用它們的。key 不回給瀏覽器，只顯示末四碼。
// 頁面不用 JavaScript：四家各一組 key / 模型欄位同一張表單，選單決定用哪家

// 訊息是繁中鍵，顯示時過 t()
const AI_MSG: Record<string, [string, boolean]> = {
  saved: ['已儲存，網頁版與 JRead 都能用 AI 搜尋了', false],
  cleared: ['已清除', false],
  nokey: ['選用的供應商還沒有 API key，沒有儲存', true],
  nobase: ['OpenAI 相容要填 https 開頭的 base URL 與模型名，沒有儲存', true],
  invalid: ['key 無效（供應商拒絕），沒有儲存', true],
  network: ['連不上 AI 供應商，沒有儲存，請稍後再試', true],
  http: ['AI 供應商回應異常，沒有儲存，請稍後再試', true],
};
const AI_KEY_URLS: Record<AiProvider, string> = {
  gemini: 'https://aistudio.google.com/apikey',
  claude: 'https://platform.claude.com/settings/keys',
  openai: 'https://platform.openai.com/api-keys',
  compatible: '',
};

async function aiCard(req: Request, env: Env, user: User): Promise<string> {
  const head = `<section class="card"><h2>${t('AI 搜尋')}</h2><p class="sub" style="margin-bottom:12px">${t('在 JRead 文章清單按工具列的「AI」，用一句話描述想找的文章，AI 會搜尋你的書庫並說明每一篇為什麼列入。可用 Google Gemini、Claude、OpenAI 或 OpenAI 相容服務，費用算在你填的 key 上。JRead 擴充或 App 設定頁改了 AI 設定會同步到這裡；設定頁有填 key 時，擴充與 App 優先用自己那把')}</p>`;
  if (!aiKeyStorageEnabled(env)) return `${head}<p class="note">${t('伺服器還沒設定加密金鑰（secret GEMINI_KEY_SECRET），暫時不能在這裡存 key；JRead 擴充 / App 用自己設定的 key 照樣能用')}</p></section>`;
  const label = (p: AiProvider) => t(AI_LABELS[p]);
  const s = await getStoredAi(env, user.id);
  const cfg = storedConfig(s);
  const qp = new URL(req.url).searchParams;
  const msg = AI_MSG[qp.get('ai') ?? ''];
  const who = parseProvider(qp.get('p'));
  const msgText = msg ? (who && msg[1] ? t('{provider}：{msg}', { provider: label(who), msg: t(msg[0]) }) : t(msg[0])) : '';
  const rows = AI_PROVIDER_IDS.map((p) => {
    const k = s.keys[p];
    const def = DEFAULT_MODELS[p];
    return `<div class="full ai-h">${esc(label(p))}${k ? `<span class="ok">${t('　已設定（結尾 {last}）', { last: `<span class="token">${esc(k.slice(-4))}</span>` })}</span>` : ''}</div>
${p === 'compatible' ? `<label for="ai-base">Base URL</label><input id="ai-base" name="base_url" type="url" maxlength="300" placeholder="https://…/v1" value="${esc(s.baseUrl)}">` : ''}
<label for="ai-key-${p}">API key</label><input id="ai-key-${p}" name="key_${p}" type="password" autocomplete="off" maxlength="300" placeholder="${k ? t('留空＝沿用已存的 key') : t('貼上 API key')}">
<label for="ai-model-${p}">${t('模型')}</label><input id="ai-model-${p}" name="model_${p}" maxlength="200" autocomplete="off" spellcheck="false" placeholder="${def ? esc(t('空白＝{model}', { model: def })) : t('必填，例如 deepseek-chat')}" value="${esc(s.models[p] ?? '')}">`;
  }).join('\n');
  const clears = AI_PROVIDER_IDS.filter((p) => s.keys[p]).map((p) =>
    `<form class="inline" method="post" action="/admin/ai"><input type="hidden" name="action" value="clear"><input type="hidden" name="provider" value="${p}"><button type="submit" class="danger">${t('清除 {provider} key', { provider: esc(label(p)) })}</button></form>`).join(' ');
  const links = AI_PROVIDER_IDS.filter((p) => AI_KEY_URLS[p]).map((p) => `<a href="${AI_KEY_URLS[p]}" rel="noopener noreferrer" target="_blank">${esc(label(p))}</a>`).join(t('、'));
  return `${head}${msgText ? `<p class="${msg![1] ? 'warn' : 'note'}">${esc(msgText)}</p>` : ''}
<p class="sub" style="margin-bottom:10px">${t('目前：')}${cfg ? `${esc(label(cfg.provider))}${isEn() ? ' (' : '（'}<span class="token">${esc(cfg.model)}</span>${isEn() ? ')' : '）'}` : t('還沒設定')}</p>
<form method="post" action="/admin/ai" class="form"><input type="hidden" name="action" value="save">
<label for="ai-provider">${t('使用')}</label><select id="ai-provider" name="provider">${AI_PROVIDER_IDS.map((p) => `<option value="${p}"${p === s.provider ? ' selected' : ''}>${esc(label(p))}</option>`).join('')}</select>
${rows}
<div class="full actions"><button type="submit">${t('驗證並儲存')}</button></div></form>
${clears ? `<div class="actions" style="margin-top:10px">${clears}</div>` : ''}
<p class="note">${t('新填的 key 存之前會先跟供應商驗證，無效的不存；模型名可以直接貼新推出的。key 從 {links} 取得；OpenAI 相容填服務商給的 base URL（例如 OpenRouter 的 https://openrouter.ai/api/v1）。key 加密存在伺服器，頁面只顯示結尾四碼', { links })}</p></section>`;
}

async function aiPost(req: Request, env: Env): Promise<Response> {
  const form = await req.formData();
  const back = (m: string, p?: AiProvider) => redirect(req, `/admin?ai=${m}${p ? `&p=${p}` : ''}`);
  if (!aiKeyStorageEnabled(env)) return back('http');
  const me = uid(env);
  if (form.get('action') === 'clear') {
    const p = parseProvider(form.get('provider'));
    if (p) await setAiKey(env, me, p, null);
    return back('cleared');
  }
  const provider = parseProvider(form.get('provider')) ?? 'gemini';
  const s = await getStoredAi(env, me);
  const rawBase = String(form.get('base_url') ?? '').trim();
  const baseUrl = rawBase ? normalizeBaseUrl(rawBase) : '';
  if (baseUrl === null) return back('nobase', 'compatible');
  const models: Partial<Record<AiProvider, string>> = {};
  for (const p of AI_PROVIDER_IDS) {
    const m = cleanModel(form.get(`model_${p}`));
    if (m) models[p] = m;
  }
  // 新填的 key：全部先驗過才存（有一把無效就整張不存，免得半套）
  const fresh: Partial<Record<AiProvider, string>> = {};
  for (const p of AI_PROVIDER_IDS) {
    const k = String(form.get(`key_${p}`) ?? '').trim();
    if (!k) continue;
    if (p === 'compatible' && !baseUrl) return back('nobase', p);
    const v = await validateAiKey(p, k, baseUrl);
    if (v !== 'ok') return back(v === 'AUTH' ? 'invalid' : v === 'NETWORK' ? 'network' : 'http', p);
    fresh[p] = k;
  }
  const dropCompat = compatKeyOrphaned(s, baseUrl, fresh);
  if (!fresh[provider] && (!s.keys[provider] || (provider === 'compatible' && dropCompat))) return back('nokey', provider);
  if (provider === 'compatible' && (!baseUrl || !models.compatible)) return back('nobase', provider);
  if (dropCompat) await setAiKey(env, me, 'compatible', null);
  for (const [p, k] of Object.entries(fresh)) await setAiKey(env, me, p as AiProvider, k);
  await setAiPrefs(env, me, { provider, models, baseUrl });
  return back('saved');
}

// ---------------------------------------------------------------------------
// 下載備份（zip）

async function backupCard(env: Env, userId: string, name: string, link = true): Promise<string> {
  const img = await userImageTotals(env, userId);
  const href = `/admin/backup?user=${encodeURIComponent(userId)}`;
  return `<section class="card"><h2>${t('下載備份')}</h2><p class="sub" style="margin-bottom:12px">${t('一個 zip 檔：全部文章的資料（資料夾、標籤、筆記、閱讀進度）、重點、每篇文章的 HTML、文章裡的圖片，以及一份可以直接用瀏覽器打開的目錄 index.html。檔案是一邊產生一邊下載，下載途中請不要關掉分頁')}</p>
<div class="actions"><a class="btn" href="${href}">${t('下載 {name} 的完整備份（含 {n} 張圖片，約 {size}）', { name: esc(name), n: fmtNum(img.count), size: fmtBytes(img.bytes) })}</a>
<a class="btn" href="${href}&amp;images=0">${t('只要文字（不含圖片）')}</a></div>
${link ? `<p class="note"><a href="/admin/backups">${t('備份紀錄 →')}</a></p>` : ''}</section>`;
}

// ---------------------------------------------------------------------------
// 備份狀態與歷史（/admin/backups，SPEC §18）。資料來自 backup_runs（src/backup-log.ts）

// 本機增量備份超過這麼多天沒有成功的就標警示（排程每天一次，留兩天餘裕：出門、Mac 沒開）
export const LOCAL_WARN_DAYS = 3;

function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t('{s} 秒', { s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('{m} 分 {s} 秒', { m, s: s % 60 });
  return t('{h} 小時 {m} 分', { h: Math.floor(m / 60), m: m % 60 });
}

// 階段代碼 → 顯示文字（值是繁中鍵，顯示時過 t()）
const PHASE_LABEL: Record<string, string> = {
  documents: '文章 HTML', highlights: '重點', images: '圖片', finish: '收尾', done: '完成', tables: '資料表', blobs: '檔案', mirror: '同步第二份',
};
const STATE_LABEL: Record<RunState, string> = { running: '進行中', ok: '成功', failed: '失敗', aborted: '對方中斷', interrupted: '中斷' };

function runDetail(r: RunRow): Record<string, unknown> {
  try { return r.detail ? (JSON.parse(r.detail) as Record<string, unknown>) ?? {} : {}; } catch { return {}; }
}

function runKind(r: RunRow): string {
  if (r.kind === 'local') return t('本機增量備份');
  return runDetail(r).images === false ? t('下載 zip（只要文字）') : t('下載 zip（含圖片）');
}

// 結果欄：成功只有標籤；其他可以展開看停在哪裡與錯誤訊息
function runResult(r: RunRow, state: RunState): string {
  const tag = `<span class="tag${state === 'ok' || state === 'running' ? '' : ' off'}">${t(STATE_LABEL[state])}</span>`;
  if (state === 'ok') return tag;
  const where = [
    r.phase ? t('階段：{p}', { p: esc(t(PHASE_LABEL[r.phase] ?? r.phase)) }) : '',
    r.last_item ? t('最後處理：{f}', { f: esc(r.last_item) }) : '',
    t('最後更新：{at}', { at: fmtDate(r.updated_at) }),
  ].filter(Boolean).join('<br>');
  const why = state === 'interrupted' ? t('沒有結束紀錄：伺服器在這裡被中止（下載途中重新部署、超過 CPU 或記憶體上限），或連線被切斷')
    : state === 'aborted' ? t('下載的那一端中斷了（關掉分頁、取消下載、網路斷線或電腦睡眠）')
      : '';
  return `<details><summary>${tag}</summary><div class="run-d">${why ? `${why}<br>` : ''}${where}${r.error ? `<br><span class="token">${esc(r.error)}</span>` : ''}</div></details>`;
}

async function backupsPage(env: Env, user: User): Promise<Response> {
  const admin = user.role === 'admin';
  const now = Date.now();
  const runs = (await listRuns(env, admin ? { limit: 100 } : { userId: user.id, limit: 100 })).filter((r) => admin || r.kind === 'zip');
  const lastOk = (kind: 'zip' | 'local') => env.DB.prepare(`SELECT * FROM backup_runs WHERE kind = ? AND status = 'ok' ${kind === 'zip' ? 'AND user_id = ?' : ''} ORDER BY finished_at DESC LIMIT 1`)
    .bind(...(kind === 'zip' ? [kind, user.id] : [kind])).first<RunRow>();
  const ago = (iso: string) => {
    const days = Math.floor((now - Date.parse(iso)) / DAY_MS);
    if (Number.isNaN(days)) return '—';
    return days <= 0 ? t('今天') : t('{n} 天前', { n: days });
  };
  const lastLine = (r: RunRow | null) => (r?.finished_at ? `${fmtDate(r.finished_at)}${isEn() ? ' (' : '（'}${ago(r.finished_at)}${isEn() ? ')' : '）'}` : t('還沒有'));

  let status = '';
  let warn = '';
  if (admin) {
    const local = await lastOk('local');
    const days = local?.finished_at ? (now - Date.parse(local.finished_at)) / DAY_MS : Infinity;
    if (days > LOCAL_WARN_DAYS) {
      warn = `<p class="warn">${local ? t('本機增量備份已經超過 {n} 天沒有成功，請檢查每天的排程', { n: LOCAL_WARN_DAYS }) : t('還沒有成功的本機增量備份紀錄')}</p>`;
    }
    const d = local ? runDetail(local) : {};
    const tables = (d.tables ?? {}) as Record<string, number>;
    status += `<dt>${t('上次成功的本機增量備份')}</dt><dd>${lastLine(local)}${local && tables.documents !== undefined
      ? `<div class="meta">${t('文章 {d} 篇、檔案 {b} 個；這次下載 {n} 個（{size}）', { d: fmtNum(Number(tables.documents)), b: fmtNum(Number(d.blobs ?? 0)), n: fmtNum(local.files), size: fmtBytes(local.bytes) })}</div>` : ''}${local && d.versions_files !== undefined
      ? `<div class="meta">${t('被覆蓋前保留的舊版：{n} 個（{size}）', { n: fmtNum(Number(d.versions_files)), size: fmtBytes(Number(d.versions_bytes ?? 0)) })}</div>` : ''}</dd>`;
  }
  if (admin) {
    // 第二份（NAS，tools/backup 的 JREADER_BACKUP_MIRROR）：看最近一次成功的本機備份帶的同步結果
    const m = (await lastOk('local').then((r) => (r ? runDetail(r).mirror : null))) as { path?: string; status?: string; at?: string; reason?: string } | null | undefined;
    if (m?.path) {
      const why = m.reason === 'not-mounted' ? t('磁碟沒有掛載') : esc(m.reason ?? '');
      status += `<dt>${t('第二份')}</dt><dd>${m.status === 'ok' ? `${fmtDate(m.at ?? null)}${isEn() ? ' (' : '（'}${ago(m.at ?? '')}${isEn() ? ')' : '）'}` : `<span class="tag off">${t('未同步')}</span> ${why}`}<div class="meta">${esc(m.path)}</div></dd>`;
      if (m.status !== 'ok') warn += `<p class="warn">${t('第二份備份（{path}）沒有同步：{why}。磁碟掛載後排程會自動補', { path: esc(m.path), why })}</p>`;
    }
  }
  status += `<dt>${t('上次成功的下載 zip')}</dt><dd>${lastLine(await lastOk('zip'))}</dd>`;

  // 進行中（2026-12-06，備份中的執行動態）：正在跑的每一筆一張卡——階段、進度條、已處理的檔案與大小、
  // 已經跑多久、最後一次回報是幾秒前、正在處理哪個檔。頁面沒有 JavaScript，有進行中的就用 meta refresh 每 10 秒重新整理
  const running = runs.filter((r) => viewState(r, now) === 'running');
  const live = running.map((r) => {
    const d = runDetail(r);
    const pr = d.progress as { done?: number; total?: number } | undefined;
    // 本機備份：工具回報這個階段的 done / total；下載 zip：已寫的檔數 / 開始時估的總數
    const done = r.kind === 'zip' ? r.files : Number(pr?.done ?? 0);
    const total = r.kind === 'zip' ? Number(d.total ?? 0) : Number(pr?.total ?? 0);
    const pct = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : null;
    const since = Math.max(0, Math.round((now - Date.parse(r.updated_at)) / 1000));
    return `<div class="live"><div class="live-h"><b>${runKind(r)}</b>${admin && r.kind === 'zip' ? ` <span class="meta">${esc(r.user_name ?? r.user_id)}</span>` : ''}
<span class="tag">${r.phase ? esc(t(PHASE_LABEL[r.phase] ?? r.phase)) : t('進行中')}</span></div>
${pct === null ? '' : `<div class="pbar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><div style="width:${pct}%"></div></div>`}
<dl class="sys">${pct === null ? '' : `<dt>${t('進度')}</dt><dd>${pct}%${isEn() ? ' (' : '（'}${fmtNum(done)} / ${fmtNum(total)}${isEn() ? ')' : '）'}</dd>`}
<dt>${r.kind === 'zip' ? t('已寫入') : t('已下載')}</dt><dd>${t('{n} 個檔、{size}', { n: fmtNum(r.files), size: fmtBytes(r.bytes) })}</dd>
<dt>${t('已經跑了')}</dt><dd>${fmtDuration(now - Date.parse(r.started_at))}${isEn() ? ' (' : '（'}${t('{at} 開始', { at: fmtDate(r.started_at) })}${isEn() ? ')' : '）'}</dd>
<dt>${t('最後回報')}</dt><dd>${t('{s} 秒前', { s: since })}</dd>
${r.last_item ? `<dt>${t('正在處理')}</dt><dd class="meta">${esc(r.last_item)}</dd>` : ''}</dl></div>`;
  }).join('');
  const liveCard = running.length ? `<section class="card"><h2>${t('進行中')}</h2>${live}<p class="note">${t('這一頁每 10 秒自動更新。超過 5 分鐘沒有回報會改列為中斷')}</p></section>` : '';

  const rows = runs.map((r) => {
    const state = viewState(r, now);
    const end = r.finished_at ?? (state === 'running' ? new Date(now).toISOString() : r.updated_at);
    const d = runDetail(r);
    const sub = r.kind === 'local' ? esc(String(d.snapshot ?? '')) : admin ? esc(r.user_name ?? r.user_id) : '';
    return `<tr><td class="meta">${fmtDate(r.started_at)}</td><td>${runKind(r)}${sub ? `<div class="meta">${sub}</div>` : ''}</td><td>${runResult(r, state)}</td>
<td class="num">${fmtNum(r.files)}</td><td class="num">${fmtBytes(r.bytes)}</td><td class="num">${fmtDuration(Date.parse(end) - Date.parse(r.started_at))}</td></tr>`;
  }).join('');

  const body = `<h1>${t('備份')}</h1><p class="sub">${admin ? t('本機增量備份與下載 zip 的狀態與紀錄') : t('下載 zip 的狀態與紀錄')}</p>${warn}
${liveCard}<section class="card"><h2>${t('狀態')}</h2><dl class="sys">${status}</dl></section>
${await backupCard(env, user.id, user.name, false)}
<section class="card"><h2>${t('歷史')}</h2>${runs.length ? `<div class="scroll"><table class="runs"><tr><th>${t('開始')}</th><th>${t('種類')}</th><th>${t('結果')}</th><th class="num">${t('檔案')}</th><th class="num">${t('大小')}</th><th class="num">${t('耗時')}</th></tr>
${rows}</table></div><p class="note">${admin ? t('本機增量備份的檔案與大小是這次實際下載的量（沒變的不重抓）。失敗、中斷的列點一下結果可以看停在哪裡') : t('失敗、中斷的列點一下結果可以看停在哪裡')}</p>` : `<p class="empty">${t('還沒有備份紀錄')}</p>`}</section>`;
  const res = page(t('備份 · JReader'), body, user);
  // 有進行中的備份：每 10 秒重新整理（Refresh 標頭，不用 JavaScript；CSP 不擋）
  if (running.length) res.headers.set('Refresh', '10');
  return res;
}

// 一般帳號只能下載自己的；管理員可以下載任何帳號
async function backupZip(req: Request, env: Env, user: User, ctx?: ExecutionContext): Promise<Response> {
  const id = new URL(req.url).searchParams.get('user') || user.id;
  if (id !== user.id && user.role !== 'admin') return forbidden(user);
  const target = await getUser(env, id);
  if (!target) return notFound(user);
  const origin = new URL(req.url).origin;
  const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 16).replace('T', '_').replace(':', '');
  const images = new URL(req.url).searchParams.get('images') !== '0';
  const filename = `JReader-${target.id}-${stamp}${images ? '' : '-text'}.zip`;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  // 備份紀錄（src/backup-log.ts）：開始一列、過程每隔一段更新進度、結束寫結果。伺服器被硬切時停在 running，讀的時候判成「中斷」
  // total＝大約會寫進 zip 幾個檔（有內文的文章＋圖片），備份頁「進行中」算百分比用
  const nHtml = (await env.DB.prepare('SELECT COUNT(*) AS n FROM documents WHERE user_id = ? AND html_key IS NOT NULL').bind(target.id).first<{ n: number }>())?.n ?? 0;
  const total = nHtml + (images ? (await userImageTotals(env, target.id)).count : 0);
  const log = new RunLog(env, await startRun(env, {
    kind: 'zip', userId: target.id, actorId: user.id, phase: 'documents',
    detail: { images, commit: env.CF_VERSION_METADATA?.tag || null, total },
  }));
  // 不等它跑完就回應：瀏覽器一邊下載、這邊一邊產生（串流）
  const work = writeBackup(env, target, origin, writer, { images, log }).then(
    async (n) => {
      // 最後一刻對方才斷線：內容都產生完了，但沒送到
      try {
        await writer.close();
      } catch (e) {
        await finishRun(env, log.id, { ...log.snapshot(), status: 'aborted', error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
        return;
      }
      await finishRun(env, log.id, { ...log.snapshot(), status: 'ok', phase: 'done', detail: { images, commit: env.CF_VERSION_METADATA?.tag || null, total, counts: n } });
    },
    async (e) => {
      // ZipSinkError＝寫不出去（下載的人關分頁、斷網、取消）；其他＝產生內容時出錯（讀 D1 / R2 失敗等）
      const aborted = e instanceof ZipSinkError;
      console.error('[jreader] 備份 zip 產生失敗', target.id, aborted ? '（對方中斷）' : '', log.snapshot(), e);
      await finishRun(env, log.id, { ...log.snapshot(), status: aborted ? 'aborted' : 'failed', error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
      await writer.abort(e).catch(() => {});
    },
  );
  // 下載的人斷線後請求就結束了：waitUntil 讓上面的結束紀錄還來得及寫
  ctx?.waitUntil(work);
  return new Response(readable, {
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    },
  });
}

const PAGE = 500;

// 這個帳號的文章用到、已搬到 R2 的圖片（含垃圾桶裡的文章；同一張圖只算一次）
const USER_IMAGES_SQL = `FROM images i WHERE i.status = 'ready' AND i.r2_key IN
  (SELECT r.r2_key FROM image_refs r JOIN documents d ON d.id = r.doc_id WHERE d.user_id = ?)`;
export async function userImageTotals(env: Env, userId: string): Promise<{ count: number; bytes: number }> {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(i.bytes), 0) AS bytes ${USER_IMAGES_SQL}`).bind(userId).first<{ count: number; bytes: number }>();
  return { count: r?.count ?? 0, bytes: r?.bytes ?? 0 };
}

// 含圖片時：HTML 裡的 /img/<檔名> 改成 zip 內的相對路徑 ../img/<檔名>，離線打開也看得到圖；
// 沒搬到 R2 的圖（原站網址）照舊連外。不含圖片時補成 JReader 的絕對網址
function zipHtmlImages(html: string, origin: string, images: boolean): string {
  return images ? html.replaceAll('src="/img/', 'src="../img/') : absolutizeImages(html, origin);
}

// 依原順序逐一交出 load(item) 的結果，但背後同時先抓後面幾個（R2 一次讀一個，3 萬張圖光等回應就要一小時）。
// 同時進行的不超過 max 個；有 size 時，已抓好、還沒輪到的總量也不超過 budget bytes（不含正在寫進 zip 的那一個；單張圖最大 15MB，Worker 記憶體 128MB）。
// 至少會有一個在進行，單一項目超過 budget 也照樣抓
export async function* prefetchOrdered<T, R>(items: T[], load: (item: T) => Promise<R>,
  opts: { max: number; budget?: number; size?: (item: T) => number }): AsyncGenerator<R> {
  const queue: { p: Promise<R>; bytes: number }[] = [];
  let next = 0;
  let pending = 0;
  const fill = () => {
    while (next < items.length && queue.length < opts.max) {
      const bytes = opts.size ? opts.size(items[next]) : 0;
      if (queue.length && opts.budget && pending + bytes > opts.budget) break;
      const p = load(items[next++]);
      p.catch(() => {}); // 還沒輪到 await 時失敗不算 unhandled rejection；輪到時照樣丟出
      queue.push({ p, bytes });
      pending += bytes;
    }
  };
  fill();
  while (queue.length) {
    const head = queue.shift()!;
    const value = await head.p;
    pending -= head.bytes;
    fill();
    yield value;
  }
}

export async function writeBackup(env: Env, target: UserRow, origin: string, writer: WritableStreamDefaultWriter<Uint8Array>,
  opts: { images?: boolean; log?: RunLog } = {}): Promise<{ documents: number; highlights: number; images: number }> {
  const zip = new ZipWriter(writer);
  const log = opts.log;
  const withImages = opts.images !== false;
  // 文件：依 rowid 分頁讀（不一次載入全部）；HTML 每篇一個檔
  const docs: { id: string; title: string | null; url: string; site_name: string | null; location: string; created_at: string; deleted_at: string | null; tags: string[] }[] = [];
  const docLines: string[] = [];
  let after = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT rowid AS _rowid, * FROM documents WHERE user_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`)
      .bind(target.id, after, PAGE).all<DocRow & { _rowid: number; user_id: string; embed_chunks: number | null; embedded_at: string | null; raindrop_id: number | null }>();
    if (!results.length) break;
    after = results[results.length - 1]._rowid;
    const { results: tagRows } = await env.DB.prepare('SELECT doc_id, name FROM document_tags WHERE doc_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, name')
      .bind(JSON.stringify(results.map((r) => r.id))).all<{ doc_id: string; name: string }>();
    const tagMap = new Map<string, string[]>();
    for (const t of tagRows) tagMap.set(t.doc_id, [...(tagMap.get(t.doc_id) ?? []), t.name]);
    const htmls = prefetchOrdered(results, (r) => r.html_key ? readHtml(env, { html_key: r.html_key }) : Promise.resolve(''), { max: 16 });
    for (const r of results) {
      // 內部欄位（R2 key、語意搜尋、Raindrop 書籤 id、rowid）不放；其他原封不動
      // file 只留檔名、類型、大小（R2 key 不放，zip 也不含原檔）；shared_from 不放寄件人的帳號 id（同 v3 list）
      const { _rowid, user_id, html_key, embed_chunks, embedded_at, raindrop_id, file: rawFile, shared_from: rawFrom, ...rest0 } = r;
      const rest = { ...rest0, file: publicFile(rawFile as string | null), shared_from: parseSharedFrom(rawFrom as string | null) };
      const tags = tagMap.get(r.id) ?? [];
      const html = (await htmls.next()).value as string;
      const file = html ? `html/${r.id}.html` : null;
      docLines.push(JSON.stringify({ ...rest, tags, html_file: file }));
      docs.push({ id: r.id, title: r.title, url: r.url, site_name: r.site_name, location: r.location, created_at: r.created_at, deleted_at: r.deleted_at, tags });
      if (file) {
        await zip.add(file, standaloneHtml(r.title || r.url, r.url, zipHtmlImages(html, origin, withImages)), new Date(r.updated_at));
        await log?.tick(file, zip.bytes);
      }
    }
  }
  await log?.setPhase('highlights');
  const hlLines: string[] = [];
  let hAfter = 0;
  for (;;) {
    const { results } = await env.DB.prepare(`SELECT rowid AS _rowid, id, doc_id, text, position, orphaned, created_at, updated_at FROM highlights
      WHERE user_id = ? AND deleted_at IS NULL AND rowid > ? ORDER BY rowid LIMIT ?`).bind(target.id, hAfter, PAGE * 4)
      .all<{ _rowid: number; id: string; doc_id: string; text: string; position: number | null; orphaned: number; created_at: string; updated_at: string }>();
    if (!results.length) break;
    hAfter = results[results.length - 1]._rowid;
    for (const { _rowid, ...h } of results) hlLines.push(JSON.stringify(h));
  }
  // 圖片：R2 key 就是 img/<檔名>，zip 裡照同一個路徑放（HTML 已改成 ../img/）。圖片本來就壓縮過，不再壓
  let imageCount = 0;
  if (withImages) {
    await log?.setPhase('images');
    let iAfter = '';
    for (;;) {
      const { results } = await env.DB.prepare(`SELECT i.r2_key, i.updated_at, i.bytes ${USER_IMAGES_SQL} AND i.r2_key > ? ORDER BY i.r2_key LIMIT ?`)
        .bind(target.id, iAfter, PAGE).all<{ r2_key: string; updated_at: string | null; bytes: number | null }>();
      if (!results.length) break;
      iAfter = results[results.length - 1].r2_key;
      const loaded = prefetchOrdered(results, async (img) => {
        const obj = await env.BUCKET.get(img.r2_key);
        return obj ? new Uint8Array(await obj.arrayBuffer()) : null;
      }, { max: 16, budget: 32 * 1024 * 1024, size: (img) => img.bytes ?? 0 });
      for (const img of results) {
        const data = (await loaded.next()).value as Uint8Array | null;
        if (!data) continue; // D1 有紀錄但 R2 沒有檔（不該發生）：略過，HTML 那張就是破圖
        await zip.add(img.r2_key, data, img.updated_at ? new Date(img.updated_at) : new Date(), { store: true });
        imageCount++;
        await log?.tick(img.r2_key, zip.bytes);
      }
    }
  }
  await log?.setPhase('finish');
  const exportedAt = new Date().toISOString();
  await zip.add('documents.jsonl', docLines.join('\n') + (docLines.length ? '\n' : ''));
  await zip.add('highlights.jsonl', hlLines.join('\n') + (hlLines.length ? '\n' : ''));
  await zip.add('manifest.json', JSON.stringify({
    format: 'jreader-backup', version: 1, account: { id: target.id, name: target.name }, exported_at: exportedAt, source: origin,
    counts: { documents: docLines.length, highlights: hlLines.length, images: imageCount }, images_included: withImages,
  }, null, 2));
  await zip.add('index.html', indexHtml(target.name, exportedAt, docs));
  await zip.add('README.txt', isEn() ? (withImages ? README_EN : README_EN_TEXT_ONLY) : (withImages ? README : README_TEXT_ONLY));
  await zip.finish();
  if (log) log.bytes = zip.bytes;
  return { documents: docLines.length, highlights: hlLines.length, images: imageCount };
}

const README = `JReader 備份

這個 zip 是一個帳號在 JReader 的全部資料：

  index.html        用瀏覽器打開：全部文章的目錄（標題、網站、資料夾、標籤），點標題看文章
  html/<id>.html    每篇文章的內文（JReader 存的版本），圖片指向 img/ 資料夾，離線打開也看得到
  img/              文章裡的圖片（JReader 搬到伺服器上的那些；當初搬不到的仍連回原站）
  documents.jsonl   每行一篇文章：標題、作者、原文網址、資料夾（location：new＝Inbox、later、archive）、
                    閱讀進度、筆記、標籤、存入時間、在垃圾桶的時間（deleted_at）等
  highlights.jsonl  每行一個重點：所屬文章（doc_id）、文字、在內文的位置
  manifest.json     備份時間、帳號、筆數

jsonl 是「一行一筆 JSON」，可以用任何文字編輯器打開，也可以用程式讀。
不含：搜尋索引、語意搜尋向量（都能從上面這些資料重建）。
`;
const README_TEXT_ONLY = README
  .replace(/  html\/<id>\.html.*\n  img\/.*\n/, '  html/<id>.html    每篇文章的內文（JReader 存的版本）。這份是「只要文字」的備份，圖片仍連回 JReader 與原站，離線時看不到圖\n')
  .replace('不含：', '不含：圖片檔、');

// 英文版 README（下載備份的請求是英文時；整份一起翻，不逐句過 t()）
const README_EN = `JReader backup

This zip contains all of one account's data in JReader:

  index.html        Open in a browser: an index of every article (title, site, folder, tags); click a title to read it
  html/<id>.html    Each article's content (the version JReader stored); images point to the img/ folder and work offline
  img/              Images in the articles (the ones JReader copied to its server; those it couldn't copy still link to the original site)
  documents.jsonl   One article per line: title, author, original URL, folder (location: new = Inbox, later, archive),
                    reading progress, notes, tags, saved time, time moved to trash (deleted_at), etc.
  highlights.jsonl  One highlight per line: its article (doc_id), text, and position in the content
  manifest.json     Backup time, account, counts

jsonl means "one JSON record per line"; open it in any text editor or read it with a program.
Not included: the search index and semantic search vectors (both can be rebuilt from the data above).
`;
const README_EN_TEXT_ONLY = README_EN
  .replace(/  html\/<id>\.html.*\n  img\/.*\n/, '  html/<id>.html    Each article\'s content (the version JReader stored). This is a text-only backup: images still link to JReader and the original sites, so they won\'t show offline\n')
  .replace('Not included: ', 'Not included: image files, ');

function standaloneHtml(title: string, source: string, body: string): string {
  return `<!doctype html><html lang="${htmlLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; base-uri 'none'">
<meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<style>body{max-width:720px;margin:2rem auto;padding:0 16px;font:17px/1.7 system-ui,-apple-system,"PingFang TC",sans-serif}img,video{max-width:100%;height:auto}pre{overflow-x:auto}</style></head>
<body><p><a href="../index.html">${t('← 目錄')}</a>　<a href="${esc(source)}">${t('原文')}</a></p><h1>${esc(title)}</h1>
${body}</body></html>`;
}

function indexHtml(name: string, exportedAt: string, docs: { id: string; title: string | null; url: string; site_name: string | null; location: string; created_at: string; deleted_at: string | null; tags: string[] }[]): string {
  const loc: Record<string, string> = { new: 'Inbox', later: 'Later', archive: 'Archive' };
  const rows = [...docs].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).map((d) => `<tr><td><a href="html/${encodeURIComponent(d.id)}.html">${esc(d.title || d.url)}</a><br><small>${esc(d.site_name || '')}${d.tags.length ? '　#' + d.tags.map(esc).join(' #') : ''}</small></td>
<td>${d.deleted_at ? t('垃圾桶') : esc(loc[d.location] ?? d.location)}</td><td>${esc(d.created_at.slice(0, 10))}</td></tr>`).join('\n');
  return `<!doctype html><html lang="${htmlLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(t('{name} 的 JReader 備份', { name }))}</title><style>body{max-width:960px;margin:2rem auto;padding:0 16px;font:15px/1.5 system-ui,-apple-system,"PingFang TC",sans-serif}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 8px;border-top:1px solid #ddd;vertical-align:top}small{color:#777}td:nth-child(n+2){white-space:nowrap}</style></head>
<body><h1>${esc(t('{name} 的 JReader 備份', { name }))}</h1><p>${t('{n} 篇　·　備份時間 {at}', { n: docs.length, at: esc(exportedAt) })}</p>
<table><tr><th>${t('文章')}</th><th class="nowrap">${t('資料夾')}</th><th class="nowrap">${t('存入')}</th></tr>
${rows}</table></body></html>`;
}

// ---------------------------------------------------------------------------
// 路由（index.ts 已檢查登入，env 已帶帳號）

export async function adminRoute(req: Request, env: Env, path: string, user: User, ctx?: ExecutionContext): Promise<Response | null> {
  if (path === '/admin' && req.method === 'GET') return dashboard(req, env, user);
  if (path === '/admin/backup' && req.method === 'GET') {
    // 整包備份很耗資源，而且是帶 cookie 的 GET：文章裡一張 <img src="/admin/backup"> 就能在每次開文章時觸發。
    // 用 cookie 登入時只收瀏覽器的頁面導覽（點連結、打網址）；帶 Authorization 的請求不是瀏覽器自動發的，不受限
    if (!req.headers.has('Authorization') && !isTopLevelNavigation(req)) return new Response('Forbidden', { status: 403 });
    return backupZip(req, env, user, ctx);
  }
  if (path === '/admin/backups' && req.method === 'GET') return backupsPage(env, user);

  if (req.method === 'POST' && !isSameOriginForm(req)) return new Response('Forbidden', { status: 403 });
  if (path === '/admin/ai') return req.method === 'POST' ? aiPost(req, env) : null;

  if (path === '/admin/users') {
    if (!isAdmin(env)) return forbidden(user);
    if (req.method === 'GET') return usersPage(req, env, user);
    if (req.method === 'POST') {
      const form = await req.formData();
      const name = String(form.get('name') ?? '').trim().slice(0, 50);
      if (!name) return usersPage(req, env, user, t('名稱不可以空白'));
      const { email, error } = cleanEmail(env, form.get('email'));
      if (error) return usersPage(req, env, user, error);
      const role = form.get('role') === 'admin' ? 'admin' : 'user';
      const id = ulid();
      try {
        await env.DB.prepare('INSERT INTO users (id, name, email, role, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, name, email, role, new Date().toISOString()).run();
      } catch (e) {
        if (!isUniqueError(e)) throw e;
        return usersPage(req, env, user, t('這個 email 已經有帳號了'));
      }
      const token = await createToken(env, id, t('第一個 token'));
      const target = (await getUser(env, id))!;
      return userPage(env, user, target, tokenShown(token, name, `/admin/users/${encodeURIComponent(id)}`));
    }
    return null;
  }

  const m = /^\/admin\/users\/([^/]+)(?:\/(tokens|update|disable|enable|delete)(?:\/([^/]+)\/(revoke))?)?$/.exec(path);
  if (!m) return null;
  const targetId = safeDecode(m[1]);
  if (targetId == null) return notFound(user);
  const action = m[2];
  // 一般帳號：只能看自己的、管自己的 token
  if (targetId !== uid(env) && !isAdmin(env)) return forbidden(user);
  const target = await getUser(env, targetId);
  if (!target) return notFound(user);
  const base = `/admin/users/${encodeURIComponent(target.id)}`;

  if (!action) return req.method === 'GET' ? userPage(env, user, target) : null;
  if (req.method !== 'POST') return null;

  if (action === 'tokens' && m[4] === 'revoke') {
    await env.DB.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').bind(safeDecode(m[3]) ?? '', target.id).run();
    return redirect(req, base);
  }
  if (action === 'tokens' && !m[3]) {
    const form = await req.formData();
    const label = String(form.get('label') ?? '').trim().slice(0, 50) || null;
    const token = await createToken(env, target.id, label);
    return userPage(env, user, target, tokenShown(token, target.name, base));
  }
  if (m[3]) return null;
  if (!isAdmin(env)) return forbidden(user);
  const isOwner = target.id === OWNER_ID;

  if (action === 'update') {
    const form = await req.formData();
    const name = String(form.get('name') ?? '').trim().slice(0, 50);
    if (!name) return userPage(env, user, target, '', t('名稱不可以空白'));
    if (isOwner) {
      await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, target.id).run();
    } else {
      const { email, error } = cleanEmail(env, form.get('email'));
      if (error) return userPage(env, user, target, '', error);
      try {
        await env.DB.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').bind(name, email, target.id).run();
      } catch (e) {
        if (!isUniqueError(e)) throw e;
        return userPage(env, user, target, '', t('這個 email 已經有帳號了'));
      }
    }
    return redirect(req, base);
  }
  if (isOwner) return userPage(env, user, target, '', t('管理員本人（owner）不能停用或刪除'));
  if (action === 'disable') {
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL').bind(new Date().toISOString(), target.id).run();
    return redirect(req, base);
  }
  if (action === 'enable') {
    await env.DB.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(target.id).run();
    return redirect(req, base);
  }
  if (action === 'delete') {
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM documents WHERE user_id = ?').bind(target.id).first<{ n: number }>();
    if ((n?.n ?? 0) > 0) return userPage(env, user, target, '', t('有文章的帳號不能刪除，請先停用'));
    await env.DB.batch([
      env.DB.prepare('DELETE FROM api_tokens WHERE user_id = ?').bind(target.id),
      env.DB.prepare('DELETE FROM highlights WHERE user_id = ?').bind(target.id), // 文章都刪光後留下的軟刪除重點
      env.DB.prepare('DELETE FROM search_history WHERE user_id = ?').bind(target.id),
      env.DB.prepare('DELETE FROM doc_sends WHERE from_user = ? OR to_user = ?').bind(target.id, target.id), // 寄出的與收到的紀錄
      env.DB.prepare('DELETE FROM backup_runs WHERE user_id = ?').bind(target.id),
      env.DB.prepare('DELETE FROM users WHERE id = ?').bind(target.id),
    ]);
    return redirect(req, '/admin/users');
  }
  return null;
}
