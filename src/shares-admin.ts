// 分享管理與統計（2026-11-24）：看到並管理目前分享出去的所有頁面、看分享文章的統計資料
//（點擊、來源、折線圖）；頁面放 JReader 自己主網域的 /shares
//
//   GET  /shares                 分享中的文章一覽：點擊、不重複訪客、近 7 天、網址（可複製）、詳細 / 打開 / 停止分享；上方總覽折線圖
//   GET  /shares/<id>            單篇統計：近 30 天折線圖（點擊＋不重複訪客）、來源、國家、預覽卡抓取次數
//   GET  /shares/<id>/stop       停止分享確認頁（不用 JavaScript 的 confirm）
//   POST /shares/<id>/stop       停止分享（只收同源表單：Origin 要是自己）→ 回 /shares
//   GET  /api/v1/shares          JSON：同一覽（之後 JRead 要接時用）
//   GET  /api/v1/shares/<id>/stats  JSON：同單篇統計
// 頁面與 JSON 用同一組查詢函式（listShares / shareStats），不各算一份。
// 頁面要登入（同網頁版：Access 或本機）；伺服器端產生 HTML＋SVG 折線圖，唯一的腳本是 /jreader/shares.js（複製按鈕）。
// 點擊＝真人打開分享頁的次數（重新整理也算）；不重複訪客＝每天換一次的雜湊數（跨天同一人會算兩次）；
// 抓預覽卡的機器人另計。主人自己的瀏覽：從 dashboard / JRead「打開」過的瀏覽器有 jr_owner cookie、不記（share.ts）

import { ownerShareUrl, shareBase, SHARE_TAG, unshareDocument } from './share';
import { isSameOriginForm, json, safeDecode, uid, type Env } from './util';
import type { User } from './auth';
import { htmlLang, isEn, MONTHS_EN, t } from './i18n';
import { ICON_LINK } from './web';

const DAYS = 30;
const DAY_MS = 86400_000;

type ShareRow = {
  id: string; title: string | null; url: string; site_name: string | null; share_slug: string; share_created_at: string | null;
  views: number; uniques: number; views7: number; bots: number; last_view: string | null;
};

export async function listShares(env: Env, origin: string) {
  const since7 = taipeiDayOffset(-6);
  const { results } = await env.DB.prepare(`
    SELECT d.id, d.title, d.url, d.site_name, d.share_slug, d.share_created_at,
      COALESCE(SUM(v.bot = 0), 0) AS views,
      COUNT(DISTINCT CASE WHEN v.bot = 0 THEN v.day || v.visitor END) AS uniques,
      COALESCE(SUM(v.bot = 0 AND v.day >= ?), 0) AS views7,
      COALESCE(SUM(v.bot = 1), 0) AS bots,
      MAX(CASE WHEN v.bot = 0 THEN v.at END) AS last_view
    FROM documents d LEFT JOIN share_views v ON v.doc_id = d.id
    WHERE d.user_id = ? AND d.share_slug IS NOT NULL AND d.deleted_at IS NULL
    GROUP BY d.id ORDER BY d.share_created_at DESC`).bind(since7, uid(env)).all<ShareRow>();
  const base = shareBase(env, origin);
  return results.map((r) => ({ ...r, share_url: `${base}/${r.share_slug}` }));
}

