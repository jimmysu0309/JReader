// 備份紀錄（migration 0015，SPEC §18）：管理頁「備份」頁與診斷用。
//
// 兩種來源寫同一張表 backup_runs：
//   zip   管理頁「下載備份」：src/admin.ts backupZip 用 startRun / RunLog / finishRun
//   local 本機增量備份（tools/backup）：POST /api/v1/backup/runs（開始）、POST /api/v1/backup/runs/<id>（進度 / 結束）
// 讀：GET /api/v1/backup/runs（管理員 token；診斷時直接查）、/admin/backups 頁（src/admin.ts）
//
// 伺服器被硬切（部署、超過 CPU / 記憶體上限）時來不及寫結束紀錄，所以「中斷」不是寫進去的狀態，而是讀的時候判斷：
// running 而且超過 STALE_MS 沒更新＝interrupted（viewState）。
// 寫紀錄失敗一律吞掉：紀錄是輔助，不能讓備份因為寫不進紀錄而失敗

import { json, uid, ulid, type Env } from './util';

export type RunKind = 'zip' | 'local';
export type RunStatus = 'running' | 'ok' | 'failed' | 'aborted';
export type RunState = RunStatus | 'interrupted';
export type RunRow = {
  id: string; kind: RunKind; user_id: string; actor_id: string | null; status: RunStatus;
  started_at: string; updated_at: string; finished_at: string | null;
  phase: string | null; files: number; bytes: number; last_item: string | null; error: string | null; detail: string | null;
};
// progress：這個階段做到第幾個 / 共幾個（備份頁「進行中」的進度條；本機備份的下載與同步第二份各自從 0 算）
export type Progress = { phase?: string | null; files?: number; bytes?: number; lastItem?: string | null; progress?: { done: number; total: number } | null };

export const KEEP = 200;
// 進度至少每 HEARTBEAT_FILES 個檔或 HEARTBEAT_MS 寫一次；超過 STALE_MS 沒更新的 running 當中斷
// （單張圖最大 15MB、同時先抓 16 張，正常情況兩次進度之間遠小於這個時間）
export const HEARTBEAT_FILES = 500;
export const HEARTBEAT_MS = 20_000;
export const STALE_MS = 5 * 60_000;
const ERROR_MAX = 2000;
const ITEM_MAX = 300;

const clip = (s: unknown, max: number): string | null => (s === null || s === undefined || s === '' ? null : String(s).slice(0, max));
const int = (n: unknown): number => (Number.isFinite(Number(n)) && Number(n) >= 0 ? Math.floor(Number(n)) : 0);

export function viewState(r: Pick<RunRow, 'status' | 'updated_at'>, now = Date.now()): RunState {
  return r.status === 'running' && now - Date.parse(r.updated_at) > STALE_MS ? 'interrupted' : r.status;
}

