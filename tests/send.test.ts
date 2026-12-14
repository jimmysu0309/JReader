// 帳號之間分享文章（SPEC §19，src/send.ts、src/store.ts copyDocumentTo、所有沒停用的帳號互相可以分享，不必設定）
// 驗：GET 列出可分享對象（自己以外沒停用的所有帳號，雙向）與這篇的分享紀錄；POST 在對方 Inbox 建一份副本（內容、標題等
//     照抄；標籤、筆記、進度不帶；list 帶 shared_from { name, note, at }、不外洩帳號 id）；寄件人那篇不變；
//     勾重點才抄重點（成為對方自己的）；對方已有同網址不另建、只補 shared_from（重點不重複抄）；對方在垃圾桶的救回 Inbox；
//     不存在的帳號、自己 403、對方停用 403、別人的文章 404、垃圾桶 409、沒內容 409、payload 400；圖片引用照抄；
//     寄件人永久刪除後對方那篇還在、紀錄清掉；上傳的檔案原檔也抄一份；管理頁沒有指定對象的表單與端點
// 不驗：JRead 介面（JRead spec）、Raindrop 真的同步（raindrop.test.ts）、通知（沒做）、
//       doc_sends 進備份（目前不在 tools/backup 的表清單裡，SPEC §19 已註明）

import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createToken } from '../src/admin';
import { api, BASE, saveDoc, TOKEN } from './helpers';

async function newUser(name = 'Alice') {
  const id = 'u' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  await env.DB.prepare('INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)').bind(id, name, 'user', new Date().toISOString()).run();
  return { id, name, token: await createToken(env, id, 'test') };
}
const send = (id: string, json: unknown, token?: string) => api(`/api/v1/documents/${id}/send`, { method: 'POST', json, token });
// 回應不帶對方那篇的 id（不讓寄件人探測），測試從分享紀錄查
const copyId = async (srcId: string, to: string) => (await env.DB.prepare('SELECT to_doc_id FROM doc_sends WHERE doc_id = ? AND to_user = ? ORDER BY created_at DESC, id DESC').bind(srcId, to).first<{ to_doc_id: string }>())!.to_doc_id;
// 送出並補上對方那篇的 id
const sendTo = async (srcId: string, json: { to: string } & Record<string, unknown>, token?: string): Promise<Record<string, any>> => {
  const r = await send(srcId, json, token);
  return { ...(await r.json<Record<string, any>>()), status: r.status, id: await copyId(srcId, json.to) };
};
const info = async (id: string, token?: string) => (await api(`/api/v1/documents/${id}/send`, { token })).json<{ targets: { id: string; name: string }[]; sent: Record<string, unknown>[] }>();
const listed = async (id: string, token?: string, q = '') => (await (await api(`/api/v3/list/?id=${id}${q}`, { token })).json<{ results: Record<string, any>[] }>()).results[0];
const hl = (parent_id: string, content: string, token?: string) => api('/api/v3/save/', { method: 'POST', token, json: { parent_id, content } });
const hls = async (docId: string) => (await env.DB.prepare('SELECT text, user_id, position FROM highlights WHERE doc_id = ? AND deleted_at IS NULL ORDER BY position').bind(docId).all<{ text: string; user_id: string; position: number }>()).results;

describe('分享對象與紀錄（GET）', () => {
  it('自己以外沒停用的帳號都列（不必設定、雙向）；停用的不列；別人的文章 404', async () => {
    const a = await newUser('Alice');
    const b = await newUser('Bob');
    const { id } = await saveDoc({});
    expect((await info(id)).targets.filter((x) => x.id === a.id || x.id === b.id)).toEqual([{ id: a.id, name: 'Alice' }, { id: b.id, name: 'Bob' }]);
    expect((await info(id)).targets.some((x) => x.id === 'owner')).toBe(false);
    const theirs = await saveDoc({}, a.token);
    const back = (await info(theirs.id, a.token)).targets;
    expect(back.some((x) => x.id === 'owner')).toBe(true);
    expect(back.some((x) => x.id === a.id)).toBe(false);
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(new Date().toISOString(), b.id).run();
    expect((await info(id)).targets.some((x) => x.id === b.id)).toBe(false);
    expect((await api(`/api/v1/documents/${theirs.id}/send`)).status).toBe(404);
  });
});