function taipeiDayOffset(offsetDays: number, now = Date.now()): string {
  return new Date(now + 8 * 3600_000 + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

// 近 DAYS 天每天的點擊與不重複訪客（沒有紀錄的日子補 0）；docId 不給＝全部分享文章合計
export async function dailySeries(env: Env, docId: string | null, now = Date.now()) {
  const from = taipeiDayOffset(-(DAYS - 1), now);
  // 只算自己帳號的文章（多帳號）；docId 已在 shareStats 確認是自己的
  const { results } = await env.DB.prepare(`SELECT day, COUNT(*) AS views, COUNT(DISTINCT visitor) AS uniques FROM share_views
    WHERE bot = 0 AND day >= ?${docId ? ' AND doc_id = ?' : ' AND doc_id IN (SELECT id FROM documents WHERE user_id = ?)'} GROUP BY day`)
    .bind(...(docId ? [from, docId] : [from, uid(env)])).all<{ day: string; views: number; uniques: number }>();
  const by = new Map(results.map((r) => [r.day, r]));
  return Array.from({ length: DAYS }, (_, i) => {
    const day = taipeiDayOffset(-(DAYS - 1) + i, now);
    const r = by.get(day);
    return { day, views: r?.views ?? 0, uniques: r?.uniques ?? 0 };
  });
}

// ---- 折線圖解析度：日 / 週 / 月（2026-11-26）----
// 日＝近 30 天、週＝近 12 週（週一起算，台灣時間）、月＝近 12 個月。每個點 { day: 該區間第一天（月是 YYYY-MM）, label, views, uniques }。
// 不重複訪客的雜湊每天換一次，週 / 月的「不重複訪客」＝區間內每天不重複訪客的加總（同一人隔天再來會多算），圖例照寫
export type Resolution = 'day' | 'week' | 'month';
// label / title 是繁中鍵，顯示時才過 t()（模組載入當下還不知道是哪個請求的語言）
export const RESOLUTIONS: { key: Resolution; label: string; title: () => string }[] = [
  { key: 'day', label: '日', title: () => t('近 {n} 天', { n: DAYS }) },
  { key: 'week', label: '週', title: () => t('近 12 週') },
  { key: 'month', label: '月', title: () => t('近 12 個月') },
];
export function parseResolution(v: string | null): Resolution {
  return v === 'week' || v === 'month' ? v : 'day';
}
const WEEKS = 12;
const MONTHS = 12;
// 台灣日期字串（YYYY-MM-DD）的加減與歸屬區間：純日期運算，用 UTC 避開時區
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekStart = (day: string) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));   // 週一
const monthKey = (day: string) => day.slice(0, 7);
export function bucketsFor(by: Resolution, today: string): string[] {
  if (by === 'day') return Array.from({ length: DAYS }, (_, i) => addDays(today, -(DAYS - 1) + i));
  if (by === 'week') { const w = weekStart(today); return Array.from({ length: WEEKS }, (_, i) => addDays(w, -7 * (WEEKS - 1 - i))); }
  const [y, m] = today.split('-').map(Number);
  return Array.from({ length: MONTHS }, (_, i) => {
    const k = (y * 12 + (m - 1)) - (MONTHS - 1 - i);
    return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, '0')}`;
  });
}
export async function seriesFor(env: Env, docId: string | null, by: Resolution, now = Date.now()) {
  if (by === 'day') return (await dailySeries(env, docId, now)).map((d) => ({ ...d, label: d.day.slice(5).replace('-', '/') }));
  const today = taipeiDayOffset(0, now);
  const keys = bucketsFor(by, today);
  const from = by === 'week' ? keys[0] : `${keys[0]}-01`;
  const { results } = await env.DB.prepare(`SELECT day, COUNT(*) AS views, COUNT(DISTINCT visitor) AS uniques FROM share_views
    WHERE bot = 0 AND day >= ?${docId ? ' AND doc_id = ?' : ' AND doc_id IN (SELECT id FROM documents WHERE user_id = ?)'} GROUP BY day`)
    .bind(...(docId ? [from, docId] : [from, uid(env)])).all<{ day: string; views: number; uniques: number }>();
  const by2 = new Map(keys.map((k) => [k, { views: 0, uniques: 0 }]));
  for (const r of results) {
    const k = by === 'week' ? weekStart(r.day) : monthKey(r.day);
    const b = by2.get(k);
    if (b) { b.views += r.views; b.uniques += r.uniques; }
  }
  return keys.map((k) => ({
    day: k,
    label: by === 'week' ? k.slice(5).replace('-', '/') : isEn() ? MONTHS_EN[Number(k.slice(5)) - 1] : `${Number(k.slice(5))}月`,
    ...by2.get(k)!,
  }));
}
function resolutionSwitch(path: string, by: Resolution): string {
  return `<nav class="seg" aria-label="${t('解析度')}">${RESOLUTIONS.map((r) => r.key === by
    ? `<span class="on" aria-current="true">${t(r.label)}</span>`
    : `<a href="${path}${r.key === 'day' ? '' : `?by=${r.key}`}">${t(r.label)}</a>`).join('')}</nav>`;
}

async function topBy(env: Env, col: 'referrer' | 'country', docId: string) {
  const { results } = await env.DB.prepare(`SELECT ${col} AS key, COUNT(*) AS n FROM share_views WHERE bot = 0 AND doc_id = ?
    GROUP BY ${col} ORDER BY n DESC LIMIT 15`).bind(docId).all<{ key: string | null; n: number }>();
  return results;
}

export async function shareStats(env: Env, id: string, origin: string) {
  const doc = await env.DB.prepare('SELECT id, title, url, site_name, share_slug, share_created_at, deleted_at FROM documents WHERE id = ? AND user_id = ?')
    .bind(id, uid(env)).first<{ id: string; title: string | null; url: string; site_name: string | null; share_slug: string | null; share_created_at: string | null; deleted_at: string | null }>();
  if (!doc) return null;
  const tot = await env.DB.prepare(`SELECT COALESCE(SUM(bot = 0), 0) AS views, COUNT(DISTINCT CASE WHEN bot = 0 THEN day || visitor END) AS uniques,
    COALESCE(SUM(bot = 1), 0) AS bots, MIN(CASE WHEN bot = 0 THEN at END) AS first_view, MAX(CASE WHEN bot = 0 THEN at END) AS last_view
    FROM share_views WHERE doc_id = ?`).bind(id).first<{ views: number; uniques: number; bots: number; first_view: string | null; last_view: string | null }>();
  return {
    id: doc.id, title: doc.title, source_url: doc.url, site_name: doc.site_name,
    shared: !!doc.share_slug && !doc.deleted_at,
    share_url: doc.share_slug ? `${shareBase(env, origin)}/${doc.share_slug}` : null,
    share_created_at: doc.share_created_at,
    totals: tot ?? { views: 0, uniques: 0, bots: 0, first_view: null, last_view: null },
    daily: await dailySeries(env, id),
    referrers: await topBy(env, 'referrer', id),
    countries: await topBy(env, 'country', id),
  };
}

// ---- JSON ----
export async function apiListShares(req: Request, env: Env): Promise<Response> {
  return json({ tag: SHARE_TAG, shares: await listShares(env, new URL(req.url).origin) });
}
export async function apiShareStats(req: Request, env: Env, id: string): Promise<Response> {
  const s = await shareStats(env, id, new URL(req.url).origin);
  return s ? json(s) : json({ error: 'NOT_FOUND' }, 404);
}

// ---- HTML ----
export const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const fmtNum = (n: number) => n.toLocaleString('en-US');
export function fmtDate(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—'; // 不是日期的字串：toISOString 會丟 RangeError、整頁 500
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
}
function countryName(code: string | null): string {
  if (!code) return t('未知');
  try { return new Intl.DisplayNames([isEn() ? 'en' : 'zh-Hant-TW'], { type: 'region' }).of(code) ?? code; } catch { return code; }
}

export const CSS = `
:root { --bg:#f2f2f0; --card:#fff; --text:#1c1c1c; --muted:#6b6b6b; --line:#e2e2de; --accent:#2f6fd6; --accent2:#8a8a86; --danger:#c62828; }
@media (prefers-color-scheme: dark) { :root { --bg:#1b1b1d; --card:#252528; --text:#ececec; --muted:#a0a0a5; --line:#38383c; --accent:#6aa0ff; --accent2:#8f8f95; --danger:#ff6b6b; } }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:15px/1.55 system-ui,-apple-system,"PingFang TC","Microsoft JhengHei",sans-serif; }
main { max-width: 920px; margin: 0 auto; padding: 28px 16px 60px; }
h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 0 0 12px; }
.sub { color: var(--muted); font-size: 13px; margin: 0 0 20px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 18px; margin: 0 0 16px; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin: 0 0 16px; }
.kpi { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 14px 16px; }
.kpi b { display: block; font-size: 24px; font-variant-numeric: tabular-nums; }
.kpi span { color: var(--muted); font-size: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { text-align: left; padding: 9px 8px; border-top: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; font-size: 12px; border-top: 0; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.scroll { overflow-x: auto; }
.title a { color: var(--text); font-weight: 600; text-decoration: none; } .title a:hover { text-decoration: underline; }
.meta { color: var(--muted); font-size: 12px; }
.url { display: flex; gap: 6px; margin-top: 6px; }
.url input { flex: 1 1 auto; min-width: 0; font: 12px ui-monospace,Menlo,monospace; padding: 5px 8px; border: 1px solid var(--line); border-radius: 7px; background: var(--bg); color: var(--text); }
.btn, button { display: inline-flex; align-items: center; justify-content: center; height: 30px; line-height: 1; padding: 0 11px; border: 1px solid var(--line); border-radius: 8px; background: var(--card);
  color: var(--text); font: inherit; font-size: 13px; font-weight: 600; text-decoration: none; cursor: pointer; white-space: nowrap; vertical-align: middle; }
/* 2026-11-26：原本 inline-block＋line-height 28px，中文字型字身偏上、字看起來貼頂 → flex 垂直置中 */
.nav { display: flex; gap: 14px; align-items: baseline; flex-wrap: wrap; margin: 0 0 18px; font-size: 14px; }
.nav a { color: var(--text); text-decoration: none; font-weight: 600; } .nav a:hover { text-decoration: underline; }
.nav .who { margin-left: auto; color: var(--muted); font-size: 13px; }
.btn.danger, button.danger { color: var(--danger); }
.actions { display: flex; gap: 6px; flex-wrap: wrap; }
.empty { color: var(--muted); padding: 24px 0; text-align: center; }
.legend { display: flex; gap: 16px; font-size: 12px; color: var(--muted); margin: 0 0 6px; }
.legend i { display: inline-block; width: 18px; height: 0; border-top: 2px solid var(--accent); vertical-align: middle; margin-right: 6px; }
.legend i.u { border-top: 2px dashed var(--accent2); }
svg.chart { width: 100%; height: auto; display: block; color: var(--muted); }
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.card-head h2 { margin: 0; }
.seg { display: inline-flex; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; font-size: 13px; font-weight: 600; }
.seg a, .seg span { display: inline-flex; align-items: center; justify-content: center; min-width: 40px; height: 28px; padding: 0 10px; color: var(--text); text-decoration: none; }
.seg a + a, .seg a + span, .seg span + a { border-left: 1px solid var(--line); }
.seg a:hover { background: var(--bg); }
.seg .on { background: var(--accent); color: #fff; }
/* 來源與國家兩張表共用同一組欄寬：標籤 45%、長條自動、數字 64px（兩張表的長條起點對齊） */
.bars { table-layout: fixed; } .bars td { vertical-align: middle; } .bars td:first-child { width: 45%; overflow-wrap: anywhere; }
.bars td.num { width: 64px; } .bars .b { height: 8px; border-radius: 4px; background: var(--accent); opacity: .75; }
a { color: var(--accent); }
.back { display: inline-block; margin: 0 0 12px; font-size: 13px; }
.note { color: var(--muted); font-size: 12px; margin-top: 10px; }
`;

// 管理頁共用外框（/dashboard、/admin/*、/shares/* 同一份）：上方導覽列一律顯示。2026-11-26：到了分享頁就沒有
// 回到 dashboard 的方法——原本 admin.ts 與這裡各有一份 page()，只有 admin 那份帶導覽列；合成這一支（同一份事實只留一份實作）
export function adminPage(title: string, body: string, user: User, status = 200, extraCss = ''): Response {
  const admin = user.role === 'admin';
  const nav = `<nav class="nav"><a href="/dashboard">${t('總覽')}</a><a href="/admin/users${admin ? '' : '/' + encodeURIComponent(user.id)}">${admin ? t('帳號') : t('我的 token')}</a>
<a href="/shares">${t('分享')}</a><a href="/admin/backups">${t('備份')}</a><a href="/">${t('回到 JReader')}</a><span class="who">${esc(user.name)}${admin ? t('（管理員）') : ''}</span></nav>`;
  const html = `<!doctype html><html lang="${htmlLang()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title>
${ICON_LINK}<style>${CSS}${extraCss}</style></head><body><main>${nav}${body}</main>
<script src="/jreader/shares.js"></script></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    },
  });
}

// 伺服器產生的折線圖（SVG，不用 JavaScript）：實線＝點擊、虛線＝不重複訪客；每個點有 <title>，滑過看數字
export function lineChart(series: { day: string; label?: string; views: number; uniques: number }[], by: Resolution = 'day'): string {
  const W = 640, H = 200, L = 34, R = 20, T = 12, B = 26;
  const max = Math.max(1, ...series.map((d) => d.views));
  const step = max <= 4 ? 1 : Math.ceil(max / 4);
  const top = step * Math.ceil(max / step);
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, series.length - 1);
  const y = (v: number) => T + (H - T - B) * (1 - v / top);
  const grid = Array.from({ length: Math.floor(top / step) + 1 }, (_, k) => k * step)
    .map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="currentColor" stroke-opacity=".18"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" font-size="10" fill="currentColor">${v}</text>`).join('');
  // 日：每 7 天一個日期＋最後一天；離最後一天太近（< 4 點）的那個省略，免得字疊在一起。週 / 月點少，每隔一點標一個＋最後一點
  const last = series.length - 1;
  const every = series.length > 15 ? 7 : 2;
  const near = series.length > 15 ? 4 : 2;
  const labels = series.map((d, i) => (i === last || (i % every === 0 && last - i >= near))
    ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle" font-size="10" fill="currentColor">${esc(d.label ?? d.day.slice(5).replace('-', '/'))}</text>` : '').join('');
  const path = (k: 'views' | 'uniques') => series.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d[k]).toFixed(1)}`).join('');
  const dots = series.map((d, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(d.views).toFixed(1)}" r="3" fill="var(--accent)"><title>${t('{d}：點擊 {v}、不重複訪客 {u}', { d: d.day, v: d.views, u: d.uniques })}</title></circle>`).join('');
  const aria = by === 'day' ? '近 {n} 天點擊折線圖' : by === 'week' ? '近 {n} 週點擊折線圖' : '近 {n} 個月點擊折線圖';
  return `<div class="legend"><span><i></i>${t('點擊')}</span><span><i class="u"></i>${t('不重複訪客')}${by === 'day' ? '' : t('（每日加總）')}</span></div>
<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t(aria, { n: series.length }))}">${grid}${labels}
<path d="${path('uniques')}" fill="none" stroke="var(--accent2)" stroke-width="1.5" stroke-dasharray="4 3"/>
<path d="${path('views')}" fill="none" stroke="var(--accent)" stroke-width="2"/>${dots}</svg>`;
}

