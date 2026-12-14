// Contract：JRead 真的 popup-core.js（../JRead）打真的 Worker（本機 wrangler dev）
//
// 驗：JRead 實際送出的請求（網址、method、header、body）被 JReader 正確接受，且 JReader 的
//     回應被 JRead 的解析函式讀成預期結果——驗收清單的 API 層：存文章、清單（Inbox / Later /
//     JRead 標籤分頁）、單篇全文、畫重點、重點 export（全量 / 增量）、刪重點、封存 / 稍後讀、
//     閱讀進度寫回、token 驗證、host session sentinel 不帶 Authorization
// 不驗：JRead 頁面的 DOM 行為（重點標在哪、捲動位置、toast）、擴充真的在瀏覽器跑起來、
//       cookie session（沒設 Access）、正式環境（HTTPS、自訂網域）
//
// 對照 JRead test/regression/reader-api.spec.js：那支用假 fetch 驗 JRead 發出的請求形狀，
// 這支用同一批函式改打 JReader，兩邊的形狀假設由真實往返驗證。
//
// 執行：npm run test:contract（需要 ../JRead；會在暫存目錄起 wrangler dev，結束後關掉）

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const POPUP_CORE = path.resolve(ROOT, '../JRead/jread/popup/popup-core.js');
const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'contract-token-' + Math.random().toString(36).slice(2);
const HASH = createHash('sha256').update(TOKEN).digest('hex');

if (!existsSync(POPUP_CORE)) {
  console.error(`找不到 ${POPUP_CORE}，contract 測試需要 JRead repo 放在 ../JRead`);
  process.exit(1);
}
const PC = createRequire(import.meta.url)(POPUP_CORE);
const creds = { token: TOKEN, base: BASE };
const S = 'jreader';

let dev;
let persist;

