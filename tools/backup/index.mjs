#!/usr/bin/env node
// JReader 備份與還原
//
//   node tools/backup/index.mjs backup              備份到 ~/JReader-backups（第二次起只下載有變的文章 HTML）
//   node tools/backup/index.mjs list                列出備份
//   node tools/backup/index.mjs restore <備份名稱> --to <JReader 網址>
//                                                   還原到「空的」JReader（例如搬家到新帳號），最後重建搜尋索引
//   node tools/backup/index.mjs reindex <備份名稱> --to <JReader 網址>
//                                                   只重建搜尋索引＋比對筆數（還原最後一段被中斷時用）
//   node tools/backup/index.mjs restore <備份名稱> --to <JReader 網址> --resume
//                                                   上次還原中途斷掉時接著做：不檢查目標是空的；資料表整批重寫
//                                                   （INSERT OR REPLACE，結果一樣），檔案已在目標且大小相同的不重傳
//
// 連線設定從環境變數或專案根目錄 .env（已 gitignore）讀：
//   JREADER_URL / JREADER_TOKEN                備份來源
//   JREADER_RESTORE_TOKEN                      還原目標的 token（沒給就用 JREADER_TOKEN）
//   JREADER_BACKUP_DIR                         備份放哪（預設 ~/JReader-backups）
//
// 放 ~/JReader-backups 而不是專案資料夾：專案在 iCloud 文件夾裡，幾百 MB、幾千個檔案同步會很慢、
// 還會產生衝突副本。想要異地備份就把 ~/JReader-backups 整個複製到外接硬碟或雲端硬碟。
//
// 結構：
//   blobs/<R2 key>          R2 的全部檔案（文章 HTML、圖片、上傳的原檔、編輯留的舊版），所有備份共用
//                           （同一個 key 只存最新版；第二次備份只下載 etag 變了的）
//   blobs/.index.json       每個 key 的 etag、大小、Content-Type
//   versions/<備份名稱>/     那次備份覆蓋掉的舊檔＋.index.json（原本的 etag）；restore 依 manifest 的 etag 挑版本
//   snapshots/<時間>/        每次備份一份：tables/*.jsonl（資料表）、manifest.json（最後才寫，沒有它＝沒備份完）；
//                           30 天前的每週只留一份（prune，備份成功後自動清）
//
// 這條驗 X、不驗 Y：備份完比對伺服器 status 的筆數與實際寫下的筆數；還原完比對目標 status 與 manifest。
// 不驗內容逐欄相同（端點層 tests/backup.test.ts 驗往返）。versions/ 上線（2026-12-06）之前就被覆蓋掉的檔案版本救不回，
// 還原那麼舊的快照時拿到的是之後的內容，restore 會列出這種篇數

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, createWriteStream, renameSync, rmSync, statSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
if (existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

// users、api_tokens：多帳號（migration 0010，2026-11-25）。舊備份沒有這兩個檔，還原時略過（目標的 migration 已建好 owner）
const TABLES = ['documents', 'document_tags', 'highlights', 'images', 'image_refs', 'users', 'api_tokens', 'share_views', 'send_targets', 'doc_sends'];
const WRITE_MAX = 200;
const CONCURRENCY = 8;
const DIR = path.resolve(process.env.JREADER_BACKUP_DIR || path.join(os.homedir(), 'JReader-backups'));
const BLOBS = path.join(DIR, 'blobs');
const INDEX = path.join(BLOBS, '.index.json');
const SNAPS = path.join(DIR, 'snapshots');
// 被覆蓋的舊版（2026-12-06）：
// blobs/ 每個檔只有最新版；伺服器上的檔被改壞時，下次備份會把本機好的那份蓋掉。所以覆蓋前把舊檔搬到
// versions/<這次備份名稱>/<key>，旁邊的 .index.json 記它原本的 etag。只有「有變的檔」才會進來（圖片檔名跟內容綁定、不會變），
// 所以每次備份都還原得回當時的檔案內容（restore 依 manifest 的 etag 挑版本）。不自動清理
const VERSIONS = path.join(DIR, 'versions');
// 第二份（2026-12-06；例如 NAS 上的 /Volumes/<磁碟>/JReader-backups）：.env 的 JREADER_BACKUP_MIRROR。
// 備份成功後把整個 DIR 同步過去（只傳有變的；不刪目的地的檔：本機那份萬一被清空，不能連第二份一起清掉）。
// 目的地在 /Volumes 底下而磁碟沒掛載（不在家、NAS 關機）就跳過、留 .mirror-pending，之後 `mirror` 指令補（排程每天會試）。
// 結果寫進備份紀錄的 detail.mirror，備份頁顯示
const MIRROR = process.env.JREADER_BACKUP_MIRROR ? path.resolve(process.env.JREADER_BACKUP_MIRROR) : null;
const MIRROR_PENDING = path.join(DIR, '.mirror-pending');
const LAST_RUN = path.join(DIR, '.last-run-id');
const MIRROR_INDEX = path.join(DIR, '.mirror-index.json');
const MIRROR_TIMEOUT_MS = 90 * 60_000;
const MIRROR_CONCURRENCY = 16;

// 致命錯誤：丟出去，由最底下統一印訊息並以 1 結束（backup 要先把失敗回報給伺服器的備份紀錄，不能在這裡直接 exit）
class Fatal extends Error {}
function die(msg) { throw new Fatal(msg); }

// 索引檔先寫暫存檔再改名：直接覆寫時寫到一半被中止（kill、斷電）會留下半個 JSON，之後每次備份都讀不了
function writeJson(file, obj) {
  writeFileSync(file + '.tmp', JSON.stringify(obj));
  renameSync(file + '.tmp', file);
}
function loadJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { return die(`索引檔讀不了（${file}）：${e.message}。這個檔壞了，請先移走它再重跑`); }
}

