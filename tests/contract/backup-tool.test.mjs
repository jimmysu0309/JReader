// 本機增量備份工具（tools/backup/index.mjs）對一台假的 JReader 跑一遍
//
// 驗：伺服器上的檔內容變了，下次備份會把本機舊檔搬到 versions/<備份名稱>/ 再換上新的（不是直接蓋掉）；沒變的檔不重抓、不留舊版；
//     還原舊的那次備份時上傳的是當時的內容，還原新的是新內容；工具向 /api/v1/backup/runs 回報開始與結束（ok，帶 kept 數量）；
//     伺服器回 4xx 時工具以 1 結束並回報 failed；
//     第二份（JREADER_BACKUP_MIRROR）：備份成功後整份同步過去（含 versions/、不含 logs/）並回報 mirror ok；目的地在沒掛載的 /Volumes 底下＝跳過、
//     備份照樣成功、留 .mirror-pending；之後 mirror 指令補同步並更新那次紀錄的 detail.mirror；
//     清舊快照：超過 30 天的每週只留最後一份完整的、沒備份完的刪掉、名稱不是「日期_時間」的不動、versions/ 與 blobs/ 不動、第二份各自照規則清
// 不驗：真的 JReader 端點行為（tests/backup.test.ts、tests/backup-log.test.ts）、launchd 排程（tools/backup/scheduled.sh，手動 kickstart 驗）、
//     大量檔案的效能
// 不需要 wrangler dev：假伺服器只實作工具會打的幾支端點

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tools/backup/index.mjs');

// 假 JReader：tables＝{ 表名: 列[] }、blobs＝Map(key → 內容)；runs 收工具的回報
function fakeServer(state) {
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const p = url.pathname;
    if (state.failRows && p === '/api/v1/backup/rows' && req.method === 'GET') return send(400, { error: 'BROKEN' });
    if (p === '/api/v1/backup/status') {
      return send(200, { tables: Object.fromEntries(Object.entries(state.tables).map(([k, v]) => [k, v.length])), blobs: state.blobs.size });
    }
    if (p === '/api/v1/backup/rows' && req.method === 'GET') return send(200, { rows: state.tables[url.searchParams.get('table')] ?? [], next: null });
    if (p === '/api/v1/backup/rows' && req.method === 'POST') {
      const b = JSON.parse(body.toString());
      state.tables[b.table] = [...(state.tables[b.table] ?? []), ...b.rows];
      return send(200, { written: b.rows.length });
    }
    if (p === '/api/v1/backup/blobs') {
      return send(200, { blobs: [...state.blobs].map(([key, v]) => ({ key, size: Buffer.byteLength(v), etag: `e-${v}`, contentType: 'text/html' })), cursor: null });
    }
    if (p === '/api/v1/backup/blob' && req.method === 'GET') { res.writeHead(200); return res.end(state.blobs.get(url.searchParams.get('key'))); }
    if (p === '/api/v1/backup/blob' && req.method === 'PUT') { state.blobs.set(url.searchParams.get('key'), body.toString()); return send(200, {}); }
    if (p === '/api/v1/backup/reindex') return send(200, { indexed: 0, next: null });
    if (p === '/api/v1/backup/runs' && req.method === 'POST') { state.runs.push({ id: `r${state.runs.length}`, ...JSON.parse(body.toString()) }); return send(201, { id: `r${state.runs.length - 1}` }); }
    const m = /^\/api\/v1\/backup\/runs\/(r\d+)$/.exec(p);
    if (m) { Object.assign(state.runs[Number(m[1].slice(1))], JSON.parse(body.toString())); return send(200, {}); }
    send(404, {});
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}

const run = (dir, url, ...args) => runEnv({}, dir, url, ...args);
const runEnv = (extra, dir, url, ...args) => new Promise((resolve) => {
  execFile(process.execPath, [TOOL, ...args], { env: { ...process.env, JREADER_BACKUP_MIRROR: '', JREADER_URL: url, JREADER_TOKEN: 't', JREADER_BACKUP_DIR: dir, JREADER_RESTORE_TOKEN: 't', ...extra } },
    (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout + stderr }));
});
const emptyTables = () => ({ documents: [], document_tags: [], highlights: [], images: [], image_refs: [], users: [], api_tokens: [], share_views: [], send_targets: [], doc_sends: [] });

