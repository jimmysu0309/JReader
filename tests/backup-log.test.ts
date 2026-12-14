// 備份紀錄（src/backup-log.ts、/admin/backups，SPEC §18）
// 驗：下載 zip 會寫一列紀錄（成功＝ok、檔案數與 bytes、階段 done、記下含不含圖片）；產生內容時出錯＝failed 並留錯誤訊息與停在哪個階段；
//     寫不出去（下載端中斷）＝aborted；RunLog 累積到門檻才寫 D1；running 超過 STALE_MS 沒更新讀成 interrupted；
//     結束後晚到的進度不會把狀態蓋回 running；只留最近 KEEP 筆；
//     API：本機備份回報開始 / 進度 / 結束，GET 列出並帶 state；只收管理員 token（一般帳號 403、cookie 走不到由 TOKEN_ONLY 擋）；
//     不能用 API 改 zip 的紀錄；/admin/backups：一般帳號只看到自己的下載紀錄、看不到本機備份與別人的；
//     管理員看到全部、本機備份太久沒成功有警示；進行中的備份有即時動態（階段、進度條、最後回報）且頁面自動重新整理；英文請求沒有殘留中文
// 不驗：伺服器真的被硬切（部署、CPU / 記憶體上限）時的行為——那時沒有程式碼會跑，靠的是「沒有結束紀錄」這個讀取時的判斷（上面驗了判斷本身）；
//     真實瀏覽器斷線時 Workers 是否讓 waitUntil 寫完結束紀錄（上線後看實際紀錄）；tools/backup 的回報（那是 Node 腳本，手動跑一次對正式環境驗）；頁面視覺（看截圖）

import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { createToken, writeBackup } from '../src/admin';
import { finishRun, HEARTBEAT_FILES, KEEP, RunLog, STALE_MS, startRun, updateRun, viewState, type RunRow } from '../src/backup-log';
import { ZipSinkError } from '../src/zip';
import { api, saveDoc } from './helpers';

