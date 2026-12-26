// 搜尋與標籤 API（GET /api/v1/search、GET /api/v1/tags、PUT /api/v1/documents/:id/tags）
// 驗：中文片語（含兩字詞）、英文前綴、多詞 AND、大寫 OR、-排除、"整句"、標題排前面、location 篩選、排序（存入日期、發布日期：沒日期的排最後）、tag 篩選（不分大小寫、count 是篩過的、可疊 location）、只用標籤瀏覽（q 空白＋tag）、摘錄、回要標粗的字（terms）；
//     劃過的重點搜得到、摘錄先取重點（snippet_source）、刪掉重點後搜不到、匯入的重點也進索引；
//     存文章 / replace / 匯入 / 刪除都會更新索引；標籤清單計數不分大小寫、整組覆蓋標籤、標籤清單的 last_used_at 與改標籤不動既有標籤的時間
// 不驗：大量資料下的速度與排序品質（本機演練另測）、JRead 端的搜尋 UI

import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { highlightTermsOf, indexDocument, toFtsQuery } from '../src/search';
import { api, saveDoc } from './helpers';

type SearchBody = { count: number; results: { id: string; title: string; snippet: string | null }[] };
const find = async (q: string, extra = '') => (await api(`/api/v1/search?q=${encodeURIComponent(q)}${extra}`)).json<SearchBody>();
const ids = (b: SearchBody) => b.results.map((r) => r.id);

describe('toFtsQuery', () => {
  it('中文逐字成詞組、英文最後一詞前綴、引號跳脫、純標點回 null', () => {
    expect(toFtsQuery('台灣 飛彈')).toBe('"台 灣" "飛 彈"');
    expect(toFtsQuery('apple sea')).toBe('"apple" "sea"*');
    expect(toFtsQuery('GPT模型')).toBe('"GPT 模 型"');
    expect(toFtsQuery('a"b')).toBe('"a""b"*');
    expect(toFtsQuery('  ...  ')).toBeNull();
  });

  it('大寫 OR＝或（組內照樣 AND）、-詞＝排除；小寫 or 是普通字；只有排除詞回 null', () => {
    expect(toFtsQuery('蘋果 OR 谷歌')).toBe('"蘋 果" OR "谷 歌"');
    expect(toFtsQuery('apple tax OR google')).toBe('("apple" "tax") OR "google"*');
    expect(toFtsQuery('apple -iphone')).toBe('("apple") NOT "iphone"');
    expect(toFtsQuery('蘋果 OR 谷歌 -手機 -平板')).toBe('("蘋 果" OR "谷 歌") NOT "手 機" NOT "平 板"');
    expect(toFtsQuery('rock or roll')).toBe('"rock" "or" "roll"*');
    expect(toFtsQuery('OR apple OR')).toBe('"apple"');
    expect(toFtsQuery('e-mail')).toBe('"e-mail"*'); // - 夾在字中間不算排除
    expect(toFtsQuery('apple - x')).toBe('"apple" "x"*');
    expect(toFtsQuery('-iphone')).toBeNull();
  });

  it('"整句"：裡面的字照順序緊挨著（一個詞組、不做前綴）；-"整句" 排除；沒打右引號到結尾都算；空引號略過', () => {
    expect(toFtsQuery('"search engine"')).toBe('"search engine"');
    expect(toFtsQuery('"Apple 搜尋引擎"')).toBe('"Apple 搜 尋 引 擎"');
    expect(toFtsQuery('"search engine" -"google search"')).toBe('("search engine") NOT "google search"');
    expect(toFtsQuery('"search engine" OR 搜尋引擎')).toBe('"search engine" OR "搜 尋 引 擎"');
    expect(toFtsQuery('apple "search en')).toBe('"apple" "search en"');
    expect(toFtsQuery('"" apple')).toBe('"apple"*');
    expect(toFtsQuery('-"x y"')).toBeNull();
  });
});

