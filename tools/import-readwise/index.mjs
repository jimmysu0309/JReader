#!/usr/bin/env node
// Readwise → JReader 匯入（SPEC §10）
//
//   node tools/import-readwise/index.mjs count    抓 Readwise 全部文章與重點存到 out/，回報量級（不寫 JReader）
//   node tools/import-readwise/index.mjs import   把 out/ 的資料送進 JReader（POST /api/v1/import）
//   node tools/import-readwise/index.mjs sync [--since 2026-11-20]
//                                                 切換前的最後同步：只抓 Readwise 某個時間之後有變動的文章與重點。
//                                                 新的照常匯入；兩邊都有的文章，資料夾與閱讀進度「哪邊比較晚改用哪邊」、
//                                                 其餘只補空欄位；標籤、筆記兩邊不同的只列出（沒有時間戳分不出誰新）；
//                                                 Readwise 刪掉的重點，JReader 之後沒動過就跟著刪。
//                                                 沒給 --since 就從上次 sync（.checkpoint-sync.json）或當初 count 抓到的
//                                                 最新一筆往前 1 天開始。可以重跑（同一筆再送一次結果一樣）
//
// 憑證從環境變數或專案根目錄 .env（已 gitignore）讀：
//   READWISE_TOKEN   count 需要
//   JREADER_URL      import 需要，例如 http://127.0.0.1:8787 或 https://jreader.example.com
//   JREADER_TOKEN    import 需要
//
// 可中斷後接著跑：count 的翻頁進度寫在 .checkpoint-fetch.json，import 已送出的 id 寫在
// .checkpoint-import.json。要整個重來就刪掉 out/ 與兩個 checkpoint 檔。
//
// 圖片鏡像不在這裡做（第 2 階段由 Worker 處理）；匯入後 HTML 仍是 imgproxy.readwise.io 網址。

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(HERE, 'out');
const DOCS_FILE = path.join(OUT, 'documents.jsonl');
const EXPORT_FILE = path.join(OUT, 'export.jsonl');
const CK_FETCH = path.join(HERE, '.checkpoint-fetch.json');
const CK_IMPORT = path.join(HERE, '.checkpoint-import.json');
const CK_SYNC = path.join(HERE, '.checkpoint-sync.json');

