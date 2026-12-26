// API 端點實作（SPEC §5）。路由在 index.ts。

import { parseFile } from './files';
import { htmlToText, locateAllInText, locateInText, looseKey, pickOccurrence, textStats } from './html';
import { indexDocument, removeFromIndex } from './search';
import { defaultThumbUrl, relativizeImages, releaseDocImages } from './images';
import { queueMissingEmbeds, removeEmbeddings, semanticEnabled } from './semantic';
import { deleteVersions, keepBeforeEdit, lastEditAt } from './versions';
import { shareBase, stopSharingTrashed } from './share';
import { queueRaindrop, raindropInitialState } from './raindrop';
import {
  addTagStatement, fillLeadImage, readerUrl, readHtml, relocateHighlights, setDocumentMeta, SHARE_TAG, storeHtml, tagStatements, tagsFor, toReadwiseDoc, TRASH_KEEP_DAYS, writeTextStats, type DocRow,
} from './store';
import {
  b64urlDecode, b64urlEncode, json, mapLocation, normalizeUrl, noContent, nowIso, readJson, str, toIso, uid, ulid, type Env,
} from './util';
import { t } from './i18n';

const MAX_SAVE_BYTES = 10 * 1024 * 1024;
const MAX_IMPORT_BYTES = 50 * 1024 * 1024;
const LIST_PAGE_SIZE = 100;
const EXPORT_PAGE_SIZE = 100; // 每頁文件數
const IN_PROGRESS_DONE_AT = 0.98; // 進度到這裡算讀完，不列進 Progress 分頁
const IN_PROGRESS_MAX = 100; // Progress 分頁最多列幾篇（一頁就給完，不給下一頁游標）
export const NOTES_MAX = 20000; // 文章筆記與摘要的字數上限（MCP append_note、AI 摘要共用）

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------
// POST /api/v1/save（docs/api-save.md）

const LOCATIONS = ['new', 'later', 'archive'];

export async function save(req: Request, env: Env): Promise<Response> {
  const parsed = await readJson(req, MAX_SAVE_BYTES);
  if (parsed.tooLarge) return json({ error: 'TOO_LARGE' }, 413);
  if (!parsed.body) return json({ error: 'INVALID_PAYLOAD' }, 400);
  const b = parsed.body;

  if (typeof b.url !== 'string') return json({ error: 'INVALID_URL' }, 400);
  const urlNorm = normalizeUrl(b.url);
  if (!urlNorm) return json({ error: 'INVALID_URL' }, 400);

  const optStr = ['html', 'title', 'author', 'site_name', 'published_date', 'image_url', 'summary', 'language', 'source'];
  for (const k of optStr) if (b[k] != null && typeof b[k] !== 'string') return json({ error: 'INVALID_PAYLOAD' }, 400);
  if (b.tags != null && (!Array.isArray(b.tags) || b.tags.some((t) => typeof t !== 'string'))) return json({ error: 'INVALID_PAYLOAD' }, 400);
  if (b.location != null && !LOCATIONS.includes(b.location as string)) return json({ error: 'INVALID_PAYLOAD' }, 400);
  if (b.is_translated != null && typeof b.is_translated !== 'boolean') return json({ error: 'INVALID_PAYLOAD' }, 400);
  if (b.replace != null && typeof b.replace !== 'boolean') return json({ error: 'INVALID_PAYLOAD' }, 400);

  const html = typeof b.html === 'string' && b.html.trim() ? b.html : null;
  const url = b.url.trim();
  const meta = {
    title: str(b.title), author: str(b.author),
    site_name: str(b.site_name) ?? new URL(url).hostname.replace(/^www\./, ''),
    published_date: str(b.published_date), image_url: str(b.image_url), summary: str(b.summary),
    language: str(b.language), is_translated: b.is_translated ? 1 : 0,
  };
  const tags = (b.tags as string[] | undefined) ?? null;
  const at = nowIso();

  const user = uid(env);
  const existing = await env.DB.prepare('SELECT * FROM documents WHERE user_id = ? AND url_norm = ?').bind(user, urlNorm).first<DocRow>();
  // 同一個網址在垃圾桶裡：再存一次＝救回來（放回 Inbox 或指定資料夾），有帶 HTML 就換成這次的內容。
  // 回 201（對使用者來說是「存了一篇」，不是「已經存過」）
  let restored = false;
  if (existing && existing.deleted_at) {
    const loc = (b.location as string | undefined) ?? 'new';
    await env.DB.prepare('UPDATE documents SET deleted_at = NULL, prev_location = CASE WHEN location = ? THEN prev_location ELSE location END, location = ?, last_moved_at = ?, updated_at = ? WHERE id = ?')
      .bind(loc, loc, at, at, existing.id).run();
    existing.deleted_at = null;
    existing.location = loc;
    restored = true;
    if (!html) return json({ id: existing.id, url: existing.url, location: loc, status: existing.status, restored: true }, 201);
    b.replace = true;
  }
  if (existing) {
    if (!b.replace) {
      return json({ id: existing.id, url: existing.url, location: existing.location, status: existing.status, existed: true, replaced: false });
    }
    // replace：換內容與 metadata，保留重點、標籤（有帶 tags 才覆蓋）、閱讀位置、資料夾
    let status = existing.status;
    let htmlKey = existing.html_key;
    let words = existing.word_count;
    let text: string | null = null;
    let stats = null;
    let leadImage: string | null = null;
    if (html) {
      const stored = await storeHtml(env, existing.id, html, url);
      htmlKey = stored.key; words = stored.words; text = stored.text; stats = stored.stats; status = 'ready';
      leadImage = stored.leadImage;
    } else {
      status = 'processing';
    }
    const stmts = [
      env.DB.prepare(`UPDATE documents SET url = ?, title = COALESCE(?, title), author = COALESCE(?, author),
        site_name = ?, published_date = COALESCE(?, published_date), image_url = COALESCE(?, image_url),
        summary = COALESCE(?, summary), language = COALESCE(?, language), is_translated = ?, status = ?,
        html_key = ?, word_count = ?, updated_at = ? WHERE id = ?`)
        .bind(url, meta.title, meta.author, meta.site_name, meta.published_date, meta.image_url, meta.summary,
          meta.language, meta.is_translated, status, htmlKey, words, at, existing.id),
      ...(tags ? tagStatements(env, existing.id, tags, at) : []),
    ];
    await env.DB.batch(stmts);
    if (stats) await writeTextStats(env, existing.id, stats);
    await fillLeadImage(env, existing.id, leadImage);
    if (text != null) await relocateHighlights(env, existing.id, text);
    await indexDocument(env, existing.id, text ?? undefined);
    if (!html) await env.JOBS.send({ type: 'fetch-article', id: existing.id });
    if (tags) await queueRaindrop(env, [existing.id]); // 標籤整組換過：同步到 Raindrop（同 PUT tags）
    if (restored) return json({ id: existing.id, url, location: existing.location, status, restored: true }, 201);
    return json({ id: existing.id, url, location: existing.location, status, existed: true, replaced: true });
  }

  const id = ulid();
  const location = (b.location as string | undefined) ?? 'new';
  let htmlKey: string | null = null;
  let words: number | null = null;
  let text = '';
  let stats = null;
  let leadImage: string | null = null;
  if (html) {
    const stored = await storeHtml(env, id, html, url);
    htmlKey = stored.key; words = stored.words; text = stored.text; stats = stored.stats; leadImage = stored.leadImage;
  }
  const status = html ? 'ready' : 'processing';
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO documents (id, user_id, url, url_norm, title, author, site_name, published_date, image_url,
        summary, language, is_translated, location, status, reading_progress, word_count, source, html_key,
        raindrop_state, created_at, updated_at, last_moved_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, user, url, urlNorm, meta.title, meta.author, meta.site_name, meta.published_date, meta.image_url,
          meta.summary, meta.language, meta.is_translated, location, status, words, str(b.source), htmlKey, raindropInitialState(user), at, at, at),
      ...(tags ? tagStatements(env, id, tags, at) : []),
    ]);
  } catch (e) {
    // 同一網址同時送兩次：輸的那次當作已存在
    const again = await env.DB.prepare('SELECT * FROM documents WHERE user_id = ? AND url_norm = ?').bind(user, urlNorm).first<DocRow>();
    if (htmlKey) await env.BUCKET.delete(htmlKey);
    if (again) return json({ id: again.id, url: again.url, location: again.location, status: again.status, existed: true, replaced: false });
    throw e;
  }
  if (stats) await writeTextStats(env, id, stats);
  await fillLeadImage(env, id, leadImage);
  await indexDocument(env, id, text);
  await queueRaindrop(env, [id]); // 新文章進 Raindrop Unsorted（SPEC §9；沒設 token 不排）
  if (!html) {
    // 伺服器抓網頁（「+」貼網址）是第 3 階段；目前只排進 Queue
    await env.JOBS.send({ type: 'fetch-article', id });
    return json({ id, url, location, status }, 202);
  }
  return json({ id, url, location, status }, 201);
}

