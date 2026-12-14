// 伺服器自己的頁面與訊息：繁中 / 英文（src/i18n.ts，2026-12-02）
// 驗：Accept-Language 判定（中文系→繁中、其他→英文、沒帶＝繁中）；{n} 代入與 {n|one|other} 單複數；
//     英文請求渲染 /dashboard、/admin/users、單一帳號頁、/admin/backups（各種狀態的列在 backup-log.test）、/shares、單篇統計、停止分享確認頁、分享頁 404、沒登入頁，
//     去掉 <style> / <script> 後不剩任何中文字（使用者資料用 ASCII）；同一頁繁中請求照舊是繁中；
//     API 錯誤訊息（detail / 欄位訊息）跟著語言；EN 字典每個鍵都含中文、值都不含中文
// 不驗：OAuth 同意頁（要走完整 OAuth 流程，consentPage 沒匯出；文字與其他頁同一套 t()）、備份 zip 裡的 README / 目錄頁
//     （admin.test 驗格式；英文版只是換一份字串）、頁面視覺與英文是否擠版（看截圖）、JRead 的手動語言設定（伺服器只看 Accept-Language）

import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { EN, format, langFromAcceptLanguage, t, withLang } from '../src/i18n';
import { api, saveDoc } from './helpers';

const CJK = /[㐀-鿿豈-﫿]/;
const EN_HDR = { 'Accept-Language': 'en-US,en;q=0.9' };
const ZH_HDR = { 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' };
const visible = (html: string) => html
  .replace(/<style[\s\S]*?<\/style>/g, '')
  .replace(/<script[\s\S]*?<\/script>/g, '')
  .replace(/<!--[\s\S]*?-->/g, '');
const cjkLeft = (html: string) => (visible(html).match(/[^<>\n]*[㐀-鿿][^<>\n]*/g) ?? []).slice(0, 5);

describe('語言判定與格式', () => {
  it('Accept-Language 第一個語言：中文系→繁中、其他→英文、沒帶＝繁中', () => {
    expect(langFromAcceptLanguage('zh-TW,zh;q=0.9')).toBe('zh-TW');
    expect(langFromAcceptLanguage('zh-CN')).toBe('zh-TW');
    expect(langFromAcceptLanguage('zh-Hant-HK,en;q=0.5')).toBe('zh-TW');
    expect(langFromAcceptLanguage('zh')).toBe('zh-TW');
    expect(langFromAcceptLanguage('en-US,zh-TW;q=0.9')).toBe('en');
    expect(langFromAcceptLanguage('ja-JP')).toBe('en');
    expect(langFromAcceptLanguage('fr')).toBe('en');
    expect(langFromAcceptLanguage(null)).toBe('zh-TW');
    expect(langFromAcceptLanguage('')).toBe('zh-TW');
    expect(langFromAcceptLanguage('*')).toBe('zh-TW');
  });

  it('代入參數與單複數；請求範圍外＝繁中', () => {
    expect(format('{n} {n|article|articles}', { n: 1 })).toBe('1 article');
    expect(format('{n} {n|article|articles}', { n: 3 })).toBe('3 articles');
    expect(t('文章 {n} 篇', { n: 2 })).toBe('文章 2 篇');
    expect(withLang('en', () => t('文章 {n} 篇', { n: 2 }))).toBe('2 articles');
    expect(withLang('en', () => t('沒有字典的字串'))).toBe('沒有字典的字串');
  });

  it('EN 字典：鍵都有中文、值都沒有中文', () => {
    for (const [k, v] of Object.entries(EN)) {
      expect(/[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/.test(k), k).toBe(true);
      expect(CJK.test(v), `${k} → ${v}`).toBe(false);
    }
  });
});

describe('英文請求：頁面不剩中文', () => {
  it('總覽、帳號、單一帳號、分享一覽、單篇統計、停止分享確認', async () => {
    const { id } = await saveDoc({ title: 'English page test', tags: ['news'] });
    await api(`/api/v1/documents/${id}/share`, { method: 'POST' });
    for (const path of ['/dashboard', '/admin/users', '/admin/users/owner', '/admin/backups', '/shares', `/shares/${id}`, `/shares/${id}?by=month`, `/shares/${id}/stop`]) {
      const r = await api(path, { headers: EN_HDR });
      expect(r.status, path).toBe(200);
      const html = await r.text();
      expect(html, path).toContain('<html lang="en"');
      expect(cjkLeft(html), path).toEqual([]);
    }
    // 同一頁繁中請求照舊
    const zh = await (await api('/dashboard', { headers: ZH_HDR })).text();
    expect(zh).toContain('JReader 總覽');
    expect(zh).toContain('<html lang="zh-Hant-TW"');
    // 沒帶 Accept-Language（tools、curl）＝繁中
    expect(await (await api('/shares')).text()).toContain('分享的文章');
  });

  it('沒登入頁、分享頁 404', async () => {
    const login = await SELF.fetch('https://jreader.example.com/dashboard', { headers: EN_HDR });
    expect(login.status).toBe(401);
    expect(await login.text()).toContain('Please sign in to JReader.');
    const nf = await SELF.fetch('https://jreader.example.com/s/zzzzzzzzzzzz', { headers: EN_HDR });
    expect(nf.status).toBe(404);
    const html = await nf.text();
    expect(cjkLeft(html)).toEqual([]);
    expect(html).toContain('Article not found');
  });

  it('API 錯誤訊息跟著語言', async () => {
    const { id } = await saveDoc();
    const bad = (h: Record<string, string>) => api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { location: 'nowhere' }, headers: h });
    expect(await (await bad(EN_HDR)).json()).toEqual({ location: ['Unsupported location'] });
    expect(await (await bad(ZH_HDR)).json()).toEqual({ location: ['不支援的 location'] });
    const tooLong = await api(`/api/v3/update/${id}/`, { method: 'PATCH', json: { notes: 'x'.repeat(20_001) }, headers: EN_HDR });
    expect((await tooLong.json<{ notes: string[] }>()).notes[0]).toMatch(/^At most \d+ characters$/);
    const noKey = await api(`/api/v1/documents/${id}/summary`, { method: 'POST', headers: EN_HDR });
    if (noKey.status === 409) expect(CJK.test(JSON.stringify(await noKey.json()))).toBe(false);
  });
});

// env 用到才不會被 lint 當沒用的 import（cloudflare:test 的 env 在其他測試檔已驗）
void env;
