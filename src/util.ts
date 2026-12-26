// 共用小工具：回應、時間、id、網址正規化

export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  ASSETS: Fetcher;
  JOBS: Queue<Job>;
  API_TOKEN_HASH?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_ALLOWED_EMAILS?: string;
  // 只寫在 .dev.vars：'true' 時，打 127.0.0.1 / localhost 且沒帶 Authorization 的請求視為已登入
  //（本機沒有 Cloudflare Access）。正式網域的 hostname 不會是這兩個，設了也不生效
  DEV_TRUST_LOCALHOST?: string;
  // 'off'：不真的去外面抓圖（測試環境；src/images.ts）
  MIRROR_IMAGES?: string;
  // 沒縮圖的文章用的預設縮圖（選用；src/images.ts defaultThumbUrl）：R2 的 `img/<檔名>` 或完整網址。沒設＝不補
  DEFAULT_THUMB?: string;
  // 分享頁專用網域（例如 share.example.com，不在 Cloudflare Access 後面）。沒設＝本機，分享網址用 /s/<slug>
  SHARE_HOST?: string;
  // Raindrop 個人 test token（Worker secret）。沒設＝不同步（src/raindrop.ts）
  RAINDROP_TOKEN?: string;
  // 部署版本資訊（wrangler.jsonc version_metadata；src/version.ts）。tag＝`npm run deploy` 帶的 git commit
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  // 語意搜尋（src/semantic.ts）：Workers AI 與 Vectorize。沒綁＝語意搜尋關閉；SEMANTIC='off' 也關
  AI?: Ai;
  VECTORIZE?: VectorizeIndex;
  SEMANTIC?: string;
  // MCP 的 OAuth（src/oauth.ts）：授權紀錄存在這個 KV
  OAUTH_KV?: KVNamespace;
  // AI 搜尋（src/ai-config.ts）：加密各帳號 AI 供應商 key（Gemini / Claude / OpenAI / 相容）的金鑰（Worker secret，名字沿用）。沒設＝伺服器不能存 key（JRead 照樣可在請求帶自己的）
  GEMINI_KEY_SECRET?: string;
  // 多帳號（2026-11-25，migration 0010）：這個請求是哪個帳號。index.ts 認證後用 withUser 帶進來，
  // 不是 binding。查詢文章一律用 uid(env) 篩；Queue 工作、排程只認文章 id，不帶帳號
  UID?: string;
  USER_ROLE?: 'admin' | 'user';
}

// 請求範圍的 env：帶上帳號（bindings 照舊）
export function withUser(env: Env, user: { id: string; role: 'admin' | 'user' }): Env {
  return { ...env, UID: user.id, USER_ROLE: user.role };
}

// 目前帳號 id。沒有帳號（程式漏帶）直接丟錯，不要默默查到別人的資料
export function uid(env: Env): string {
  if (!env.UID) throw new Error('沒有帳號（env.UID）：這條路徑要先經 withUser');
  return env.UID;
}
export function isAdmin(env: Env): boolean {
  return env.USER_ROLE === 'admin';
}

export type Job = { type: 'fetch-article'; id: string } | { type: 'mirror-images'; id: string } | { type: 'raindrop'; id: string } | { type: 'embed'; id: string } | { type: 'fix-links'; id: string } | { type: 'fill-lead-image'; id: string } | { type: 'extract-file'; id: string };