// ---------------------------------------------------------------------------
// GET /api/v3/list/

export async function list(req: Request, env: Env): Promise<Response> {
  const u = new URL(req.url);
  const p = u.searchParams;
  // 只看自己帳號的文章（多帳號，migration 0010）
  const where: string[] = ['d.user_id = ?'];
  const args: unknown[] = [uid(env)];

  const id = p.get('id');
  if (id) { where.push('d.id = ?'); args.push(id); }
  const locParam = p.get('location');
  // JReader 擴充：location=trash＝垃圾桶（依刪除時間新到舊）；其他清單一律排除垃圾桶裡的。
  // 指定 id 時不排除（從垃圾桶點進去看文章）
  const inTrash = locParam === 'trash';
  if (inTrash) where.push('d.deleted_at IS NOT NULL');
  else if (!id) where.push('d.deleted_at IS NULL');
  if (locParam && !inTrash) {
    const loc = mapLocation(locParam);
    if (!loc) return json({ count: 0, nextPageCursor: null, results: [] }); // feed 等 JReader 沒有的位置
    where.push('d.location = ?'); args.push(loc);
  }
  const category = p.get('category');
  if (category && category !== 'article') return json({ count: 0, nextPageCursor: null, results: [] });
  const tag = p.get('tag');
  if (tag) {
    where.push('EXISTS (SELECT 1 FROM document_tags t WHERE t.doc_id = d.id AND lower(t.name) = lower(?))');
    args.push(tag.trim());
  }
  // JReader 擴充：author＝同一個作者（不分大小寫、前後空白不計）、domain＝同一個網域（原文網址的主機名稱，
  // www. 不計；子網域算不同網域）。文章資訊面板點作者 / 網域用。約 7K 篇，掃表比對即可，不另建欄位
  const author = (p.get('author') ?? '').trim();
  if (author) { where.push('lower(trim(d.author)) = lower(?)'); args.push(author); }
  const domainParam = p.get('domain');
  if (domainParam !== null) {
    const host = domainParam.trim().toLowerCase().replace(/^www\./, '');
    if (!/^[a-z0-9.-]+(:\d+)?$/.test(host)) return json({ detail: t('domain 格式不對') }, 400);
    const esc = host.replace(/[\\%_]/g, (c) => '\\' + c);
    where.push("(d.url_norm LIKE ? ESCAPE '\\' OR d.url_norm LIKE ? ESCAPE '\\' OR d.url_norm LIKE ? ESCAPE '\\' OR d.url_norm LIKE ? ESCAPE '\\')");
    args.push(`https://${esc}/%`, `http://${esc}/%`, `https://www.${esc}/%`, `http://www.${esc}/%`);
  }
  // JReader 擴充：in_progress=true＝Progress 分頁——打開過（last_read_at 有值）、還沒讀完（進度 < 0.98），
  // 依最後閱讀時間新到舊。封存的也列（讀到一半先封存
  // 的文章要能從 Progress 找回來；卡片副標會標出資料夾）；封存的連讀完的也列
  //（讀完順手封存的那篇也要能從 Progress 找回來），Inbox / Later 讀完的照舊不列。最多 IN_PROGRESS_MAX 篇
  //（匯入時帶進來、Readwise 打開過的舊文章很多，只留最近的）。進度 0 的也算（打開沒捲動、
  // 短文一屏看完都是 0，原本 > 0 的條件把剛看過的濾掉了）。匯入時帶進來、Readwise 打開過但進度 0 的
  // 約 640 篇也因此列進來，但最後閱讀時間都在匯入之前，排在後面
  const inProgress = p.get('in_progress') === 'true';
  if (inProgress) {
    where.push("d.last_read_at IS NOT NULL AND (d.reading_progress < ? OR d.location = 'archive')");
    args.push(IN_PROGRESS_DONE_AT);
    // 上限一頁給完：帶游標來（舊版 JRead 的「載入更多」）就回空的
    if (p.get('pageCursor')) return json({ count: 0, nextPageCursor: null, results: [] });
  }
  // 同作者 / 同網域：依發布日期新到舊（沒有發布日期用存入時間；兩者都是 ISO 字串、可直接比大小）
  const byPublished = !!author || domainParam !== null;
  const sortCol = inTrash ? 'd.deleted_at' : inProgress ? 'd.last_read_at'
    : byPublished ? 'COALESCE(d.published_date, d.created_at)' : 'd.updated_at';
  const updatedAfter = p.get('updatedAfter');
  if (updatedAfter) {
    const iso = toIso(updatedAfter);
    if (!iso) return json({ detail: t('updatedAfter 格式不對') }, 400);
    where.push('d.updated_at > ?'); args.push(iso);
  }
  const countWhere = `WHERE ${where.join(' AND ')}`;
  const countArgs = [...args];

  const cursorRaw = p.get('pageCursor');
  if (cursorRaw) {
    const c = b64urlDecode(cursorRaw);
    let cur: unknown;
    try { cur = c ? JSON.parse(c) : null; } catch { cur = null; }
    if (!Array.isArray(cur) || cur.length !== 2) return json({ detail: t('pageCursor 不對') }, 400);
    where.push(`(${sortCol} < ? OR (${sortCol} = ? AND d.id < ?))`);
    args.push(cur[0], cur[0], cur[1]);
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const pageSize = inProgress ? Math.min(IN_PROGRESS_MAX, LIST_PAGE_SIZE) : LIST_PAGE_SIZE;
  const [{ results: rows }, countRow] = await Promise.all([
    env.DB.prepare(`SELECT d.* FROM documents d ${whereSql} ORDER BY ${sortCol} DESC, d.id DESC LIMIT ?`)
      .bind(...args, pageSize + 1).all<DocRow>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM documents d ${countWhere}`).bind(...countArgs).first<{ n: number }>(),
  ]);
  const page = rows.slice(0, pageSize);
  const next = !inProgress && rows.length > pageSize ? page[page.length - 1] : null;
  // 單篇查詢時補算 0003 之前存的文件的中英字數（文章資訊面板讀單篇），算完寫回，下次就有
  if (id) {
    for (const r of page) {
      if (r.cjk_chars != null || !r.html_key) continue;
      const st = textStats(htmlToText(await readHtml(env, r)));
      await writeTextStats(env, r.id, st);
      r.word_count = st.words; r.cjk_chars = st.cjk; r.latin_words = st.latin;
    }
  }
  const tags = await tagsFor(env, page.map((r) => r.id));
  const withHtml = p.get('withHtmlContent') === 'true';
  const htmls = withHtml ? await Promise.all(page.map((r) => readHtml(env, r))) : null;
  const sb = shareBase(env, u.origin);
  const thumb = defaultThumbUrl(env, u.origin);
  const results = page.map((r, i) => toReadwiseDoc(r, tags.get(r.id) ?? [], u.origin, htmls ? htmls[i] : undefined, sb, thumb));
  return json({
    count: inProgress ? Math.min(countRow?.n ?? results.length, IN_PROGRESS_MAX) : (countRow?.n ?? results.length),
    nextPageCursor: next ? b64urlEncode(JSON.stringify([inTrash ? next.deleted_at : inProgress ? next.last_read_at
      : byPublished ? (next.published_date ?? next.created_at) : next.updated_at, next.id])) : null,
    results,
  });
}

// ---------------------------------------------------------------------------
// PATCH /api/v3/update/:id/

// 搬資料夾的 SET 子句（單篇 PATCH 與批次共用）：搬到某個資料夾＝拿出垃圾桶；同資料夾不更新 last_moved_at。
// prev_location＝搬之前的資料夾（資料夾狀態「近 7 天離開幾篇」用，folderStats）；同資料夾不動
function moveSets(loc: string, at: string): { sets: string[]; args: unknown[] } {
  return {
    sets: ['location = ?', 'last_moved_at = CASE WHEN location = ? THEN last_moved_at ELSE ? END',
      'prev_location = CASE WHEN location = ? THEN prev_location ELSE location END', 'deleted_at = NULL'],
    args: [loc, loc, at, loc],
  };
}

// ---------------------------------------------------------------------------
// GET /api/v1/folder-stats?location=new|later|archive：資料夾狀態（JRead 清單頁點目前的資料夾名稱，2026-12-05）
//   count：篇數（不含垃圾桶）
//   unread / reading / done：閱讀進度 0／讀到一半／≥ 0.98（跟 Progress 分頁同一個「讀完」門檻；只看 reading_progress，
//     跟卡片上的進度條一致——打開過但進度 0 的算未讀）
//   added / left：近 days 天進來／離開的篇數。進來＝現在在這個資料夾、進資料夾的時間（last_moved_at，沒有就存入時間）
//     在期間內；離開＝期間內從這裡搬去別的資料夾（prev_location，migration 0014 之後才有紀錄）或移到垃圾桶
//    （已經永久刪除的算不到）。連搬兩次的只算最後一次離開的那個資料夾
//   oldest_saved_at：這個資料夾裡最早存入的那篇的存入時間；空資料夾是 null
const FOLDER_STATS_DAYS = 7;
export async function folderStats(req: Request, env: Env): Promise<Response> {
  const loc = new URL(req.url).searchParams.get('location') ?? '';
  if (!LOCATIONS.includes(loc)) return json({ error: 'INVALID_LOCATION' }, 400);
  const cutoff = new Date(Date.now() - FOLDER_STATS_DAYS * 86400000).toISOString();
  const row = await env.DB.prepare(
    `SELECT
       SUM(deleted_at IS NULL AND location = ?1) AS count,
       SUM(deleted_at IS NULL AND location = ?1 AND COALESCE(reading_progress, 0) <= 0) AS unread,
       SUM(deleted_at IS NULL AND location = ?1 AND reading_progress > 0 AND reading_progress < ?2) AS reading,
       SUM(deleted_at IS NULL AND location = ?1 AND reading_progress >= ?2) AS done,
       SUM(deleted_at IS NULL AND location = ?1 AND COALESCE(last_moved_at, created_at) >= ?3) AS added,
       SUM((deleted_at IS NULL AND prev_location = ?1 AND location != ?1 AND last_moved_at >= ?3)
         OR (deleted_at IS NOT NULL AND location = ?1 AND deleted_at >= ?3)) AS left_count,
       MIN(CASE WHEN deleted_at IS NULL AND location = ?1 THEN created_at END) AS oldest
     FROM documents WHERE user_id = ?4`,
  ).bind(loc, IN_PROGRESS_DONE_AT, cutoff, uid(env)).first<Record<string, number | string | null>>();
  const n = (k: string) => Number(row?.[k]) || 0;
  return json({
    location: loc, count: n('count'), unread: n('unread'), reading: n('reading'), done: n('done'),
    days: FOLDER_STATS_DAYS, added: n('added'), left: n('left_count'),
    oldest_saved_at: (row?.oldest as string | null) ?? null,
  });
}

export async function update(req: Request, env: Env, id: string): Promise<Response> {
  const parsed = await readJson(req, 64 * 1024);
  if (!parsed.body) return json({ detail: t('需要 JSON body') }, 400);
  const b = parsed.body;
  const sets: string[] = [];
  const args: unknown[] = [];
  const at = nowIso();
  if (b.location !== undefined) {
    const loc = mapLocation(b.location);
    if (!loc) return json({ location: [t('不支援的 location')] }, 400);
    const m = moveSets(loc, at);
    sets.push(...m.sets); args.push(...m.args);
  }
  if (b.reading_progress !== undefined) {
    const v = Number(b.reading_progress);
    // 只收數字或數字字串：Number('')、Number([]) 都是 0，不擋會把進度歸零
    const okType = typeof b.reading_progress === 'number' || (typeof b.reading_progress === 'string' && b.reading_progress.trim() !== '');
    if (!okType || !Number.isFinite(v) || v < 0 || v > 1) {
      return json({ reading_progress: [t('必須是 0 到 1 的數字')] }, 400);
    }
    sets.push('reading_progress = ?', 'last_read_at = ?'); args.push(v, at);
  }
  // 文章筆記（Readwise update 也收 notes）：字串、上限 NOTES_MAX 字；空字串＝清掉
  let notes: string | null | undefined;
  if (b.notes !== undefined) {
    if (typeof b.notes !== 'string') return json({ notes: [t('必須是字串')] }, 400);
    if (b.notes.length > NOTES_MAX) return json({ notes: [t('最多 {n} 字', { n: NOTES_MAX })] }, 400);
    // 清空存成 ''（不是 NULL）：表示「使用者刻意清掉」，重跑匯入時才不會被 Readwise 的舊筆記補回來
    notes = b.notes.trim() ? b.notes : '';
    sets.push('notes = ?'); args.push(notes);
  }
  // JReader 擴充欄位 opened: true＝「剛打開這篇」（JRead Article View 進場時送）：只記最後閱讀時間，
  // 不動 updated_at——不然打開一篇就跳到 Inbox 最上面、JRead 的文章快取也會以為內容變了。
  // Progress 分頁靠它：只開沒捲動時 JRead 不寫進度，打開這一下就讓這篇進 Progress、排到最前面
  const opened = b.opened === true;
  if (b.opened !== undefined && b.opened !== true) return json({ opened: [t('只接受 true')] }, 400);
  if (!sets.length && !opened) return json({ detail: t('沒有可更新的欄位（支援 location、reading_progress、notes、opened）') }, 400);
  if (opened && !sets.includes('last_read_at = ?')) { sets.push('last_read_at = ?'); args.push(at); }
  // 注意：location 的 CASE 要讀「舊」location，SQLite 的 UPDATE SET 右側一律讀舊值，順序無關
  // 只改筆記 / 只記打開：不動 updated_at（不讓文章跳到 Inbox 最上面、JRead 文章快取也不必作廢）
  const onlyOpened = b.location === undefined && b.reading_progress === undefined;
  const r = await env.DB.prepare(`UPDATE documents SET ${sets.join(', ')}${onlyOpened ? '' : ', updated_at = ?'} WHERE id = ? AND user_id = ?`)
    .bind(...args, ...(onlyOpened ? [] : [at]), id, uid(env)).run();
  if (!r.meta.changes) return json({ detail: 'Not found.' }, 404);
  if (notes !== undefined) await indexDocument(env, id); // 筆記進搜尋索引
  return json({ id, url: readerUrl(new URL(req.url).origin, id) });
}

// ---------------------------------------------------------------------------
// POST /api/v3/save/（只用於建立重點）

export async function v3Save(req: Request, env: Env): Promise<Response> {
  const parsed = await readJson(req, 1024 * 1024);
  if (!parsed.body) return json({ detail: t('需要 JSON body') }, 400);
  const b = parsed.body;
  const parentId = str(b.parent_id);
  if (!parentId) return json({ detail: t('JReader 的 v3/save 只用來建立重點（要帶 parent_id）。存文章請用 POST /api/v1/save') }, 400);
  const content = typeof b.content === 'string' ? b.content : '';
  if (!looseKey(content)) return json({ content: [t('重點文字不可為空')] }, 400);

  const doc = await env.DB.prepare('SELECT id, html_key FROM documents WHERE id = ? AND user_id = ?').bind(parentId, uid(env)).first<{ id: string; html_key: string | null }>();
  if (!doc) return json({ detail: t('parent_id 對應的文件不存在') }, 404);
  const origin = new URL(req.url).origin;

  // JRead 的位置提示（review 2026-12-03 E-11）：同一段字在文章裡出現好幾次時，畫的是第幾處（從 0 起算）、
  // JRead 那邊一共數到幾處。沒帶（舊版 JRead、其他 Readwise 相容用戶端）照原本的行為
  const nonNegInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
  const occurrence = nonNegInt(b.occurrence);
  const occurrenceTotal = nonNegInt(b.occurrence_total);

  // 去重：同一篇已有同樣文字（寬鬆比對）的重點就回既有那筆。有位置提示時還要落在同一處才算同一筆——
  // 否則畫第 5 處會併進第 1 處那筆，刪一個等於兩個都沒了
  const key = looseKey(content);
  const { results: existing } = await env.DB.prepare('SELECT id, text, position FROM highlights WHERE doc_id = ? AND deleted_at IS NULL')
    .bind(parentId).all<{ id: string; text: string; position: number | null }>();
  const sameText = existing.filter((h) => looseKey(h.text) === key);
  if (occurrence == null && sameText.length) {
    return json({ id: sameText[0].id, url: `${readerUrl(origin, parentId)}#${sameText[0].id}`, position: sameText[0].position }, 200);
  }

  // 定位只用來排序與給 JRead 當 offset 提示。找不到仍然建立（position＝NULL）：
  // 文字來自 JRead 渲染的同一份 html_content，對不上多半是實體 / 空白差異，拒絕只會讓使用者畫不了
  const text = htmlToText(await readHtml(env, doc));
  const position = occurrence == null ? locateInText(text, content) : pickOccurrence(locateAllInText(text, content), occurrence, occurrenceTotal);
  const dup = sameText.find((h) => h.position === position);
  if (dup) return json({ id: dup.id, url: `${readerUrl(origin, parentId)}#${dup.id}`, position: dup.position }, 200);
  const id = ulid();
  const at = nowIso();
  await env.DB.prepare('INSERT INTO highlights (id, doc_id, user_id, text, position, orphaned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
    .bind(id, parentId, uid(env), content, position, at, at).run();
  await indexDocument(env, parentId, text); // 重點進搜尋索引
  return json({ id, url: `${readerUrl(origin, parentId)}#${id}`, position }, 201);
}

// ---------------------------------------------------------------------------
// DELETE /api/v3/delete/:id/

export async function del(_req: Request, env: Env, id: string): Promise<Response> {
  const at = nowIso();
  const h = await env.DB.prepare('UPDATE highlights SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL RETURNING doc_id')
    .bind(at, at, id, uid(env)).first<{ doc_id: string }>();
  if (h) {
    await indexDocument(env, h.doc_id); // 刪掉的重點從搜尋索引拿掉
    return noContent();
  }

  return (await purgeDocument(env, id, uid(env))) ? noContent() : json({ detail: 'Not found.' }, 404);
}

// 永久刪除一篇：文件列、標籤、R2 HTML（含舊版本）、搜尋索引；重點軟刪除（export 增量才看得到刪除）。
// v3 delete（Readwise 相容）、DELETE /api/v1/documents/:id、清空垃圾桶共用這一份
// userId：只刪這個帳號的（API 端點）；null＝不分帳號（每天排程清垃圾桶、刪除帳號）
export async function purgeDocument(env: Env, id: string, userId: string | null): Promise<boolean> {
  const at = nowIso();
  const doc = await env.DB.prepare(`SELECT id, html_key, embed_chunks, file FROM documents WHERE id = ?${userId ? ' AND user_id = ?' : ''}`)
    .bind(...(userId ? [id, userId] : [id])).first<{ id: string; html_key: string | null; embed_chunks: number | null; file: string | null }>();
  if (!doc) return false;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM documents WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM document_tags WHERE doc_id = ?').bind(id),
    env.DB.prepare('UPDATE highlights SET deleted_at = ?, updated_at = ? WHERE doc_id = ? AND deleted_at IS NULL').bind(at, at, id),
    env.DB.prepare('DELETE FROM share_views WHERE doc_id = ?').bind(id), // 分享統計跟著文章刪
    env.DB.prepare('DELETE FROM doc_sends WHERE doc_id = ?').bind(id), // 「分享給帳號」的紀錄跟著寄件人那篇刪（對方那篇不受影響）
  ]);
  if (doc.html_key) await env.BUCKET.delete(doc.html_key);
  const file = parseFile(doc.file); // 上傳的原檔（src/upload.ts）
  if (file) await env.BUCKET.delete(file.key);
  await deleteVersions(env, id); // 編輯文章留的舊版本（src/versions.ts）
  await removeFromIndex(env, id);
  await removeEmbeddings(env, id, doc.embed_chunks); // 語意搜尋的向量
  await releaseDocImages(env, id); // 沒有其他文章用的圖一起刪
  return true;
}

// ---------------------------------------------------------------------------
// 垃圾桶（JReader 原生端點）

// POST /api/v1/documents/:id/trash：移到垃圾桶（location 保留，還原時回原資料夾）；分享中的一併停止分享（src/share.ts stopSharingTrashed）
const TRASH_SQL = 'UPDATE documents SET deleted_at = COALESCE(deleted_at, ?) WHERE id = ? AND user_id = ?'; // 單篇與批次共用
const RESTORE_SQL = 'UPDATE documents SET deleted_at = NULL WHERE id = ? AND user_id = ?';
export async function trashDocument(_req: Request, env: Env, id: string): Promise<Response> {
  const at = nowIso();
  const r = await env.DB.prepare(TRASH_SQL).bind(at, id, uid(env)).run();
  if (!r.meta.changes) return json({ error: 'NOT_FOUND' }, 404);
  await stopSharingTrashed(env, [id]);
  const row = await env.DB.prepare('SELECT deleted_at FROM documents WHERE id = ?').bind(id).first<{ deleted_at: string }>();
  return json({ id, deleted_at: row!.deleted_at });
}

// POST /api/v1/documents/:id/restore：從垃圾桶還原（回到刪除前的資料夾）
export async function restoreDocument(_req: Request, env: Env, id: string): Promise<Response> {
  const r = await env.DB.prepare(RESTORE_SQL).bind(id, uid(env)).run();
  if (!r.meta.changes) return json({ error: 'NOT_FOUND' }, 404);
  await queueMissingEmbeds(env, [id]);
  const row = await env.DB.prepare('SELECT location FROM documents WHERE id = ?').bind(id).first<{ location: string }>();
  return json({ id, location: row!.location });
}

// DELETE /api/v1/documents/:id：永久刪除
export async function purgeDocumentRoute(_req: Request, env: Env, id: string): Promise<Response> {
  return (await purgeDocument(env, id, uid(env))) ? noContent() : json({ error: 'NOT_FOUND' }, 404);
}

// 垃圾桶 30 天自動清空：每天排程跑一次（wrangler.jsonc triggers.crons），
// 刪除超過 TRASH_KEEP_DAYS 的。一次最多 TRASH_PURGE_BATCH 篇（每篇要刪 R2、索引，避免一次跑太久；
// 一天倒進垃圾桶的不會超過這個量，剩下的隔天接著刪）
export { TRASH_KEEP_DAYS }; // 定義在 store.ts（測試與排程從這裡 import）
const TRASH_PURGE_BATCH = 200;
export async function purgeExpiredTrash(env: Env, now = Date.now()): Promise<number> {
  const cutoff = new Date(now - TRASH_KEEP_DAYS * 86400000).toISOString();
  const { results } = await env.DB.prepare('SELECT id FROM documents WHERE deleted_at IS NOT NULL AND deleted_at < ? ORDER BY deleted_at LIMIT ?')
    .bind(cutoff, TRASH_PURGE_BATCH).all<{ id: string }>();
  // 一篇刪不掉不擋其他篇：清單依刪除時間排，同一篇每天都排第一，讓它丟出去會卡住之後所有的清除
  let n = 0;
  for (const r of results) {
    try { if (await purgeDocument(env, r.id, null)) n++; } catch (e) { console.error('[jreader] 垃圾桶自動清除失敗', r.id, e); }
  }
  return n;
}

// POST /api/v1/documents/batch：一次處理多篇（JRead 清單多選）
//   { ids: [...], action: 'move', location } 搬資料夾（同 PATCH location，會拿出垃圾桶）
//   { ids, action: 'trash' | 'restore' | 'purge' } 移到垃圾桶 / 還原 / 永久刪除
//   { ids, action: 'tag', tag } 加一個標籤（已有同名的不重複，不分大小寫；不動其他標籤）
// 回 { action, updated }＝實際有變動的篇數。ids 最多 BATCH_MAX 篇；不存在的略過
const BATCH_MAX = 500;
export async function batchDocuments(req: Request, env: Env): Promise<Response> {
  const parsed = await readJson(req, 256 * 1024);
  const b = parsed.body;
  if (!b) return json({ error: 'INVALID_PAYLOAD' }, 400);
  let ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((x: unknown) => typeof x === 'string' && x))] as string[] : [];
  if (!ids.length || ids.length > BATCH_MAX) return json({ error: 'INVALID_IDS', max: BATCH_MAX }, 400);
  const user = uid(env);
  // 別的帳號的文章當作不存在（略過）：先篩出自己的，底下各動作都只處理這些
  const { results: own } = await env.DB.prepare('SELECT id FROM documents WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))')
    .bind(user, JSON.stringify(ids)).all<{ id: string }>();
  const ownSet = new Set(own.map((r) => r.id));
  ids = ids.filter((id) => ownSet.has(id));
  if (!ids.length) return json({ action: b.action, updated: 0 });
  const action = b.action;
  const at = nowIso();
  let stmts: D1PreparedStatement[] = [];
  if (action === 'move') {
    const loc = mapLocation(b.location);
    if (!loc) return json({ error: 'INVALID_LOCATION' }, 400);
    const m = moveSets(loc, at);
    stmts = ids.map((id) => env.DB.prepare(`UPDATE documents SET ${m.sets.join(', ')}, updated_at = ? WHERE id = ?`).bind(...m.args, at, id));
  } else if (action === 'trash') {
    stmts = ids.map((id) => env.DB.prepare(TRASH_SQL + ' AND deleted_at IS NULL').bind(at, id, user));
  } else if (action === 'restore') {
    stmts = ids.map((id) => env.DB.prepare(RESTORE_SQL + ' AND deleted_at IS NOT NULL').bind(id, user));
  } else if (action === 'purge') {
    let n = 0;
    for (const id of ids) if (await purgeDocument(env, id, user)) n++;
    return json({ action, updated: n });
  } else if (action === 'tag') {
    const tag = typeof b.tag === 'string' ? b.tag.trim() : '';
    // jshared 跟著分享狀態走（store.ts SHARE_TAG）：手動加上去之後整組覆蓋標籤的路不會刪它，會拿不掉
    if (!tag || tag.length > 100 || tag.toLowerCase() === SHARE_TAG) return json({ error: 'INVALID_TAG' }, 400);
    // 同 setTags：改標籤會更新 updated_at
    stmts = ids.map((id) => addTagStatement(env, id, tag, at));
    const res = await env.DB.batch(stmts);
    const changed = ids.filter((_, i) => res[i].meta.changes);
    if (changed.length) await env.DB.batch(changed.map((id) => env.DB.prepare('UPDATE documents SET updated_at = ? WHERE id = ?').bind(at, id)));
    await queueRaindrop(env, changed); // 標籤變了：同步到 Raindrop
    return json({ action, updated: changed.length });
  } else {
    return json({ error: 'INVALID_ACTION' }, 400);
  }
  const res = await env.DB.batch(stmts);
  if (action === 'trash') await stopSharingTrashed(env, ids.filter((_, i) => res[i].meta.changes));
  else await queueMissingEmbeds(env, ids); // 還原、搬資料夾都會拿出垃圾桶
  return json({ action, updated: res.reduce((n, r) => n + (r.meta.changes ? 1 : 0), 0) });
}

