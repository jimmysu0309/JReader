#!/usr/bin/env node
// 既有沒封面的文章用內文第一張圖補（src/store.ts fillDocLeadImage；2026-12-09：文中有照片、清單卻是預設縮圖）
//
//   node tools/fill-lead-images.mjs     替所有「沒封面、有內文」的文章排 fill-lead-image 工作（伺服器 Queue 逐篇補 image_url）
//
// 新存的文章不用跑：存檔時就會補（fillLeadImage）。只寫空的 image_url，不動 updated_at。
// 可以重跑：補過的不會再列；內文沒有夠格的圖的維持空的（清單照舊顯示預設縮圖）。管理員 token 才能用。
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
  const res = await fetch(`${BASE}/api/v1/images/fill-lead-all?after=${encodeURIComponent(after)}&limit=200`, { method: 'POST', headers: { Authorization: `Token ${TOKEN}` } });
  if (!res.ok) { console.error(`fill-lead-all 失敗：HTTP ${res.status} ${await res.text()}`); process.exit(1); }
  const r = await res.json();
  queued += r.queued;
  after = r.next;
}
console.log(`已替 ${queued} 篇沒封面的文章排補封面工作，伺服器會在背景跑完（幾分鐘）`);
