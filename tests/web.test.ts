// 網頁版頁面（SPEC §7，JRead Host 合約 hostContract 1）
// 驗：三支頁面用 web core 模板、只在 hostMarker 插入 host 設定（模板其餘逐字不變、script 清單
//     ＝ core-manifest.json 的 pages）；host 設定內容（contract / coreBase / private / session）；
//     `/` 加 <base> 讓相對網址落回 /core/reader/；安全標頭（CSP 的 unsafe-inline 樣式、
//     frame-ancestors 'self'、noindex）；沒登入回 401；本機開發放行只認 127.0.0.1 / localhost；
//     core-manifest.json assets 裡的獨立 .html 頁（圖卡頁）原樣回、要登入，不在清單的 .html 404；
//     分頁圖示每種頁面同一行、網址帶 web core 版號
// 不驗：頁面在瀏覽器裡真的跑起來（JRead 模組、排版、字型）——那層用瀏覽器實測；
//       Cloudflare Access 的登入流程；靜態檔（public/core/*）怎麼被 Static Assets 回

import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { isAuthorized, setJwksForTest } from '../src/auth';

let cookie = '';
beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  setJwksForTest({ keys: [{ ...(await exportJWK(publicKey)), kid: 'w1', alg: 'RS256' }] });
  const jwt = await new SignJWT({ email: 'me@example.com' }).setProtectedHeader({ alg: 'RS256', kid: 'w1' })
    .setIssuer('https://team-test.cloudflareaccess.com').setAudience('test-aud').setIssuedAt().setExpirationTime('1h').sign(privateKey);
  cookie = `CF_Authorization=${jwt}`;
});

const page = (path: string, withCookie = true) =>
  SELF.fetch(`https://jreader.example.com${path}`, { headers: withCookie ? { Cookie: cookie } : {} });
const asset = async (p: string) => (await env.ASSETS.fetch(`https://jreader.example.com/core/${p}`)).text();
const MARKER = '<!-- jread-host-head -->';

function hostConfig(html: string) {
  const m = /<script type="application\/json" id="jread-host-config">(.*?)<\/script>/.exec(html);
  return m ? JSON.parse(m[1]) : null;
}