// 備份紀錄（伺服器 /api/v1/backup/runs，管理頁「備份」頁看得到）：開始、每 500 個檔、結束各回報一次。
// 回報失敗（舊版伺服器沒有這支端點、暫時連不上）不影響備份本身，所以不走會 die 的 client
function runReporter(base, token) {
  const root = base.replace(/\/+$/, '');
  let id = null;
  const post = async (p, body) => {
    try {
      const res = await fetch(root + p, {
        method: 'POST', headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      });
      return res.ok ? await res.json() : null;
    } catch { return null; }
  };
  return {
    start: async (detail) => { id = (await post('/api/v1/backup/runs', { phase: 'tables', detail }))?.id ?? null; return id; },
    // 補同步時更新某一次（已結束的）紀錄的 detail.mirror
    patchMirror: async (runId, m) => post(`/api/v1/backup/runs/${runId}`, { mirror: m }),
    update: async (body) => { if (id) await post(`/api/v1/backup/runs/${id}`, body); },
  };
}

function client(base, token) {
  if (!base) die('缺 JReader 網址（JREADER_URL 或 --to）');
  if (!token) die('缺 token（JREADER_TOKEN / JREADER_RESTORE_TOKEN）');
  const root = base.replace(/\/+$/, '');
  // read：把回應讀成要的形狀（json / 位元組）。放在重試裡面——讀 body 途中斷線（例如備份途中伺服器重新部署）
  // 跟連不上一樣要重試。missingOk：404 回 null 不算錯（檔案在列清單之後被刪掉）
  async function req(p, init = {}, { tries = 4, read = (res) => res, missingOk = false } = {}) {
    for (let i = 1; ; i++) {
      try {
        const res = await fetch(root + p, { ...init, headers: { Authorization: `Token ${token}`, ...(init.headers || {}) } });
        if (res.status >= 500 && i < tries) throw new Error(`HTTP ${res.status}`);
        if (res.status === 404 && missingOk) { await res.body?.cancel().catch(() => {}); return null; }
        if (!res.ok) die(`${init.method || 'GET'} ${p} 失敗：HTTP ${res.status} ${await res.text()}`);
        return await read(res);
      } catch (e) {
        if (e instanceof Fatal) throw e; // 4xx 這類不重試的錯誤
        if (i >= tries) die(`${init.method || 'GET'} ${p} 失敗：${e.message}`);
        await new Promise((r) => setTimeout(r, 500 * i));
      }
    }
  }
  return {
    base: root,
    json: (p, init) => req(p, init, { read: (res) => res.json() }),
    // 下載一個檔；伺服器上已經沒有回 null
    bytes: (p) => req(p, {}, { read: async (res) => Buffer.from(await res.arrayBuffer()), missingOk: true }),
    raw: req,
  };
}

