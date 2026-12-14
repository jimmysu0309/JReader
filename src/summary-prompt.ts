// 文章摘要的 prompt 與結尾處理（2026-12-01；SPEC §15「產生摘要」）
//
// **同一份事實的雙實作**：JRead `popup-core.js` 的 buildSummaryPrompt / trimSummaryEnd（送出時產生摘要，Readwise /
// Instapaper 也用，所以留在 JRead）跟這裡（文章資訊「產生摘要／重新產生摘要」，網頁版沒有本機 key，所以在伺服器跑）。
// 兩邊的輸出由 `npm run test:contract`（tests/contract/summary-prompt.test.mjs）逐字比對——改一邊、另一邊沒改，contract 會 fail。
// 本檔不 import 任何東西：contract 測試在 Node 直接載入它

export const SUMMARY_MAX_CHARS = 40000;

export function buildSummaryPrompt({ title, author, domain, text }: { title?: string | null; author?: string | null; domain?: string | null; text?: string | null } = {}): string {
  const body = (text || '').slice(0, SUMMARY_MAX_CHARS);
  return [
    'Write three easy-to-read sentences summarizing the following text in Taiwanese Traditional Chinese:',
    '',
    '===',
    `Title: ${title || ''}`,
    `Author: ${author || ''}`,
    `Domain: ${domain || ''}`,
    '',
    body,
    '',
    'DO NOT translate names of people, emoji symbols, and abbreviations',
    'DO NOT translate company/organization name',
    'IMPORTANT: Write no more than THREE sentences. Each sentence should be short and easy-to-read. Use words sparingly and please capture the big idea.',
  ].join('\n');
}

// 摘要結尾不加句號：只拿掉最後的句號，句中分句的句號保留；？！照語意留著
export function trimSummaryEnd(s: string): string {
  return String(s || '').trim().replace(/[。．.]+$/u, '').trim();
}