if (existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

const LOCATIONS = ['new', 'later', 'shortlist', 'archive'];
const SKIP_CATEGORIES = new Set(['rss', 'epub', 'pdf']);
const NOT_DOCUMENT = new Set(['highlight', 'note']); // list 也會回重點文件，那些走 export
const MIN_INTERVAL_MS = 3100; // Readwise list / export 每分鐘 20 次

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f, d) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d);
const writeJson = (f, v) => writeFileSync(f, JSON.stringify(v, null, 2));
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)}M`;

let lastCall = 0;
async function readwise(pathAndQuery) {
  const token = process.env.READWISE_TOKEN;
  if (!token) throw new Error('缺 READWISE_TOKEN（環境變數或專案根目錄 .env）');
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    const res = await fetch(`https://readwise.io${pathAndQuery}`, { headers: { Authorization: `Token ${token}` } });
    if (res.status === 429) {
      const s = Number(res.headers.get('Retry-After')) || 60;
      console.log(`  429，等 ${s} 秒`);
      await sleep(s * 1000);
      continue;
    }
    if (res.status >= 500 && attempt < 5) {
      console.log(`  ${res.status}，重試`);
      await sleep(5000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`Readwise ${res.status} ${pathAndQuery}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  }
}

// ---------------------------------------------------------------------------
// count：抓資料存檔 + 統計

async function fetchAll() {
  mkdirSync(OUT, { recursive: true });
  const ck = readJson(CK_FETCH, { list: {}, exportDone: false, exportCursor: null });
  for (const loc of LOCATIONS) {
    const st = ck.list[loc] ?? { cursor: null, done: false, pages: 0 };
    while (!st.done) {
      const qs = new URLSearchParams({ location: loc, withHtmlContent: 'true' });
      if (st.cursor) qs.set('pageCursor', st.cursor);
      const data = await readwise(`/api/v3/list/?${qs}`);
      for (const d of data.results ?? []) appendFileSync(DOCS_FILE, JSON.stringify(d) + '\n');
      st.pages++;
      st.cursor = data.nextPageCursor ?? null;
      st.done = !st.cursor;
      ck.list[loc] = st;
      writeJson(CK_FETCH, ck);
      console.log(`  list ${loc} 第 ${st.pages} 頁（${(data.results ?? []).length} 筆，共 ${data.count ?? '?'}）`);
    }
  }
  while (!ck.exportDone) {
    const qs = new URLSearchParams();
    if (ck.exportCursor) qs.set('pageCursor', ck.exportCursor);
    const data = await readwise(`/api/v2/export/?${qs}`);
    for (const b of data.results ?? []) appendFileSync(EXPORT_FILE, JSON.stringify(b) + '\n');
    ck.exportCursor = data.nextPageCursor ?? null;
    ck.exportDone = !ck.exportCursor;
    writeJson(CK_FETCH, ck);
    console.log(`  export 一頁（${(data.results ?? []).length} 本書）`);
  }
}

function* readLines(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) if (line.trim()) yield JSON.parse(line);
}

// 同一份文件可能因為中斷重跑被寫兩次：以 id 去重，後寫的為準
function loadDocs() {
  const m = new Map();
  for (const d of readLines(DOCS_FILE)) m.set(d.id, d);
  return [...m.values()];
}

function classify(d) {
  if (NOT_DOCUMENT.has(d.category) || d.parent_id) return 'not-document';
  if (d.location === 'feed') return 'skip-feed';
  if (SKIP_CATEGORIES.has(d.category)) return `skip-${d.category}`;
  return 'keep';
}

function countReport() {
  const docs = loadDocs();
  const r = { byLocation: {}, byCategory: {}, skipped: {}, keep: 0, htmlBytes: 0, noHtml: 0, imgTags: 0, imgUrls: new Set(), imgproxy: 0, dataUri: 0, maxHtml: 0, dupUrls: 0 };
  const seenUrl = new Set();
  for (const d of docs) {
    const c = classify(d);
    if (c === 'not-document') continue;
    if (c !== 'keep') { r.skipped[c] = (r.skipped[c] ?? 0) + 1; continue; }
    r.keep++;
    r.byLocation[d.location] = (r.byLocation[d.location] ?? 0) + 1;
    r.byCategory[d.category] = (r.byCategory[d.category] ?? 0) + 1;
    const key = (d.source_url || '').replace(/#.*$/, '');
    if (seenUrl.has(key)) r.dupUrls++; else seenUrl.add(key);
    const html = d.html_content || '';
    if (!html.trim()) { r.noHtml++; continue; }
    const bytes = Buffer.byteLength(html);
    r.htmlBytes += bytes;
    r.maxHtml = Math.max(r.maxHtml, bytes);
    for (const m of html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      r.imgTags++;
      const src = m[1];
      if (src.startsWith('data:')) { r.dataUri++; continue; }
      r.imgUrls.add(src);
      if (src.includes('imgproxy.readwise.io')) r.imgproxy++;
    }
  }
  let books = 0, hls = 0, hlsDeleted = 0, nonReader = 0;
  for (const b of readLines(EXPORT_FILE)) {
    if (!b.external_id) { nonReader++; continue; }
    books++;
    for (const h of b.highlights ?? []) (h.is_deleted ? hlsDeleted++ : hls++);
  }
  console.log('\n=== Readwise 量級 ===');
  console.log(`要匯入的文章：${r.keep} 篇`, r.byLocation);
  console.log('  依類別：', r.byCategory);
  console.log('跳過：', r.skipped);
  console.log(`HTML 總量：${mb(r.htmlBytes)}（最大一篇 ${mb(r.maxHtml)}；沒有 HTML 的 ${r.noHtml} 篇）`);
  console.log(`圖片：<img> ${r.imgTags} 個、不重複網址 ${r.imgUrls.size} 個（imgproxy ${r.imgproxy}、data: ${r.dataUri}）`);
  console.log(`同網址重複的文章：${r.dupUrls} 篇（匯入時保留先進來的那篇，其餘列報）`);
  console.log(`重點：${hls} 個（分布在 ${books} 篇 Reader 文件；已刪除 ${hlsDeleted}；非 Reader 來源的書 ${nonReader} 本不匯入）`);
}

// ---------------------------------------------------------------------------
// import：送進 JReader

// Readwise export 的重點文字是 Markdown → 純文字
function mdToText(s) {
  return String(s ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*_])([*_])([^*_\n]+)\2/g, '$1$3')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+)/gm, '')
    .trim();
}

function toImportDoc(d) {
  const tags = d.tags && typeof d.tags === 'object' ? Object.values(d.tags).map((t) => t?.name).filter(Boolean) : [];
  let published = d.published_date;
  if (typeof published === 'number') published = new Date(published).toISOString().slice(0, 10);
  return {
    id: d.id, url: d.source_url || d.url, title: d.title, author: d.author, site_name: d.site_name,
    published_date: published ?? undefined, image_url: d.image_url, summary: d.summary, language: d.language ?? undefined,
    location: d.location, reading_progress: d.reading_progress, html: d.html_content || '', tags,
    created_at: d.saved_at || d.created_at, updated_at: d.updated_at, last_moved_at: d.last_moved_at,
    last_opened_at: d.last_opened_at, notes: d.notes,
  };
}

// ---------------------------------------------------------------------------
// sync：切換前的最後同步

function defaultSince() {
  const ck = readJson(CK_SYNC, null);
  if (ck && ck.lastSyncAt) return { since: ck.lastSyncAt, from: `上次 sync（${ck.lastSyncAt}）` };
  let latest = '';
  for (const d of readLines(DOCS_FILE)) if (d.updated_at && d.updated_at > latest) latest = d.updated_at;
  for (const b of readLines(EXPORT_FILE)) for (const h of b.highlights ?? []) if (h.updated_at && h.updated_at > latest) latest = h.updated_at;
  if (!latest) return null;
  // 往前 1 天：count 抓資料時 Readwise 那邊可能還在變（翻頁期間的搬動），寧可多抓（重送結果一樣）
  return { since: new Date(Date.parse(latest) - 86400000).toISOString(), from: `當初匯入的資料（最新一筆 ${latest}，往前 1 天）` };
}

async function runSync(sinceArg) {
  const startedAt = new Date().toISOString();
  const s = sinceArg ? { since: new Date(sinceArg).toISOString(), from: '--since' } : defaultSince();
  if (!s || Number.isNaN(Date.parse(s.since))) throw new Error('不知道從哪個時間開始：請給 --since 2026-11-20（或先跑過 count）');
  console.log(`抓 Readwise ${s.since} 之後的變動（${s.from}）`);

  const docs = [];
  let cursor = null;
  do {
    const qs = new URLSearchParams({ updatedAfter: s.since, withHtmlContent: 'true' });
    if (cursor) qs.set('pageCursor', cursor);
    const data = await readwise(`/api/v3/list/?${qs}`);
    docs.push(...(data.results ?? []));
    cursor = data.nextPageCursor ?? null;
    console.log(`  list 一頁（累計 ${docs.length} 筆）`);
  } while (cursor);
  const books = [];
  cursor = null;
  do {
    const qs = new URLSearchParams({ updatedAfter: s.since });
    if (cursor) qs.set('pageCursor', cursor);
    const data = await readwise(`/api/v2/export/?${qs}`);
    books.push(...(data.results ?? []));
    cursor = data.nextPageCursor ?? null;
  } while (cursor);

  const keep = docs.filter((d) => classify(d) === 'keep');
  console.log(`Readwise 有變動的文章 ${keep.length} 篇（略過 ${docs.length - keep.length} 筆重點 / feed / 非文章）、重點所在 ${books.filter((b) => b.external_id).length} 篇`);

  const tot = { imported: 0, filled: 0, moved: 0, progressed: 0, tags_differ: [], notes_differ: [], duplicates: [], invalid: [] };
  let batch = [], bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const r = (await jreader({ sync: true, documents: batch })).documents;
    for (const k of ['imported', 'filled', 'moved', 'progressed']) tot[k] += r[k] ?? 0;
    for (const k of ['tags_differ', 'notes_differ', 'duplicates', 'invalid']) tot[k].push(...(r[k] ?? []));
    batch = []; bytes = 0;
  };
  for (const d of keep) {
    const doc = toImportDoc(d);
    const size = Buffer.byteLength(JSON.stringify(doc));
    if (batch.length && (bytes + size > 8 * 1024 * 1024 || batch.length >= 25)) await flush();
    batch.push(doc); bytes += size;
  }
  await flush();

  // 重點：網址重複沒匯入的文章（這次與當初匯入的）改掛到 JReader 保留的那篇
  const remap = new Map([...readJson(CK_IMPORT, { duplicates: [] }).duplicates, ...tot.duplicates].map((d) => [d.id, d.existing_id]));
  // 當初匯入刻意略過的（PDF、EPUB、feed、重點文件）上面的重點也略過，同 import
  const skipped = new Set([...loadDocs(), ...docs].filter((d) => classify(d) !== 'keep').map((d) => d.id));
  const hls = [];
  let skippedHls = 0;
  for (const b of books) {
    if (!b.external_id) continue;
    if (skipped.has(b.external_id)) { skippedHls += (b.highlights ?? []).length; continue; }
    const docId = remap.get(b.external_id) ?? b.external_id;
    const moved = docId !== b.external_id;
    for (const h of b.highlights ?? []) {
      const base = { id: String(h.external_id || h.id), doc_id: docId, text: mdToText(h.text), created_at: h.highlighted_at || h.created_at, updated_at: h.updated_at };
      if (h.is_deleted) hls.push({ ...base, deleted: true });
      else hls.push({ ...base, position: !moved && h.location_type === 'offset' && typeof h.location === 'number' ? h.location : null });
    }
  }
  const ht = { imported: 0, existing: 0, deleted: 0, missing: 0 };
  for (let i = 0; i < hls.length; i += 500) {
    const r = (await jreader({ sync: true, highlights: hls.slice(i, i + 500) })).highlights;
    ht.imported += r.imported; ht.existing += r.existing; ht.deleted += r.deleted ?? 0; ht.missing += r.missing_doc.length;
  }

  // 下次從這次開始前 10 分鐘接著抓（重疊的重送結果一樣）
  writeJson(CK_SYNC, { lastSyncAt: new Date(Date.parse(startedAt) - 600000).toISOString(), ranAt: startedAt });
  const titleOf = new Map(keep.map((d) => [d.id, d.title]));
  const report = path.join(OUT, `sync-${startedAt.replace(/[:.]/g, '-')}.json`);
  mkdirSync(OUT, { recursive: true });
  writeJson(report, {
    since: s.since, startedAt, ...tot, highlights: ht,
    tags_differ: tot.tags_differ.map((id) => ({ id, title: titleOf.get(id) })),
    notes_differ: tot.notes_differ.map((id) => ({ id, title: titleOf.get(id) })),
  });
  console.log(`\n完成：
  新文章 ${tot.imported} 篇；已有的 ${tot.filled} 篇（其中資料夾跟著 Readwise 搬 ${tot.moved} 篇、進度用 Readwise 的 ${tot.progressed} 篇）
  網址跟 JReader 既有文章重複沒匯入 ${tot.duplicates.length} 篇、格式不對 ${tot.invalid.length} 篇
  重點：新 ${ht.imported}、已有 ${ht.existing}、跟著 Readwise 刪 ${ht.deleted}、找不到文章 ${ht.missing}（PDF / EPUB 等不匯入的文件上的 ${skippedHls} 個略過）
  標籤兩邊不同 ${tot.tags_differ.length} 篇、筆記兩邊不同 ${tot.notes_differ.length} 篇（都保留 JReader 的，清單在 ${path.relative(ROOT, report)}）`);
  for (const [label, ids] of [['標籤不同', tot.tags_differ], ['筆記不同', tot.notes_differ]]) {
    for (const id of ids.slice(0, 10)) console.log(`    ${label}：${titleOf.get(id) ?? id}`);
  }
}

async function jreader(body) {
  const base = (process.env.JREADER_URL || '').replace(/\/+$/, '');
  const token = process.env.JREADER_TOKEN;
  if (!base || !token) throw new Error('缺 JREADER_URL / JREADER_TOKEN');
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${base}/api/v1/import`, {
      method: 'POST', headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if (res.status >= 500 && attempt < 3) { await sleep(3000 * (attempt + 1)); continue; }
    throw new Error(`JReader ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

async function runImport() {
  const ck = readJson(CK_IMPORT, { docs: [], highlightsDone: false, duplicates: [], invalid: [], missing: [] });
  const done = new Set(ck.docs);
  const docs = loadDocs().filter((d) => classify(d) === 'keep' && !done.has(d.id));
  const keepIds = new Set(loadDocs().filter((d) => classify(d) === 'keep').map((d) => d.id));
  console.log(`文章：待送 ${docs.length} 篇（已送 ${done.size}）`);
  const MAX_BATCH_BYTES = 8 * 1024 * 1024;
  let batch = [], bytes = 0, sent = done.size;
  const flush = async () => {
    if (!batch.length) return;
    const r = await jreader({ documents: batch });
    ck.duplicates.push(...r.documents.duplicates);
    ck.invalid.push(...r.documents.invalid);
    for (const d of batch) ck.docs.push(d.id);
    writeJson(CK_IMPORT, ck);
    sent += batch.length;
    console.log(`  已送 ${sent} 篇`);
    batch = []; bytes = 0;
  };
  for (const d of docs) {
    const doc = toImportDoc(d);
    const size = Buffer.byteLength(JSON.stringify(doc));
    if (batch.length && (bytes + size > MAX_BATCH_BYTES || batch.length >= 25)) await flush();
    batch.push(doc); bytes += size;
  }
  await flush();

  if (!ck.highlightsDone) {
    // 網址重複沒匯入的文章：它的重點改掛到被保留的那篇（位置交給伺服器在那篇重算）
    const remap = new Map(ck.duplicates.map((d) => [d.id, d.existing_id]));
    const hls = [];
    for (const b of readLines(EXPORT_FILE)) {
      if (!b.external_id || !keepIds.has(b.external_id)) continue;
      const docId = remap.get(b.external_id) ?? b.external_id;
      const moved = docId !== b.external_id;
      for (const h of b.highlights ?? []) {
        if (h.is_deleted) continue;
        hls.push({
          id: String(h.external_id || h.id), doc_id: docId, text: mdToText(h.text),
          position: !moved && h.location_type === 'offset' && typeof h.location === 'number' ? h.location : null,
          created_at: h.highlighted_at || h.created_at, updated_at: h.updated_at,
        });
      }
    }
    console.log(`重點：${hls.length} 個`);
    for (let i = 0; i < hls.length; i += 500) {
      const r = await jreader({ highlights: hls.slice(i, i + 500) });
      ck.missing.push(...r.highlights.missing_doc);
    }
    ck.highlightsDone = true;
    writeJson(CK_IMPORT, ck);
  }
  console.log(`\n完成。網址重複沒匯入 ${ck.duplicates.length} 篇、格式不對 ${ck.invalid.length} 篇、找不到文件的重點 ${ck.missing.length} 個（細節在 ${path.relative(ROOT, CK_IMPORT)}）`);
}

const cmd = process.argv[2] || 'count';
if (cmd === 'count') {
  await fetchAll();
  countReport();
} else if (cmd === 'report') {
  countReport();
} else if (cmd === 'import') {
  await runImport();
} else if (cmd === 'sync') {
  const i = process.argv.indexOf('--since');
  await runSync(i > 0 ? process.argv[i + 1] : undefined);
} else {
  console.error('用法：index.mjs count | report | import | sync [--since 日期]');
  process.exit(1);
}
