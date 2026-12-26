// AI 搜尋的供應商設定與各帳號的 API key（2026-11-29 起只有 Gemini；2026-12-01 加 Claude / OpenAI / OpenAI 相容，SPEC §15）
//
// - 四家：gemini / claude / openai / compatible（OpenAI 相容：OpenRouter、DeepSeek、Groq 這類，要填 base URL 與模型）
// - 模型名使用者可自由填（未來推出新模型可以直接貼上修改）；沒填用 DEFAULT_MODELS。
//   預設值同 JRead popup-core.js AI_PROVIDERS（摘要用的同一組），兩邊要一起改
// - key 存在 users 的 <供應商>_key_enc（migration 0011、0013），AES-GCM 加密：金鑰由 Worker secret GEMINI_KEY_SECRET
//   經 SHA-256 導出（名字沿用 2026-11-29 的，換名字＝要重新 secret put），格式 `v1.<iv base64url>.<密文 base64url>`。
//   D1 與備份裡只有密文；沒設 secret＝不能存（總覽頁顯示提示），JRead 擴充 / App 照樣能在請求帶自己的 key
// - 存之前先驗 key（各家的 models 清單，零 token 成本），無效的不存
// - key 只在伺服器解密後直接送 AI 供應商，不回給瀏覽器（總覽頁只顯示末四碼）

import Anthropic from '@anthropic-ai/sdk';
import { json as jsonRes, uid as uidOf, type Env } from './util';
import { t } from './i18n';

export type AiProvider = 'gemini' | 'claude' | 'openai' | 'compatible';
export const AI_PROVIDER_IDS: AiProvider[] = ['gemini', 'claude', 'openai', 'compatible'];
export const AI_LABELS: Record<AiProvider, string> = { gemini: 'Gemini', claude: 'Claude', openai: 'OpenAI', compatible: 'OpenAI 相容' };
export const DEFAULT_MODELS: Record<AiProvider, string> = {
  gemini: 'gemini-flash-lite-latest',
  claude: 'claude-haiku-5-5',
  openai: 'gpt-6-luna',
  compatible: '', // 相容服務沒有共通的預設，一定要填
};
const KEY_COLUMNS: Record<AiProvider, string> = {
  gemini: 'gemini_key_enc', claude: 'claude_key_enc', openai: 'openai_key_enc', compatible: 'compat_key_enc',
};
export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';
export const OPENAI_API_BASE = 'https://api.openai.com/v1';
export const MODEL_MAX = 200;

export type AiConfig = { provider: AiProvider; key: string; model: string; baseUrl: string };

export function parseProvider(v: unknown): AiProvider | null {
  return typeof v === 'string' && (AI_PROVIDER_IDS as string[]).includes(v) ? (v as AiProvider) : null;
}

// 相容服務的 base URL：只收 https、去掉結尾斜線與 /chat/completions（使用者常貼整段端點）
export function normalizeBaseUrl(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  let u: URL;
  try { u = new URL(v.trim()); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return (u.origin + u.pathname).replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
}

export function cleanModel(v: unknown): string {
  return typeof v === 'string' ? v.trim().slice(0, MODEL_MAX) : '';
}

// 對外 fetch（AI 供應商）。測試換成假的（tests/ai-search.test.ts）
let fetchImpl: typeof fetch = (input, init) => fetch(input, init);
export function aiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return fetchImpl(input, init);
}
export function setAiFetchForTest(f: typeof fetch | null): void {
  fetchImpl = f ?? ((input, init) => fetch(input, init));
}

// Claude 走官方 SDK；fetch 指到 aiFetch（測試攔得到）
export function anthropicClient(key: string, timeoutMs: number): Anthropic {
  return new Anthropic({ apiKey: key, fetch: aiFetch as any, timeout: timeoutMs, maxRetries: 1 });
}

// ---- 加解密 ----

const VERSION = 'v1';

function b64u(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function cryptoKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export function aiKeyStorageEnabled(env: Env): boolean {
  return !!env.GEMINI_KEY_SECRET;
}

export async function encryptKey(secret: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await cryptoKey(secret), new TextEncoder().encode(plain)));
  return `${VERSION}.${b64u(iv)}.${b64u(ct)}`;
}

// 解不開（secret 換過、資料壞掉）回 null，當作沒設
export async function decryptKey(secret: string, enc: string): Promise<string | null> {
  const [v, iv, ct] = enc.split('.');
  if (v !== VERSION || !iv || !ct) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(iv) }, await cryptoKey(secret), unb64u(ct));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