describe('highlightTermsOf（JRead 摘錄標粗用）', () => {
  it('要找的詞；整句另加各字；OR、排除詞不算；重複只列一次', () => {
    expect(highlightTermsOf('apple OR google -iphone')).toEqual(['apple', 'google']);
    expect(highlightTermsOf('"Apple 搜尋引擎" -"google search"')).toEqual(['Apple 搜尋引擎', 'Apple', '搜尋引擎']);
    expect(highlightTermsOf('apple apple')).toEqual(['apple']);
  });
});

describe('GET /api/v1/search', () => {
  it('中文兩字詞、片語都找得到；不相干的不出現；有摘錄', async () => {
    const a = await saveDoc({ title: '飛彈研發簡史', html: '<p>雄風三型是台灣自製的超音速反艦飛彈。</p>' });
    const b = await saveDoc({ title: '咖啡筆記', html: '<p>手沖咖啡的水溫。</p>' });
    const r = await find('台灣');
    expect(ids(r)).toContain(a.id);
    expect(ids(r)).not.toContain(b.id);
    expect(r.results.find((x) => x.id === a.id)!.snippet).toContain('台灣自製');
    expect((r as unknown as { terms: string[] }).terms).toEqual(['台灣']);
    expect(ids(await find('超音速反艦'))).toContain(a.id);
    expect(ids(await find('反艦超音速'))).not.toContain(a.id); // 詞組要連續
  });

  it('英文：不分大小寫、最後一個詞前綴比對、多詞 AND', async () => {
    const a = await saveDoc({ title: 'Search engines', html: '<p>Why Apple does not build a General Search Engine.</p>' });
    expect(ids(await find('general search'))).toContain(a.id);
    expect(ids(await find('APPLE eng'))).toContain(a.id);
    expect(ids(await find('apple banana'))).not.toContain(a.id);
  });

  it('OR、排除實際搜尋：OR 兩邊都找得到、排除的不出現；只有排除詞 400；摘錄不拿排除詞當位置', async () => {
    const tag = `k${crypto.randomUUID().slice(0, 6)}`;
    const a = await saveDoc({ title: `甲 ${tag}`, html: `<p>${tag} 犀牛 草原</p>` });
    const b = await saveDoc({ title: `乙 ${tag}`, html: `<p>${tag} 河馬 草原</p>` });
    const c = await saveDoc({ title: `丙 ${tag}`, html: `<p>${tag} 犀牛 河馬</p>` });
    expect(ids(await find('犀牛 OR 河馬')).filter((x) => [a.id, b.id, c.id].includes(x)).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(ids(await find(`${tag} -河馬`))).toEqual([a.id]);
    expect(ids(await find(`犀牛 OR 河馬 -草原`)).filter((x) => [a.id, b.id, c.id].includes(x))).toEqual([c.id]);
    expect((await api(`/api/v1/search?q=${encodeURIComponent('-河馬')}`)).status).toBe(400);
    const r = await find(`草原 -河馬 ${tag}`);
    expect(r.results.find((x) => x.id === a.id)!.snippet).toContain('犀牛 草原');
  });

  it('"整句" 實際搜尋：照順序緊挨著才算（中間有沒有空白都算）、順序反過來不算；摘錄找得到位置', async () => {
    const tag = `p${crypto.randomUUID().slice(0, 6)}`;
    const adj = await saveDoc({ title: `甲 ${tag}`, html: `<p>${tag} 談 Apple搜尋引擎 的計畫</p>` });
    const spaced = await saveDoc({ title: `乙 ${tag}`, html: `<p>${tag} 談 Apple 搜尋引擎 的計畫</p>` });
    const apart = await saveDoc({ title: `丙 ${tag}`, html: `<p>${tag} Apple 不做，搜尋引擎留給別人</p>` });
    const rev = await saveDoc({ title: `丁 ${tag}`, html: `<p>${tag} 搜尋引擎 Apple</p>` });
    const mine = (r: SearchBody) => ids(r).filter((x) => [adj.id, spaced.id, apart.id, rev.id].includes(x)).sort();
    expect(mine(await find('"Apple 搜尋引擎"'))).toEqual([adj.id, spaced.id].sort());
    expect(mine(await find('Apple 搜尋引擎'))).toEqual([adj.id, spaced.id, apart.id, rev.id].sort());
    expect(mine(await find(`${tag} -"Apple 搜尋引擎"`))).toEqual([apart.id, rev.id].sort());
    const r = await find('"Apple 搜尋引擎"');
    expect(r.results.find((x) => x.id === spaced.id)!.snippet).toContain('Apple 搜尋引擎');
    expect(r.results.find((x) => x.id === adj.id)!.snippet).toContain('Apple搜尋引擎');
  });

  it('劃過的重點搜得到、摘錄先取重點；刪掉重點後只剩內文命中；匯入的重點也進索引', async () => {
    const tag = `h${crypto.randomUUID().slice(0, 6)}`;
    const a = await saveDoc({ title: `重點測試 ${tag}`, html: `<p>${tag} 前文。穿山甲是夜行性動物。後文。</p><p>另一段提到 ${tag} 與穿山甲保育。</p>` });
    const h = await (await api('/api/v3/save/', { method: 'POST', json: { parent_id: a.id, content: '穿山甲是夜行性動物' } })).json<{ id: string }>();
    const r = await find('穿山甲 夜行性');
    const hit = r.results.find((x) => x.id === a.id) as unknown as { snippet: string; snippet_source: string };
    expect(hit.snippet_source).toBe('highlight');
    expect(hit.snippet).toContain('穿山甲是夜行性動物');
    // 重點裡才有、內文沒有的寫法：只能靠重點命中——用筆記式寫法測「重點文字本身進了索引」
    const b = await saveDoc({ title: `重點測試乙 ${tag}`, html: '<p>內文完全沒提到那個字。</p>' });
    await api('/api/v1/import', { method: 'POST', json: { highlights: [{ id: `imp-${tag}`, doc_id: b.id, text: '樹懶慢吞吞' }] } });
    expect(ids(await find('樹懶慢吞吞'))).toContain(b.id);
    await api(`/api/v3/delete/imp-${tag}/`, { method: 'DELETE' });
    expect(ids(await find('樹懶慢吞吞'))).not.toContain(b.id);
    // 刪掉 a 的重點：還是搜得到（內文有），但摘錄改從內文取
    await api(`/api/v3/delete/${h.id}/`, { method: 'DELETE' });
    const r2 = await find('穿山甲 夜行性');
    expect((r2.results.find((x) => x.id === a.id) as unknown as { snippet_source: string }).snippet_source).toBe('body');
  });

  it('標題命中排在只有內文命中的前面', async () => {
    const body = await saveDoc({ title: '別的題目', html: '<p>這裡提到量子電腦一次。</p>' });
    const title = await saveDoc({ title: '量子電腦入門', html: '<p>內容。</p>' });
    const r = ids(await find('量子電腦'));
    expect(r.indexOf(title.id)).toBeLessThan(r.indexOf(body.id));
  });

  it('作者、網站名稱也搜得到；location 篩選', async () => {
    const a = await saveDoc({ author: '王小明', html: '<p>x</p>', location: 'later' });
    expect(ids(await find('王小明'))).toContain(a.id);
    expect(ids(await find('王小明', '&location=later'))).toContain(a.id);
    expect(ids(await find('王小明', '&location=archive'))).not.toContain(a.id);
  });

  it('tag 篩選：只回有該標籤的、不分大小寫、count 是篩過的、可疊 location、不存在的標籤回 0 篇', async () => {
    const a = await saveDoc({ title: '鷺鷥甲', tags: ['FilterTag'], location: 'later' });
    const b = await saveDoc({ title: '鷺鷥乙', tags: ['other'], location: 'later' });
    const c = await saveDoc({ title: '鷺鷥丙', tags: ['filtertag'], location: 'archive' });
    expect((await find('鷺鷥')).count).toBe(3);
    const t = await find('鷺鷥', '&tag=%20filterTAG%20');
    expect(ids(t).sort()).toEqual([a.id, c.id].sort());
    expect(t.count).toBe(2);
    expect(ids(t)).not.toContain(b.id);
    const tl = await find('鷺鷥', '&tag=filtertag&location=later');
    expect(ids(tl)).toEqual([a.id]);
    expect(tl.count).toBe(1);
    expect(await find('鷺鷥', '&tag=nope')).toEqual(expect.objectContaining({ count: 0, results: [] }));
  });

  it('replace 換內容後搜新字找得到、舊字找不到；刪除後找不到', async () => {
    const url = `https://example.com/re/${crypto.randomUUID()}`;
    const a = await saveDoc({ url, html: '<p>舊的獨角獸內容</p>' });
    await api('/api/v1/save', { method: 'POST', json: { url, html: '<p>新的鯨魚內容</p>', replace: true } });
    expect(ids(await find('鯨魚'))).toContain(a.id);
    expect(ids(await find('獨角獸'))).not.toContain(a.id);
    await api(`/api/v3/delete/${a.id}/`, { method: 'DELETE' });
    expect(ids(await find('鯨魚'))).not.toContain(a.id);
  });

  it('匯入的文件也進索引', async () => {
    await api('/api/v1/import', { method: 'POST', json: { documents: [{ id: 'srch-imp', url: 'https://old.com/srch', title: 'T', html: '<p>匯入的長頸鹿</p>' }] } });
    expect(ids(await find('長頸鹿'))).toContain('srch-imp');
  });

  it('sort=newest / oldest：依存入日期排序；relevance 是預設；不認得的 sort 回 400', async () => {
    const mk = (id: string, ts: string, title: string) => env.DB.prepare(`INSERT INTO documents (id, url, url_norm, location, status, title, created_at, updated_at)
      VALUES (?, ?, ?, 'archive', 'ready', ?, ?, ?)`).bind(id, `https://s.com/${id}`, `https://s.com/${id}`, title, ts, ts);
    await env.DB.batch([mk('sort-a', '2020-01-01T00:00:00.000Z', '排序測試 甲'), mk('sort-b', '2022-01-01T00:00:00.000Z', '排序測試 排序測試 乙'), mk('sort-c', '2021-01-01T00:00:00.000Z', '排序測試 丙')]);
    for (const id of ['sort-a', 'sort-b', 'sort-c']) await indexDocument(env, id, '');
    const order = async (sort: string) => ids(await find('排序測試', sort ? `&sort=${sort}` : '')).filter((x) => x.startsWith('sort-'));
    expect(await order('newest')).toEqual(['sort-b', 'sort-c', 'sort-a']);
    expect(await order('oldest')).toEqual(['sort-a', 'sort-c', 'sort-b']);
    expect(await order('')).toEqual(await order('relevance'));
    expect((await api(`/api/v1/search?q=x&sort=random`)).status).toBe(400);
  });

  it('sort=published_newest / published_oldest：依發布日期（只比年月日）；沒有發布日期的兩個方向都排最後、彼此依存入日期新到舊', async () => {
    const mk = (id: string, ts: string, pub: string | null) => env.DB.prepare(`INSERT INTO documents (id, url, url_norm, location, status, title, published_date, created_at, updated_at)
      VALUES (?, ?, ?, 'archive', 'ready', ?, ?, ?, ?)`).bind(id, `https://p.com/${id}`, `https://p.com/${id}`, '發布排序 ' + id, pub, ts, ts);
    await env.DB.batch([
      mk('pub-a', '2024-01-01T00:00:00.000Z', '2019-05-01'), mk('pub-b', '2020-01-01T00:00:00.000Z', '2023-02-03T10:00:00+08:00'),
      mk('pub-c', '2025-01-01T00:00:00.000Z', '2021-07-07'), mk('pub-n1', '2022-01-01T00:00:00.000Z', null), mk('pub-n2', '2023-01-01T00:00:00.000Z', ''),
    ]);
    for (const id of ['pub-a', 'pub-b', 'pub-c', 'pub-n1', 'pub-n2']) await indexDocument(env, id, '');
    const order = async (sort: string) => ids(await find('發布排序', `&sort=${sort}`)).filter((x) => x.startsWith('pub-'));
    expect(await order('published_newest')).toEqual(['pub-b', 'pub-c', 'pub-a', 'pub-n2', 'pub-n1']);
    expect(await order('published_oldest')).toEqual(['pub-a', 'pub-c', 'pub-b', 'pub-n2', 'pub-n1']);
    // 只用標籤瀏覽也收
    const tg = (id: string) => env.DB.prepare('INSERT INTO document_tags (doc_id, name, created_at) VALUES (?, ?, ?)').bind(id, 'pubtag', '2020-01-01T00:00:00.000Z');
    await env.DB.batch(['pub-a', 'pub-b', 'pub-n1'].map(tg));
    const browse = async (sort: string) => ids(await (await api(`/api/v1/search?q=&tag=pubtag&sort=${sort}`)).json<SearchBody>());
    expect(await browse('published_newest')).toEqual(['pub-b', 'pub-a', 'pub-n1']);
    expect(await browse('published_oldest')).toEqual(['pub-a', 'pub-b', 'pub-n1']);
  });

  it('沒有可搜尋的字：400（有 tag 但 q 只有排除詞也是）', async () => {
    expect((await api('/api/v1/search?q=%20')).status).toBe(400);
    expect((await api('/api/v1/search?q=')).status).toBe(400);
    expect((await api('/api/v1/search?q=-x&tag=AI')).status).toBe(400);
  });

  it('只用標籤瀏覽（q 空白＋tag）：不分大小寫、不含垃圾桶、count 正確、疊 location、依存入日期排（relevance 視同 newest）、翻頁、snippet / terms 為空', async () => {
    const mk = (id: string, ts: string, loc: string, deleted: string | null) => env.DB.prepare(`INSERT INTO documents (id, url, url_norm, location, status, title, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?)`).bind(id, `https://tb.com/${id}`, `https://tb.com/${id}`, loc, id, ts, ts, deleted);
    const tg = (id: string, name: string) => env.DB.prepare('INSERT INTO document_tags (doc_id, name, created_at) VALUES (?, ?, ?)').bind(id, name, '2020-01-01T00:00:00.000Z');
    await env.DB.batch([
      mk('tb-a', '2020-01-01T00:00:00.000Z', 'later', null), mk('tb-b', '2022-01-01T00:00:00.000Z', 'archive', null),
      mk('tb-c', '2021-01-01T00:00:00.000Z', 'later', null), mk('tb-x', '2023-01-01T00:00:00.000Z', 'later', '2024-01-01T00:00:00.000Z'),
      mk('tb-o', '2024-01-01T00:00:00.000Z', 'later', null),
      tg('tb-a', 'BrowseTag'), tg('tb-b', 'browsetag'), tg('tb-c', 'BROWSETAG'), tg('tb-x', 'browsetag'), tg('tb-o', 'other'),
    ]);
    type B = { count: number; terms: string[]; results: { id: string; title: string; snippet: string | null; snippet_source: string | null }[] };
    const browse = async (extra: string) => (await api(`/api/v1/search?q=&tag=browseTag${extra}`)).json<B>();
    const all = await browse('');
    expect(ids(all)).toEqual(['tb-b', 'tb-c', 'tb-a']);
    expect(all.count).toBe(3);
    expect(all.terms).toEqual([]);
    expect(all.results.every((r) => r.snippet === null && r.snippet_source === null)).toBe(true);
    expect(ids(await browse('&sort=oldest'))).toEqual(['tb-a', 'tb-c', 'tb-b']);
    expect(ids(await browse('&sort=relevance'))).toEqual(ids(all));
    const later = await browse('&location=later');
    expect(ids(later)).toEqual(['tb-c', 'tb-a']);
    expect(later.count).toBe(2);
    expect(ids(await browse('&limit=2.7&offset=1.2'))).toEqual(ids(all).slice(1, 3)); // 小數取整，不是 500
    const p2 = await browse('&limit=2&offset=2');
    expect(ids(p2)).toEqual(['tb-a']);
    expect(p2.count).toBe(3);
    expect((await api('/api/v1/search?q=%20&tag=nope')).status).toBe(200);
  });
});

describe('標籤', () => {
  it('PUT 整組覆蓋（大小寫重複只留一個）、GET /api/v1/tags 計數不分大小寫', async () => {
    const a = await saveDoc({ tags: ['old'] });
    const b = await saveDoc({ tags: ['ZzTag'] });
    const r = await api(`/api/v1/documents/${a.id}/tags`, { method: 'PUT', json: { tags: ['zztag', 'ZZTAG', '新標籤'] } });
    expect(await r.json()).toEqual({ id: a.id, tags: ['zztag', '新標籤'] });
    const { tags } = await (await api('/api/v1/tags')).json<{ tags: { name: string; count: number }[] }>();
    expect(tags.find((t) => t.name.toLowerCase() === 'zztag')!.count).toBe(2);
    expect(tags.find((t) => t.name === 'old')).toBeUndefined();
    expect(b.id).toBeTruthy();
  });

  it('GET /api/v1/tags 帶 last_used_at（最近一次加到文章的時間）；改一篇的標籤不動原本就有的標籤的時間', async () => {
    const a = await saveDoc({ tags: ['lu-old'] });
    const at = async () => {
      const { tags } = await (await api('/api/v1/tags')).json<{ tags: { name: string; last_used_at: string }[] }>();
      return (n: string) => tags.find((t) => t.name === n)?.last_used_at;
    };
    await env.DB.prepare("UPDATE document_tags SET created_at = '2020-01-01T00:00:00.000Z' WHERE doc_id = ?").bind(a.id).run();
    expect((await at())('lu-old')).toBe('2020-01-01T00:00:00.000Z');
    // 加第二個標籤：舊的時間不變、新的是現在；寫法只差大小寫的沿用原本那個
    const r = await api(`/api/v1/documents/${a.id}/tags`, { method: 'PUT', json: { tags: ['LU-OLD', 'lu-new'] } });
    expect(await r.json()).toEqual({ id: a.id, tags: ['lu-old', 'lu-new'] });
    const f = await at();
    expect(f('lu-old')).toBe('2020-01-01T00:00:00.000Z');
    expect(f('lu-new')! > '2026').toBe(true);
    // 另一篇今天也加上舊標籤 → 舊標籤變成最近用過
    await saveDoc({ tags: ['lu-old'] });
    expect((await at())('lu-old')! > '2026').toBe(true);
    // 拿掉的標籤照樣刪
    await api(`/api/v1/documents/${a.id}/tags`, { method: 'PUT', json: { tags: ['lu-new'] } });
    const list = await (await api(`/api/v3/list/?id=${a.id}`)).json<{ results: { tags: Record<string, unknown> }[] }>();
    expect(Object.keys(list.results[0].tags)).toEqual(['lu-new']);
  });

  it('改標籤後 list 的 tag 篩選跟著變', async () => {
    const a = await saveDoc();
    await api(`/api/v1/documents/${a.id}/tags`, { method: 'PUT', json: { tags: ['Later-read'] } });
    const list = await (await api('/api/v3/list/?tag=later-read')).json<{ results: { id: string }[] }>();
    expect(list.results.map((d) => d.id)).toContain(a.id);
  });

  it('格式不對 400、文件不存在 404', async () => {
    const a = await saveDoc();
    expect((await api(`/api/v1/documents/${a.id}/tags`, { method: 'PUT', json: { tags: 'x' } })).status).toBe(400);
    expect((await api('/api/v1/documents/nope/tags', { method: 'PUT', json: { tags: [] } })).status).toBe(404);
  });
});