describe('tools/backup：覆蓋前保留舊版', () => {
  let dir, src, snaps;
  const state = { tables: { ...emptyTables(), documents: [{ id: 'a' }, { id: 'b' }] }, blobs: new Map([['html/a.html', 'A-v1'], ['html/b.html', 'B-v1'], ['img/x.jpg', 'IMG']]), runs: [] };
  before(async () => { dir = mkdtempSync(path.join(os.tmpdir(), 'jreader-backup-test-')); src = await fakeServer(state); });
  after(() => { src.srv.close(); rmSync(dir, { recursive: true, force: true }); });

  it('第一次備份：全部下載、沒有舊版；回報 ok', async () => {
    const r = await run(dir, src.url, 'backup');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(dir, 'blobs/html/a.html'), 'utf8'), 'A-v1');
    assert.equal(existsSync(path.join(dir, 'versions')), false);
    assert.equal(state.runs.length, 1);
    assert.equal(state.runs[0].status, 'ok');
    assert.equal(state.runs[0].files, 3);
    assert.equal(state.runs[0].detail.kept, 0);
  });

  it('內容變了：舊檔搬到 versions/<這次備份>/，沒變的不動', async () => {
    await new Promise((r) => setTimeout(r, 1100)); // 備份名稱到秒
    state.blobs.set('html/a.html', 'A-v2-壞掉的');
    const r = await run(dir, src.url, 'backup');
    assert.equal(r.code, 0, r.out);
    snaps = readdirSync(path.join(dir, 'snapshots')).sort();
    assert.equal(snaps.length, 2);
    assert.equal(readFileSync(path.join(dir, 'blobs/html/a.html'), 'utf8'), 'A-v2-壞掉的');
    assert.equal(readFileSync(path.join(dir, 'versions', snaps[1], 'html/a.html'), 'utf8'), 'A-v1');
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(dir, 'versions', snaps[1], '.index.json'), 'utf8'))), ['html/a.html']);
    assert.equal(existsSync(path.join(dir, 'versions', snaps[1], 'html/b.html')), false);
    assert.equal(state.runs[1].files, 1);
    assert.equal(state.runs[1].detail.kept, 1);
  });

  it('還原舊的那次＝當時的內容；還原新的＝新內容', async () => {
    for (const [snap, want] of [[snaps[0], 'A-v1'], [snaps[1], 'A-v2-壞掉的']]) {
      const target = { tables: emptyTables(), blobs: new Map(), runs: [] };
      const t = await fakeServer(target);
      const r = await run(dir, src.url, 'restore', snap, '--to', t.url);
      t.srv.close();
      assert.equal(r.code, 0, r.out);
      assert.equal(target.blobs.get('html/a.html'), want);
      assert.equal(target.blobs.get('html/b.html'), 'B-v1');
      assert.doesNotMatch(r.out, /備份之後又更新過/);
    }
  });

  it('伺服器回 4xx：以 1 結束、回報 failed', async () => {
    state.failRows = true;
    const r = await run(dir, src.url, 'backup');
    state.failRows = false;
    assert.equal(r.code, 1);
    assert.match(r.out, /HTTP 400/);
    const last = state.runs[state.runs.length - 1];
    assert.equal(last.status, 'failed');
    assert.match(last.error, /HTTP 400/);
  });

  it('第二份：同步整份過去並回報；沒掛載就跳過、之後補', async () => {
    const dest = path.join(dir, '..', path.basename(dir) + '-mirror');
    await new Promise((r) => setTimeout(r, 1100));
    let r = await runEnv({ JREADER_BACKUP_MIRROR: dest }, dir, src.url, 'backup');
    assert.equal(r.code, 0, r.out);
    assert.equal(readFileSync(path.join(dest, 'blobs/html/a.html'), 'utf8'), 'A-v2-壞掉的');
    assert.equal(readFileSync(path.join(dest, 'versions', snaps[1], 'html/a.html'), 'utf8'), 'A-v1');
    assert.equal(readdirSync(path.join(dest, 'snapshots')).length, readdirSync(path.join(dir, 'snapshots')).length);
    let last = state.runs[state.runs.length - 1];
    assert.equal(last.status, 'ok');
    assert.equal(last.detail.mirror.status, 'ok');
    assert.equal(existsSync(path.join(dir, '.mirror-pending')), false);
    rmSync(dest, { recursive: true, force: true });

    // 沒掛載的磁碟：備份本身照樣成功
    await new Promise((r) => setTimeout(r, 1100));
    const gone = '/Volumes/jreader-test-not-mounted-volume/x';
    r = await runEnv({ JREADER_BACKUP_MIRROR: gone }, dir, src.url, 'backup');
    assert.equal(r.code, 0, r.out);
    last = state.runs[state.runs.length - 1];
    assert.equal(last.status, 'ok');
    assert.deepEqual([last.detail.mirror.status, last.detail.mirror.reason], ['skipped', 'not-mounted']);
    assert.equal(existsSync(path.join(dir, '.mirror-pending')), true);

    // 之後補同步：更新同一次紀錄
    r = await runEnv({ JREADER_BACKUP_MIRROR: dest }, dir, src.url, 'mirror');
    assert.equal(r.code, 0, r.out);
    assert.equal(state.runs[state.runs.length - 1].mirror.status, 'ok');
    assert.equal(existsSync(path.join(dir, '.mirror-pending')), false);
    assert.equal(existsSync(path.join(dest, 'blobs/html/b.html')), true);
    rmSync(dest, { recursive: true, force: true });
  });

  it('清舊快照：30 天內全留，更早的每週留最後一份完整的；第二份照同一條規則各自清', async () => {
    const dest = path.join(dir, '..', path.basename(dir) + '-mirror2');
    const z = (x) => String(x).padStart(2, '0');
    // 70 天前往回找到的那個週一
    const mon = new Date(); mon.setHours(12, 0, 0, 0); mon.setDate(mon.getDate() - 70);
    while (mon.getDay() !== 1) mon.setDate(mon.getDate() - 1);
    const at = (base, plus) => { const d = new Date(base); d.setDate(d.getDate() + plus); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}_030000`; };
    const recent = new Date(); recent.setHours(12, 0, 0, 0); recent.setDate(recent.getDate() - 10);
    const make = (root, name, complete = true) => {
      mkdirSync(path.join(root, 'snapshots', name, 'tables'), { recursive: true });
      writeFileSync(path.join(root, 'snapshots', name, 'tables', 'documents.jsonl'), '');
      if (complete) writeFileSync(path.join(root, 'snapshots', name, 'manifest.json'), JSON.stringify({ tables: {}, blobs: [] }));
    };
    const [w1a, w1b, w1c, w2, near] = [at(mon, 0), at(mon, 2), at(mon, 3), at(mon, 7), at(recent, 0)];
    make(dir, w1a); make(dir, w1b); make(dir, w1c, false); make(dir, w2); make(dir, near); make(dir, 'keep-me');
    make(dest, w1a); // 第二份上原本就有、本機這次會清掉的那一份
    const versionsBefore = readdirSync(path.join(dir, 'versions')).length;

    await new Promise((r) => setTimeout(r, 1100));
    const r = await runEnv({ JREADER_BACKUP_MIRROR: dest }, dir, src.url, 'backup');
    assert.equal(r.code, 0, r.out);
    for (const root of [dir, dest]) {
      const has = (n) => existsSync(path.join(root, 'snapshots', n));
      assert.deepEqual([has(w1a), has(w1b), has(w1c), has(w2), has(near), has('keep-me')], [false, true, false, true, true, true], root);
    }
    // 舊版與最新的檔都不動
    assert.equal(readdirSync(path.join(dir, 'versions')).length, versionsBefore);
    assert.equal(existsSync(path.join(dir, 'blobs/html/a.html')), true);
    const last = state.runs[state.runs.length - 1];
    assert.equal(last.detail.pruned, 2);
    assert.equal(last.detail.mirror.pruned, 1);
    assert.equal(Object.keys(JSON.parse(readFileSync(path.join(dir, '.mirror-index.json'), 'utf8'))).some((k) => k.includes(w1a)), false);
    rmSync(dest, { recursive: true, force: true });
  });
});