// ---- 讀寫帳號設定 ----

export type StoredAi = {
  provider: AiProvider;
  models: Partial<Record<AiProvider, string>>;
  baseUrl: string;
  keys: Record<AiProvider, string | null>;
};

export async function getStoredAi(env: Env, userId: string): Promise<StoredAi> {
  const row = await env.DB.prepare(
    'SELECT ai_provider, ai_models, ai_compat_base_url, gemini_key_enc, claude_key_enc, openai_key_enc, compat_key_enc FROM users WHERE id = ?',
  ).bind(userId).first<Record<string, string | null>>();
  let models: Partial<Record<AiProvider, string>> = {};
  try {
    const m = JSON.parse(row?.ai_models ?? '{}');
    if (m && typeof m === 'object') for (const p of AI_PROVIDER_IDS) if (typeof m[p] === 'string' && m[p]) models[p] = m[p];
  } catch { models = {}; }
  const keys = { gemini: null, claude: null, openai: null, compatible: null } as Record<AiProvider, string | null>;
  if (env.GEMINI_KEY_SECRET) {
    for (const p of AI_PROVIDER_IDS) {
      const enc = row?.[KEY_COLUMNS[p]];
      if (enc) keys[p] = await decryptKey(env.GEMINI_KEY_SECRET, enc);
    }
  }
  return { provider: parseProvider(row?.ai_provider) ?? 'gemini', models, baseUrl: row?.ai_compat_base_url ?? '', keys };
}

// 存的設定 → 這次要用的（選的供應商沒有 key、相容少 base URL 或模型＝null）
export function storedConfig(s: StoredAi): AiConfig | null {
  const key = s.keys[s.provider];
  if (!key) return null;
  const model = s.models[s.provider] || DEFAULT_MODELS[s.provider];
  const baseUrl = s.provider === 'openai' ? OPENAI_API_BASE : s.provider === 'compatible' ? s.baseUrl : '';
  if (!model || (s.provider === 'compatible' && !baseUrl)) return null;
  return { provider: s.provider, key, model, baseUrl };
}

export async function setAiKey(env: Env, userId: string, provider: AiProvider, key: string | null): Promise<void> {
  const enc = key ? await encryptKey(env.GEMINI_KEY_SECRET!, key) : null;
  await env.DB.prepare(`UPDATE users SET ${KEY_COLUMNS[provider]} = ? WHERE id = ?`).bind(enc, userId).run();
}

// 相容服務的 key 是配著某個網址存的。網址換了主機卻沒重新帶 key，就不能把已存的 key 送去新主機：
// 否則只要拿到一把 JReader token，改網址再跑一次 AI 搜尋就能把 key 轉送到自己的主機
export function compatKeyOrphaned(stored: StoredAi, newBaseUrl: string, fresh: Partial<Record<AiProvider, string>>): boolean {
  if (!stored.keys.compatible || fresh.compatible) return false;
  const host = (u: string): string => { try { return new URL(u).origin; } catch { return ''; } };
  return host(stored.baseUrl) !== host(newBaseUrl);
}

export async function setAiPrefs(env: Env, userId: string, p: { provider: AiProvider; models: Partial<Record<AiProvider, string>>; baseUrl: string }): Promise<void> {
  await env.DB.prepare('UPDATE users SET ai_provider = ?, ai_models = ?, ai_compat_base_url = ? WHERE id = ?')
    .bind(p.provider, JSON.stringify(p.models), p.baseUrl || null, userId).run();
}

// ---- 驗 key（各家 models 清單，零 token 成本；key 走 header 不進網址）----
// ok / AUTH（無效）/ NETWORK / HTTP。相容服務不一定有 /models：404 當作驗不了、照存（用的時候錯了會顯示）

