#!/usr/bin/env node
// 既有文章的相對網址補成原文網址（src/store.ts fixDocLinks；2026-12-02：存進來的 HTML 有根相對連結時，內文連結會指到 JReader 自己的網域）
//
//   node tools/fix-links.mjs     替所有有內文的文章排 fix-links 工作（伺服器 Queue 逐篇改 R2 裡的 HTML）
//
// 新存的文章不用跑：storeHtml 存檔時就會補。只改 HTML 裡的網址，不動 updated_at、不重建搜尋索引與向量。
// 可以重跑：已經是絕對網址的不會再改。管理員 token 才能用。
// 連線設定從環境變數或專案根目錄 .env 讀：JREADER_URL、JREADER_TOKEN

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
const BASE = (process.env.JREADER_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.JREADER_TOKEN;
if (!BASE || !TOKEN) { console.error('缺 JREADER_URL / JREADER_TOKEN'); process.exit(1); }

let after = '';
let queued = 0;
while (after !== null) {
  const res = await fetch(`${BASE}/api/v1/links/fix-all?after=${encodeURIComponent(after)}&limit=200`, { method: 'POST', headers: { Authorization: `Token ${TOKEN}` } });
  if (!res.ok) { console.error(`fix-all 失敗：HTTP ${res.status} ${await res.text()}`); process.exit(1); }
  const r = await res.json();
  queued += r.queued;
  after = r.next;
}
console.log(`已替 ${queued} 篇文章排補網址工作，伺服器會在背景跑完（幾分鐘）`);
