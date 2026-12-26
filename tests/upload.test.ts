// 上傳檔案存成文章：src/upload.ts、src/upload-convert.ts、src/pdf.ts、src/files.ts（SPEC §5.1）
// 驗：Markdown（front matter 的標題 / 作者 / 日期 / 標籤、沒有就拿第一個 # 標題並從內文拿掉、script 被過濾）、
//     純文字（空行分段 / 沒空行每行一段、HTML 字元跳脫）；副檔名與 format 判斷、400 / 413 各種拒絕；
//     同一份檔案只存一篇、垃圾桶裡的再傳＝救回；v3 list 每篇帶 file（不洩漏 R2 key）、原檔下載的標頭；
//     PDF：先回 202 processing，extract-file 工作抽出文字 → ready（標題、小標、段落接回、頁首頁尾拿掉）；
//     舊式 Big5 字碼的 PDF 靠 /pdf-cmaps/ 讀得出來；沒有文字層 → failed＋file.error NO_TEXT、原檔還在；
//     試太多次直接標失敗；永久刪除連原檔一起刪；layoutPdf / normalizePdfText 的純函式行為
// 不驗：真實世界各種 PDF 的抽取品質（本機抽樣看過，見 docs/deploy-runbook.md 2026-12-07）、表格與圖片（不支援）、
//     Queue 的重試排程本身、50MB 大檔的記憶體用量（正式環境實測）、帳號隔離與帳號間分享（tests/users.test.ts、send.test.ts）

import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { layoutPdf, normalizePdfText, type PdfItem, type PdfPage } from '../src/pdf';
import { extractFileJob, fileTypeOf } from '../src/upload';
import { markdownToArticle, parseFrontMatter, textToArticle } from '../src/upload-convert';
import { api } from './helpers';

const up = (name: string, body: BodyInit, extra = '') =>
  api(`/api/v1/upload?filename=${encodeURIComponent(name)}${extra}`, { method: 'POST', body });
const row = (id: string) => env.DB.prepare('SELECT * FROM documents WHERE id = ?').bind(id).first<Record<string, unknown>>();
async function listed(id: string): Promise<Record<string, unknown>> {
  const r = await api(`/api/v3/list/?id=${id}&withHtmlContent=true`);
  return (await r.json<{ results: Record<string, unknown>[] }>()).results[0];
}
const uniq = () => crypto.randomUUID();