// POST /api/v1/trash/empty：清空垃圾桶
export async function emptyTrash(_req: Request, env: Env): Promise<Response> {
  const user = uid(env);
  const { results } = await env.DB.prepare('SELECT id FROM documents WHERE user_id = ? AND deleted_at IS NOT NULL').bind(user).all<{ id: string }>();
  for (const r of results) await purgeDocument(env, r.id, user);
  return json({ deleted: results.length });
}

// ---------------------------------------------------------------------------
// GET /api/v2/export/
// 語意對齊 JRead exportReaderHighlights 的假設：給 updatedAfter 時回「有重點變動的文件」
// 底下的**全部**重點（JRead 整篇替換），includeDeleted 時含已刪除的

export async function exportHighlights(req: Request, env: Env): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const includeDeleted = p.get('includeDeleted') === 'true';
  let since: string | null = null;
  if (p.get('updatedAfter')) {
    since = toIso(p.get('updatedAfter'));
    if (!since) return json({ detail: t('updatedAfter 格式不對') }, 400);
  }
  const cursor = p.get('pageCursor') ?? '';
  const origin = new URL(req.url).origin;

  const user = uid(env);
  const docSql = since
    ? 'SELECT DISTINCT doc_id FROM highlights WHERE user_id = ? AND updated_at > ? AND doc_id > ? ORDER BY doc_id LIMIT ?'
    : `SELECT DISTINCT doc_id FROM highlights WHERE user_id = ? AND ${includeDeleted ? '1' : 'deleted_at IS NULL'} AND doc_id > ? ORDER BY doc_id LIMIT ?`;
  const docArgs = since ? [user, since, cursor, EXPORT_PAGE_SIZE + 1] : [user, cursor, EXPORT_PAGE_SIZE + 1];
  const { results: docRows } = await env.DB.prepare(docSql).bind(...docArgs).all<{ doc_id: string }>();
  const ids = docRows.slice(0, EXPORT_PAGE_SIZE).map((r) => r.doc_id);
  const next = docRows.length > EXPORT_PAGE_SIZE ? ids[ids.length - 1] : null;
  if (!ids.length) return json({ count: 0, nextPageCursor: null, results: [] });

  const idsJson = JSON.stringify(ids);
  const [{ results: hs }, { results: docs }] = await Promise.all([
    env.DB.prepare(`SELECT * FROM highlights WHERE user_id = ? AND doc_id IN (SELECT value FROM json_each(?))
      ${includeDeleted ? '' : 'AND deleted_at IS NULL'} ORDER BY doc_id, position IS NULL, position, created_at`)
      .bind(user, idsJson).all<{ id: string; doc_id: string; text: string; position: number | null; created_at: string; updated_at: string; deleted_at: string | null }>(),
    // 2026-12-01（JRead 3.12.0 文章重點頁）：多帶網站、摘要、發布日期、文章筆記、存入時間、垃圾桶時間——重點頁每篇卡片的資訊全從
    // export 來，不另外逐篇打 list
    env.DB.prepare(`SELECT id, title, author, url, image_url, site_name, summary, published_date, notes, created_at, deleted_at
      FROM documents WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`)
      .bind(user, idsJson).all<{
        id: string; title: string | null; author: string | null; url: string; image_url: string | null; site_name: string | null;
        summary: string | null; published_date: string | null; notes: string | null; created_at: string; deleted_at: string | null;
      }>(),
  ]);
  const docMap = new Map(docs.map((d) => [d.id, d]));
  const byDoc = new Map<string, typeof hs>();
  for (const h of hs) {
    const l = byDoc.get(h.doc_id) ?? [];
    l.push(h);
    byDoc.set(h.doc_id, l);
  }
  const results = ids.map((docId) => {
    const d = docMap.get(docId);
    return {
      user_book_id: null,
      external_id: docId,
      is_deleted: !d,
      title: d?.title ?? null,
      readable_title: d?.title ?? null,
      author: d?.author ?? null,
      source: 'reader',
      category: 'articles',
      source_url: d?.url ?? null,
      cover_image_url: d?.image_url ?? null,
      // Readwise v2 export 同名欄位
      summary: d?.summary ?? null,
      document_note: d?.notes ?? null,
      // JReader 擴充：Readwise export 沒有的文章資訊（JRead 重點頁用）
      site_name: d?.site_name ?? null,
      published_date: d?.published_date ?? null,
      saved_at: d?.created_at ?? null,
      trashed_at: d?.deleted_at ?? null,
      // JReader 擴充：這篇在 JReader 網頁版的網址（JRead 重點匯出的標題連結）。文件已永久刪除就沒有
      reader_url: d ? readerUrl(origin, docId) : null,
      highlights: (byDoc.get(docId) ?? []).map((h) => ({
        id: h.id,
        external_id: h.id,
        text: h.text,
        note: '',
        location: h.position,
        location_type: h.position == null ? 'none' : 'offset',
        highlighted_at: h.created_at,
        created_at: h.created_at,
        updated_at: h.updated_at,
        is_deleted: !!h.deleted_at,
        tags: [],
      })),
    };
  });
  return json({ count: results.length, nextPageCursor: next, results });
}