export async function validateAiKey(provider: AiProvider, key: string, baseUrl = ''): Promise<'ok' | 'AUTH' | 'NETWORK' | 'HTTP'> {
  if (provider === 'claude') {
    try {
      await anthropicClient(key, 15_000).models.list({ limit: 1 });
      return 'ok';
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return 'AUTH';
      if (e instanceof Anthropic.APIConnectionError) return 'NETWORK';
      return 'HTTP';
    }
  }
  let res: Response;
  try {
    if (provider === 'gemini') {
      res = await aiFetch(GEMINI_API_BASE.replace(/\/$/, ''), { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(15_000) });
    } else {
      const base = provider === 'openai' ? OPENAI_API_BASE : baseUrl;
      res = await aiFetch(`${base}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    }
  } catch {
    return 'NETWORK';
  }
  if (res.ok) return 'ok';
  if (res.status === 401 || res.status === 403 || (provider === 'gemini' && res.status === 400)) return 'AUTH';
  if (provider === 'compatible' && res.status === 404) return 'ok';
  return 'HTTP';
}

// ---- JRead 設定頁同步（2026-12-01：設定頁的設定同步到 JReader）----
//
//   PUT /api/v1/ai-settings  { provider, models: { 供應商: 模型名 }, base_url, keys: { 供應商: key } }
//     → { ok, provider, model, stored: { 供應商: true|false } }
//
// - 單向：JRead 設定頁（擴充 / App）→ 伺服器。設定頁改了 AI 欄位就送一次，總覽頁與網頁版跟著用同一份
// - provider / models / base_url 整份蓋掉（models 沒列的＝用預設）；keys 只收有值的——設定頁空白的 key **不清**伺服器上的，
//   免得只在總覽頁存過的 key 被第一次同步洗掉（要清到總覽頁按清除）
// - 跟伺服器上不同的 key 先驗（validateAiKey），無效整份不存：400 INVALID_KEY＋provider（不回 401，JRead 會當成 JReader token 無效）
// - 沒設 GEMINI_KEY_SECRET＝不能存：409 NO_STORAGE
export async function aiSettingsPut(req: Request, env: Env): Promise<Response> {
  if (!aiKeyStorageEnabled(env)) return jsonRes({ error: 'NO_STORAGE', detail: t('伺服器還沒設定加密金鑰（GEMINI_KEY_SECRET）') }, 409);
  let body: any;
  try { body = await req.json(); } catch { return jsonRes({ error: 'INVALID_PAYLOAD', detail: t('body 要是 JSON') }, 400); }
  const provider = parseProvider(body?.provider);
  if (!provider) return jsonRes({ error: 'INVALID_PAYLOAD', detail: t('provider 要是 gemini / claude / openai / compatible') }, 400);
  const rawBase = typeof body?.base_url === 'string' ? body.base_url.trim() : '';
  const sentBase = rawBase ? normalizeBaseUrl(rawBase) : '';
  if (sentBase === null) return jsonRes({ error: 'INVALID_PAYLOAD', detail: t('base_url 要是 https 網址') }, 400);
  const models: Partial<Record<AiProvider, string>> = {};
  for (const p of AI_PROVIDER_IDS) {
    const m = cleanModel(body?.models?.[p]);
    if (m) models[p] = m;
  }
  const me = uidOf(env);
  const stored = await getStoredAi(env, me);
  // base_url 空白比照空白的 key：沿用伺服器上的。JRead 設定頁沒填相容服務時送的是空字串，照單全收會把只在總覽頁
  // 設過的相容服務網址清掉，連帶被 compatKeyOrphaned 當成換了主機、把 key 也刪掉
  const baseUrl = sentBase || stored.baseUrl;
  const fresh: Partial<Record<AiProvider, string>> = {};
  for (const p of AI_PROVIDER_IDS) {
    const k = typeof body?.keys?.[p] === 'string' ? body.keys[p].trim().slice(0, 300) : '';
    if (!k || k === stored.keys[p]) continue;
    if (p === 'compatible' && !baseUrl) return jsonRes({ error: 'INVALID_PAYLOAD', detail: t('OpenAI 相容要有 base_url'), provider: p }, 400);
    const v = await validateAiKey(p, k, baseUrl);
    if (v === 'AUTH') return jsonRes({ error: 'INVALID_KEY', provider: p }, 400);
    if (v !== 'ok') return jsonRes({ error: v === 'NETWORK' ? 'AI_NETWORK' : 'AI_HTTP', provider: p }, 502);
    fresh[p] = k;
  }
  if (compatKeyOrphaned(stored, baseUrl, fresh)) await setAiKey(env, me, 'compatible', null);
  for (const [p, k] of Object.entries(fresh)) await setAiKey(env, me, p as AiProvider, k);
  await setAiPrefs(env, me, { provider, models, baseUrl });
  const after = await getStoredAi(env, me);
  const cfg = storedConfig(after);
  const has = {} as Record<AiProvider, boolean>;
  for (const p of AI_PROVIDER_IDS) has[p] = !!after.keys[p];
  return jsonRes({ ok: true, provider, model: cfg?.model ?? (models[provider] || DEFAULT_MODELS[provider]), stored: has });
}