// 手工組一份最小的 PDF（pdf.js 會自己重建 xref，位移算對就好）
function makePdf(pageStreams: string[], fontObjs: string[]): Uint8Array {
  const objs: string[] = [];
  const kids: string[] = [];
  const fontBase = 3 + pageStreams.length * 2;
  pageStreams.forEach((s, i) => {
    const pageNo = 3 + i * 2;
    kids.push(`${pageNo} 0 R`);
    objs[pageNo - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${pageNo + 1} 0 R /Resources << /Font << /F1 ${fontBase} 0 R >> >> >>`;
    objs[pageNo] = `<< /Length ${s.length} >>\nstream\n${s}\nendstream`;
  });
  objs[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  fontObjs.forEach((f, i) => { objs[fontBase - 1 + i] = f.replace(/\{(\d)\}/g, (_, n) => `${fontBase + Number(n)} 0 R`); });
  let out = '%PDF-1.4\n';
  const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}
const HELVETICA = ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'];
// 舊式中文 PDF：字型不內嵌、用預先定義的 Big5 字碼表、沒有 ToUnicode
const BIG5 = [
  '<< /Type /Font /Subtype /Type0 /BaseFont /MingLiU /Encoding /ETen-B5-H /DescendantFonts [{1}] >>',
  '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /MingLiU /CIDSystemInfo << /Registry (Adobe) /Ordering (CNS1) /Supplement 0 >> /FontDescriptor {2} /DW 1000 >>',
  '<< /Type /FontDescriptor /FontName /MingLiU /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>',
];
const textPage = (n: number) => [
  'BT /F1 9 Tf 72 810 Td (Quarterly Report) Tj ET',
  ...(n === 1 ? ['BT /F1 22 Tf 72 740 Td (The Sloth Handbook) Tj ET'] : []),
  `BT /F1 14 Tf 72 700 Td (Chapter ${n}) Tj ET`,
  'BT /F1 10 Tf 72 670 Td (Sloths move slowly through the canopy and spend most of their lives hang-) Tj ET',
  'BT /F1 10 Tf 72 656 Td (ing upside down from branches in the forest.) Tj ET',
  `BT /F1 10 Tf 72 620 Td (Second paragraph of page ${n} talks about leaves.) Tj ET`,
  `BT /F1 9 Tf 290 30 Td (${n}) Tj ET`,
].join('\n');

describe('fileTypeOf / 轉換（純函式）', () => {
  it('副檔名與 format', () => {
    expect([fileTypeOf('a.PDF'), fileTypeOf('a.md'), fileTypeOf('a.markdown'), fileTypeOf('a.txt'), fileTypeOf('a.docx'), fileTypeOf('noext')])
      .toEqual(['pdf', 'markdown', 'markdown', 'text', null, null]);
    expect(fileTypeOf('noext', 'text')).toBe('text');
    expect(fileTypeOf('a.md', 'html')).toBeNull();
  });

  it('front matter：單行值、行內陣列、清單、引號；沒有就原樣', () => {
    const fm = parseFrontMatter('---\ntitle: "標題：一"\nauthor: 林作者\ndate: 2026-01-02\ntags:\n  - 樹懶\n  - "#動物"\nextra: [a, b]\nnested:\n  x: 1\n---\n\n內文');
    expect(fm.data).toMatchObject({ title: '標題：一', author: '林作者', date: '2026-01-02', tags: ['樹懶', '#動物'], extra: ['a', 'b'] });
    expect(fm.body.trim()).toBe('內文');
    expect(parseFrontMatter('# 沒有\n---\n內文').data).toEqual({});
  });

  it('Markdown：front matter 帶標題作者日期標籤；沒有標題拿第一個 # 並從內文拿掉；都沒有用檔名', () => {
    const a = markdownToArticle('---\ntitle: 我的筆記\nauthor: 我\ndate: 2026-03-04\ntags: [a, "#b", a]\n---\n# 內文裡的大標\n\n段落 **粗體**\n\n- 一\n- 二\n', 'x.md');
    expect(a).toMatchObject({ title: '我的筆記', author: '我', published_date: '2026-03-04T00:00:00.000Z', tags: ['a', 'b'] });
    expect(a.html).toContain('<h1>內文裡的大標</h1>');
    expect(a.html).toContain('<strong>粗體</strong>');
    expect(a.html).toContain('<li>一</li>');
    // 標題後面一長串空白再接字：不能卡在 regex 回溯（原本 4000 個空白要 9 秒）
    const t0 = Date.now();
    expect(markdownToArticle(`# 標題${' '.repeat(20000)}尾巴 ##\n\n內文`, 'x.md').title).toBe(`標題${' '.repeat(20000)}尾巴`);
    expect(Date.now() - t0).toBeLessThan(1000);
    const b = markdownToArticle('\n# 第一個標題 #\n\n內文\n\n# 第二個\n', 'x.md');
    expect(b.title).toBe('第一個標題');
    expect(b.html).not.toContain('第一個標題');
    expect(b.html).toContain('<h1>第二個</h1>');
    expect(markdownToArticle('只有內文', '讀書 筆記.v2.md').title).toBe('讀書 筆記.v2');
    expect(markdownToArticle('---\ndate: 不是日期\n---\n內文', 'x.md').published_date).toBeNull();
  });

  it('純文字：有空行＝空行分段、段內換行留 <br>；沒空行＝每行一段；HTML 字元跳脫', () => {
    expect(textToArticle('第一段\r\n接著\r\n\r\n\r\n第二段 <b>&', 'a.txt').html).toBe('<p>第一段<br>接著</p>\n<p>第二段 &lt;b&gt;&amp;</p>');
    expect(textToArticle('﻿一\n二\n三\n', '標題.txt')).toMatchObject({ html: '<p>一</p>\n<p>二</p>\n<p>三</p>', title: '標題' });
  });
});