function bars(rows: { key: string | null; n: number }[], label: (k: string | null) => string): string {
  if (!rows.length) return `<p class="empty">${t('還沒有資料')}</p>`;
  const max = Math.max(...rows.map((r) => r.n));
  return `<table class="bars">${rows.map((r) => `<tr><td>${esc(label(r.key))}</td><td class="bar"><div class="b" style="width:${Math.max(3, (r.n / max) * 100).toFixed(0)}%"></div></td><td class="num">${fmtNum(r.n)}</td></tr>`).join('')}</table>`;
}

function urlBox(u: string): string {
  return `<div class="url"><input type="text" readonly value="${esc(u)}" aria-label="${t('分享網址')}"><button type="button" data-copy="${esc(u)}">${t('複製')}</button></div>`;
}

export async function sharesListPage(req: Request, env: Env, user: User): Promise<Response> {
  const origin = new URL(req.url).origin;
  const by = parseResolution(new URL(req.url).searchParams.get('by'));
  const res = RESOLUTIONS.find((r) => r.key === by)!;
  const chart = await seriesFor(env, null, by);
  const rows = await listShares(env, origin);
  const all = await dailySeries(env, null);
  const sum = (k: 'views' | 'uniques') => all.reduce((n, d) => n + d[k], 0);
  const body = `<h1>${t('分享的文章')}</h1><p class="sub">${t('分享中 {n} 篇；分享時自動加上「{tag}」標籤，停止分享時拿掉', { n: rows.length, tag: SHARE_TAG })}</p>
<div class="kpis"><div class="kpi"><b>${rows.length}</b><span>${t('分享中')}</span></div>
<div class="kpi"><b>${fmtNum(sum('views'))}</b><span>${t('近 {n} 天點擊', { n: DAYS })}</span></div>
<div class="kpi"><b>${fmtNum(sum('uniques'))}</b><span>${t('近 {n} 天不重複訪客（每日）', { n: DAYS })}</span></div>
<div class="kpi"><b>${fmtNum(rows.reduce((n, r) => n + r.views7, 0))}</b><span>${t('近 7 天點擊')}</span></div></div>
<section class="card"><div class="card-head"><h2>${t('{title}（全部分享文章）', { title: res.title() })}</h2>${resolutionSwitch('/shares', by)}</div>${lineChart(chart, by)}</section>
<section class="card"><h2>${t('文章')}</h2>${rows.length ? `<div class="scroll"><table><tr><th>${t('文章')}</th><th class="num">${t('點擊')}</th><th class="num">${t('訪客')}</th><th class="num">${t('近 7 天')}</th><th>${t('動作')}</th></tr>
${rows.map((r) => `<tr><td class="title"><a href="/shares/${encodeURIComponent(r.id)}">${esc(r.title || r.url)}</a>
<div class="meta">${esc(r.site_name || hostOf(r.url))}　·　${t('分享於 {d}', { d: fmtDate(r.share_created_at) })}　·　${t('最近點擊 {d}', { d: fmtDate(r.last_view) })}</div>${urlBox(r.share_url)}</td>
<td class="num">${fmtNum(r.views)}</td><td class="num">${fmtNum(r.uniques)}</td><td class="num">${fmtNum(r.views7)}</td>
<td><div class="actions"><a class="btn" href="/shares/${encodeURIComponent(r.id)}">${t('統計')}</a><a class="btn" href="/shares/${encodeURIComponent(r.id)}/open" target="_blank" rel="noopener">${t('打開')}</a>
<a class="btn danger" href="/shares/${encodeURIComponent(r.id)}/stop">${t('停止分享')}</a></div></td></tr>`).join('')}</table></div>`
    : `<p class="empty">${t('目前沒有分享中的文章。在 JRead 文章資訊面板按「產生分享連結」就會出現在這裡')}</p>`}
<p class="note">${t('點擊＝有人打開分享頁的次數（重新整理也算；從這裡或 JRead 文章資訊按「打開」過的瀏覽器，之後你自己打開都不算）；訪客＝每天各算一次的不重複裝置；LINE、X 等抓預覽卡的機器人不算')}</p></section>`;
  return adminPage(t('分享的文章 · JReader'), body, user);
}