// 同步到第二份。回 { path, status: ok | skipped | failed, at, reason?, copied?, total? }；不丟例外（第二份失敗不算備份失敗）。
// 不用 rsync：NAS（SMB）上每個檔要好幾次往返，rsync 一次一個檔實測每秒 4 個、近 4 萬個檔要 2.7 小時；
// 這裡同時複製 MIRROR_CONCURRENCY 個，同一台 NAS 實測每秒約 27 個（受 NAS 寫入速度限制，約 6MB/s）。
// 哪些要複製：目的地沒有這個檔，或本機的檔跟上次同步時不一樣（.mirror-index.json 記每個檔的「大小:修改時間」，
// 不用逐一去 NAS 上 stat）。不刪目的地的檔。直接讀進來再寫過去（單檔最大 15MB）：實測比 copyFile（會另外帶延伸屬性）
// 與「先寫 .part 再改名」都快。寫到一半中斷留下的半個檔不會被當成同步過：索引是寫完才記，下次看到「目的地有、索引沒記」會比大小，不一樣就重傳。
// 做到一半逾時 / 中斷，下次從剩下的接著做
async function mirror(onBeat = async () => {}) {
  const at = new Date().toISOString();
  let copied = 0;
  let total = 0;
  const result = await (async () => {
    // /Volumes/<名稱> 沒掛載時那個路徑不存在，或只是開機碟上的空資料夾（裝置編號跟 / 一樣）：不能寫，會寫進本機
    const vol = /^\/Volumes\/[^/]+/.exec(MIRROR)?.[0];
    if (vol) {
      if (!existsSync(vol)) return { status: 'skipped', reason: 'not-mounted' };
      if ((await stat(vol)).dev === (await stat('/')).dev) return { status: 'skipped', reason: 'not-mounted' };
    }
    try {
      mkdirSync(MIRROR, { recursive: true });
      const idx = loadJson(MIRROR_INDEX, {});
      const skip = (n) => n === '.DS_Store' || n === 'logs' || n === '.mirror-index.json' || n === '.mirror-pending' || n.endsWith('.part');
      // 走一遍本機的備份資料夾；每個資料夾只跟 NAS 要一次清單
      const todo = [];
      const walk = async (rel) => {
        const there = new Set(existsSync(path.join(MIRROR, rel)) ? readdirSync(path.join(MIRROR, rel)) : []);
        if (rel && !there.size) mkdirSync(path.join(MIRROR, rel), { recursive: true });
        for (const e of readdirSync(path.join(DIR, rel), { withFileTypes: true })) {
          if (skip(e.name)) continue;
          const r = path.join(rel, e.name);
          if (e.isDirectory()) { await walk(r); continue; }
          if (!e.isFile()) continue;
          const st = await stat(path.join(DIR, r));
          const sig = `${st.size}:${Math.floor(st.mtimeMs)}`;
          total++;
          if (there.has(e.name) && idx[r] === sig) continue;
          todo.push({ r, sig, size: st.size, known: there.has(e.name) && idx[r] === undefined });
        }
      };
      await walk('');
      const deadline = Date.now() + MIRROR_TIMEOUT_MS;
      let beat = Date.now();
      let timedOut = false;
      let n = 0;
      await pool(todo, MIRROR_CONCURRENCY, async (f) => {
        if (timedOut || Date.now() > deadline) { timedOut = true; return; }
        const dest = path.join(MIRROR, f.r);
        // 目的地已有、但索引沒記（索引不見了、或別的方式複製過去的）：大小一樣就當同步過，不重傳
        if (!(f.known && (await stat(dest).then((s) => s.size === f.size, () => false)))) {
          await writeFile(dest, await readFile(path.join(DIR, f.r)));
          copied++;
        }
        idx[f.r] = f.sig;
        if (++n % 1000 === 0) writeJson(MIRROR_INDEX, idx);
        if (Date.now() - beat > 10_000) { beat = Date.now(); await onBeat({ done: n, total: todo.length, item: f.r }); }
      });
      writeJson(MIRROR_INDEX, idx);
      return timedOut ? { status: 'failed', reason: `timeout（${n}/${todo.length}，下次接著做）` } : { status: 'ok' };
    } catch (e) {
      return { status: 'failed', reason: e.message };
    }
  })();
  if (result.status === 'ok') { if (existsSync(MIRROR_PENDING)) rmSync(MIRROR_PENDING); } else writeFileSync(MIRROR_PENDING, at);
  return { path: MIRROR, at, ...result, copied, total };
}

