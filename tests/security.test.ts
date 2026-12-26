// 公開前安全審查（2026-12）補的防線
// 驗：實體編碼的 javascript: 網址、svg / math 整棵拿掉、備份下載只收頁面導覽、相容服務換主機不沿用已存的 key、
//     請求 body 邊讀邊數（沒有 Content-Length 也擋得住）、路徑的 % 編碼壞掉回 404 不是 500
// 不驗：瀏覽器實際會不會執行（只驗過濾後的字串）、JRead 讀取端自己的過濾、CSP
import { describe, expect, it } from 'vitest';
import { isDangerousUrl, sanitizeHtml } from '../src/html';
import { compatKeyOrphaned, type StoredAi } from '../src/ai-config';
import { isTopLevelNavigation, readJson } from '../src/util';
import { api } from './helpers';

describe('連結 scheme 判斷先解實體', () => {
  it('實體編碼的 javascript: 一樣擋', () => {
    for (const v of [
      'javascript:alert(1)', '&#106;avascript:alert(1)', '&#x6A;avascript:alert(1)', '&#106avascript:alert(1)',
      'javascript&colon;alert(1)', 'java&Tab;script:alert(1)', 'java&NewLine;script:alert(1)', ' &#9;JaVaScRiPt:alert(1)',
      '&#118;bscript:x', 'data&#58;text/html,<script>1</script>',
    ]) expect(isDangerousUrl(v), v).toBe(true);
  });
  it('一般網址不受影響', () => {
    for (const v of ['https://example.com/?a=1&amp;b=2', '/a/b', '#x', 'mailto:a@example.com', 'https://example.com/javascript:x', 'data:image/png;base64,AAAA']) {
      expect(isDangerousUrl(v), v).toBe(false);
    }
  });
  it('sanitizeHtml 拿掉這種 href、留下文字', async () => {
    const out = await sanitizeHtml('<p><a href="&#106;avascript:alert(1)">點我</a> <a href="https://example.com/">好的</a></p>');
    expect(out).not.toMatch(/avascript/i);
    expect(out).toContain('點我');
    expect(out).toContain('href="https://example.com/"');
  });
});

describe('備份下載只收頁面導覽', () => {
  const req = (h: Record<string, string>) => new Request('https://jreader.example.com/admin/backup', { headers: h });
  it('點連結或打網址算；圖片、fetch、別站連過來、沒帶標頭都不算', () => {
    expect(isTopLevelNavigation(req({ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'same-origin' }))).toBe(true);
    expect(isTopLevelNavigation(req({ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'none' }))).toBe(true);
    expect(isTopLevelNavigation(req({ 'Sec-Fetch-Dest': 'image', 'Sec-Fetch-Site': 'same-origin' }))).toBe(false);
    expect(isTopLevelNavigation(req({ 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'same-origin' }))).toBe(false);
    expect(isTopLevelNavigation(req({ 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' }))).toBe(false);
    expect(isTopLevelNavigation(req({ 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'cross-site' }))).toBe(false);
    expect(isTopLevelNavigation(req({}))).toBe(false);
  });
});

describe('相容服務換了主機，已存的 key 不沿用', () => {
  const stored = (baseUrl: string, key: string | null): StoredAi => ({
    provider: 'compatible', models: {}, baseUrl, keys: { gemini: null, claude: null, openai: null, compatible: key },
  });
  it('主機不同且沒重新帶 key → 清掉', () => {
    expect(compatKeyOrphaned(stored('https://ai.example.com/v1', 'k'), 'https://attacker.example/v1', {})).toBe(true);
    expect(compatKeyOrphaned(stored('https://ai.example.com/v1', 'k'), '', {})).toBe(true);
  });
  it('同一台主機換路徑、重新帶了 key、本來就沒存 → 不動', () => {
    expect(compatKeyOrphaned(stored('https://ai.example.com/v1', 'k'), 'https://ai.example.com/v2', {})).toBe(false);
    expect(compatKeyOrphaned(stored('https://ai.example.com/v1', 'k'), 'https://other.example/v1', { compatible: 'new' })).toBe(false);
    expect(compatKeyOrphaned(stored('https://ai.example.com/v1', null), 'https://other.example/v1', {})).toBe(false);
  });
});

describe('svg / math 整棵拿掉', () => {
  it('SMIL 改 href 的寫法不留下來，旁邊的文字照舊', async () => {
    const out = await sanitizeHtml('<p>前</p><svg><a><animate attributeName="href" values="javascript:alert(1)"/><text>x</text></a></svg><math><mi>y</mi></math><p>後</p>');
    expect(out).toBe('<p>前</p><p>後</p>');
  });
});

describe('請求 body 上限', () => {
  const streamOf = (bytes: number) => new ReadableStream<Uint8Array>({
    start(c) { for (let i = 0; i < bytes; i += 1024) c.enqueue(new Uint8Array(Math.min(1024, bytes - i)).fill(32)); c.close(); },
  });
  it('沒有 Content-Length 的分塊 body 超過上限：tooLarge，不整份讀完', async () => {
    const req = new Request('https://x.example/', { method: 'POST', body: streamOf(5000), duplex: 'half' } as RequestInit);
    expect(await readJson(req, 4096)).toEqual({ tooLarge: true });
  });
  it('上限內照常解析；不是 JSON 物件＝bad', async () => {
    const ok = new Request('https://x.example/', { method: 'POST', body: JSON.stringify({ a: '中文' }) });
    expect(await readJson(ok, 4096)).toEqual({ body: { a: '中文' } });
    expect(await readJson(new Request('https://x.example/', { method: 'POST', body: '[1]' }), 4096)).toEqual({ bad: true });
    expect(await readJson(new Request('https://x.example/', { method: 'POST' }), 4096)).toEqual({ bad: true });
  });
});

describe('路徑的 % 編碼壞掉', () => {
  it('API、分享管理頁、帳號頁都回 404，不是 500', async () => {
    expect((await api('/api/v1/documents/%E0%A4%A/tags', { method: 'PUT', json: { tags: [] } })).status).toBe(404);
    expect((await api('/shares/%E0%A4%A')).status).toBe(404);
    expect((await api('/admin/users/%E0%A4%A')).status).toBe(404);
  });
});