const CJK = /[㐀-鿿豈-﫿]/;
const visible = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
const rows = async () => (await env.DB.prepare('SELECT * FROM backup_runs ORDER BY started_at DESC, id DESC').all<RunRow>()).results;
const row = async (id: string) => (await env.DB.prepare('SELECT * FROM backup_runs WHERE id = ?').bind(id).first<RunRow>())!;
async function newUser(name = 'Alice') {
  const id = 'u' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  await env.DB.prepare('INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)').bind(id, name, 'user', new Date().toISOString()).run();
  return { id, token: await createToken(env, id, 'test') };
}
// 等 waitUntil 裡的結束紀錄寫完
async function settled(id: string): Promise<RunRow> {
  for (let i = 0; i < 100; i++) {
    const r = await row(id);
    if (r.status !== 'running') return r;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error('紀錄一直停在 running');
}

beforeEach(async () => { await env.DB.prepare('DELETE FROM backup_runs').run(); });

describe('下載 zip 寫備份紀錄', () => {
  it('成功：一列 ok，記下檔案數、bytes、含不含圖片', async () => {
    await saveDoc({ title: '紀錄測試' });
    const res = await api('/admin/backup?images=0');
    const size = (await res.arrayBuffer()).byteLength;
    const all = await rows();
    expect(all).toHaveLength(1);
    const r = await settled(all[0].id);
    expect(r).toMatchObject({ kind: 'zip', user_id: 'owner', actor_id: 'owner', status: 'ok', phase: 'done', error: null });
    expect(r.files).toBeGreaterThanOrEqual(1);
    expect(r.bytes).toBe(size);
    expect(r.finished_at).toBeTruthy();
    expect(JSON.parse(r.detail!)).toMatchObject({ images: false, counts: { documents: expect.any(Number) } });
  });

  it('產生內容時出錯：failed，留錯誤訊息與停在哪個階段', async () => {
    await saveDoc({ title: '會失敗' });
    const id = (await startRun(env, { kind: 'zip', userId: 'owner', actorId: 'owner', phase: 'documents' }))!;
    const log = new RunLog(env, id);
    const { writable, readable } = new TransformStream<Uint8Array, Uint8Array>();
    void new Response(readable).arrayBuffer().catch(() => {});
    const broken = { ...env, BUCKET: { ...env.BUCKET, get: async () => { throw new Error('R2 讀取失敗（測試）'); } } } as unknown as typeof env;
    const target = { id: 'owner', name: 'Owner', email: null, role: 'admin' as const, created_at: '', disabled_at: null };
    const err = await writeBackup(broken, target, 'https://jreader.example.com', writable.getWriter(), { images: false, log }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ZipSinkError);
    await finishRun(env, id, { ...log.snapshot(), status: 'failed', error: `${err.name}: ${err.message}` });
    const r = await row(id);
    expect(r).toMatchObject({ status: 'failed', phase: 'documents' });
    expect(r.error).toContain('R2 讀取失敗');
  });

  it('寫不出去（下載端中斷）：丟 ZipSinkError', async () => {
    await saveDoc({ title: '對方中斷' });
    const { writable, readable } = new TransformStream<Uint8Array, Uint8Array>();
    await readable.cancel('client gone');
    const target = { id: 'owner', name: 'Owner', email: null, role: 'admin' as const, created_at: '', disabled_at: null };
    const err = await writeBackup(env, target, 'https://jreader.example.com', writable.getWriter(), { images: false }).catch((e) => e);
    expect(err).toBeInstanceOf(ZipSinkError);
  });
});

describe('RunLog 與狀態判斷', () => {
  it('累積到門檻才寫 D1；換階段立刻寫', async () => {
    const id = (await startRun(env, { kind: 'zip', userId: 'owner' }))!;
    const log = new RunLog(env, id);
    for (let i = 1; i < HEARTBEAT_FILES; i++) await log.tick(`html/${i}.html`, i * 10);
    expect((await row(id)).files).toBe(0);
    await log.tick('html/last.html', 99999);
    expect(await row(id)).toMatchObject({ files: HEARTBEAT_FILES, bytes: 99999, last_item: 'html/last.html' });
    await log.tick('img/a.jpg', 100000);
    await log.setPhase('images');
    expect(await row(id)).toMatchObject({ phase: 'images', files: HEARTBEAT_FILES + 1, last_item: 'img/a.jpg' });
  });

  it('running 太久沒更新讀成 interrupted；結束的不受影響', () => {
    const now = Date.parse('2026-12-06T10:00:00Z');
    const at = (ms: number) => new Date(now - ms).toISOString();
    expect(viewState({ status: 'running', updated_at: at(STALE_MS - 1000) }, now)).toBe('running');
    expect(viewState({ status: 'running', updated_at: at(STALE_MS + 1000) }, now)).toBe('interrupted');
    expect(viewState({ status: 'ok', updated_at: at(STALE_MS * 10) }, now)).toBe('ok');
    expect(viewState({ status: 'failed', updated_at: at(STALE_MS * 10) }, now)).toBe('failed');
  });

  it('結束後晚到的進度不會蓋回去；結束兩次以第一次為準', async () => {
    const id = (await startRun(env, { kind: 'zip', userId: 'owner' }))!;
    await finishRun(env, id, { status: 'failed', error: 'boom', files: 3 });
    await updateRun(env, id, { phase: 'images', files: 99 });
    await finishRun(env, id, { status: 'ok' });
    expect(await row(id)).toMatchObject({ status: 'failed', error: 'boom', files: 3 });
  });

  it('只留最近 KEEP 筆', async () => {
    const stmt = env.DB.prepare(`INSERT INTO backup_runs (id, kind, user_id, status, started_at, updated_at) VALUES (?, 'zip', 'owner', 'ok', ?, ?)`);
    const old = Array.from({ length: KEEP + 5 }, (_, i) => {
      const t = new Date(Date.parse('2026-01-01T00:00:00Z') + i * 60_000).toISOString();
      return stmt.bind(`old${String(i).padStart(4, '0')}`, t, t);
    });
    for (let i = 0; i < old.length; i += 50) await env.DB.batch(old.slice(i, i + 50));
    const id = (await startRun(env, { kind: 'zip', userId: 'owner' }))!;
    const all = await rows();
    expect(all).toHaveLength(KEEP);
    expect(all[0].id).toBe(id);
    expect(all.some((r) => r.id === 'old0000')).toBe(false);
  });
});

describe('API /api/v1/backup/runs', () => {
  it('本機備份回報開始、進度、結束；GET 列出並帶 state', async () => {
    const start = await api('/api/v1/backup/runs', { method: 'POST', json: { phase: 'tables', detail: { snapshot: '2026-12-06_030000' } } });
    expect(start.status).toBe(201);
    const { id } = await start.json<{ id: string }>();
    expect((await api(`/api/v1/backup/runs/${id}`, { method: 'POST', json: { phase: 'blobs', files: 500, bytes: 1234, last_item: 'html/x.html' } })).status).toBe(200);
    expect(await row(id)).toMatchObject({ kind: 'local', status: 'running', phase: 'blobs', files: 500, bytes: 1234, last_item: 'html/x.html' });
    await api(`/api/v1/backup/runs/${id}`, { method: 'POST', json: { status: 'ok', phase: 'done', files: 620, bytes: 2000, detail: { snapshot: '2026-12-06_030000', tables: { documents: 7 }, blobs: 9 } } });
    const list = await (await api('/api/v1/backup/runs')).json<{ runs: (RunRow & { state: string; detail: Record<string, unknown> })[]; server: unknown; stale_ms: number }>();
    expect(list.stale_ms).toBe(STALE_MS);
    expect(list.runs[0]).toMatchObject({ id, state: 'ok', files: 620, detail: { tables: { documents: 7 } } });
    expect((await api(`/api/v1/backup/runs/${id}`, { method: 'POST', json: { status: 'whatever' } })).status).toBe(400);
    expect((await api('/api/v1/backup/runs/nope', { method: 'POST', json: { files: 1 } })).status).toBe(404);
  });

  it('帶 mirror：只更新 detail.mirror，紀錄已結束也能改；備份頁顯示第二份的狀態', async () => {
    const id = (await startRun(env, { kind: 'local', userId: 'owner', detail: { snapshot: 'S1', tables: { documents: 7 }, mirror: { path: '/Volumes/NAS/JReader', status: 'skipped', reason: 'not-mounted', at: '2026-12-06T01:00:00Z' } } }))!;
    await finishRun(env, id, { status: 'ok', files: 5 });
    let html = await (await api('/admin/backups')).text();
    expect(html).toContain('/Volumes/NAS/JReader');
    expect(html).toContain('未同步');
    expect(html).toContain('磁碟沒有掛載');
    expect(html).toContain('class="warn"');
    expect((await api(`/api/v1/backup/runs/${id}`, { method: 'POST', json: { mirror: { path: '/Volumes/NAS/JReader', status: 'ok', at: new Date().toISOString() } } })).status).toBe(200);
    const r = await row(id);
    expect(r).toMatchObject({ status: 'ok', files: 5 });
    expect(JSON.parse(r.detail!)).toMatchObject({ snapshot: 'S1', tables: { documents: 7 }, mirror: { status: 'ok' } });
    html = await (await api('/admin/backups')).text();
    expect(html).not.toContain('未同步');
    expect(html).not.toContain('class="warn"');
    const en = visible(await (await api('/admin/backups', { headers: { 'Accept-Language': 'en-US' } })).text());
    expect(en).toContain('Second copy');
    expect(en.match(CJK)?.[0]).toBeUndefined();
  });

  it('只有管理員 token 能用；不能改 zip 的紀錄', async () => {
    const b = await newUser();
    expect((await api('/api/v1/backup/runs', { token: b.token })).status).toBe(403);
    expect((await api('/api/v1/backup/runs', { method: 'POST', token: b.token, json: {} })).status).toBe(403);
    expect((await api('/api/v1/backup/runs', { token: null })).status).toBe(401);
    const zipRun = (await startRun(env, { kind: 'zip', userId: 'owner' }))!;
    expect((await api(`/api/v1/backup/runs/${zipRun}`, { method: 'POST', json: { status: 'ok' } })).status).toBe(404);
    expect((await row(zipRun)).status).toBe('running');
  });
});

describe('/admin/backups', () => {
  it('一般帳號只看到自己的下載紀錄；管理員看到全部與本機備份', async () => {
    const b = await newUser('Bella');
    await saveDoc({ title: 'B 的文章' }, b.token);
    await (await api('/admin/backup?images=0', { token: b.token })).arrayBuffer();
    await (await api('/admin/backup?images=0')).arrayBuffer();
    const local = (await startRun(env, { kind: 'local', userId: 'owner', detail: { snapshot: 'SNAP-LOCAL-1' } }))!;
    await finishRun(env, local, { status: 'failed', error: 'ERR-LOCAL-BOOM', phase: 'blobs' });
    for (const r of await rows()) if (r.kind === 'zip') await settled(r.id);

    const mine = await (await api('/admin/backups', { token: b.token })).text();
    expect((mine.match(/<tr><td class="meta">/g) ?? []).length).toBe(1);
    expect(mine).not.toContain('SNAP-LOCAL-1');
    expect(mine).not.toContain('ERR-LOCAL-BOOM');
    expect(mine).not.toContain('本機增量備份');

    const all = await (await api('/admin/backups')).text();
    expect((all.match(/<tr><td class="meta">/g) ?? []).length).toBe(3);
    expect(all).toContain('SNAP-LOCAL-1');
    expect(all).toContain('ERR-LOCAL-BOOM');
    expect(all).toContain('Bella');
    expect(all).toContain('還沒有成功的本機增量備份紀錄');
    expect((await api('/admin/backups', { token: null })).status).toBe(401);
  });

  it('本機備份最近成功過就沒有警示；太久以前的有；中斷的列說明原因', async () => {
    const ok = (await startRun(env, { kind: 'local', userId: 'owner', detail: { snapshot: 'S1', tables: { documents: 7 }, blobs: 9 } }))!;
    await finishRun(env, ok, { status: 'ok', files: 2, bytes: 10 });
    let html = await (await api('/admin/backups')).text();
    expect(html).not.toContain('class="warn"');
    await env.DB.prepare('UPDATE backup_runs SET finished_at = ? WHERE id = ?').bind(new Date(Date.now() - 11 * 86400_000).toISOString(), ok).run();
    const stuck = (await startRun(env, { kind: 'zip', userId: 'owner', phase: 'images' }))!;
    await env.DB.prepare('UPDATE backup_runs SET updated_at = ?, last_item = ? WHERE id = ?').bind(new Date(Date.now() - STALE_MS - 60_000).toISOString(), 'img/STUCK.jpg', stuck).run();
    html = await (await api('/admin/backups')).text();
    expect(html).toContain('class="warn"');
    expect(html).toContain('沒有結束紀錄');
    expect(html).toContain('img/STUCK.jpg');
  });

  it('進行中：顯示階段、進度條、最後回報，並每 10 秒自動重新整理；沒有進行中的就不重新整理', async () => {
    let res = await api('/admin/backups');
    expect(res.headers.get('Refresh')).toBeNull();
    expect(await res.text()).not.toContain('class="live"');
    // 本機備份：工具回報這個階段的 done / total
    const start = await api('/api/v1/backup/runs', { method: 'POST', json: { phase: 'tables', detail: { snapshot: 'LIVE-1' } } });
    const { id } = await start.json<{ id: string }>();
    await api(`/api/v1/backup/runs/${id}`, { method: 'POST', json: { phase: 'mirror', files: 12, bytes: 3000, last_item: 'blobs/img/LIVE.jpg', progress: { done: 250, total: 1000 } } });
    expect(JSON.parse((await row(id)).detail!)).toMatchObject({ snapshot: 'LIVE-1', progress: { done: 250, total: 1000 } });
    // 下載 zip：已寫的檔數 / 開始時估的總數
    const zip = (await startRun(env, { kind: 'zip', userId: 'owner', phase: 'images', detail: { images: true, total: 400 } }))!;
    await updateRun(env, zip, { files: 100, bytes: 5000, lastItem: 'img/ZIP.png' });
    res = await api('/admin/backups');
    expect(res.headers.get('Refresh')).toBe('10');
    const html = await res.text();
    expect((html.match(/class="live"/g) ?? []).length).toBe(2);
    expect(html).toContain('aria-valuenow="25"');
    expect(html).toContain('250 / 1,000');
    expect(html).toContain('blobs/img/LIVE.jpg');
    expect(html).toContain('同步第二份');
    expect(html).toContain('100 / 400');
    // 太久沒回報的不算進行中
    await env.DB.prepare('UPDATE backup_runs SET updated_at = ?').bind(new Date(Date.now() - STALE_MS - 60_000).toISOString()).run();
    res = await api('/admin/backups');
    expect(res.headers.get('Refresh')).toBeNull();
    expect(await res.text()).not.toContain('class="live"');
    // 英文
    await env.DB.prepare('UPDATE backup_runs SET updated_at = ?').bind(new Date().toISOString()).run();
    const en = visible(await (await api('/admin/backups', { headers: { 'Accept-Language': 'en-US' } })).text());
    expect(en).toContain('Working on');
    expect(en.match(CJK)?.[0]).toBeUndefined();
  });

  it('英文請求沒有殘留中文', async () => {
    const a = (await startRun(env, { kind: 'local', userId: 'owner', detail: { snapshot: 'S1', tables: { documents: 7 }, blobs: 9, versions_files: 3, versions_bytes: 4096 } }))!;
    await finishRun(env, a, { status: 'ok', files: 2, bytes: 10, phase: 'done' });
    const f = (await startRun(env, { kind: 'zip', userId: 'owner', phase: 'images', detail: { images: true } }))!;
    await finishRun(env, f, { status: 'failed', error: 'boom' });
    const ab = (await startRun(env, { kind: 'zip', userId: 'owner', phase: 'documents', detail: { images: false } }))!;
    await finishRun(env, ab, { status: 'aborted', error: 'gone' });
    const st = (await startRun(env, { kind: 'zip', userId: 'owner', phase: 'highlights' }))!;
    await env.DB.prepare('UPDATE backup_runs SET updated_at = ? WHERE id = ?').bind(new Date(Date.now() - STALE_MS - 60_000).toISOString(), st).run();
    await startRun(env, { kind: 'zip', userId: 'owner', phase: 'finish' });
    const html = visible(await (await api('/admin/backups', { headers: { 'Accept-Language': 'en-US,en;q=0.9' } })).text());
    expect(html).toContain('Interrupted');
    expect(html).toContain('Old versions kept before overwrite: 3 (4 KB)');
    expect(html.match(CJK)?.[0]).toBeUndefined();
  });
});
