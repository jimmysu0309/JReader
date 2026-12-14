// Contract：文章摘要的 prompt 與結尾處理，JRead 跟 JReader 兩份實作逐字一致（2026-12-01）
//
// 驗：JRead popup-core.js buildSummaryPrompt / trimSummaryEnd（送出時產生摘要）跟 JReader src/summary-prompt.ts（文章資訊
//     「產生摘要」在伺服器跑）對同一組輸入的輸出完全相同——同一份事實的雙實作，改一邊沒改另一邊這裡會 fail
// 不驗：AI 實際產出的摘要品質、兩邊呼叫 AI 的請求形狀（各自的單元測試）
// 不需要 wrangler dev：直接載入兩邊的模組（Node 原生支援 .ts 型別剝除）

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSummaryPrompt, trimSummaryEnd, SUMMARY_MAX_CHARS } from '../../src/summary-prompt.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PC = createRequire(import.meta.url)(path.resolve(ROOT, '../JRead/jread/popup/popup-core.js'));

describe('摘要 prompt：JRead 與 JReader 一致', () => {
  it('buildSummaryPrompt 同一組輸入輸出相同（含空欄位、超長內文截斷）', () => {
    const cases = [
      { title: '標題', author: '作者', domain: 'news.example.com', text: '第一段。\n\n第二段。' },
      { title: '', author: null, domain: undefined, text: 'Only text.' },
      {},
      { title: 'Long', text: 'x'.repeat(SUMMARY_MAX_CHARS + 500) },
    ];
    for (const c of cases) assert.equal(buildSummaryPrompt(c), PC.buildSummaryPrompt(c));
    assert.equal(SUMMARY_MAX_CHARS, PC.GEMINI_MAX_CHARS);
  });
  it('trimSummaryEnd 同一組輸入輸出相同', () => {
    for (const s of [' 第一句。第二句。 ', 'One. Two.', '真的嗎？', '好！', '。。', '', '結尾．', '沒有句號']) {
      assert.equal(trimSummaryEnd(s), PC.trimSummaryEnd(s), JSON.stringify(s));
    }
  });
});