// ---------------------------------------------------------------------------
// POST /api/v1/import（tools/import-readwise 專用）
// 保留 Readwise 的 id 與時間戳；文章 HTML 走與 /api/v1/save 同一條 storeHtml。
// 重送 / 重跑是安全的：新的文章與重點照常匯入；已經在 JReader 的文章只補空欄位、已有的重點不碰，
// 不會用 Readwise 匯出當時的資料蓋掉在 JReader 裡做的修改（資料夾、進度、標籤、筆記、刪掉的重點）

interface ImportDoc {
  id: string; url: string; title?: string; author?: string; site_name?: string; published_date?: string;
  image_url?: string; summary?: string; language?: string; location?: string; reading_progress?: number;
  html?: string; tags?: string[]; created_at?: string; updated_at?: string; last_moved_at?: string;
  last_opened_at?: string; notes?: string;
}
interface ImportHighlight {
  id: string; doc_id: string; text: string; position?: number | null; created_at?: string; updated_at?: string;
  deleted?: boolean; // sync：Readwise 那邊刪掉了
}

export async function importBatch(req: Request, env: Env): Promise<Response> {
  const parsed = await readJson(req, MAX_IMPORT_BYTES);
  if (parsed.tooLarge) return json({ error: 'TOO_LARGE' }, 413);
  if (!parsed.body) return json({ error: 'INVALID_PAYLOAD' }, 400);
  const docs = Array.isArray(parsed.body.documents) ? (parsed.body.documents as ImportDoc[]) : [];
  const hls = Array.isArray(parsed.body.highlights) ? (parsed.body.highlights as ImportHighlight[]) : [];
  // sync＝切換前的最後同步（tools/import-readwise sync）：除了只補空欄位，資料夾與閱讀進度「哪邊比較晚改就用哪邊」
  //（兩邊都有時間戳：Readwise last_moved_at / last_opened_at 對 JReader last_moved_at / last_read_at）。
  // 標籤、筆記沒有時間戳、分不出誰新，照舊只補空的，不同的列出 id 給使用者看
  const sync = parsed.body.sync === true;
  const now = nowIso();
  const user = uid(env);
  // imported＝新增；filled＝已存在、只補了空欄位（重跑匯入不會蓋掉 JReader 裡的修改）
  const out = {
    documents: {
      imported: 0, filled: 0, duplicates: [] as unknown[], invalid: [] as unknown[],
      moved: 0, progressed: 0, tags_differ: [] as string[], notes_differ: [] as string[],
    },
    highlights: { imported: 0, existing: 0, deleted: 0, missing_doc: [] as string[] },
  };

  for (const d of docs) {
    // 轉寄到 Readwise 的電子報沒有網頁網址，source_url 是 mailto:reader-forwarded-email/<hash>，照原值當去重鍵
    const urlNorm = d && typeof d.url === 'string'
      ? normalizeUrl(d.url) ?? (/^mailto:\S+$/i.test(d.url.trim()) ? d.url.trim() : null)
      : null;
    if (!d || typeof d.id !== 'string' || !d.id || !urlNorm) { out.documents.invalid.push(d?.id ?? null); continue; }
    const other = await env.DB.prepare('SELECT id FROM documents WHERE user_id = ? AND url_norm = ? AND id != ?').bind(user, urlNorm, d.id).first<{ id: string }>();
    if (other) { out.documents.duplicates.push({ id: d.id, url: d.url, existing_id: other.id }); continue; }
    const html = typeof d.html === 'string' && d.html.trim() ? d.html : null;
    const created = toIso(d.created_at) ?? now;
    const updated = toIso(d.updated_at) ?? created;
    const existing = await env.DB.prepare('SELECT id, user_id, html_key, location, last_moved_at, last_read_at, notes FROM documents WHERE id = ?')
      .bind(d.id).first<{ id: string; user_id: string; html_key: string | null; location: string; last_moved_at: string | null; last_read_at: string | null; notes: string | null }>();
    // 同一個 id 已經是別的帳號的文章（同一份 Readwise 匯出匯進兩個帳號）：不碰、當成重複回報
    if (existing && existing.user_id !== user) { out.documents.duplicates.push({ id: d.id, url: d.url, existing_id: d.id, other_account: true }); continue; }

    if (existing && sync) {
      // 比較要用補空欄位之前的值：補完 last_moved_at / last_read_at 就跟 Readwise 一樣、比不出來了
      const rwMoved = toIso(d.last_moved_at);
      const rwLoc = mapLocation(d.location);
      if (rwMoved && rwLoc && rwLoc !== existing.location && (!existing.last_moved_at || rwMoved > existing.last_moved_at)) {
        await env.DB.prepare('UPDATE documents SET location = ?, last_moved_at = ?, updated_at = MAX(updated_at, ?) WHERE id = ?')
          .bind(rwLoc, rwMoved, updated, d.id).run();
        out.documents.moved++;
      }
      const rwOpened = toIso(d.last_opened_at);
      const progress = Number(d.reading_progress);
      if (rwOpened && Number.isFinite(progress) && (!existing.last_read_at || rwOpened > existing.last_read_at)) {
        await env.DB.prepare('UPDATE documents SET reading_progress = ?, last_read_at = ? WHERE id = ?')
          .bind(Math.min(1, Math.max(0, progress)), rwOpened, d.id).run();
        out.documents.progressed++;
      }
      const rwTags = new Set((Array.isArray(d.tags) ? d.tags : []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
      const { results: cur } = await env.DB.prepare('SELECT lower(name) AS n FROM document_tags WHERE doc_id = ?').bind(d.id).all<{ n: string }>();
      const curTags = new Set(cur.map((r) => r.n));
      if (rwTags.size !== curTags.size || [...rwTags].some((t) => !curTags.has(t))) out.documents.tags_differ.push(d.id);
      const rwNotes = typeof d.notes === 'string' ? d.notes.trim() : '';
      if (rwNotes && existing.notes != null && rwNotes !== existing.notes.trim()) out.documents.notes_differ.push(d.id);
    }

    if (existing) {
      // 已經在 JReader：只補還是空的欄位（之後新增的欄位、當初沒抓到的 HTML）。資料夾、閱讀進度、
      // 標籤、筆記、最後閱讀時間這些可能在 JReader 改過的，一律不碰——重跑匯入不會蓋掉使用者的修改
      const stored = !existing.html_key && html ? await storeHtml(env, d.id, html, str(d.url)) : null;
      await env.DB.prepare(`UPDATE documents SET
          title = COALESCE(title, ?), author = COALESCE(author, ?), site_name = COALESCE(site_name, ?),
          published_date = COALESCE(published_date, ?), image_url = COALESCE(image_url, ?), summary = COALESCE(summary, ?),
          language = COALESCE(language, ?), last_moved_at = COALESCE(last_moved_at, ?), last_read_at = COALESCE(last_read_at, ?),
          notes = COALESCE(notes, ?), html_key = COALESCE(html_key, ?),
          status = CASE WHEN html_key IS NULL AND ? IS NOT NULL THEN 'ready' ELSE status END
        WHERE id = ?`)
        .bind(str(d.title), str(d.author), str(d.site_name), str(d.published_date), str(d.image_url), str(d.summary),
          str(d.language), toIso(d.last_moved_at), toIso(d.last_opened_at),
          typeof d.notes === 'string' && d.notes.trim() ? d.notes : null, stored?.key ?? null, stored?.key ?? null, d.id).run();
      if (stored) { await writeTextStats(env, d.id, stored.stats); await fillLeadImage(env, d.id, stored.leadImage); }
      await indexDocument(env, d.id, stored?.text);
      out.documents.filled++;
      continue;
    }

    const stored = html ? await storeHtml(env, d.id, html, str(d.url)) : null;
    const progress = Number(d.reading_progress);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO documents (id, user_id, url, url_norm, title, author, site_name, published_date, image_url,
        summary, language, is_translated, location, status, reading_progress, word_count, source, html_key,
        raindrop_state, created_at, updated_at, last_moved_at, last_read_at, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'readwise-import', ?, 'skip', ?, ?, ?, ?, ?)`)
        .bind(d.id, user, d.url, urlNorm, str(d.title), str(d.author), str(d.site_name), str(d.published_date), str(d.image_url),
          str(d.summary), str(d.language), mapLocation(d.location) ?? 'new', stored ? 'ready' : 'failed',
          Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0, stored?.words ?? null, stored?.key ?? null,
          created, updated, toIso(d.last_moved_at), toIso(d.last_opened_at),
          typeof d.notes === 'string' && d.notes.trim() ? d.notes : null),
      ...tagStatements(env, d.id, Array.isArray(d.tags) ? d.tags : [], created),
    ]);
    if (stored) { await writeTextStats(env, d.id, stored.stats); await fillLeadImage(env, d.id, stored.leadImage); }
    await indexDocument(env, d.id, stored?.text ?? '');
    out.documents.imported++;
  }

  const textCache = new Map<string, string | null>();
  const reindex = new Set<string>(); // 重點有增減的文章：最後重建索引（重點進搜尋）
  for (const h of hls) {
    if (!h || typeof h.id !== 'string' || typeof h.doc_id !== 'string' || typeof h.text !== 'string') continue;
    // Readwise 刪掉的：JReader 這邊沒刪、而且之後沒動過（updated_at 比 Readwise 刪除時間早）才跟著刪
    if (h.deleted === true) {
      const at = toIso(h.updated_at) ?? now;
      const r = await env.DB.prepare('UPDATE highlights SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND updated_at < ?')
        .bind(at, at, h.id, user, at).run();
      if (r.meta.changes) { out.highlights.deleted++; reindex.add(h.doc_id); }
      continue;
    }
    if (!textCache.has(h.doc_id)) {
      const doc = await env.DB.prepare('SELECT html_key FROM documents WHERE id = ? AND user_id = ?').bind(h.doc_id, user).first<{ html_key: string | null }>();
      textCache.set(h.doc_id, doc ? htmlToText(await readHtml(env, doc)) : null);
    }
    const text = textCache.get(h.doc_id);
    if (text == null) { out.highlights.missing_doc.push(h.id); continue; }
    const position = typeof h.position === 'number' ? h.position : locateInText(text, h.text);
    const created = toIso(h.created_at) ?? now;
    // 已存在的重點完全不碰：JReader 裡刪掉的（軟刪除）不會被匯入復活
    const r = await env.DB.prepare(`INSERT INTO highlights (id, doc_id, user_id, text, position, orphaned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO NOTHING`)
      .bind(h.id, h.doc_id, user, h.text, position, locateInText(text, h.text) == null ? 1 : 0, created, toIso(h.updated_at) ?? created).run();
    if (r.meta.changes) { out.highlights.imported++; reindex.add(h.doc_id); } else out.highlights.existing++;
  }
  for (const docId of reindex) await indexDocument(env, docId, textCache.get(docId) ?? undefined);
  return json(out);
}

// ---------------------------------------------------------------------------
// GET /api/v1/tags：標籤清單與篇數（大小寫不同視為同一個）
// last_used_at＝這個標籤最近一次被加到某篇文章的時間（document_tags.created_at 的最大值；2026-12-07，
// JRead 3.23.0 文章資訊的標籤選單依它排序）。回傳順序不變（篇數多到少），要依時間排的由用戶端自己排

export async function listTags(_req: Request, env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    // 垃圾桶裡的文章不算
    `SELECT MIN(t.name) AS name, COUNT(DISTINCT t.doc_id) AS count, MAX(t.created_at) AS last_used_at
     FROM document_tags t JOIN documents d ON d.id = t.doc_id
     WHERE d.user_id = ? AND d.deleted_at IS NULL GROUP BY lower(t.name) ORDER BY count DESC, name`,
  ).bind(uid(env)).all<{ name: string; count: number; last_used_at: string }>();
  return json({ tags: results });
}

// PUT /api/v1/documents/:id/tags  body { tags: string[] }：整組覆蓋
// Raindrop 標籤同步是第 2 階段（SPEC §9）

export async function setTags(req: Request, env: Env, id: string): Promise<Response> {
  const parsed = await readJson(req, 64 * 1024);
  const tags = parsed.body?.tags;
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string') || tags.length > 100) {
    return json({ error: 'INVALID_PAYLOAD' }, 400);
  }
  const doc = await env.DB.prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?').bind(id, uid(env)).first();
  if (!doc) return json({ error: 'NOT_FOUND' }, 404);
  const at = nowIso();
  await env.DB.batch([
    ...tagStatements(env, id, tags as string[], at),
    env.DB.prepare('UPDATE documents SET updated_at = ? WHERE id = ?').bind(at, id),
  ]);
  const { results } = await env.DB.prepare('SELECT name FROM document_tags WHERE doc_id = ? ORDER BY created_at, name')
    .bind(id).all<{ name: string }>();
  await queueRaindrop(env, [id]); // 標籤變了：同步到 Raindrop（整組蓋過去）
  return json({ id, tags: results.map((r) => r.name) });
}

// ---------------------------------------------------------------------------
// PUT /api/v1/documents/:id/content：網頁上修改文章（JRead 編輯模式，2026-12-01；
// 例如更正文章翻譯的問題）。body { html?, title? } 至少一個。html＝改好的整份主文（JRead 從伺服器給的
// html_content 套用修改後送回），跟 save 的 replace 同一條寫入路（storeHtml：過濾、R2、搬圖、向量；字數；重點重新
// 定位；搜尋索引），但不動網址、作者、網站、翻譯旗標這些 metadata（save 的 replace 會用 request 的值蓋掉）。
// highlights（選用，要跟 html 一起）＝[{ id, text }]：改到的重點換成改後的文字（JRead 從畫面上的 <mark> 讀出），
// 在重新定位之前寫入，重點就留在原位，不會因為字變了而失去定位（重點跟著更新）
// base_updated_at（選用，跟 html 一起才檢查）＝JRead 手上原稿的 updated_at；比最近一次修改 / 復原舊 → 409 CONFLICT
const TITLE_MAX = 1000;
const HL_UPDATE_MAX = 500;
const HL_TEXT_MAX = 20000;
export async function updateContent(req: Request, env: Env, id: string): Promise<Response> {
  const parsed = await readJson(req, MAX_SAVE_BYTES);
  if (parsed.tooLarge) return json({ error: 'TOO_LARGE' }, 413);
  if (!parsed.body) return json({ error: 'INVALID_PAYLOAD' }, 400);
  const { html, title, highlights, base_updated_at: baseUpdatedAt } = parsed.body;
  if (html === undefined && title === undefined) return json({ error: 'INVALID_PAYLOAD' }, 400);
  if (baseUpdatedAt !== undefined && (typeof baseUpdatedAt !== 'string' || Number.isNaN(Date.parse(baseUpdatedAt)))) {
    return json({ error: 'INVALID_PAYLOAD' }, 400);
  }
  if (highlights !== undefined && (html === undefined || !Array.isArray(highlights) || highlights.length > HL_UPDATE_MAX
    || highlights.some((h) => !h || typeof h !== 'object' || typeof (h as Json).id !== 'string'
      || typeof (h as Json).text !== 'string' || !((h as Json).text as string).trim() || ((h as Json).text as string).length > HL_TEXT_MAX))) {
    return json({ error: 'INVALID_PAYLOAD' }, 400);
  }
  if (html !== undefined && (typeof html !== 'string' || !html.trim())) return json({ error: 'INVALID_PAYLOAD' }, 400);
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > TITLE_MAX)) return json({ error: 'INVALID_PAYLOAD' }, 400);
  const doc = await env.DB.prepare('SELECT id, url FROM documents WHERE id = ? AND user_id = ?').bind(id, uid(env)).first<{ id: string; url: string }>();
  if (!doc) return json({ error: 'NOT_FOUND' }, 404);
  // 版本前提（2026-12-03，JRead 3.17.3 review E-03）：JRead 送來「它手上那份原稿的 updated_at」。那份比這篇
  // 最近一次修改 / 復原還舊（多半是另一台裝置或另一個分頁用舊快取開的）就拒絕，不讓舊稿＋這次的幾段蓋掉別處的修改。
  // 只改標題（沒帶 html）不檢查：標題整個換掉、不靠原稿。沒帶 base_updated_at 也不檢查（舊版 JRead）
  if (typeof baseUpdatedAt === 'string' && html !== undefined) {
    const edited = await lastEditAt(env, id);
    if (edited && Date.parse(baseUpdatedAt) < Date.parse(edited)) return json({ error: 'CONFLICT', edited_at: edited }, 409);
  }
  // 舊版本（src/versions.ts）：改之前把目前的內容存成上一版、第一次改時另存原文
  await keepBeforeEdit(env, id);
  const at = nowIso();
  const newTitle = typeof title === 'string' ? title.trim() : null;
  let text: string | undefined;
  if (typeof html === 'string') {
    const stored = await storeHtml(env, id, relativizeImages(html, new URL(req.url).origin), doc.url);
    text = stored.text;
    await env.DB.prepare(`UPDATE documents SET html_key = ?, word_count = ?, status = 'ready', title = COALESCE(?, title), updated_at = ? WHERE id = ?`)
      .bind(stored.key, stored.words, newTitle, at, id).run();
    await writeTextStats(env, id, stored.stats);
    // 只改這篇、還沒刪的重點（id 不是這篇的就略過）
    const hls = (highlights as { id: string; text: string }[] | undefined) ?? [];
    if (hls.length) {
      await env.DB.batch(hls.map((h) => env.DB.prepare('UPDATE highlights SET text = ?, updated_at = ? WHERE id = ? AND doc_id = ? AND deleted_at IS NULL')
        .bind(h.text.trim(), at, h.id, id)));
    }
    await relocateHighlights(env, id, stored.text);
  } else {
    await env.DB.prepare('UPDATE documents SET title = ?, updated_at = ? WHERE id = ?').bind(newTitle, at, id).run();
    // 只改標題：storeHtml 沒跑，向量另外重排（標題也算進語意搜尋）
    if (semanticEnabled(env)) await env.JOBS.send({ type: 'embed', id });
  }
  await indexDocument(env, id, text);
  const row = await env.DB.prepare('SELECT title, word_count, updated_at FROM documents WHERE id = ?').bind(id)
    .first<{ title: string | null; word_count: number | null; updated_at: string }>();
  return json({ id, title: row?.title ?? null, word_count: row?.word_count ?? null, updated_at: row?.updated_at ?? at });
}

// ---------------------------------------------------------------------------
// PATCH /api/v1/documents/:id/meta：改文章資訊（JRead 3.14.0 文章資訊面板「編輯」，
// 開放標題、作者、發布日期、網站名稱、摘要、封面圖網址）。body 帶要改的欄位（至少一個），沒帶的不動：
// - title：去頭尾後 1–TITLE_MAX 字（不能清空，同 PUT content）
// - author / site_name：最多 META_TEXT_MAX 字；空字串或 null＝清掉
// - published_date：'YYYY-MM-DD'（真的日期）；空字串或 null＝清掉（搜尋照發布日期排時排到最後）
// - image_url：http(s) 網址、最多 URL_MAX 字；空字串、null 或本站預設縮圖網址＝清掉（輸出照舊補預設縮圖）
// - summary：最多 NOTES_MAX 字；空字串或 null＝清掉
// 更新 updated_at：JRead 文章快取靠它判過期（別的裝置才會換成新標題），清單順序跟著變（同搬資料夾）。
// 標題、作者、網站在搜尋索引裡，改了重建；標題也算進語意搜尋，改了重排向量。不存舊版本（versions 只管內文）。
// 回 v3 list 同形的這一篇（JRead 拿來更新面板與清單卡片）
const META_TEXT_MAX = 500;
const URL_MAX = 2048;
const META_FIELDS = ['title', 'author', 'site_name', 'published_date', 'image_url', 'summary'] as const;
function validDay(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return dt.getUTCFullYear() === Number(m[1]) && dt.getUTCMonth() === Number(m[2]) - 1 && dt.getUTCDate() === Number(m[3]);
}
export async function updateMeta(req: Request, env: Env, id: string): Promise<Response> {
  const parsed = await readJson(req, 64 * 1024);
  if (parsed.tooLarge) return json({ error: 'TOO_LARGE' }, 413);
  if (!parsed.body) return json({ error: 'INVALID_PAYLOAD' }, 400);
  const b = parsed.body;
  const origin = new URL(req.url).origin;
  const fields: Partial<Record<(typeof META_FIELDS)[number], string | null>> = {};
  const bad = (field: string) => json({ error: 'INVALID_PAYLOAD', field }, 400);
  for (const k of META_FIELDS) {
    const v = b[k];
    if (v === undefined) continue;
    if (v !== null && typeof v !== 'string') return bad(k);
    const t = typeof v === 'string' ? v.trim() : '';
    if (k === 'title') {
      if (!t || t.length > TITLE_MAX) return bad(k);
      fields.title = t;
    } else if (k === 'author' || k === 'site_name') {
      if (t.length > META_TEXT_MAX) return bad(k);
      fields[k] = t || null;
    } else if (k === 'published_date') {
      if (t && !validDay(t)) return bad(k);
      fields.published_date = t || null;
    } else if (k === 'image_url') {
      if (t && (t.length > URL_MAX || !/^https?:\/\/[^\s]+$/i.test(t))) return bad(k);
      fields.image_url = t && t !== defaultThumbUrl(env, origin) ? t : null;
    } else {
      if (t.length > NOTES_MAX) return bad(k);
      fields.summary = t || null;
    }
  }
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  if (!keys.length) return json({ error: 'INVALID_PAYLOAD' }, 400);
  const before = await env.DB.prepare('SELECT title FROM documents WHERE id = ? AND user_id = ?').bind(id, uid(env)).first<{ title: string | null }>();
  if (!before) return json({ error: 'NOT_FOUND' }, 404);
  await setDocumentMeta(env, id, fields, nowIso());
  if (keys.some((k) => k === 'title' || k === 'author' || k === 'site_name')) await indexDocument(env, id);
  if (fields.title !== undefined && fields.title !== before.title && semanticEnabled(env)) await env.JOBS.send({ type: 'embed', id });
  const row = await env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first<DocRow>();
  const tags = await tagsFor(env, [id]);
  return json(toReadwiseDoc(row!, tags.get(id) ?? [], origin, undefined, shareBase(env, origin), defaultThumbUrl(env, origin)));
}

// PUT /api/v1/documents/:id/textshots：這篇存下來的圖卡（JRead 3.21.0 圖卡頁「儲存圖卡」：存下當篇文章製作好的
// 圖卡，以後從文章資訊就能看到）。body { textshots: [...] }＝整組蓋過去（同 PUT tags；空陣列＝全部刪掉）。
// 每張存「怎麼畫」不存圖檔：{ id, text, title?, byline?, style?, ratio?, created_at? }，JRead 開圖卡時照這份重畫。
// 不動 updated_at（同筆記：存一張圖卡不該讓文章跳到 Inbox 最上面）；不進搜尋索引。回 { id, textshots }
const TEXTSHOTS_MAX = 50;
const TEXTSHOT_TEXT_MAX = 5000;
const TEXTSHOT_LINE_MAX = 1000;
const TEXTSHOT_KEY_MAX = 64;
export async function setTextshots(req: Request, env: Env, id: string): Promise<Response> {
  const parsed = await readJson(req, 512 * 1024);
  if (parsed.tooLarge) return json({ error: 'TOO_LARGE' }, 413);
  const list = parsed.body?.textshots;
  if (!Array.isArray(list) || list.length > TEXTSHOTS_MAX) return json({ error: 'INVALID_PAYLOAD' }, 400);
  const out: Record<string, string>[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return json({ error: 'INVALID_PAYLOAD' }, 400);
    const c = raw as Record<string, unknown>;
    const s = (k: string, max: number, required = false): string | null => {
      const v = c[k];
      if (v === undefined || v === null) return required ? null : '';
      if (typeof v !== 'string' || v.length > max) return null;
      return v;
    };
    const cid = s('id', TEXTSHOT_KEY_MAX, true);
    const text = s('text', TEXTSHOT_TEXT_MAX, true);
    const title = s('title', TEXTSHOT_LINE_MAX);
    const byline = s('byline', TEXTSHOT_LINE_MAX);
    const style = s('style', TEXTSHOT_KEY_MAX);
    const ratio = s('ratio', TEXTSHOT_KEY_MAX);
    const created = s('created_at', TEXTSHOT_KEY_MAX);
    if (cid === null || text === null || title === null || byline === null || style === null || ratio === null || created === null) {
      return json({ error: 'INVALID_PAYLOAD' }, 400);
    }
    if (!cid.trim() || !text.trim() || seen.has(cid)) return json({ error: 'INVALID_PAYLOAD' }, 400);
    seen.add(cid);
    out.push({ id: cid, text, title, byline, style, ratio, created_at: created || nowIso() });
  }
  const r = await env.DB.prepare('UPDATE documents SET textshots = ? WHERE id = ? AND user_id = ?')
    .bind(out.length ? JSON.stringify(out) : null, id, uid(env)).run();
  if (!r.meta.changes) return json({ error: 'NOT_FOUND' }, 404);
  return json({ id, textshots: out });
}

// POST /api/v1/images/fill-lead-all?after=&limit=（管理員、只收 token；tools/fill-lead-images.mjs）：替既有「沒封面、有內文」的文章排
// fill-lead-image 工作（store.ts fillDocLeadImage）。分批：回 { queued, next }，同 fix-all。可以重跑：補過的不再列
export async function fillLeadAll(req: Request, env: Env): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const after = p.get('after') ?? '';
  const limit = Math.min(500, Math.max(1, Number(p.get('limit')) || 200));
  const { results } = await env.DB.prepare(`SELECT id FROM documents WHERE id > ? AND html_key IS NOT NULL
    AND (image_url IS NULL OR trim(image_url) = '') ORDER BY id LIMIT ?`).bind(after, limit).all<{ id: string }>();
  for (let i = 0; i < results.length; i += 100) {
    await env.JOBS.sendBatch(results.slice(i, i + 100).map((r) => ({ body: { type: 'fill-lead-image' as const, id: r.id } })));
  }
  return json({ queued: results.length, next: results.length === limit ? results[results.length - 1].id : null });
}

// POST /api/v1/links/fix-all?after=&limit=（管理員、只收 token；tools/fix-links.mjs）：替既有文章排 fix-links 工作，把 HTML 裡的
// 相對網址補成原文網址（store.ts fixDocLinks）。分批：回 { queued, next }，next 為 null 就排完了。跟 mirror-all 同一個形狀
export async function fixLinksAll(req: Request, env: Env): Promise<Response> {
  const p = new URL(req.url).searchParams;
  const after = p.get('after') ?? '';
  const limit = Math.min(500, Math.max(1, Number(p.get('limit')) || 200));
  const { results } = await env.DB.prepare('SELECT id FROM documents WHERE id > ? AND html_key IS NOT NULL ORDER BY id LIMIT ?')
    .bind(after, limit).all<{ id: string }>();
  // Queues 的 sendBatch 一次最多 100 則
  for (let i = 0; i < results.length; i += 100) {
    await env.JOBS.sendBatch(results.slice(i, i + 100).map((r) => ({ body: { type: 'fix-links' as const, id: r.id } })));
  }
  return json({ queued: results.length, next: results.length === limit ? results[results.length - 1].id : null });
}