export async function startRun(env: Env, o: { kind: RunKind; userId: string; actorId?: string | null; detail?: unknown; phase?: string }): Promise<string | null> {
  try {
    const id = ulid();
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO backup_runs (id, kind, user_id, actor_id, status, started_at, updated_at, phase, detail) VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?)`)
        .bind(id, o.kind, o.userId, o.actorId ?? null, now, now, o.phase ?? null, o.detail === undefined ? null : JSON.stringify(o.detail)),
      env.DB.prepare(`DELETE FROM backup_runs WHERE id NOT IN (SELECT id FROM backup_runs ORDER BY started_at DESC, id DESC LIMIT ?)`).bind(KEEP),
    ]);
    return id;
  } catch (e) {
    console.error('[jreader] 備份紀錄寫入失敗（開始）', e);
    return null;
  }
}

// 只更新還在 running 的：結束後晚到的進度不會把狀態蓋回去
export async function updateRun(env: Env, id: string | null, p: Progress): Promise<void> {
  if (!id) return;
  try {
    const prog = p.progress && Number.isFinite(Number(p.progress.total)) ? JSON.stringify({ done: int(p.progress.done), total: int(p.progress.total) }) : null;
    await env.DB.prepare(`UPDATE backup_runs SET updated_at = ?, phase = COALESCE(?, phase), files = MAX(files, ?), bytes = MAX(bytes, ?), last_item = COALESCE(?, last_item),
      detail = CASE WHEN ? IS NULL THEN detail ELSE json_set(COALESCE(detail, '{}'), '$.progress', json(?)) END
      WHERE id = ? AND status = 'running'`)
      .bind(new Date().toISOString(), clip(p.phase, 40), int(p.files), int(p.bytes), clip(p.lastItem, ITEM_MAX), prog, prog, id).run();
  } catch (e) {
    console.error('[jreader] 備份紀錄寫入失敗（進度）', id, e);
  }
}

export async function finishRun(env: Env, id: string | null, o: Progress & { status: Exclude<RunStatus, 'running'>; error?: unknown; detail?: unknown }): Promise<void> {
  if (!id) return;
  try {
    const now = new Date().toISOString();
    await env.DB.prepare(`UPDATE backup_runs SET status = ?, updated_at = ?, finished_at = ?, phase = COALESCE(?, phase), files = MAX(files, ?), bytes = MAX(bytes, ?),
      last_item = COALESCE(?, last_item), error = ?, detail = COALESCE(?, detail) WHERE id = ? AND status = 'running'`)
      .bind(o.status, now, now, clip(o.phase, 40), int(o.files), int(o.bytes), clip(o.lastItem, ITEM_MAX), clip(o.error, ERROR_MAX),
        o.detail === undefined ? null : JSON.stringify(o.detail), id).run();
  } catch (e) {
    console.error('[jreader] 備份紀錄寫入失敗（結束）', id, e);
  }
}

// 下載 zip 用：每加一個檔呼叫一次 tick，累積到門檻才真的寫一次 D1（4.3 萬個檔約寫 90 次）
export class RunLog {
  phase: string | null = null;
  files = 0;
  bytes = 0;
  lastItem: string | null = null;
  private sinceFiles = 0;
  private sinceAt = Date.now();

  constructor(private env: Env, readonly id: string | null) {}

  snapshot(): Progress { return { phase: this.phase, files: this.files, bytes: this.bytes, lastItem: this.lastItem }; }

  // 換階段時立刻寫（階段少，而且「停在哪個階段」是診斷最需要的）
  async setPhase(phase: string): Promise<void> {
    this.phase = phase;
    await this.flush();
  }

  async tick(item: string, bytes: number): Promise<void> {
    this.files++;
    this.bytes = bytes;
    this.lastItem = item;
    if (++this.sinceFiles >= HEARTBEAT_FILES || Date.now() - this.sinceAt >= HEARTBEAT_MS) await this.flush();
  }

  async flush(): Promise<void> {
    this.sinceFiles = 0;
    this.sinceAt = Date.now();
    await updateRun(this.env, this.id, this.snapshot());
  }
}

export async function listRuns(env: Env, o: { userId?: string; limit?: number } = {}): Promise<(RunRow & { user_name: string | null; actor_name: string | null })[]> {
  const limit = Math.min(KEEP, Math.max(1, o.limit ?? 100));
  const where = o.userId ? 'WHERE r.user_id = ?' : '';
  const sql = `SELECT r.*, u.name AS user_name, a.name AS actor_name FROM backup_runs r
    LEFT JOIN users u ON u.id = r.user_id LEFT JOIN users a ON a.id = r.actor_id ${where} ORDER BY r.started_at DESC, r.id DESC LIMIT ?`;
  const stmt = o.userId ? env.DB.prepare(sql).bind(o.userId, limit) : env.DB.prepare(sql).bind(limit);
  return (await stmt.all<RunRow & { user_name: string | null; actor_name: string | null }>()).results;
}

function parseDetail(s: string | null): unknown {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return s; }
}

// ---- API（都在 /api/v1/backup/ 底下：只收 token、只有管理員，見 src/index.ts TOKEN_ONLY / ADMIN_ONLY）----

// GET /api/v1/backup/runs[?limit=]：全部帳號的紀錄＋現在線上的版本（比對中斷時間與部署時間用）
export async function apiListRuns(req: Request, env: Env): Promise<Response> {
  const limit = Number(new URL(req.url).searchParams.get('limit')) || 50;
  const now = Date.now();
  const runs = (await listRuns(env, { limit })).map((r) => ({ ...r, detail: parseDetail(r.detail), state: viewState(r, now) }));
  const meta = env.CF_VERSION_METADATA;
  return json({ now: new Date(now).toISOString(), stale_ms: STALE_MS, server: { commit: meta?.tag || null, deployed_at: meta?.timestamp || null }, runs });
}

// POST /api/v1/backup/runs { detail? }：本機備份開始 → { id }
export async function apiStartRun(req: Request, env: Env): Promise<Response> {
  let b: { detail?: unknown; phase?: string } = {};
  try { b = await req.json(); } catch { return json({ error: 'INVALID_JSON' }, 400); }
  const id = await startRun(env, { kind: 'local', userId: uid(env), actorId: uid(env), detail: b?.detail, phase: typeof b?.phase === 'string' ? b.phase : undefined });
  return id ? json({ id }, 201) : json({ error: 'INTERNAL' }, 500);
}

// POST /api/v1/backup/runs/<id> { phase?, files?, bytes?, last_item?, progress?: { done, total }, status?: ok|failed, error?, detail? }：進度；帶 status＝結束；
// 帶 mirror＝只更新 detail.mirror（第二份的同步結果）
export async function apiUpdateRun(req: Request, env: Env, id: string): Promise<Response> {
  let b: Record<string, unknown>;
  try { b = await req.json(); } catch { return json({ error: 'INVALID_JSON' }, 400); }
  if (!b || typeof b !== 'object') return json({ error: 'INVALID_JSON' }, 400);
  const row = await env.DB.prepare(`SELECT kind, status FROM backup_runs WHERE id = ?`).bind(id).first<{ kind: RunKind; status: RunStatus }>();
  if (!row || row.kind !== 'local') return json({ error: 'NOT_FOUND' }, 404);
  // 第二份（NAS）的同步結果：備份當時磁碟沒掛載、之後補同步時更新（紀錄已結束也能改，只動 detail.mirror）
  if (b.mirror && typeof b.mirror === 'object') {
    await env.DB.prepare(`UPDATE backup_runs SET detail = json_set(COALESCE(detail, '{}'), '$.mirror', json(?)) WHERE id = ?`).bind(JSON.stringify(b.mirror), id).run();
    return json({ id, was: row.status });
  }
  const p: Progress = { phase: b.phase as string | undefined, files: b.files as number | undefined, bytes: b.bytes as number | undefined, lastItem: b.last_item as string | undefined,
    progress: b.progress && typeof b.progress === 'object' ? (b.progress as { done: number; total: number }) : undefined };
  if (b.status === undefined) await updateRun(env, id, p);
  else if (b.status === 'ok' || b.status === 'failed') await finishRun(env, id, { ...p, status: b.status, error: b.error, detail: b.detail });
  else return json({ error: 'INVALID_STATUS' }, 400);
  return json({ id, was: row.status });
}
