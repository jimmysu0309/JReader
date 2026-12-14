// Raindrop 同步（src/raindrop.ts，SPEC §9）
// 驗：沒設 token＝關閉（不打 API）；新文章建書籤（link、title、tags、pleaseParse、Bearer token）並記 raindrop_id；
//     改標籤整組 PUT；Readwise 匯入的（skip）不送；Raindrop 那邊刪掉的（PUT 404）標 skip 不重建；
//     429 / 5xx / 網路錯誤丟例外讓 Queue 重試（狀態不變）；其他 4xx 標 failed；markRaindropFailed 不蓋 skip；文件回 raindrop_state
// 不驗：真的打 Raindrop（假 fetch）、Queue 實際排程與重試次數（Cloudflare 執行；index.ts 用完重試才標 failed）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { markRaindropFailed, RaindropRetry, raindropSync } from '../src/raindrop';
import { api, saveDoc } from './helpers';
import type { Env } from '../src/util';

const on = { ...env, RAINDROP_TOKEN: 'rd-token' } as unknown as Env;
const row = (id: string) => env.DB.prepare('SELECT raindrop_id, raindrop_state FROM documents WHERE id = ?').bind(id).first<{ raindrop_id: number | null; raindrop_state: string }>();
function fake(respond: (method: string, url: string, body: any) => Response | Promise<Response>) {
  const calls: { method: string; url: string; body: any; auth: string | null }[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init?.method ?? 'GET', url, body, auth: new Headers(init?.headers).get('Authorization') });
    return respond(init?.method ?? 'GET', url, body);
  };
  return { f, calls };
}
const created = (id: number) => new Response(JSON.stringify({ result: true, item: { _id: id } }), { headers: { 'Content-Type': 'application/json' } });

describe('Raindrop 同步', () => {
  it('沒設 token：關閉，不打 API', async () => {
    const { id } = await saveDoc();
    const { f, calls } = fake(() => created(1));
    expect(await raindropSync(env as unknown as Env, id, { fetchImpl: f })).toBe('off');
    expect(calls).toEqual([]);
  });

  it('新文章：建書籤（link、title、tags、pleaseParse、Bearer）、記 raindrop_id；改標籤整組 PUT', async () => {
    const { id, url } = await saveDoc({ title: 'Raindrop 測試', tags: ['AI', '設計'] });
    expect((await row(id))!.raindrop_state).toBe('pending');
    const { f, calls } = fake((m) => (m === 'POST' ? created(777) : new Response('{"result":true}')));
    expect(await raindropSync(on, id, { fetchImpl: f })).toBe('created');
    expect(calls[0]).toEqual({ method: 'POST', url: 'https://api.raindrop.io/rest/v1/raindrop', auth: 'Bearer rd-token',
      body: { link: url, title: 'Raindrop 測試', tags: ['AI', '設計'], pleaseParse: {} } });
    expect(await row(id)).toEqual({ raindrop_id: 777, raindrop_state: 'synced' });
    await api(`/api/v1/documents/${id}/tags`, { method: 'PUT', json: { tags: ['新標籤'] } });
    expect(await raindropSync(on, id, { fetchImpl: f })).toBe('updated');
    expect(calls[1]).toMatchObject({ method: 'PUT', url: 'https://api.raindrop.io/rest/v1/raindrop/777', body: { tags: ['新標籤'] } });
    const list = await (await api(`/api/v3/list/?id=${id}`)).json<{ results: { raindrop_state: string }[] }>();
    expect(list.results[0].raindrop_state).toBe('synced');
  });

  it('Readwise 匯入的（skip）不送；Raindrop 那邊刪掉的（PUT 404）標 skip、不重建', async () => {
    await api('/api/v1/import', { method: 'POST', json: { documents: [{ id: 'rd-imp-1', url: 'https://old.com/rd', title: 'T', html: '<p>x</p>' }] } });
    const { f, calls } = fake(() => created(1));
    expect(await raindropSync(on, 'rd-imp-1', { fetchImpl: f })).toBe('skip');
    expect(calls).toEqual([]);
    const { id } = await saveDoc();
    await env.DB.prepare("UPDATE documents SET raindrop_id = 55, raindrop_state = 'synced' WHERE id = ?").bind(id).run();
    const gone = fake(() => new Response('{"result":false}', { status: 404 }));
    expect(await raindropSync(on, id, { fetchImpl: gone.f })).toBe('deleted-there');
    expect(await row(id)).toEqual({ raindrop_id: null, raindrop_state: 'skip' });
    expect(await raindropSync(on, id, { fetchImpl: gone.f })).toBe('skip');
    expect(gone.calls.length).toBe(1);
  });

  it('429 / 5xx / 網路錯誤丟例外讓 Queue 重試（狀態不變）；其他 4xx 標 failed；markRaindropFailed 不蓋 skip', async () => {
    const { id } = await saveDoc();
    for (const r of [() => new Response('', { status: 429 }), () => new Response('', { status: 503 }), () => { throw new TypeError('fetch failed'); }]) {
      const { f } = fake(r as never);
      await expect(raindropSync(on, id, { fetchImpl: f })).rejects.toBeInstanceOf(RaindropRetry);
      expect((await row(id))!.raindrop_state).toBe('pending');
    }
    const bad = fake(() => new Response('{"error":"bad"}', { status: 400 }));
    expect(await raindropSync(on, id, { fetchImpl: bad.f })).toBe('failed');
    expect((await row(id))!.raindrop_state).toBe('failed');
    await api('/api/v1/import', { method: 'POST', json: { documents: [{ id: 'rd-imp-2', url: 'https://old.com/rd2', title: 'T', html: '<p>x</p>' }] } });
    await markRaindropFailed(env as unknown as Env, 'rd-imp-2');
    expect((await row('rd-imp-2'))!.raindrop_state).toBe('skip');
  });
});
