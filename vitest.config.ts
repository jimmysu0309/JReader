import { createHash } from 'node:crypto';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export const TEST_TOKEN = 'test-token-0123456789';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            API_TOKEN_HASH: createHash('sha256').update(TEST_TOKEN).digest('hex'),
            ACCESS_TEAM_DOMAIN: 'team-test.cloudflareaccess.com',
            ACCESS_AUD: 'test-aud',
            ACCESS_ALLOWED_EMAILS: 'me@example.com',
            SHARE_HOST: 'share.jread.test', // 分享頁專用網域（tests/share.test.ts）
            GEMINI_KEY_SECRET: 'test-gemini-key-secret', // AI 搜尋：加密各帳號 Gemini key（tests/ai-search.test.ts）
            DEFAULT_THUMB: 'img/0123456789abcdef0123456789abcdef.jpg', // 預設縮圖（tests/readwise-compat.test.ts）
            MIRROR_IMAGES: 'off', // 測試不真的去外面抓圖（tests/images.test.ts 注入 fetchImpl）
          },
        },
      }),
    ],
    test: {
      include: ['tests/*.test.ts'],
      setupFiles: ['./tests/setup.ts'],
    },
  };
});