function hostOf(u: string): string {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; }
}

export async function shareDetailPage(req: Request, env: Env, id: string, user: User): Promise<Response> {
  const s = await shareStats(env, id, new URL(req.url).origin);
  if (!s) return adminPage(t('找不到 · JReader'), `<a class="back" href="/shares">${t('← 分享的文章')}</a><p class="empty">${t('找不到這篇文章')}</p>`, user, 404);
  const tot = s.totals;
  const by = parseResolution(new URL(req.url).searchParams.get('by'));
  const res = RESOLUTIONS.find((r) => r.key === by)!;
  const chart = await seriesFor(env, id, by);
  const body = `<a class="back" href="/shares">${t('← 分享的文章')}</a><h1>${esc(s.title || s.source_url)}</h1>
<p class="sub">${esc(s.site_name || hostOf(s.source_url))}　·　${s.shared ? t('分享於 {d}', { d: fmtDate(s.share_created_at) }) : t('<strong>已停止分享</strong>（紀錄保留）')}　·　<a href="${esc(s.source_url)}" target="_blank" rel="noopener">${t('原文 ↗')}</a></p>
${s.shared && s.share_url ? `<section class="card">${urlBox(s.share_url)}<div class="actions" style="margin-top:10px"><a class="btn" href="/shares/${encodeURIComponent(s.id)}/open" target="_blank" rel="noopener">${t('打開分享頁')}</a><a class="btn danger" href="/shares/${encodeURIComponent(s.id)}/stop">${t('停止分享')}</a></div></section>` : ''}
<div class="kpis"><div class="kpi"><b>${fmtNum(tot.views)}</b><span>${t('總點擊')}</span></div><div class="kpi"><b>${fmtNum(tot.uniques)}</b><span>${t('不重複訪客（每日）')}</span></div>
<div class="kpi"><b>${fmtNum(tot.bots)}</b><span>${t('預覽卡抓取（不算點擊）')}</span></div><div class="kpi"><b style="font-size:15px">${fmtDate(tot.last_view)}</b><span>${t('最近一次點擊')}</span></div></div>
<section class="card"><div class="card-head"><h2>${res.title()}</h2>${resolutionSwitch(`/shares/${encodeURIComponent(s.id)}`, by)}</div>${lineChart(chart, by)}</section>
<section class="card"><h2>${t('從哪裡點進來')}</h2>${bars(s.referrers, (k) => k ?? t('直接開啟 / 未知（App 內建瀏覽器多半不告知來源）'))}</section>
<section class="card"><h2>${t('國家 / 地區')}</h2>${bars(s.countries, countryName)}</section>`;
  return adminPage(`${s.title || t('分享統計')} · JReader`, body, user);
}