// 清舊的資料表快照（2026-12-06：每天備份後一年會多 10GB）。規則：KEEP_DAILY_DAYS 天內的全留；
// 更早的每週（週一到週日）只留最後一份完整的；最新一份完整的永遠留；更早而且沒備份完的（沒有 manifest）刪掉。
// 只動 snapshots/ 底下名稱是「日期_時間」的資料夾。blobs/ 與 versions/ 不動：留下來的每一份快照都還能還原出當時的內容
// （versions/<時間> 是那次備份覆蓋掉的舊檔，跟同名的快照有沒有留無關）。
// 本機與第二份各自照同一條規則清、各看各的清單——不是「本機沒有的就從第二份刪」：本機那份萬一被清空，第二份不能跟著被清掉
const KEEP_DAILY_DAYS = 30;
const SNAP_NAME = /^(\d{4})-(\d{2})-(\d{2})_\d{6}$/;
function pruneList(root) {
  const snaps = path.join(root, 'snapshots');
  if (!existsSync(snaps)) return [];
  const today = Math.floor(Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()) / 86400_000);
  const all = readdirSync(snaps).filter((n) => SNAP_NAME.test(n)).sort().map((n) => {
    const [, y, m, d] = SNAP_NAME.exec(n);
    const day = Math.floor(Date.UTC(+y, +m - 1, +d) / 86400_000);
    return { name: n, age: today - day, week: Math.floor((day + 3) / 7), complete: existsSync(path.join(snaps, n, 'manifest.json')) };
  });
  const complete = all.filter((x) => x.complete);
  const newest = complete.at(-1)?.name;
  const lastOfWeek = new Map(complete.map((x) => [x.week, x.name])); // 已排序，後面的蓋掉前面的＝該週最後一份
  return all.filter((x) => x.age > KEEP_DAILY_DAYS && x.name !== newest && !(x.complete && lastOfWeek.get(x.week) === x.name)).map((x) => x.name);
}
function prune(root) {
  const names = pruneList(root);
  for (const n of names) {
    const dir = path.join(root, 'snapshots', n);
    if (!SNAP_NAME.test(n) || path.dirname(dir) !== path.join(root, 'snapshots')) die(`不安全的快照名稱：${n}`);
    rmSync(dir, { recursive: true, force: true });
  }
  return names;
}
// 第二份有掛載才清；清掉的從同步索引拿掉
function pruneMirror() {
  if (!MIRROR || !existsSync(MIRROR)) return [];
  const vol = /^\/Volumes\/[^/]+/.exec(MIRROR)?.[0];
  if (vol && (!existsSync(vol) || statSync(vol).dev === statSync('/').dev)) return [];
  const names = prune(MIRROR);
  if (names.length && existsSync(MIRROR_INDEX)) {
    const idx = loadJson(MIRROR_INDEX, {});
    for (const k of Object.keys(idx)) if (names.some((n) => k.startsWith(`snapshots/${n}/`) || k.startsWith(`snapshots\\${n}\\`))) delete idx[k];
    writeJson(MIRROR_INDEX, idx);
  }
  return names;
}

// R2 key → 本機路徑（擋 .. 與絕對路徑）
function blobPath(key, base = BLOBS) {
  const p = path.resolve(base, key);
  if (!p.startsWith(base + path.sep)) die(`不安全的 key：${key}`);
  return p;
}

// 全部舊版：key → [{ etag, file }]
function loadVersions() {
  const map = new Map();
  if (!existsSync(VERSIONS)) return map;
  for (const n of readdirSync(VERSIONS).sort()) {
    const idx = path.join(VERSIONS, n, '.index.json');
    if (!existsSync(idx)) continue;
    for (const [key, v] of Object.entries(loadJson(idx, {}))) {
      map.set(key, [...(map.get(key) ?? []), { etag: v.etag, file: blobPath(key, path.join(VERSIONS, n)) }]);
    }
  }
  return map;
}