export const CORS_HEADERS: Record<string, string> = {
  // Token 不是瀏覽器自動帶的憑證，開 * 沒有 CSRF 風險；cookie（Access JWT）請求
  // 在 * 底下瀏覽器不會帶 credentials，跨來源用不了 cookie。
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  // X-AI-*、X-Gemini-Key：AI 搜尋與摘要帶使用者自己的供應商設定（src/ai-search.ts requestConfig）
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-AI-Provider, X-AI-Key, X-AI-Model, X-AI-Base-URL, X-Gemini-Key',
  'Access-Control-Max-Age': '86400',
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

// 把一個 body 讀成位元組，邊讀邊數：超過 maxBytes 就停、回 null（不靠 Content-Length——分塊傳送沒有這個標頭，
// 整份讀進記憶體才量會先吃滿 Worker 的 128MB）。請求 body、伺服器抓網頁、抓圖共用
export async function readCapped(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

// 讀 JSON 物件 body。body＝物件；tooLarge＝超過上限；bad＝不是 JSON 物件
export async function readJson(req: Request, maxBytes: number): Promise<{ body?: Record<string, unknown>; tooLarge?: boolean; bad?: boolean }> {
  const len = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(len) && len > maxBytes) return { tooLarge: true };
  const bytes = await readCapped(req.body, maxBytes);
  if (!bytes) return { tooLarge: true };
  try {
    const v = JSON.parse(new TextDecoder().decode(bytes));
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { bad: true };
    return { body: v as Record<string, unknown> };
  } catch {
    return { bad: true };
  }
}

// 路徑參數解 % 編碼；編碼壞掉（decodeURIComponent 丟 URIError）回 null，呼叫端當作找不到
export function safeDecode(s: string): string | null {
  try { return decodeURIComponent(s); } catch { return null; }
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

export function nowIso(): string {
  return new Date().toISOString();
}

// 任何能被 Date 解析的值 → ISO 字串；不合法回 null
export function toIso(v: unknown): string | null {
  if (v == null || v === '') return null;
  const d = typeof v === 'number' ? new Date(v) : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// ULID（小寫，與 Readwise 文件 id 同風格）
const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';
export function ulid(time = Date.now()): string {
  let t = time;
  let ts = '';
  for (let i = 0; i < 10; i++) {
    ts = CROCKFORD[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  let r = '';
  for (let i = 0; i < 16; i++) r += CROCKFORD[rnd[i] % 32];
  return ts + r;
}

// 網址正規化：去掉追蹤參數與 #hash、host 小寫、去預設 port、其餘參數排序。
// 只用於去重（url_norm），documents.url 照存原值。
const TRACKING_PARAM = /^(utm_.+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|igshid|yclid|mc_cid|mc_eid|mkt_tok|_hsenc|_hsmi|ref_src)$/i;
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  u.username = '';
  u.password = '';
  const keep = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k));
  keep.sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
  u.search = keep.length ? new URLSearchParams(keep).toString() : '';
  return u.toString();
}

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function b64urlEncode(s: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function b64urlDecode(s: string): string | null {
  try {
    const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

// Readwise 的 location 值 → JReader 的三個資料夾（shortlist 併入 later）
export function mapLocation(v: unknown): 'new' | 'later' | 'archive' | null {
  if (v === 'new' || v === 'later' || v === 'archive') return v;
  if (v === 'shortlist') return 'later';
  return null;
}

export function str(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t : null;
}

// 管理頁表單（/admin、/shares 的 POST）只收同源送出：擋別的網站偷偷送表單。
// Origin 是自己才算；Origin 缺席或是字串 "null" 時改看 Sec-Fetch-Site（瀏覽器自己帶、網頁無法偽造）。
// "null" 這條是 2026-11-26 dashboard 停止分享跳 Forbidden 的根因：管理頁送 Referrer-Policy: no-referrer，
// Fetch 規範規定這種頁面的非 GET 表單 Origin 序列化成 "null"（Chrome 實際如此），舊判斷拿 "null" 比網址一律 403。
// 單一資料源：admin.ts 與 shares-admin.ts 都用這支
// 使用者自己開的頁面導覽（點同站連結、打網址、書籤）。<img>、<script>、fetch、iframe 與別的網站連過來的都不算。
// 瀏覽器都會送 Sec-Fetch-*；沒送的一律不算
export function isTopLevelNavigation(req: Request): boolean {
  const site = req.headers.get('Sec-Fetch-Site');
  return req.headers.get('Sec-Fetch-Dest') === 'document' && (site === 'same-origin' || site === 'none');
}

export function isSameOriginForm(req: Request): boolean {
  const origin = req.headers.get('Origin');
  if (origin && origin !== 'null') return origin === new URL(req.url).origin;
  return req.headers.get('Sec-Fetch-Site') === 'same-origin';
}
