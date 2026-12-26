// src/html.ts 與 src/util.ts 的純函式
// 驗：網址正規化規則、實體解碼、純文字轉換、寬鬆定位、字數（含中英分開的 textStats）
// 不驗：HTMLRewriter 過濾（在 save.test.ts 經真的端點驗）

import { describe, expect, it } from 'vitest';
import { decodeEntities, htmlToText, locateInText, textStats, wordCount, locateAllInText } from '../src/html';
import { normalizeUrl } from '../src/util';

describe('normalizeUrl', () => {
  it('去追蹤參數、hash、帳密，host 小寫，參數排序', () => {
    expect(normalizeUrl('https://User:pw@EXAMPLE.com:443/a?b=2&utm_source=x&a=1&fbclid=z#h')).toBe('https://example.com/a?a=1&b=2');
  });
  it('非 http(s) 或不是網址：null', () => {
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeUrl('nope')).toBeNull();
  });
});

describe('htmlToText / locateInText', () => {
  it('實體解碼', () => {
    expect(decodeEntities('a&amp;b&#39;c&#x4E2D;&nbsp;&unknown;')).toBe("a&b'c中 &unknown;");
  });
  it('段落邊界換行、去標籤', () => {
    expect(htmlToText('<p>a<b>b</b></p><p>c</p>')).toBe('\nab\n\nc\n');
  });
  it('寬鬆比對忽略空白、標點、大小寫，回原文位置', () => {
    const t = htmlToText('<p>Hello, World!</p><p>中文　句子。</p>');
    expect(locateInText(t, 'hello world')).toBe(1);
    expect(locateInText(t, '中文句子')).toBe(t.indexOf('中'));
    expect(locateInText(t, 'missing')).toBeNull();
    expect(locateInText(t, '...')).toBeNull();
  });
  it('BMP 以外的字（𠮷、擴充區漢字）與轉小寫會變長的字不讓後面的位置偏掉', () => {
    const t = '𠮷野家的𠮷𠮷𠮷今天特價，İstanbul 分店也有';
    expect(locateInText(t, '特價')).toBe(t.indexOf('特價'));
    expect(locateInText(t, '分店')).toBe(t.indexOf('分店'));
    expect(locateAllInText(t, '𠮷')).toEqual([0, 5, 7, 9]);
  });
  it('字數：CJK 一字一、英文以詞計', () => {
    expect(wordCount('中文字 hello world')).toBe(5);
  });
  it('textStats：中日韓文字與其他語言的詞分開計，words＝兩者相加；標點與數字符號不算字', () => {
    expect(textStats('中文字 hello world')).toEqual({ cjk: 3, latin: 2, words: 5 });
    expect(textStats('ひらがなとカタカナ、한글。')).toEqual({ cjk: 11, latin: 0, words: 11 });
    expect(textStats('GPT-4o 模型 — 2026 年')).toEqual({ cjk: 3, latin: 2, words: 5 });
    expect(textStats('…  ，。')).toEqual({ cjk: 0, latin: 0, words: 0 });
  });
});