// 某次備份（manifest）裡的一個檔，在本機是哪個檔案：blobs/ 的最新版 etag 對得上就用它；對不上找舊版；
// 都沒有（這個功能之前就被覆蓋掉的）退回最新版，exact＝false
function fileFor(b, index, versions) {
  const cur = blobPath(b.key);
  if (!index[b.key] || index[b.key].etag === b.etag) return { file: cur, exact: true };
  const old = (versions.get(b.key) ?? []).find((v) => v.etag === b.etag && existsSync(v.file));
  return old ? { file: old.file, exact: true } : { file: cur, exact: false };
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

function stamp() {
  const d = new Date();
  const z = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

async function backup() {
  const api = client(process.env.JREADER_URL, process.env.JREADER_TOKEN);
  const status = await api.json('/api/v1/backup/status');
  const name = stamp();
  const snap = path.join(SNAPS, name);
  mkdirSync(path.join(snap, 'tables'), { recursive: true });
  console.log(`備份 ${api.base} → ${snap}`);
  const run = runReporter(api.base, process.env.JREADER_TOKEN);
  const runId = await run.start({ snapshot: name, source: api.base, scheduled: process.env.JREADER_BACKUP_SCHEDULED === '1' });
  if (runId) writeFileSync(LAST_RUN, runId); else if (existsSync(LAST_RUN)) rmSync(LAST_RUN);
  let done = 0;
  let bytes = 0;
  try {
    await backupInto(api, status, name, snap, run, (d, b) => { done = d; bytes = b; });
  } catch (e) {
    await run.update({ status: 'failed', files: done, bytes, error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}

async function backupInto(api, status, name, snap, run, onProgress) {
  // 正式環境才是真資料，本機通常只是演練用的副本。.env 指錯時備份照樣「完成」，所以明講
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(api.base)) {
    console.warn('  ⚠ 這是本機 JReader，不是正式環境。要備份正式環境：.env 的 JREADER_URL / JREADER_TOKEN 指向你的正式環境網址');
  }

  const written = {};
  // 伺服器還沒有的表（例如 migration 0010 之前的版本沒有 users）跳過
  for (const t of TABLES.filter((x) => x in status.tables)) {
    const out = [];
    let after = 0;
    for (;;) {
      const b = await api.json(`/api/v1/backup/rows?table=${t}&after=${after}`);
      for (const r of b.rows) out.push(JSON.stringify(r));
      if (b.next === null) break;
      after = b.next;
    }
    writeFileSync(path.join(snap, 'tables', `${t}.jsonl`), out.length ? out.join('\n') + '\n' : '');
    written[t] = out.length;
    console.log(`  ${t}：${out.length} 筆`);
    // 每讀完一張表回報一次：讀資料表＋列檔案清單在正式環境約 3 分鐘，不回報會逼近伺服器「5 分鐘沒回報＝中斷」的門檻
    await run.update({ phase: 'tables', last_item: t });
  }

  const blobs = [];
  let cursor = '';
  do {
    const b = await api.json(`/api/v1/backup/blobs${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
    blobs.push(...b.blobs);
    cursor = b.cursor;
    if (blobs.length % 5000 === 0) await run.update({ phase: 'blobs', last_item: `list ${blobs.length}` });
  } while (cursor);
  mkdirSync(BLOBS, { recursive: true });
  const index = loadJson(INDEX, {});
  const todo = blobs.filter((b) => !index[b.key] || index[b.key].etag !== b.etag || !existsSync(blobPath(b.key)));
  console.log(`  檔案（文章 HTML、圖片等）：${blobs.length} 個，要下載 ${todo.length} 個（其餘沒變）`);
  let done = 0;
  let bytes = 0;
  // 這次覆蓋掉的舊版：key → 原本的 { etag, size, contentType }
  const kept = {};
  let keptBytes = 0;
  const keptDir = path.join(VERSIONS, name);
  const saveKept = () => { if (Object.keys(kept).length) writeJson(path.join(keptDir, '.index.json'), kept); };
  // 列清單之後、下載之前在伺服器上被刪掉的檔（永久刪除、清垃圾桶）：略過，不算失敗，也不寫進這次的 manifest
  const gone = new Set();
  await run.update({ phase: 'blobs', progress: { done: 0, total: todo.length } });
  try {
   await pool(todo, CONCURRENCY, async (b) => {
    const buf = await api.bytes(`/api/v1/backup/blob?key=${encodeURIComponent(b.key)}`);
    if (!buf) { gone.add(b.key); return; }
    const p = blobPath(b.key);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p + '.part', buf);
    // 本機已有不同版本：先把舊檔搬去 versions/，再換上新的
    if (index[b.key] && index[b.key].etag !== b.etag && existsSync(p)) {
      const old = blobPath(b.key, keptDir);
      mkdirSync(path.dirname(old), { recursive: true });
      renameSync(p, old);
      kept[b.key] = index[b.key];
      keptBytes += index[b.key].size ?? 0;
      // 舊檔一搬走就把「它原本的 etag」寫下來，換上新檔後索引也立刻落地（有變的檔不多，不會寫太多次）。只在每 500 個檔
      // 才寫的話，中間被中止會留下「磁碟上是新內容、索引還記舊 etag」：下次備份會把新內容當舊版搬進 versions/、
      // 標成舊的 etag，之後還原舊快照就會無聲無息拿到新內容
      saveKept();
      renameSync(p + '.part', p);
      index[b.key] = { etag: b.etag, size: b.size, contentType: b.contentType };
      writeJson(INDEX, index);
    } else {
      renameSync(p + '.part', p);
      index[b.key] = { etag: b.etag, size: b.size, contentType: b.contentType };
    }
    bytes += buf.length;
    onProgress(++done, bytes);
    if (done % 500 === 0) {
      writeJson(INDEX, index);
      console.log(`    ${done}/${todo.length}`);
      await run.update({ phase: 'blobs', files: done, bytes, last_item: b.key, progress: { done, total: todo.length } });
    }
   });
  } finally {
    // 中途失敗也把已經下載好的記下來（下次不必重抓，也不會把它們當成有變動）
    saveKept();
    writeJson(INDEX, index);
  }
  if (gone.size) console.log(`  ${gone.size} 個檔在備份途中已從伺服器刪除，略過`);
  const nKept = Object.keys(kept).length;
  // 全部舊版的總量（備份頁顯示，變大了再決定要不要清）
  let versionsFiles = 0;
  let versionsBytes = 0;
  if (existsSync(VERSIONS)) {
    for (const n of readdirSync(VERSIONS)) {
      const idx = path.join(VERSIONS, n, '.index.json');
      if (!existsSync(idx)) continue;
      for (const v of Object.values(loadJson(idx, {}))) { versionsFiles++; versionsBytes += v.size ?? 0; }
    }
  }
  if (nKept) console.log(`  ${nKept} 個檔案內容有變，舊版留在 ${keptDir}（${(keptBytes / 1024 / 1024).toFixed(1)}M）`);

  const mismatch = TABLES.filter((t) => t in status.tables && written[t] < status.tables[t]);
  const manifest = {
    createdAt: new Date().toISOString(), source: api.base, tables: written, serverTables: status.tables,
    blobs: blobs.filter((b) => !gone.has(b.key)).map((b) => ({ key: b.key, etag: b.etag, size: b.size, contentType: b.contentType })),
  };
  writeFileSync(path.join(snap, 'manifest.json'), JSON.stringify(manifest, null, 1));
  // 先清本機的舊快照再同步（清掉的就不必傳過去）；第二份同步成功後照同一條規則清它自己的
  const pruned = prune(DIR);
  if (pruned.length) console.log(`  清掉 ${pruned.length} 份舊的資料表快照（${KEEP_DAILY_DAYS} 天前的每週留一份）`);
  let mirrored;
  if (MIRROR) {
    await run.update({ phase: 'mirror', files: done, bytes, progress: { done: 0, total: 0 } });
    // 同步期間每 10 秒回報一次（不然伺服器超過 5 分鐘沒更新會把這次當成中斷）
    mirrored = await mirror((p) => run.update({ phase: 'mirror', last_item: p.item, progress: { done: p.done, total: p.total } }));
    console.log(mirrored.status === 'ok' ? `  第二份：已同步到 ${MIRROR}（複製 ${mirrored.copied} 個、共 ${mirrored.total} 個）` : `  第二份：沒有同步（${mirrored.reason}），之後會再試`);
    if (mirrored.status === 'ok') {
      try { mirrored.pruned = pruneMirror().length; } catch (e) { console.log(`  第二份：清舊快照失敗（${e.message}），下次再試`); }
    }
  }
  console.log(`完成：${name}（這次下載 ${(bytes / 1024 / 1024).toFixed(1)}M）`);
  await run.update({
    status: 'ok', phase: 'done', files: done, bytes,
    detail: { snapshot: name, source: api.base, scheduled: process.env.JREADER_BACKUP_SCHEDULED === '1', tables: written, blobs: blobs.length, downloaded: done, mismatch, kept: nKept, kept_bytes: keptBytes, versions_files: versionsFiles, versions_bytes: versionsBytes, pruned: pruned.length, ...(mirrored ? { mirror: mirrored } : {}) },
  });
  // 備份途中有新寫入時，讀到的筆數可能比開始時多；比開始時少才是有問題
  if (mismatch.length) console.log(`注意：${mismatch.join('、')} 寫下的筆數比開始時伺服器回報的少，請再備份一次`);
}

function list() {
  if (!existsSync(SNAPS)) { console.log(`還沒有備份（${DIR}）`); return; }
  const names = readdirSync(SNAPS).sort();
  for (const n of names) {
    const m = path.join(SNAPS, n, 'manifest.json');
    if (!existsSync(m)) { console.log(`${n}　（沒備份完，可刪）`); continue; }
    const j = JSON.parse(readFileSync(m, 'utf8'));
    console.log(`${n}　文章 ${j.tables.documents} 篇、重點 ${j.tables.highlights} 個、HTML ${j.blobs.length} 個　來源 ${j.source}`);
  }
}

async function restore(name, to, resume = false) {
  if (!name) die('用法：restore <備份名稱> --to <JReader 網址>（備份名稱見 list）');
  const snap = path.join(SNAPS, name);
  const mf = path.join(snap, 'manifest.json');
  if (!existsSync(mf)) die(`找不到備份或沒備份完：${snap}`);
  const manifest = JSON.parse(readFileSync(mf, 'utf8'));
  const api = client(to, process.env.JREADER_RESTORE_TOKEN || process.env.JREADER_TOKEN);
  const before = await api.json('/api/v1/backup/status');
  // users：migration 0010 本身就會建 owner 一列，所以 1 筆以內還算空的
  const nonEmpty = TABLES.filter((t) => (before.tables[t] ?? 0) > (t === 'users' ? 1 : 0));
  if (!resume && (nonEmpty.length || before.blobs > 0)) {
    die(`目標 ${api.base} 不是空的（${nonEmpty.map((t) => `${t} ${before.tables[t]} 筆`).join('、') || ''}${before.blobs ? ` HTML ${before.blobs} 個` : ''}）。` +
      '還原只寫進空的 JReader，避免蓋掉現有資料（上次還原中途斷掉的話加 --resume 接著做）');
  }
  console.log(`還原 ${name} → ${api.base}${resume ? '（--resume 接著做）' : ''}`);

  for (const t of TABLES) {
    const file = path.join(snap, 'tables', `${t}.jsonl`);
    if (!existsSync(file)) { console.log(`  ${t}：備份裡沒有（舊版備份），略過`); continue; }
    const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    for (let i = 0; i < rows.length; i += WRITE_MAX) {
      await api.json('/api/v1/backup/rows', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ table: t, rows: rows.slice(i, i + WRITE_MAX) }) });
    }
    console.log(`  ${t}：${rows.length} 筆`);
  }

  const index = loadJson(INDEX, {});
  // 每個檔用這次備份當時的版本（最新版對不上就找 versions/ 的舊版）
  const versions = loadVersions();
  const files = new Map(manifest.blobs.map((b) => [b.key, fileFor(b, index, versions)]));
  const missing = manifest.blobs.filter((b) => !existsSync(files.get(b.key).file));
  if (missing.length) die(`本機少了 ${missing.length} 個 HTML（例如 ${missing[0].key}），備份不完整`);
  const newer = manifest.blobs.filter((b) => !files.get(b.key).exact).length;
  // --resume：目標上已有、大小跟本機檔案一樣的不重傳（上傳是整個檔案一次 PUT，大小相同＝傳完了）
  const there = new Map();
  if (resume) {
    let cursor = '';
    do {
      const b = await api.json(`/api/v1/backup/blobs${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
      for (const o of b.blobs) there.set(o.key, o.size);
      cursor = b.cursor;
    } while (cursor);
  }
  const sizes = new Map(await Promise.all(manifest.blobs.filter((b) => there.has(b.key)).map(async (b) => [b.key, (await stat(files.get(b.key).file)).size])));
  const todo = manifest.blobs.filter((b) => !there.has(b.key) || there.get(b.key) !== sizes.get(b.key));
  if (resume) console.log(`  目標已有 ${manifest.blobs.length - todo.length} 個檔案，要上傳 ${todo.length} 個`);
  let done = 0;
  await pool(todo, CONCURRENCY, async (b) => {
    const body = await readFile(files.get(b.key).file);
    await api.raw(`/api/v1/backup/blob?key=${encodeURIComponent(b.key)}`, { method: 'PUT', body, headers: b.contentType ? { 'Content-Type': b.contentType } : {} });
    if (++done % 500 === 0) console.log(`    檔案 ${done}/${todo.length}`);
  });
  console.log(`  文章 HTML：${manifest.blobs.length} 個${newer ? `（其中 ${newer} 個是備份之後又更新過的版本）` : ''}`);

  await reindexAll(api, snap);
  await verify(api, manifest);
}

// 重建搜尋索引：依備份裡的文章 id 切成 CONCURRENCY 段同時跑（段落不重疊，同一篇不會同時被兩個請求寫）。
// 一篇要好幾次 D1 往返＋中文斷詞，正式環境約 1 秒一篇；一段一段跑 7 千篇要 2 小時（2026-11-25 實測）
async function reindexAll(api, snap) {
  const ids = readFileSync(path.join(snap, 'tables', 'documents.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l).id).sort();
  const size = Math.ceil(ids.length / CONCURRENCY);
  const parts = Array.from({ length: CONCURRENCY }, (_, i) => ids.slice(i * size, (i + 1) * size)).filter((p) => p.length);
  let indexed = 0;
  let shown = 0;
  await Promise.all(parts.map(async (part, i) => {
    let after = i === 0 ? '' : parts[i - 1][parts[i - 1].length - 1];
    for (let left = part.length; left > 0;) {
      const limit = Math.min(20, left);
      const r = await api.json(`/api/v1/backup/reindex?after=${encodeURIComponent(after)}&limit=${limit}`, { method: 'POST' });
      if (!r.indexed) break;
      indexed += r.indexed;
      left -= r.indexed;
      after = part[part.length - left - 1];
      if (indexed - shown >= 500) { shown = indexed; console.log(`    搜尋索引 ${indexed}/${ids.length}`); }
    }
  }));
  console.log(`  搜尋索引：${indexed} 篇`);
}

async function verify(api, manifest) {
  const after2 = await api.json('/api/v1/backup/status');
  const bad = TABLES.filter((t) => manifest.tables[t] !== undefined && after2.tables[t] !== manifest.tables[t]);
  if (bad.length || after2.blobs !== manifest.blobs.length) {
    die(`還原後筆數對不上：${bad.map((t) => `${t} ${after2.tables[t]}/${manifest.tables[t]}`).join('、')} HTML ${after2.blobs}/${manifest.blobs.length}`);
  }
  console.log('完成，筆數全部對上');
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  const flag = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  if (cmd === 'backup') await backup();
  else if (cmd === 'list') list();
  else if (cmd === 'mirror') {
    // 只同步第二份（上次備份時磁碟沒掛載，之後補）；更新最近一次備份紀錄的同步狀態
    if (!MIRROR) die('沒設 JREADER_BACKUP_MIRROR');
    const m = await mirror();
    if (m.status === 'ok') { try { m.pruned = pruneMirror().length; } catch { /* 下次備份再清 */ } }
    console.log(m.status === 'ok' ? `第二份：已同步到 ${MIRROR}（複製 ${m.copied} 個、共 ${m.total} 個）` : `第二份：沒有同步（${m.reason}）`);
    if (existsSync(LAST_RUN) && process.env.JREADER_URL && process.env.JREADER_TOKEN) {
      await runReporter(process.env.JREADER_URL, process.env.JREADER_TOKEN).patchMirror(readFileSync(LAST_RUN, 'utf8').trim(), m);
    }
    if (m.status === 'failed') process.exit(1);
  }
  else if (cmd === 'reindex') {
    // 只重建搜尋索引＋比對筆數（還原時檔案都傳完、重建索引那段被中斷時用）
    const name = rest.find((x) => !x.startsWith('--') && x !== flag('--to'));
    const snap = path.join(SNAPS, name || '');
    if (!name || !existsSync(path.join(snap, 'manifest.json'))) die('用法：reindex <備份名稱> --to <JReader 網址>');
    const api = client(flag('--to'), process.env.JREADER_RESTORE_TOKEN || process.env.JREADER_TOKEN);
    await reindexAll(api, snap);
    await verify(api, JSON.parse(readFileSync(path.join(snap, 'manifest.json'), 'utf8')));
  } else if (cmd === 'restore') await restore(rest.find((x) => !x.startsWith('--') && x !== flag('--to')), flag('--to'), rest.includes('--resume'));
  else die('用法：backup | list | mirror | restore <備份名稱> --to <JReader 網址> [--resume] | reindex <備份名稱> --to <JReader 網址>');
} catch (e) {
  if (!(e instanceof Fatal)) throw e;
  console.error(e.message);
  process.exit(1);
}