export async function stopConfirmPage(req: Request, env: Env, id: string, user: User): Promise<Response> {
  const s = await shareStats(env, id, new URL(req.url).origin);
  if (!s || !s.shared) return Response.redirect(new URL('/shares', req.url).toString(), 303);
  return adminPage(t('停止分享？ · JReader'), `<a class="back" href="/shares">${t('← 分享的文章')}</a><section class="card"><h1>${t('停止分享「{title}」？', { title: esc(s.title || s.source_url) })}</h1>
<p class="sub">${t('已經傳出去的連結會立刻失效；之後再分享會是新的網址。統計紀錄會保留。')}</p>
<form method="post" action="/shares/${encodeURIComponent(s.id)}/stop" class="actions"><a class="btn" href="/shares">${t('取消')}</a><button type="submit" class="danger">${t('停止分享')}</button></form></section>`, user);
}

// 只收同源表單（判斷見 util.ts isSameOriginForm）——擋別的網站偷偷送表單
export async function stopShareForm(req: Request, env: Env, id: string): Promise<Response> {
  if (!isSameOriginForm(req)) return new Response('Forbidden', { status: 403 });
  await unshareDocument(req, env, id);
  return Response.redirect(new URL('/shares', req.url).toString(), 303);
}

// /shares 底下的路由（index.ts 已檢查登入）
export async function sharesRoute(req: Request, env: Env, path: string, user: User): Promise<Response | null> {
  if (path === '/shares' && req.method === 'GET') return sharesListPage(req, env, user);
  // 路徑裡的文章 id；% 編碼壞掉＝沒有這篇
  const idOf = (mm: RegExpExecArray | null): string | null => (mm ? safeDecode(mm[1]) : null);
  let m = /^\/shares\/([^/]+)$/.exec(path);
  if (m && idOf(m) == null) return null;
  if (m && req.method === 'GET') return shareDetailPage(req, env, idOf(m)!, user);
  // 主人打開：帶短效記號轉到分享頁（分享頁在那個瀏覽器存 cookie，之後自己的瀏覽不記統計）
  m = /^\/shares\/([^/]+)\/open$/.exec(path);
  if (m && idOf(m) == null) return null;
  if (m && req.method === 'GET') {
    const row = await env.DB.prepare('SELECT share_slug FROM documents WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
      .bind(idOf(m)!, uid(env)).first<{ share_slug: string | null }>();
    if (!row?.share_slug) return null;
    return Response.redirect(await ownerShareUrl(env, new URL(req.url).origin, row.share_slug, uid(env)), 302);
  }
  m = /^\/shares\/([^/]+)\/stop$/.exec(path);
  if (m && idOf(m) == null) return null;
  if (m && req.method === 'GET') return stopConfirmPage(req, env, idOf(m)!, user);
  if (m && req.method === 'POST') return stopShareForm(req, env, idOf(m)!);
  return null;
}