describe('頁面', () => {
  const cases: [string, string, 'feed' | 'article' | 'panel'][] = [
    ['/', 'reader/reader.html', 'feed'],
    ['/core/reader/reader.html?tab=later', 'reader/reader.html', 'feed'],
    ['/core/reader/article.html?id=abc&tab=new', 'reader/article.html', 'article'],
    ['/core/popup/popup.html?panel=1', 'popup/popup.html', 'panel'],
  ];

  for (const [path, tplPath, kind] of cases) {
    it(`${path}：模板只在標記處插入設定，其餘逐字不變；script 清單＝manifest`, async () => {
      const res = await page(path);
      expect(res.status).toBe(200);
      const html = await res.text();
      const tpl = await asset(tplPath);
      const at = tpl.indexOf(MARKER);
      expect(at).toBeGreaterThan(0);
      expect(html.startsWith(tpl.slice(0, at + MARKER.length))).toBe(true);
      expect(html.endsWith(tpl.slice(at + MARKER.length))).toBe(true);

      const manifest = JSON.parse(await asset('core-manifest.json'));
      const base = tplPath.split('/')[0] + '/';
      const srcs = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => new URL(m[1], `https://x/${base}`).pathname.slice(1));
      expect(srcs).toEqual(manifest.pages[kind]);

      expect(hostConfig(html)).toEqual({ contract: 1, coreBase: '/core/', mode: 'private', auth: 'session' });
      expect(html.includes('<base href="/core/reader/">')).toBe(path === '/');
    });
  }

  it('安全標頭：CSP 允許內嵌樣式、只能同源嵌入；不給搜尋引擎收錄', async () => {
    const res = await page('/core/popup/popup.html?panel=1');
    const csp = res.headers.get('Content-Security-Policy')!;
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
  });

  it('host 設定的 JSON 會把 < 跳脫（不能提早結束 <script>）', async () => {
    const html = await (await page('/')).text();
    const raw = /id="jread-host-config">(.*?)<\/script>/.exec(html)![1];
    expect(raw).not.toContain('<');
  });

  it('沒登入：401「請先登入」，不回模板', async () => {
    const res = await page('/', false);
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toContain('請先登入');
    expect(html).not.toContain('jread-host-config');
  });

  // 2026-11-26：網頁版點「圖卡」只閃一下：/core/reader/*.html 先進 Worker，textshot.html 不在 pageFor 名單 → 404
  it('web core 自帶的獨立頁面（core-manifest.json assets 裡的 .html，例：圖卡頁）：原樣回、套 CSP、要登入', async () => {
    const manifest = JSON.parse(await asset('core-manifest.json'));
    expect(manifest.assets).toContain('reader/textshot.html');
    const res = await page('/core/reader/textshot.html');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(await asset('reader/textshot.html'));
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'");
    expect((await page('/core/reader/textshot.html', false)).status).toBe(401);
  });

  it('分頁圖示：每種頁面都掛同一行、網址帶 web core 版號（換圖示後瀏覽器才會重抓）', async () => {
    const ver = JSON.parse(await asset('core-manifest.json')).version as string;
    const link = `<link rel="icon" type="image/png" href="/core/assets/icons/icon-32.png?v=${ver}">`;
    expect(ver).toMatch(/^\d+\.\d+\.\d+$/);
    expect(await (await page('/')).text()).toContain(link);
    expect(await (await page('/dashboard')).text()).toContain(link);
    // 分享網域的「找不到這篇文章」頁、OAuth 同意頁的錯誤頁原本沒掛圖示
    const gone = await SELF.fetch('https://share.jread.test/abcdefghijkl');
    expect(gone.status).toBe(404);
    expect(await gone.text()).toContain(link);
    const oauth = await SELF.fetch('https://jreader.example.com/oauth/authorize', { headers: { Cookie: cookie } });
    expect(await oauth.text()).toContain(link);
    // Safari 喜好項目／iOS 主畫面用的 180px 圖示：每頁都掛、檔案在、是 PNG
    const touch = `<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=${ver}">`;
    expect(await (await page('/')).text()).toContain(link + touch);
    // 根目錄兩個固定檔名都要有（Safari 背景抓圖直接要這兩個路徑）。這裡只驗檔案在靜態檔裡；
    // 「不用登入就拿得到」靠 Static Assets 先於 Worker 回＋Access 略過清單，測試環境驗不到，部署後用 curl 驗
    for (const name of [`apple-touch-icon.png?v=${ver}`, 'apple-touch-icon.png', 'apple-touch-icon-precomposed.png']) {
      const touchImg = await env.ASSETS.fetch(`https://jreader.example.com/${name}`);
      expect(touchImg.status, name).toBe(200);
      const bytes = new Uint8Array(await touchImg.arrayBuffer());
      expect([...bytes.slice(1, 4)].map((c) => String.fromCharCode(c)).join(''), name).toBe('PNG');
      expect(new DataView(bytes.buffer).getUint32(16), name).toBe(180); // IHDR 寬
    }
    // 帶版號的網址仍然拿得到圖
    const img = await env.ASSETS.fetch(`https://jreader.example.com/core/assets/icons/icon-32.png?v=${ver}`);
    expect(img.status).toBe(200);
    expect(img.headers.get('Content-Type')).toContain('image/png');
  });

  it('其他非 API 路徑：404', async () => {
    expect((await page('/nope')).status).toBe(404);
    expect((await page('/core/reader/other.html')).status).toBe(404);
  });
});

describe('本機開發放行（DEV_TRUST_LOCALHOST）', () => {
  const e = (v?: string) => ({ ...env, DEV_TRUST_LOCALHOST: v });
  it('設 true 且打 127.0.0.1 / localhost、沒帶 Authorization：放行', async () => {
    expect(await isAuthorized(new Request('http://127.0.0.1:8787/'), e('true'))).toBe(true);
    expect(await isAuthorized(new Request('http://localhost:8787/api/v3/list/'), e('true'))).toBe(true);
  });
  it('正式網域、沒設、或帶了錯的 token：不放行', async () => {
    expect(await isAuthorized(new Request('https://jreader.example.com/'), e('true'))).toBe(false);
    expect(await isAuthorized(new Request('http://127.0.0.1:8787/'), e(undefined))).toBe(false);
    expect(await isAuthorized(new Request('http://127.0.0.1:8787/', { headers: { Authorization: 'Token wrong' } }), e('true'))).toBe(false);
  });
});
