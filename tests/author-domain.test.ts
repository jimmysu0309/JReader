// v3 list 的 author / domain 篩選（JReader 擴充；文章資訊面板點作者 / 網域）
// 驗：author 不分大小寫、前後空白不計、只要完全相同；domain 比對原文網址主機名稱（http / https、www. 都算同一個，
//     子網域與只是開頭相同的網域不算），跨資料夾、排除垃圾桶；domain 格式不對 400；
//     依發布日期新到舊（沒有發布日期用存入時間）
// 不驗：JRead 端的畫面（JRead spec）、大量資料下的速度（約 7K 篇，掃表）

import { describe, expect, it } from 'vitest';
import { api, saveDoc } from './helpers';

type ListBody = { results: { id: string }[] };
const ids = async (qs: string) => ((await (await api(`/api/v3/list/?${qs}`)).json()) as ListBody).results.map((d) => d.id);

describe('v3 list author / domain', () => {
  it('author：不分大小寫、前後空白不計、完全相同才算；跨資料夾；排除垃圾桶', async () => {
    const tag = crypto.randomUUID().slice(0, 8);
    const a = await saveDoc({ author: ` Ben Thompson ${tag}`, location: 'archive' });
    const b = await saveDoc({ author: `ben thompson ${tag}`, location: 'later' });
    const c = await saveDoc({ author: `Ben Thompson ${tag} Jr.` });
    const t = await saveDoc({ author: `Ben Thompson ${tag}` });
    await api(`/api/v1/documents/${t.id}/trash`, { method: 'POST' });
    const got = await ids(`author=${encodeURIComponent(`BEN THOMPSON ${tag}`)}`);
    expect(got.sort()).toEqual([a.id, b.id].sort());
    expect(got).not.toContain(c.id);
  });

  it('domain：http / https、www. 都算；子網域、開頭相同的網域不算；格式不對 400', async () => {
    const host = `d${crypto.randomUUID().slice(0, 8)}.example`;
    const a = await saveDoc({ url: `https://${host}/a` });
    const b = await saveDoc({ url: `http://www.${host}/b?x=1` });
    const sub = await saveDoc({ url: `https://blog.${host}/c` });
    const prefix = await saveDoc({ url: `https://${host}x.com/d` });
    const got = await ids(`domain=${encodeURIComponent('WWW.' + host.toUpperCase())}`);
    expect(got.sort()).toEqual([a.id, b.id].sort());
    expect(got).not.toContain(sub.id);
    expect(got).not.toContain(prefix.id);
    expect((await api('/api/v3/list/?domain=' + encodeURIComponent('a%b'))).status).toBe(400);
  });

  it('依發布日期新到舊（沒有發布日期用存入時間）', async () => {
    const who = `排序 ${crypto.randomUUID().slice(0, 8)}`;
    const old = await saveDoc({ author: who, published_date: '2001-01-01' });
    const none = await saveDoc({ author: who });
    const mid = await saveDoc({ author: who, published_date: '2020-06-01' });
    const all = await ids(`author=${encodeURIComponent(who)}`);
    expect(all).toEqual([none.id, mid.id, old.id]);
  });
});