describe('分享（POST）', () => {
  it('對方 Inbox 多一份副本：內容與文章資訊照抄，標籤、筆記、進度不帶；shared_from 不含帳號 id', async () => {
    const a = await newUser();
    const src = await saveDoc({ title: '好文章', author: '作者', summary: '摘要', tags: ['t1'], html: '<p>第一段文字。Hello world.</p><p>第二段。</p>' });
    await api(`/api/v3/update/${src.id}/`, { method: 'PATCH', json: { reading_progress: 0.5, notes: '我的筆記' } });
    const before = await listed(src.id);
    const r = await send(src.id, { to: a.id, note: '  這篇  很值得看 ' });
    expect(r.status).toBe(201);
    const body = await r.json<Record<string, any>>();
    expect(body).toMatchObject({ created: true, highlights: 0, to: a.id, name: 'Alice' });
    expect(body.id).toBeUndefined();
    body.id = await copyId(src.id, a.id);
    expect(body.id).not.toBe(src.id);
    const copy = await listed(body.id, a.token, '&withHtmlContent=true');
    expect(copy).toMatchObject({ title: '好文章', author: '作者', summary: '摘要', location: 'new', reading_progress: 0, notes: '', tags: {}, source_url: src.url });
    expect(copy.html_content).toContain('第一段文字');
    expect(copy.shared_from).toEqual({ name: 'Owner', note: '這篇 很值得看', at: body.at });
    expect(JSON.stringify(copy.shared_from)).not.toContain('owner');
    // 寄件人看不到對方那篇、自己那篇沒變
    expect(await listed(body.id)).toBeUndefined();
    const after = await listed(src.id);
    expect(after.updated_at).toBe(before.updated_at);
    expect(after.shared_from).toBeNull();
    expect(Object.keys(after.tags)).toEqual(['t1']);
    // 紀錄
    expect((await info(src.id)).sent).toEqual([{ to: a.id, name: 'Alice', note: '這篇 很值得看', highlights: false, at: body.at }]);
    // 對方搜得到
    const s = await (await api('/api/v1/search?q=' + encodeURIComponent('好文章'), { token: a.token })).json<{ results: { id: string }[] }>();
    expect(s.results.map((x) => x.id)).toContain(body.id);
    const row = await env.DB.prepare('SELECT raindrop_state, user_id FROM documents WHERE id = ?').bind(body.id).first<Record<string, string>>();
    expect(row).toEqual({ raindrop_state: 'skip', user_id: a.id });
  });

  it('勾重點才抄；抄過去是對方自己的重點；之後再送可以把重點補進自己送過去的那份', async () => {
    const a = await newUser();
    const src = await saveDoc({});
    await hl(src.id, '第一段文字');
    await hl(src.id, 'second paragraph');
    const plain = await sendTo(src.id, { to: a.id });
    expect(plain.highlights).toBe(0);
    expect(await hls(plain.id)).toEqual([]);
    // 對方那篇是我送過去的副本 → 不另建，這次勾重點補進去；回應跟第一次送長得一樣
    const b2 = await sendTo(src.id, { to: a.id, highlights: true });
    expect(b2).toMatchObject({ status: 201, id: plain.id, created: true, highlights: 2 });
    expect((await hls(plain.id)).map((h) => [h.text, h.user_id])).toEqual([['第一段文字', a.id], ['second paragraph', a.id]]);
    // 再送一次不重複抄
    await sendTo(src.id, { to: a.id, highlights: true });
    expect(await hls(plain.id)).toHaveLength(2);
    expect(await hls(src.id)).toHaveLength(2);
    expect((await info(src.id)).sent).toHaveLength(3);
  });

  it('對方自己存過同一個網址：不換內容、只補 shared_from 並浮上來；重點不寫進去；回應看不出差別', async () => {
    const a = await newUser();
    const url = `https://example.com/same/${crypto.randomUUID()}`;
    const mine = await saveDoc({ url, html: '<p>我的版本</p>' });
    await hl(mine.id, '我的版本');
    const fresh = await saveDoc({ html: '<p>我的版本</p>' });
    await hl(fresh.id, '我的版本');
    const theirs = await saveDoc({ url, html: '<p>對方自己存的版本</p>', location: 'archive' }, a.token);
    const before = await listed(theirs.id, a.token);
    await new Promise((r) => setTimeout(r, 5));
    const r = await send(mine.id, { to: a.id, note: 'hi', highlights: true });
    const body = await r.json<Record<string, any>>();
    // 跟送一篇對方沒有的文章回的一樣：同樣的狀態碼、同樣的欄位、沒有對方那篇的 id
    const r0 = await send(fresh.id, { to: a.id, note: 'hi', highlights: true });
    const body0 = await r0.json<Record<string, any>>();
    expect(r.status).toBe(r0.status);
    expect(Object.keys(body).sort()).toEqual(Object.keys(body0).sort());
    expect(body).toMatchObject({ created: true, highlights: 1 });
    expect(body0).toMatchObject({ created: true, highlights: 1 });
    expect(JSON.stringify(body)).not.toContain(theirs.id);
    const after = await listed(theirs.id, a.token, '&withHtmlContent=true');
    expect(after.html_content).toContain('對方自己存的版本');
    expect(after.location).toBe('archive');
    expect(after.shared_from).toMatchObject({ name: 'Owner', note: 'hi' });
    expect(after.updated_at > before.updated_at).toBe(true);
    expect(await hls(theirs.id)).toEqual([]);
    // 再送一次也不會因為「上次標過是我分享的」就能寫重點
    await send(mine.id, { to: a.id, highlights: true });
    expect(await hls(theirs.id)).toEqual([]);
  });

  it('對方丟進垃圾桶的：完全不動（不救回、不改 shared_from、不寫重點），回應一樣', async () => {
    const a = await newUser();
    const src = await saveDoc({});
    await hl(src.id, '第一段文字');
    const first = await sendTo(src.id, { to: a.id });
    await api(`/api/v1/documents/${first.id}/trash`, { method: 'POST', token: a.token });
    const before = await env.DB.prepare('SELECT deleted_at, location, shared_from, updated_at FROM documents WHERE id = ?').bind(first.id).first();
    await new Promise((r) => setTimeout(r, 5));
    const again = await sendTo(src.id, { to: a.id, note: '再看一次', highlights: true });
    expect(again).toMatchObject({ status: 201, created: true, highlights: 1 });
    expect(await env.DB.prepare('SELECT deleted_at, location, shared_from, updated_at FROM documents WHERE id = ?').bind(first.id).first()).toEqual(before);
    expect(await hls(first.id)).toEqual([]);
  });

  it('擋下：不存在的帳號、自己、對方停用 403；反方向可以分享；別人的文章 404；垃圾桶、沒內容 409；payload 400', async () => {
    const a = await newUser();
    const src = await saveDoc({});
    expect((await send(src.id, { to: 'nobody' })).status).toBe(403);
    const theirs = await saveDoc({}, a.token);
    expect((await send(theirs.id, { to: 'owner' }, a.token)).status).toBe(201); // 不必設定，Alice 也能分享給 owner
    expect((await send(theirs.id, { to: a.id })).status).toBe(404);
    expect((await send(src.id, { to: 'owner' })).status).toBe(403); // 不能分享給自己
    for (const bad of [{}, { to: 5 }, { to: a.id, note: 5 }, { to: a.id, highlights: 'yes' }, { to: a.id, note: 'x'.repeat(501) }]) {
      expect((await send(src.id, bad)).status).toBe(400);
    }
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(new Date().toISOString(), a.id).run();
    expect((await send(src.id, { to: a.id })).status).toBe(403);
    await env.DB.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').bind(a.id).run();
    await api(`/api/v1/documents/${src.id}/trash`, { method: 'POST' });
    expect((await send(src.id, { to: a.id })).status).toBe(409);
    const pending = await saveDoc({});
    await env.DB.prepare("UPDATE documents SET status = 'processing' WHERE id = ?").bind(pending.id).run();
    expect((await send(pending.id, { to: a.id })).status).toBe(409);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM documents WHERE user_id = ?').bind(a.id).first<{ n: number }>())!.n).toBe(1);
  });

  it('圖片引用照抄；寄件人永久刪除後對方那篇還在、分享紀錄清掉', async () => {
    const a = await newUser();
    const src = await saveDoc({});
    await env.DB.prepare('INSERT INTO image_refs (doc_id, r2_key) VALUES (?, ?)').bind(src.id, 'img/abc.png').run();
    const body = await sendTo(src.id, { to: a.id });
    expect((await env.DB.prepare('SELECT r2_key FROM image_refs WHERE doc_id = ?').bind(body.id).all()).results).toEqual([{ r2_key: 'img/abc.png' }]);
    expect((await api(`/api/v1/documents/${src.id}`, { method: 'DELETE' })).status).toBeLessThan(300);
    expect((await listed(body.id, a.token, '&withHtmlContent=true')).html_content).toContain('第一段文字');
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM doc_sends WHERE doc_id = ?').bind(src.id).first<{ n: number }>())!.n).toBe(0);
  });
});

