// 多帳號（migration 0010、src/auth.ts、各端點的 user_id 篩選）
// 驗：每個帳號自己的 token 能用；停用的帳號 token 失效；舊 secret token＝owner；Access email 在 users 表＝那個帳號；
//     兩個帳號可以存同一個網址（各自一篇）；別人的文章在 list / 單篇 / 搜尋 / 標籤統計 / 資料夾狀態 / export 都看不到；
//     改進度、搬資料夾、垃圾桶、永久刪除、改標籤、改內容、舊版本、分享、畫重點、批次動作碰別人的文章一律 404 或 0；
//     匯入撞到別人的 id 回報 duplicates 不覆蓋；非 owner 的新文章 raindrop_state＝skip；
//     管理員專用端點（備份、全部搬圖、算向量）一般帳號 403；MCP 用一般帳號的 token 只看得到自己的；
//     Wallabag 相容 API（Kobo）的清單與 export.epub 只碰得到自己的
// 不驗：真的 Cloudflare Access 原則（新帳號 email 要另外加進 Access，部署設定）、語意搜尋（tests/semantic.test.ts）

import { env, SELF } from 'cloudflare:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { setJwksForTest } from '../src/auth';
import { createToken } from '../src/admin';
import { api, BASE, saveDoc, TOKEN } from './helpers';

const TEAM = 'team-test.cloudflareaccess.com';
let signEmail: (email: string) => Promise<string>;

async function newUser(name = 'Alice', email: string | null = null, role: 'user' | 'admin' = 'user') {
  const id = 'u' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  await env.DB.prepare('INSERT INTO users (id, name, email, role, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, name, email, role, new Date().toISOString()).run();
  const token = await createToken(env, id, 'test');
  return { id, token };
}

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  setJwksForTest({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }] });
  signEmail = (email) => new SignJWT({ email }).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(`https://${TEAM}`).setAudience('test-aud').setIssuedAt().setExpirationTime('1h').sign(privateKey);
});

const listIds = async (token?: string, q = '') =>
  (await (await api(`/api/v3/list/${q}`, { token })).json<{ results: { id: string }[] }>()).results.map((r) => r.id);

describe('認證', () => {
  it('帳號自己的 token 可用；停用後 401；重新啟用又可用', async () => {
    const b = await newUser();
    expect((await api('/api/v1/auth', { token: b.token })).status).toBe(204);
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(new Date().toISOString(), b.id).run();
    expect((await api('/api/v1/auth', { token: b.token })).status).toBe(401);
    await env.DB.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(b.id).run();
    expect((await api('/api/v1/auth', { token: b.token })).status).toBe(204);
  });
  it('token 第一次使用記 last_used_at', async () => {
    const b = await newUser();
    await api('/api/v1/auth', { token: b.token });
    const r = await env.DB.prepare('SELECT last_used_at FROM api_tokens WHERE user_id = ?').bind(b.id).first<{ last_used_at: string | null }>();
    expect(r?.last_used_at).toBeTruthy();
  });
  it('Access email 在 users 表＝那個帳號；白名單 email＝owner；都不是＝401', async () => {
    const b = await newUser('Alice', `amber-${crypto.randomUUID().slice(0, 6)}@example.com`);
    const email = (await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(b.id).first<{ email: string }>())!.email;
    const doc = await saveDoc({}, b.token);
    const asB = await api(`/api/v3/list/?id=${doc.id}`, { token: null, headers: { Cookie: `CF_Authorization=${await signEmail(email.toUpperCase())}` } });
    expect((await asB.json<{ results: unknown[] }>()).results).toHaveLength(1);
    const asOwner = await api(`/api/v3/list/?id=${doc.id}`, { token: null, headers: { Cookie: `CF_Authorization=${await signEmail('me@example.com')}` } });
    expect((await asOwner.json<{ results: unknown[] }>()).results).toHaveLength(0);
    expect((await api('/api/v1/auth', { token: null, headers: { Cookie: `CF_Authorization=${await signEmail('nobody@example.com')}` } })).status).toBe(401);
  });
});

