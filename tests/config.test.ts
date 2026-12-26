// 設定檔的雙實作不能走偏（wrangler.jsonc＝本機 / 測試；wrangler.production.example.jsonc＝正式環境範本）
// 驗：兩份共用的欄位（main、compatibility_*、assets、queues、triggers、limits、version_metadata、observability）逐字相同；
//     範本裡沒有留下任何真實的資源 ID 或網域（只有 REPLACE_… 占位值）；公開的本機設定沒有正式環境的 routes；
//     備份的表清單在伺服器（src/backup.ts）與備份工具（tools/backup/index.mjs）兩邊相同
// 不驗：自己那份 wrangler.production.jsonc（不在版控）、wrangler 真的讀得懂（`wrangler deploy --dry-run` 另外跑）

import { describe, expect, it } from 'vitest';
import localRaw from '../wrangler.jsonc?raw';
import exampleRaw from '../wrangler.production.example.jsonc?raw';
import backupToolRaw from '../tools/backup/index.mjs?raw';
import { TABLES } from '../src/backup';

// JSONC → 物件：拿掉字串外的 // 註解（設定檔裡沒有區塊註解）
function parseJsonc(src: string): Record<string, unknown> {
  let out = '';
  let inStr = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      out += c;
      if (c === '\\') out += src[++i];
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
    } else out += c;
  }
  return JSON.parse(out);
}

const SHARED = ['name', 'main', 'compatibility_date', 'compatibility_flags', 'observability', 'version_metadata', 'assets', 'queues', 'triggers', 'limits'];

describe('wrangler 設定：本機與正式範本', () => {
  const local = parseJsonc(localRaw);
  const example = parseJsonc(exampleRaw);

  it('共用欄位逐字相同', () => {
    for (const k of SHARED) expect(example[k], k).toEqual(local[k]);
  });

  it('範本只有占位值：沒有真實的資源 ID、Access 設定或網域', () => {
    const db = (example.d1_databases as { database_id: string }[])[0];
    expect(db.database_id).toMatch(/^REPLACE_/);
    expect((example.kv_namespaces as { id: string }[])[0].id).toMatch(/^REPLACE_/);
    expect(example.vars).toEqual({ ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '' });
    expect(example.routes).toBeUndefined();
    // 註解裡也不能有：32 碼以上的十六進位、UUID、cloudflareaccess 團隊網域
    expect(exampleRaw).not.toMatch(/[0-9a-f]{32,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9-]+\.cloudflareaccess\.com/);
  });

  it('本機設定不帶正式環境：沒有 env、routes，資源 ID 是全 0', () => {
    expect(local.env).toBeUndefined();
    expect(local.routes).toBeUndefined();
    expect((local.d1_databases as { database_id: string }[])[0].database_id).toMatch(/^[0-]+$/);
    expect(localRaw).not.toMatch(/[1-9a-f][0-9a-f]{31,}|[a-z0-9-]+\.cloudflareaccess\.com/);
  });

  it('備份的表清單：伺服器與備份工具相同（工具是獨立的 .mjs，沒辦法 import 伺服器的常數）', () => {
    const m = backupToolRaw.match(/^const TABLES = (\[[^\]]*\]);/m);
    expect(m).toBeTruthy();
    expect(JSON.parse(m![1].replace(/'/g, '"'))).toEqual([...TABLES]);
  });
});