before(async () => {
  persist = mkdtempSync(path.join(tmpdir(), 'jreader-contract-'));
  const wrangler = path.join(ROOT, 'node_modules/.bin/wrangler');
  execFileSync(wrangler, ['d1', 'migrations', 'apply', 'jreader', '--local', '--persist-to', persist], { cwd: ROOT, stdio: 'pipe', env: { ...process.env, CI: '1' } });
  dev = spawn(wrangler, ['dev', '--port', String(PORT), '--ip', '127.0.0.1', '--persist-to', persist, '--var', `API_TOKEN_HASH:${HASH}`, '--var', 'DEV_TRUST_LOCALHOST:false', '--show-interactive-dev-session=false'], { cwd: ROOT, stdio: 'pipe', env: { ...process.env, CI: '1' } });
  let log = '';
  dev.stdout.on('data', (d) => { log += d; });
  dev.stderr.on('data', (d) => { log += d; });
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      const r = await fetch(`${BASE}/api/v1/auth`, { headers: { Authorization: `Token ${TOKEN}` } });
      if (r.status === 204) break;
    } catch { /* 還沒起來 */ }
    if (Date.now() > deadline) throw new Error(`wrangler dev 沒起來：\n${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }
});

after(() => {
  dev?.kill();
  if (persist) rmSync(persist, { recursive: true, force: true });
});

describe('JRead popup-core × JReader', () => {
  let docId;
  const articleUrl = `https://example.com/story-${Date.now()}?utm_source=x`;

  it('token 驗證：validateJReaderToken 對 / 錯；validateReadwiseToken 換 base 也通', async () => {
    assert.equal((await PC.validateJReaderToken({ token: TOKEN, base: BASE })).ok, true);
    assert.equal((await PC.validateJReaderToken({ token: 'nope', base: BASE })).error, 'AUTH');
    assert.equal((await PC.validateReadwiseToken({ token: TOKEN, base: BASE })).ok, true);
  });

  it('存文章：buildJReaderPayload → sendDocument 201；重送 200（existsOn200）', async () => {
    const payload = PC.buildJReaderPayload({
      url: articleUrl, html: '<h2>小標</h2><p>第一段：JReader 測試文章。</p><p>Second paragraph for highlights.</p>',
      title: '測試文章', author: 'Someone', publishedDate: '2026-11-01', imageUrl: 'https://example.com/c.png',
      summary: '摘要', isTranslated: false, text: '第一段：JReader 測試文章。',
    });
    const r = await PC.sendDocument({ service: S, creds, payload });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.status, 201);
    docId = r.data.id;
    assert.ok(docId);
    const again = await PC.sendDocument({ service: S, creds, payload });
    assert.equal(again.ok, true);
    assert.equal(again.status, 200);
    assert.equal(again.data.id, docId);
  });

  it('存文章錯誤：url 不合法 → saveToJReader 回 HTTP（400 INVALID_URL）', async () => {
    const r = await PC.saveToJReader({ token: TOKEN, base: BASE, payload: { url: 'ftp://x' } });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.detail, 'INVALID_URL');
  });

  it('清單：Inbox 分頁（location=new）看得到，Later 看不到', async () => {
    const inbox = await PC.listDocuments({ service: S, creds, query: { location: 'new' } });
    assert.equal(inbox.ok, true);
    const card = inbox.results.find((d) => d.id === docId);
    assert.ok(card);
    assert.equal(card.title, '測試文章');
    assert.equal(card.source_url, articleUrl);
    assert.equal(card.site_name, 'example.com');
    const later = await PC.listDocuments({ service: S, creds, query: { location: 'later' } });
    assert.ok(!later.results.some((d) => d.id === docId));
  });

  it('單篇全文：getArticle 拿到 html_content 與 metadata', async () => {
    const r = await PC.getArticle({ service: S, creds, id: docId });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.doc.html_content, /Second paragraph for highlights/);
    assert.equal(r.doc.author, 'Someone');
    assert.equal(r.doc.reading_progress, 0);
  });

  let hlId;
  it('畫重點：createReaderHighlight 回 id；同段重送回同一個 id', async () => {
    const r = await PC.createReaderHighlight({ token: TOKEN, base: BASE, parentId: docId, content: 'Second paragraph' });
    assert.equal(r.ok, true, JSON.stringify(r));
    hlId = r.id;
    const again = await PC.createReaderHighlight({ token: TOKEN, base: BASE, parentId: docId, content: 'Second paragraph' });
    assert.equal(again.id, hlId);
  });

  it('重點 export：全量看得到、offset 是數字；增量（updatedAfter）也看得到', async () => {
    const full = await PC.exportReaderHighlights({ token: TOKEN, base: BASE });
    assert.equal(full.ok, true);
    const hs = full.docs[docId];
    assert.equal(hs.length, 1);
    assert.equal(hs[0].id, hlId);
    assert.equal(hs[0].content, 'Second paragraph');
    assert.equal(typeof hs[0].offset, 'number');
    assert.equal(hs[0].deleted, false);
    const inc = await PC.exportReaderHighlights({ token: TOKEN, base: BASE, updatedAfter: new Date(Date.now() - 60_000).toISOString() });
    assert.equal(inc.docs[docId][0].id, hlId);
  });

  it('刪重點：deleteReaderDocument 成功；再刪 gone；增量 export 回 deleted', async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    assert.equal((await PC.deleteReaderDocument({ token: TOKEN, base: BASE, id: hlId })).ok, true);
    const again = await PC.deleteReaderDocument({ token: TOKEN, base: BASE, id: hlId });
    assert.equal(again.ok, true);
    assert.equal(again.gone, true);
    const inc = await PC.exportReaderHighlights({ token: TOKEN, base: BASE, updatedAfter: since });
    assert.equal(inc.docs[docId][0].deleted, true);
    const full = await PC.exportReaderHighlights({ token: TOKEN, base: BASE });
    assert.equal(full.docs[docId], undefined);
  });

  it('閱讀進度：updateReadingProgress 寫入，getArticle 讀回', async () => {
    const r = await PC.updateReadingProgress({ service: S, creds, id: docId, progress: 0.37 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal((await PC.getArticle({ service: S, creds, id: docId })).doc.reading_progress, 0.37);
  });

  it('稍後讀 / 封存：laterDocument → Later 分頁；archiveDocument → 離開 Later', async () => {
    assert.equal((await PC.laterDocument({ service: S, creds, id: docId })).ok, true);
    const later = await PC.listDocuments({ service: S, creds, query: { location: 'later' } });
    assert.ok(later.results.some((d) => d.id === docId));
    assert.equal((await PC.archiveDocument({ service: S, creds, id: docId })).ok, true);
    const later2 = await PC.listDocuments({ service: S, creds, query: { location: 'later' } });
    assert.ok(!later2.results.some((d) => d.id === docId));
    const art = await PC.getArticle({ service: S, creds, id: docId });
    assert.equal(art.doc.location, 'archive');
  });

  it('JRead 標籤分頁：query { tag: "jread" } 撈得到標了 JRead 的文章', async () => {
    const r = await PC.saveToJReader({ token: TOKEN, base: BASE, payload: { url: `https://example.com/tagged-${Date.now()}`, html: '<p>t</p>', tags: ['JRead'] } });
    assert.equal(r.ok, true);
    const tab = await PC.listDocuments({ service: S, creds, query: { tag: 'jread' } });
    assert.ok(tab.results.some((d) => d.id === r.data.id));
  });

  it('host session sentinel：不帶 Authorization（沒設 Access 時 401 → AUTH）', async () => {
    const r = await PC.listDocuments({ service: S, creds: { token: PC.HOST_SESSION_TOKEN, base: BASE }, query: {} });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'AUTH');
  });
});
