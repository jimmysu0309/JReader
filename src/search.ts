// 全文搜尋（migrations/0002_search.sql）

import { htmlToText } from './html';
import { readHtml, tagsFor, toReadwiseDoc, type DocRow } from './store';
import { defaultThumbUrl } from './images';
import { json, mapLocation, uid, type Env } from './util';
import { shareBase } from './share';

const CJK = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;
const MAX_BODY_CHARS = 400_000; // 切字後約 2 倍長；D1 單一值上限 2MB，留足餘裕

// 中日韓文字逐字切開，其餘照舊（unicode61 依空白與標點斷詞）
export function segment(s: string): string {
  return s.replace(CJK, ' $1 ').replace(/\s+/g, ' ').trim();
}

// 使用者輸入拆成三種詞（toFtsQuery 與摘錄共用）：
//   - 空白隔開＝都要有（AND）
//   - 大寫 OR（單獨一個詞）＝或：OR 兩邊各是一組（每組裡照樣 AND）。小寫 or 是普通字（英文片語會用到）
//   - 「-詞」＝排除（- 後面要有字；單獨的 - 或 - 夾在字中間不算）
//   - "引號"＝整句：裡面的字照順序緊挨著出現（同 Google）；-"整句" 排除整句。還沒打右引號時到結尾都算
//     （邊打邊找）。整句不做前綴比對
// groups＝OR 隔開的各組（空組略過），exclude＝排除詞，last＝整串最後一個要找的一般詞（邊打邊找做前綴；
// 最後是整句時為 null）
export type ParsedQuery = { groups: string[][]; exclude: string[]; last: string | null };
const hasWord = (t: string) => /[\p{L}\p{N}]/u.test(t);
const TOKEN = /(-?)"([^"]*)"?|(\S+)/g;
export function parseQuery(q: string): ParsedQuery {
  const groups: string[][] = [[]];
  const exclude: string[] = [];
  let last: string | null = null;
  for (const m of q.matchAll(TOKEN)) {
    if (m[3] === undefined) {
      const phrase = m[2].replace(/\s+/g, ' ').trim();
      if (!hasWord(phrase)) continue;
      if (m[1]) exclude.push(phrase);
      else groups[groups.length - 1].push(phrase);
      last = null;
      continue;
    }
    const raw = m[3];
    if (raw === 'OR') { groups.push([]); last = null; continue; }
    if (raw.startsWith('-') && hasWord(raw.slice(1))) { exclude.push(raw.slice(1)); last = null; continue; }
    if (!hasWord(raw)) continue;
    groups[groups.length - 1].push(raw);
    last = raw;
  }
  return { groups: groups.filter((g) => g.length), exclude, last };
}

// 要標粗的字（JRead 搜尋結果摘錄用）：要找的詞；整句另外加句中各字（原文可能沒有空白：Apple搜尋引擎）。
// 斷詞規則只在這裡（parseQuery），JRead 不另外解析查詢語法
export function highlightTermsOf(q: string): string[] {
  const out = new Set<string>();
  for (const t of parseQuery(q).groups.flat()) {
    out.add(t);
    if (t.includes(' ')) for (const w of t.split(' ')) if (hasWord(w)) out.add(w);
  }
  return [...out];
}

// 使用者輸入 → FTS5 查詢：每個詞一個詞組；同組 AND、組與組 OR、排除詞 NOT；整串最後一個詞以英數結尾時
// 做前綴比對（邊打邊找）。只有排除詞、沒有要找的詞回 null（FTS5 的 NOT 要有左邊）
export function toFtsQuery(q: string): string | null {
  const { groups, exclude, last } = parseQuery(q);
  if (!groups.length) return null;
  const lastGroup = groups[groups.length - 1];
  const phrase = (t: string, prefix: boolean) => `"${segment(t).replace(/"/g, '""')}"${prefix ? '*' : ''}`;
  const groupSql = groups.map((g) => {
    const parts = g.map((t, i) => phrase(t, g === lastGroup && i === g.length - 1 && t === last && /[A-Za-z0-9]$/.test(t)));
    return groups.length > 1 && parts.length > 1 ? `(${parts.join(' ')})` : parts.join(' ');
  });
  let out = groupSql.join(' OR ');
  if (exclude.length) out = `(${out})` + exclude.map((t) => ` NOT ${phrase(t, false)}`).join('');
  return out;
}