describe('資料隔離', () => {
  it('同一個網址兩個帳號各存一篇；清單與單篇只看得到自己的', async () => {
    const b = await newUser();
    const url = `https://example.com/same/${crypto.randomUUID()}`;
    const a1 = await saveDoc({ url });
    const b1 = await saveDoc({ url }, b.token);
    expect(b1.id).not.toBe(a1.id);
    const bIds = await listIds(b.token);
    expect(bIds).toEqual([b1.id]);
    expect(await listIds(b.token, `?id=${a1.id}`)).toEqual([]);
    expect(await listIds(undefined, `?id=${b1.id}`)).toEqual([]);
    const row = await env.DB.prepare('SELECT user_id, raindrop_state FROM documents WHERE id = ?').bind(b1.id).first<{ user_id: string; raindrop_state: string }>();
    expect(row).toEqual({ user_id: b.id, raindrop_state: 'skip' });
    const own = await env.DB.prepare('SELECT user_id, raindrop_state FROM documents WHERE id = ?').bind(a1.id).first<{ user_id: string; raindrop_state: string }>();
    expect(own).toEqual({ user_id: 'owner', raindrop_state: 'pending' });
  });

  it('碰別人的文章：更新 / 垃圾桶 / 還原 / 永久刪除 / 標籤 / 分享 / 重點 都 404，批次 0 篇', async () => {
    const b = await newUser();
    const a = await saveDoc();
    const t = b.token;
    expect((await api(`/api/v3/update/${a.id}/`, { token: t, method: 'PATCH', json: { location: 'archive' } })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/trash`, { token: t, method: 'POST' })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/restore`, { token: t, method: 'POST' })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/tags`, { token: t, method: 'PUT', json: { tags: ['x'] } })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/content`, { token: t, method: 'PUT', json: { title: '改', html: '<p>改</p>' } })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/meta`, { token: t, method: 'PATCH', json: { title: '改' } })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/textshots`, { token: t, method: 'PUT', json: { textshots: [{ id: 'c', text: 't' }] } })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/send`, { token: t })).status).toBe(404);
    // 上傳的原檔（src/upload.ts）：別的帳號拿不到；同一份檔案兩個帳號各存一篇
    const mine = await (await api('/api/v1/upload?filename=p.txt', { method: 'POST', body: '隔離測試原檔' })).json<{ id: string }>();
    expect((await api(`/api/v1/documents/${mine.id}/file`, { token: t })).status).toBe(404);
    const theirs = await api('/api/v1/upload?filename=p.txt', { token: t, method: 'POST', body: '隔離測試原檔' });
    expect(theirs.status).toBe(201);
    expect((await theirs.json<{ id: string }>()).id).not.toBe(mine.id);
    expect((await api(`/api/v1/documents/${a.id}/send`, { token: t, method: 'POST', json: { to: 'owner' } })).status).toBe(404);
    expect((await env.DB.prepare('SELECT title FROM documents WHERE id = ?').bind(a.id).first<{ title: string }>())!.title).not.toBe('改');
    expect((await api(`/api/v1/documents/${a.id}/versions`, { token: t })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/versions/previous/restore`, { token: t, method: 'POST' })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/share`, { token: t, method: 'POST' })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}/share`, { token: t, method: 'DELETE' })).status).toBe(404);
    expect((await api('/api/v3/save/', { token: t, method: 'POST', json: { parent_id: a.id, content: '第一段文字' } })).status).toBe(404);
    expect((await api(`/api/v1/documents/${a.id}`, { token: t, method: 'DELETE' })).status).toBe(404);
    expect((await api(`/api/v3/delete/${a.id}/`, { token: t, method: 'DELETE' })).status).toBe(404);
    for (const action of ['trash', 'purge', 'restore']) {
      const r = await api('/api/v1/documents/batch', { token: t, method: 'POST', json: { ids: [a.id], action } });
      expect(await r.json()).toEqual({ action, updated: 0 });
    }
    const r = await api('/api/v1/documents/batch', { token: t, method: 'POST', json: { ids: [a.id], action: 'tag', tag: 'x' } });
    expect(await r.json()).toEqual({ action: 'tag', updated: 0 });
    // 原文章完好
    const doc = (await (await api(`/api/v3/list/?id=${a.id}`)).json<{ results: { location: string; deleted_at: string | null; tags: object }[] }>()).results[0];
    expect(doc.location).toBe('new');
    expect(doc.deleted_at).toBeNull();
    expect(doc.tags).toEqual({});
  });

  it('別人的重點：刪不掉、export 看不到', async () => {
    const b = await newUser();
    const a = await saveDoc();
    const h = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: a.id, content: '第一段文字' } })).json<{ id: string }>();
    expect((await api(`/api/v3/delete/${h.id}/`, { token: b.token, method: 'DELETE' })).status).toBe(404);
    const ex = await (await api('/api/v2/export/', { token: b.token })).json<{ results: { external_id: string }[] }>();
    expect(ex.results.map((r) => r.external_id)).not.toContain(a.id);
    const mine = await (await api('/api/v2/export/')).json<{ results: { external_id: string }[] }>();
    expect(mine.results.map((r) => r.external_id)).toContain(a.id);
  });

  it('搜尋與標籤統計只算自己的', async () => {
    const b = await newUser();
    const w = 'zq' + crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    const a = await saveDoc({ title: `甲 ${w}`, tags: [w] });
    const bd = await saveDoc({ title: `乙 ${w}`, tags: [w] }, b.token);
    const sb = await (await api(`/api/v1/search?q=${w}`, { token: b.token })).json<{ count: number; results: { id: string }[] }>();
    expect(sb.results.map((r) => r.id)).toEqual([bd.id]);
    const sa = await (await api(`/api/v1/search?q=${w}`)).json<{ results: { id: string }[] }>();
    expect(sa.results.map((r) => r.id)).toEqual([a.id]);
    const tagOnly = await (await api(`/api/v1/search?q=&tag=${w}`, { token: b.token })).json<{ count: number }>();
    expect(tagOnly.count).toBe(1);
    // 資料夾狀態只算自己的
    const fs = await (await api('/api/v1/folder-stats?location=new', { token: b.token })).json<{ count: number; added: number }>();
    expect(fs.count).toBe(1); // 只有 b 自己存的那篇
    expect(fs.added).toBe(1);
    const tags = await (await api('/api/v1/tags', { token: b.token })).json<{ tags: { name: string; count: number }[] }>();
    expect(tags.tags.find((t) => t.name === w)?.count).toBe(1);
  });

  it('匯入：同一個 Readwise id 已經是別人的＝duplicates，不覆蓋', async () => {
    const b = await newUser();
    const a = await saveDoc();
    const r = await api('/api/v1/import', { token: b.token, method: 'POST', json: { documents: [{ id: a.id, url: 'https://example.com/other', html: '<p>x</p>' }] } });
    const out = await r.json<{ documents: { imported: number; duplicates: { other_account?: boolean }[] } }>();
    expect(out.documents.imported).toBe(0);
    expect(out.documents.duplicates[0].other_account).toBe(true);
    const row = await env.DB.prepare('SELECT user_id FROM documents WHERE id = ?').bind(a.id).first<{ user_id: string }>();
    expect(row?.user_id).toBe('owner');
  });

  it('管理員專用端點：一般帳號 403；一般帳號升成管理員就可以', async () => {
    const b = await newUser();
    for (const p of ['/api/v1/backup/status', '/api/v1/images/status', '/api/v1/embed/status']) {
      expect((await api(p, { token: b.token })).status).toBe(403);
    }
    // 2026-12-02：全部補相對網址也是管理員專用（不分帳號改 HTML）
    expect((await api('/api/v1/links/fix-all', { method: 'POST', token: b.token })).status).toBe(403);
    expect((await api('/api/v1/images/fill-lead-all', { method: 'POST', token: b.token })).status).toBe(403);
    expect((await api('/api/v1/backup/status')).status).toBe(200);
    const admin = await newUser('Admin2', null, 'admin');
    expect((await api('/api/v1/backup/status', { token: admin.token })).status).toBe(200);
  });

  it('MCP：一般帳號只讀得到自己的文章', async () => {
    const b = await newUser();
    const a = await saveDoc({ title: 'owner 的文章' });
    const res = await SELF.fetch(`${BASE}/api/mcp`, {
      method: 'POST',
      headers: { Authorization: `Token ${b.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_document', arguments: { id: a.id } } }),
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    const data = JSON.parse(raw.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('') || raw);
    expect(data.result.isError).toBe(true);
  });

  it('Wallabag（Kobo）：清單只有自己的 Later、別人的文章 export.epub 404', async () => {
    const b = await newUser();
    const mine = await saveDoc({ title: 'owner 的 Later', location: 'later' });
    const bDoc = await saveDoc({ title: 'B 的 Later', location: 'later' }, b.token);
    const wb = (path: string, token: string) => SELF.fetch(`${BASE}/api/wallabag${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const items = (await (await wb('/api/entries.json?archive=0&perPage=500', b.token)).json<{ _embedded: { items: { id: string }[] } }>())._embedded.items.map((x) => x.id);
    expect(items).toEqual([bDoc.id]);
    expect((await wb(`/api/entries/${mine.id}/export.epub`, b.token)).status).toBe(404);
    expect((await wb(`/api/entries/${bDoc.id}/export.epub`, b.token)).status).toBe(200);
    const ownerItems = (await (await wb('/api/entries.json?archive=0&perPage=500', TOKEN)).json<{ _embedded: { items: { id: string }[] } }>())._embedded.items.map((x) => x.id);
    expect(ownerItems).toContain(mine.id);
    expect(ownerItems).not.toContain(bDoc.id);
  });
});
