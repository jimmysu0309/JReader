// GET /api/v1/version（src/version.ts）
// 驗：要認證；回傳形狀；webCore 等於 public/core/core-manifest.json 的版號；migration 是 migrations/ 最後一個檔
// 不驗：commit / versionId / deployedAt 的實際值（Cloudflare version metadata 只有正式部署才有意義，
//       部署後由 tools/deploy.sh 打正式環境比對 commit）

import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import manifest from '../public/core/core-manifest.json';
import { api } from './helpers';

describe('GET /api/v1/version', () => {
  it('沒帶 token 401', async () => {
    const res = await api('/api/v1/version', { token: null });
    expect(res.status).toBe(401);
  });

  it('回傳 web core 版號與最後一個 migration', async () => {
    const res = await api('/api/v1/version');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['commit', 'deployedAt', 'migration', 'versionId', 'webCore']);
    expect(body.webCore).toBe(manifest.version);
    const last = env.TEST_MIGRATIONS.map((m) => m.name).sort().at(-1);
    expect(body.migration).toBe(last);
  });
});
