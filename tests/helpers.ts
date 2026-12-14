import { SELF } from 'cloudflare:test';

export const TOKEN = 'test-token-0123456789';
export const BASE = 'https://jreader.example.com';

export function api(path: string, init: RequestInit & { json?: unknown; token?: string | null } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = init.token === undefined ? TOKEN : init.token;
  if (token) headers.set('Authorization', `Token ${token}`);
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.json);
  }
  return SELF.fetch(`${BASE}${path}`, { ...init, headers, body });
}

export async function saveDoc(fields: Record<string, unknown> = {}, token?: string): Promise<{ id: string; url: string }> {
  const res = await api('/api/v1/save', {
    method: 'POST',
    token,
    json: { url: `https://example.com/a/${crypto.randomUUID()}`, html: '<p>第一段文字。Hello world.</p><p>第二段 second paragraph.</p>', title: 'T', ...fields },
  });
  if (res.status !== 201 && res.status !== 200) throw new Error(`saveDoc ${res.status} ${await res.text()}`);
  return res.json();
}
