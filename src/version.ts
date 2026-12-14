// GET /api/v1/version：線上跑的是哪一版（SPEC §3、docs/deploy-runbook.md「部署流程」）
//
// 每一項都從它真正的來源讀，不另外存一份會忘記改的版號：
//   - commit / versionId / deployedAt：Cloudflare version metadata binding。commit 是 `npm run deploy`
//     用 `wrangler deploy --tag <commit>` 帶上去的；不是走那支腳本部署的（或本機）就是 null
//   - webCore：public/core/core-manifest.json（tools/sync-jread.sh 解出來的）
//   - migration：D1 的 d1_migrations 表（wrangler migrations apply 寫的），最後一個套用的檔名

import { json, type Env } from './util';

export async function version(req: Request, env: Env): Promise<Response> {
  const meta = env.CF_VERSION_METADATA;
  let webCore: string | null = null;
  try {
    const res = await env.ASSETS.fetch(new Request(new URL('/core/core-manifest.json', req.url), { method: 'GET' }));
    if (res.ok) webCore = ((await res.json()) as { version?: string }).version ?? null;
  } catch {}
  let migration: string | null = null;
  try {
    migration = (await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1').first<string>('name')) ?? null;
  } catch {}
  return json({
    commit: meta?.tag || null,
    versionId: meta?.id || null,
    deployedAt: meta?.timestamp || null,
    webCore,
    migration,
  });
}