describe('POST /api/v1/upload（Markdown / 純文字）', () => {
  it('Markdown：201 ready、文章資訊與標籤、內容過濾、進搜尋、v3 list 帶 file、不進 Raindrop', async () => {
    const key = uniq();
    const r = await up('筆記.md', `---\ntitle: 上傳測試 ${key}\nauthor: 林\ntags: [上傳, md]\n---\n\n內文 ${key} <script>alert(1)</script>\n\n![圖](https://img.example/a.png)\n`);
    expect(r.status).toBe(201);
    const b = await r.json<{ id: string; url: string; status: string; title: string; location: string }>();
    expect(b).toMatchObject({ status: 'ready', title: `上傳測試 ${key}`, location: 'new' });
    expect(b.url).toMatch(/^jreader-file:[0-9a-f]{40}$/);
    const d = await row(b.id);
    expect(d).toMatchObject({ url: b.url, url_norm: b.url, author: '林', site_name: '筆記.md', source: 'upload', raindrop_state: 'skip', status: 'ready' });
    const doc = await listed(b.id);
    expect(doc.file).toEqual({ name: '筆記.md', type: 'markdown', size: expect.any(Number), error: null });
    expect(JSON.stringify(doc.file)).not.toContain('files/');
    expect(Object.keys(doc.tags as object).sort()).toEqual(['md', '上傳']);
    expect(doc.html_content).toContain(`內文 ${key}`);
    expect(doc.html_content).not.toContain('alert(1)');
    expect(doc.source_url).toBe(b.url);
    const found = await (await api(`/api/v1/search?q=${encodeURIComponent(key)}`)).json<{ results: { id: string }[] }>();
    expect(found.results.map((x) => x.id)).toContain(b.id);
  });

  it('純文字：標題用檔名、location 可指定；format 參數蓋過副檔名', async () => {
    const r = await up('心得.txt', `第一行 ${uniq()}\n第二行`, '&location=later');
    expect(r.status).toBe(201);
    const b = await r.json<{ id: string }>();
    expect(await row(b.id)).toMatchObject({ title: '心得', location: 'later' });
    expect((await listed(b.id)).html_content).toContain('<p>第二行</p>');
    const md = await up('README', `# 標題 ${uniq()}\n\n內文`, '&format=markdown');
    expect(md.status).toBe(201);
    expect(((await listed((await md.json<{ id: string }>()).id)).file as { type: string }).type).toBe('markdown');
  });

  it('同一份檔案只存一篇（檔名不同也算同一份）；在垃圾桶裡的再傳＝救回', async () => {
    const body = `重複 ${uniq()}`;
    const a = await (await up('a.txt', body)).json<{ id: string }>();
    const again = await up('b.txt', body);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ id: a.id, existed: true });
    await api(`/api/v1/documents/${a.id}/trash`, { method: 'POST' });
    const back = await up('a.txt', body, '&location=archive');
    expect(back.status).toBe(201);
    expect(await back.json()).toMatchObject({ id: a.id, restored: true, location: 'archive' });
    expect(await row(a.id)).toMatchObject({ deleted_at: null, location: 'archive' });
  });

  it('拒絕：沒檔名、不支援的類型、空檔、只有空白、不是 UTF-8、location 不對、太大、沒登入', async () => {
    expect((await api('/api/v1/upload', { method: 'POST', body: 'x' })).status).toBe(400);
    expect(await (await up('a.docx', 'x')).json()).toEqual({ error: 'UNSUPPORTED_TYPE' });
    expect(await (await up('a.txt', '')).json()).toEqual({ error: 'EMPTY_FILE' });
    expect(await (await up('a.md', '  \n\n ')).json()).toEqual({ error: 'EMPTY_FILE' });
    expect(await (await up('a.txt', new Uint8Array([0xa4, 0xa4, 0xa4, 0xe5]))).json()).toEqual({ error: 'INVALID_ENCODING' });
    expect((await up('a.txt', 'x', '&location=trash')).status).toBe(400);
    expect(await (await up('a.pdf', '這不是 PDF')).json()).toEqual({ error: 'INVALID_FILE' });
    const big = await api('/api/v1/upload?filename=a.txt', { method: 'POST', body: 'x', headers: { 'Content-Length': String(11 * 1024 * 1024) } });
    expect([400, 413]).toContain(big.status); // 執行環境可能自己改寫 Content-Length；真的超過時由下面那條擋
    const over = await up('a.txt', new Uint8Array(10 * 1024 * 1024 + 1).fill(0x61));
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ error: 'TOO_LARGE' });
    expect((await api('/api/v1/upload?filename=a.txt', { method: 'POST', body: 'x', token: null })).status).toBe(401);
  });

  it('原檔：GET …/file 回原本的位元組；Markdown 當純文字回、不讓瀏覽器當 HTML；download=1 變附件；永久刪除連原檔一起刪', async () => {
    const body = `<script>alert(1)</script> ${uniq()}`;
    const b = await (await up('原 檔.md', body)).json<{ id: string }>();
    const r = await api(`/api/v1/documents/${b.id}/file`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe(body);
    expect(r.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(r.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(r.headers.get('Content-Disposition')).toBe(`inline; filename*=UTF-8''${encodeURIComponent('原 檔.md')}`);
    expect((await api(`/api/v1/documents/${b.id}/file?download=1`)).headers.get('Content-Disposition')).toMatch(/^attachment;/);
    expect(await env.BUCKET.head(`files/${b.id}.md`)).not.toBeNull();
    expect((await api(`/api/v1/documents/${b.id}`, { method: 'DELETE' })).status).toBe(204);
    expect(await env.BUCKET.head(`files/${b.id}.md`)).toBeNull();
    expect((await api(`/api/v1/documents/${b.id}/file`)).status).toBe(404);
    const plain = await (await api('/api/v1/save', { method: 'POST', json: { url: `https://example.com/${uniq()}`, html: '<p>x</p>' } })).json<{ id: string }>();
    expect((await api(`/api/v1/documents/${plain.id}/file`)).status).toBe(404);
    expect((await listed(plain.id)).file).toBeNull();
  });
});

describe('PDF', () => {
  it('202 processing → extract-file 抽出文字：標題、小標、跨行接回、頁首頁尾與頁碼拿掉', async () => {
    const pdf = makePdf([1, 2, 3].map(textPage), HELVETICA);
    const r = await up(`sloth-${uniq()}.pdf`, pdf);
    expect(r.status).toBe(202);
    const b = await r.json<{ id: string; status: string; title: string }>();
    expect(b.status).toBe('processing');
    expect(b.title).toMatch(/^sloth-/);
    expect((await row(b.id))!.html_key).toBeNull();
    await extractFileJob(env, b.id, 1);
    const d = await row(b.id);
    expect(d).toMatchObject({ status: 'ready', title: 'The Sloth Handbook' });
    const doc = await listed(b.id);
    const html = doc.html_content as string;
    expect(html).toContain('<h2>Chapter 1</h2>');
    expect(html).toContain('<h2>Chapter 3</h2>');
    expect(html).toContain('<p>Sloths move slowly through the canopy and spend most of their lives hanging upside down from branches in the forest.</p>');
    expect(html).toContain('<p>Second paragraph of page 2 talks about leaves.</p>');
    expect(html).not.toContain('Quarterly Report');
    expect(html).not.toContain('The Sloth Handbook');
    expect(html).not.toMatch(/<p>\d<\/p>/);
    expect(doc.file).toMatchObject({ type: 'pdf', error: null });
    expect(doc.word_count).toBeGreaterThan(30);
    const file = await api(`/api/v1/documents/${b.id}/file`);
    expect(file.headers.get('Content-Type')).toBe('application/pdf');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(pdf);
    // 已經 ready 的再跑一次不動
    await extractFileJob(env, b.id, 1);
    expect((await row(b.id))!.updated_at).toBe(d!.updated_at);
  });

  it('舊式 Big5 字碼的 PDF 靠 /pdf-cmaps/ 讀得出中文', async () => {
    const pdf = makePdf([`BT /F1 12 Tf 72 700 Td <${'A4A4A4E5B4FAB8D5'.repeat(4)}> Tj ET\n% ${uniq()}`], BIG5);
    const b = await (await up('big5.pdf', pdf)).json<{ id: string }>();
    await extractFileJob(env, b.id, 1);
    expect((await row(b.id))!.status).toBe('ready');
    expect((await listed(b.id)).html_content).toContain('中文測試中文測試');
  });

  it('沒有文字層（掃描檔）→ failed＋file.error NO_TEXT，原檔還在；試太多次直接標 EXTRACT_FAILED', async () => {
    const b = await (await up('scan.pdf', makePdf([`% ${uniq()}\n0 0 m 100 100 l S`], HELVETICA))).json<{ id: string }>();
    await extractFileJob(env, b.id, 1);
    expect((await row(b.id))!.status).toBe('failed');
    expect((await listed(b.id)).file).toMatchObject({ name: 'scan.pdf', error: 'NO_TEXT' });
    expect((await api(`/api/v1/documents/${b.id}/file`)).status).toBe(200);
    const c = await (await up('late.pdf', makePdf([textPage(1) + `\n% ${uniq()}`], HELVETICA))).json<{ id: string }>();
    await extractFileJob(env, c.id, 3);
    expect((await listed(c.id)).file).toMatchObject({ error: 'EXTRACT_FAILED' });
    expect((await row(c.id))!.status).toBe('failed');
  });
});

describe('layoutPdf / normalizePdfText（純函式）', () => {
  const line = (str: string, x: number, y: number, h = 10, w = str.length * h): PdfItem => ({ str, x, y, w, h, eol: true });
  const page = (items: PdfItem[]): PdfPage => ({ width: 595, height: 842, items });

  it('康熙部首換回一般漢字、直排標點換回全形、全形標點不變半形', () => {
    expect(normalizePdfText('台灣⾼鐵︔⻄部，（全形）')).toBe('台灣高鐵；西部，（全形）');
  });

  it('中文跨行不加空白、句子結束且沒寫滿才分段；跨頁沒結束的句子接成一段', () => {
    const r = layoutPdf([
      page([line('樹懶是一種行動非常緩慢的哺乳類動物牠們', 72, 700), line('大部分時間都掛在樹上。', 72, 686), line('第二段開頭在這裡而且一路寫到這一頁的最', 72, 672)]),
      page([line('後一行才結束。', 72, 760)]),
    ]);
    expect(r.html).toBe('<p>樹懶是一種行動非常緩慢的哺乳類動物牠們大部分時間都掛在樹上。</p>\n<p>第二段開頭在這裡而且一路寫到這一頁的最後一行才結束。</p>');
    expect(r.title).toBeNull();
  });

  it('項目符號各自一段；PDF 自己的標題欄像檔名就不用；內容要跳脫', () => {
    const items = [line('• first <item>', 72, 700, 10, 80), line('• second item', 72, 686, 10, 80)];
    expect(layoutPdf([page(items)], { title: 'Microsoft Word - a.docx', author: null })).toMatchObject({ title: null, html: '<p>• first &lt;item&gt;</p>\n<p>• second item</p>' });
    expect(layoutPdf([page(items)], { title: '年度報告', author: null }).title).toBe('年度報告');
  });
});
