// 公開前安全審查（2026-12）補的防線
import { describe, expect, it } from 'vitest';
import { isDangerousUrl, sanitizeHtml } from '../src/html';
import { compatKeyOrphaned, type StoredAi } from '../src/ai-config';
import { isTopLevelNavigation } from '../src/util';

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