describe('管理頁：不必指定分享對象', () => {
  it('帳號頁沒有勾選表單；send-targets 端點不存在', async () => {
    const a = await newUser('Alice');
    const page = await (await SELF.fetch(`${BASE}/admin/users/${a.id}`, { headers: { Authorization: `Token ${TOKEN}` } })).text();
    expect(page).not.toContain('send-targets');
    const r = await SELF.fetch(`${BASE}/admin/users/${a.id}/send-targets`, { method: 'POST', redirect: 'manual', body: new URLSearchParams([['to', 'owner']]), headers: { Authorization: `Token ${TOKEN}`, Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(r.status).toBe(404);
  });

  it('上傳的檔案：原檔也抄一份（各自一份），寄件人永久刪除後對方還開得了原檔', async () => {
    const a = await newUser('Alice');
    const body = `上傳後分享 ${crypto.randomUUID()}`;
    const up = await (await api('/api/v1/upload?filename=note.txt', { method: 'POST', body })).json<{ id: string }>();
    const r = await sendTo(up.id, { to: a.id });
    expect((await listed(r.id, a.token)).file).toMatchObject({ name: 'note.txt', type: 'text' });
    // 沒有網址的文章不送 Raindrop（分享給管理員帳號也一樣）
    expect((await env.DB.prepare('SELECT raindrop_state FROM documents WHERE id = ?').bind(r.id).first<{ raindrop_state: string }>())!.raindrop_state).toBe('skip');
    const b = await (await api('/api/v1/upload?filename=back.txt', { method: 'POST', body: `反方向 ${crypto.randomUUID()}`, token: a.token })).json<{ id: string }>();
    const toOwner = await sendTo(b.id, { to: 'owner' }, a.token);
    expect((await env.DB.prepare('SELECT raindrop_state FROM documents WHERE id = ?').bind(toOwner.id).first<{ raindrop_state: string }>())!.raindrop_state).toBe('skip');
    expect((await api(`/api/v1/documents/${up.id}`, { method: 'DELETE' })).status).toBe(204);
    const theirs = await api(`/api/v1/documents/${r.id}/file`, { token: a.token });
    expect(theirs.status).toBe(200);
    expect(await theirs.text()).toBe(body);
  });
});