// 建立或重建一篇的索引。text 沒給就從 R2 讀
export async function indexDocument(env: Env, id: string, text?: string): Promise<void> {
  const row = await env.DB.prepare('SELECT title, author, site_name, notes, html_key FROM documents WHERE id = ?')
    .bind(id).first<{ title: string | null; author: string | null; site_name: string | null; notes: string | null; html_key: string | null }>();
  if (!row) return removeFromIndex(env, id);
  const body = text ?? htmlToText(await readHtml(env, row));
  // 劃過的重點也搜得到：放 meta 欄（權重同作者 / 網站 / 筆記）。
  // 重點新增、刪除、匯入後都要重建這篇的索引（api.ts v3Save / del / importBatch）
  const hl = await env.DB.prepare("SELECT group_concat(text, ' ') AS t FROM highlights WHERE doc_id = ? AND deleted_at IS NULL")
    .bind(id).first<{ t: string | null }>();
  await env.DB.prepare('INSERT OR IGNORE INTO search_rows (doc_id) VALUES (?)').bind(id).run();
  const r = await env.DB.prepare('SELECT rowid FROM search_rows WHERE doc_id = ?').bind(id).first<{ rowid: number }>();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM search_index WHERE rowid = ?').bind(r!.rowid),
    env.DB.prepare('INSERT INTO search_index (rowid, title, meta, body) VALUES (?, ?, ?, ?)').bind(
      // meta＝作者、網站名稱、文章筆記、劃過的重點（筆記與重點裡的字也搜得到）
      r!.rowid, segment(row.title ?? ''), segment([row.author, row.site_name, row.notes, hl?.t].filter(Boolean).join(' ')),
      segment(body.slice(0, MAX_BODY_CHARS)),
    ),
  ]);
}

export async function removeFromIndex(env: Env, id: string): Promise<void> {
  const r = await env.DB.prepare('SELECT rowid FROM search_rows WHERE doc_id = ?').bind(id).first<{ rowid: number }>();
  if (!r) return;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM search_index WHERE rowid = ?').bind(r.rowid),
    env.DB.prepare('DELETE FROM search_rows WHERE rowid = ?').bind(r.rowid),
  ]);
}

// 摘錄：第一個查詢詞在內文第一次出現處前後各一段；內文沒有（只命中標題 / 作者）回 null
function snippetOf(text: string, q: string): string | null {
  const flat = text.replace(/\s+/g, ' ');
  const lower = flat.toLowerCase();
  // 只找要找的詞（OR、排除詞不算）。整句先找整句、找不到再找句中第一個字（原文可能沒有空白：Apple搜尋引擎）
  const terms = parseQuery(q).groups.flat().flatMap((t) => (t.includes(' ') ? [t, t.split(' ')[0]] : [t]));
  for (const t of terms) {
    const at = lower.indexOf(t.toLowerCase());
    if (at < 0) continue;
    const start = Math.max(0, at - 60);
    const end = Math.min(flat.length, at + t.length + 90);
    return (start > 0 ? '…' : '') + flat.slice(start, end).trim() + (end < flat.length ? '…' : '');
  }
  return null;
}

// 排序：relevance＝相關程度（預設）、newest / oldest＝存入日期（created_at）新到舊 / 舊到新。
// published_newest / published_oldest＝發布日期（JRead 3.14.0；搜尋排序的時間可選存入日期或文章發布日期）：
// 約兩成文章沒有發布日期，不管哪個方向都排在最後，彼此依存入日期新到舊。
// 發布日期一律是 YYYY-MM-DD 開頭（正式環境 2026-12-02 實查：只有 YYYY-MM-DD 與帶時間兩種），取前 10 字比
const PUB_DAY = "NULLIF(substr(d.published_date, 1, 10), '')"; // 空字串與 NULL 一樣當沒有日期
const SORT_SQL: Record<string, string> = {
  relevance: 'bm25(search_index, 10.0, 4.0, 1.0), d.updated_at DESC',
  newest: 'd.created_at DESC, d.id DESC',
  oldest: 'd.created_at ASC, d.id ASC',
  published_newest: `${PUB_DAY} IS NULL ASC, ${PUB_DAY} DESC, d.created_at DESC, d.id DESC`,
  published_oldest: `${PUB_DAY} IS NULL ASC, ${PUB_DAY} ASC, d.created_at DESC, d.id DESC`,
};

// GET /api/v1/search?q=&location=&tag=&sort=&limit=&offset=
// q 空白但有 tag＝只用標籤瀏覽（JRead 3.2.5；只選標籤也要有資料夾和排序）：不走全文索引，
// 依日期排（relevance 沒有意義、視同 newest；發布日期兩種照收），snippet / terms 為空。q 有字但只有排除詞照舊 400
export async function search(req: Request, env: Env): Promise<Response> {
  const u = new URL(req.url);
  const q = (u.searchParams.get('q') ?? '').trim();
  // tag＝標籤篩選（比照 v3 list，不分大小寫）：跟文字搜尋並存，count 是篩過的篇數（JRead「找到 N 篇」與翻頁靠它）
  const tag = (u.searchParams.get('tag') ?? '').trim();
  const tagOnly = q === '' && tag !== '';
  const fts = tagOnly ? null : toFtsQuery(q);
  if (!tagOnly && !fts) return json({ error: 'INVALID_QUERY' }, 400);
  // 取整：小數直接綁進 LIMIT / OFFSET，SQLite 會回 datatype mismatch
  const limit = Math.min(50, Math.max(1, Math.floor(Number(u.searchParams.get('limit')) || 20)));
  const offset = Math.max(0, Math.floor(Number(u.searchParams.get('offset')) || 0));
  const locParam = u.searchParams.get('location');
  const loc = locParam ? mapLocation(locParam) : null;
  if (locParam && !loc) return json({ count: 0, results: [] });
  const sort = u.searchParams.get('sort') || 'relevance';
  if (!Object.hasOwn(SORT_SQL, sort)) return json({ error: 'INVALID_SORT' }, 400); // hasOwn：擋 constructor 這類原型上的名字

  // 垃圾桶裡的不出現在搜尋結果
  const tagCond = 'EXISTS (SELECT 1 FROM document_tags t WHERE t.doc_id = d.id AND lower(t.name) = lower(?))';
  if (tagOnly) {
    const where = `d.user_id = ? AND d.deleted_at IS NULL${loc ? ' AND d.location = ?' : ''} AND ${tagCond}`;
    const args: unknown[] = loc ? [uid(env), loc, tag] : [uid(env), tag];
    const [{ results: rows }, countRow] = await Promise.all([
      env.DB.prepare(`SELECT d.* FROM documents d WHERE ${where} ORDER BY ${SORT_SQL[sort === 'relevance' ? 'newest' : sort]} LIMIT ? OFFSET ?`)
        .bind(...args, limit, offset).all<DocRow>(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM documents d WHERE ${where}`).bind(...args).first<{ n: number }>(),
    ]);
    const tags = await tagsFor(env, rows.map((r) => r.id));
    const sb = shareBase(env, u.origin);
    const thumb = defaultThumbUrl(env, u.origin);
    const results = rows.map((r) => ({ ...toReadwiseDoc(r, tags.get(r.id) ?? [], u.origin, undefined, sb, thumb), snippet: null, snippet_source: null }));
    return json({ count: countRow?.n ?? results.length, results, terms: [] });
  }
  // 只搜自己帳號的（多帳號：索引是全部帳號共用一份，靠 join documents 篩）
  let where = `search_index MATCH ? AND d.user_id = ? AND d.deleted_at IS NULL${loc ? ' AND d.location = ?' : ''}`;
  const args: unknown[] = loc ? [fts, uid(env), loc] : [fts, uid(env)];
  if (tag) {
    where += ' AND ' + tagCond;
    args.push(tag);
  }
  const from = 'FROM search_index JOIN search_rows r ON r.rowid = search_index.rowid JOIN documents d ON d.id = r.doc_id';
  const [{ results: rows }, countRow] = await Promise.all([
    // 相關：標題命中權重最高，其次作者 / 網站，再來內文
    env.DB.prepare(`SELECT d.* ${from} WHERE ${where} ORDER BY ${SORT_SQL[sort]} LIMIT ? OFFSET ?`)
      .bind(...args, limit, offset).all<DocRow>(),
    env.DB.prepare(`SELECT COUNT(*) AS n ${from} WHERE ${where}`).bind(...args).first<{ n: number }>(),
  ]);
  const tags = await tagsFor(env, rows.map((r) => r.id));
  // 摘錄先找劃過的重點（自己劃的比內文更有代表性），沒有才找內文。snippet_source 讓 JRead 標「重點」
  const hlByDoc = new Map<string, string[]>();
  if (rows.length) {
    const { results: hls } = await env.DB.prepare(
      `SELECT doc_id, text FROM highlights WHERE deleted_at IS NULL AND doc_id IN (${rows.map(() => '?').join(', ')}) ORDER BY position`,
    ).bind(...rows.map((r) => r.id)).all<{ doc_id: string; text: string }>();
    for (const h of hls) hlByDoc.set(h.doc_id, [...(hlByDoc.get(h.doc_id) ?? []), h.text]);
  }
  const sb = shareBase(env, u.origin);
  const thumb = defaultThumbUrl(env, u.origin);
  const results = await Promise.all(rows.map(async (r) => {
    let snippet: string | null = null;
    let source: 'highlight' | 'body' | null = null;
    for (const h of hlByDoc.get(r.id) ?? []) {
      snippet = snippetOf(h, q);
      if (snippet) { source = 'highlight'; break; }
    }
    if (!snippet) {
      snippet = snippetOf(htmlToText(await readHtml(env, r)), q);
      if (snippet) source = 'body';
    }
    return { ...toReadwiseDoc(r, tags.get(r.id) ?? [], u.origin, undefined, sb, thumb), snippet, snippet_source: source };
  }));
  return json({ count: countRow?.n ?? results.length, results, terms: highlightTermsOf(q) });
}
