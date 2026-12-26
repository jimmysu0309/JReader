#!/usr/bin/env node
// 把既有文章的圖片搬到 R2（src/images.ts）
//
//   node tools/mirror-images.mjs          替所有文章排搬圖工作，然後每 30 秒回報進度，直到連續 3 次沒變化
//   node tools/mirror-images.mjs status   只看目前進度
//
// 新存的文章不用跑這支：存檔時就會自動排搬圖工作。這支是給「搬圖功能上線前就在的文章」（Readwise 匯入的那批）。
// 可以重跑：已搬好的圖不會重抓，失敗的會再試（每張最多 3 次）。
// 連線設定從環境變數或專案根目錄 .env 讀：JREADER_URL、JREADER_TOKEN

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
const BASE = (process.env.JREADER_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.JREADER_TOKEN;
if (!BASE || !TOKEN) { console.error('缺 JREADER_URL / JREADER_TOKEN'); process.exit(1); }

async function call(p, method = 'GET') {
  const res = await fetch(BASE + p, { method, headers: { Authorization: `Token ${TOKEN}` } });
  if (!res.ok) { console.error(`${method} ${p} 失敗：HTTP ${res.status} ${await res.text()}`); process.exit(1); }
  return res.json();
}
const mb = (n) => `${(n / 1024 / 1024).toFixed(0)}M`;
const line = (s) => `搬好 ${s.ready} 張（${mb(s.bytes)}）、失敗 ${s.failed} 張（其中 ${s.given_up} 張已試滿 3 次不再試）`;

if (process.argv[2] !== undefined && process.argv[2] !== 'status') { console.error(`不認得的子指令「${process.argv[2]}」。用法：mirror-images.mjs [status]`); process.exit(2); }
if (process.argv[2] === 'status') {
  console.log(line(await call('/api/v1/images/status')));
  process.exit(0);
}

let after = '';
let queued = 0;
while (after !== null) {
  const r = await call(`/api/v1/images/mirror-all?after=${encodeURIComponent(after)}&limit=200`, 'POST');
  queued += r.queued;
  after = r.next;
}
console.log(`已替 ${queued} 篇文章排搬圖工作，開始等進度（Ctrl+C 可離開，工作會在伺服器繼續跑）`);

let last = '';
let still = 0;
const t0 = Date.now();
while (still < 3) {
  await new Promise((r) => setTimeout(r, 30_000));
  const s = await call('/api/v1/images/status');
  const now = line(s);
  const min = ((Date.now() - t0) / 60000).toFixed(0);
  if (now === last) still++; else { still = 0; console.log(`${min} 分：${now}`); }
  last = now;
}
console.log('連續 90 秒沒有變化，應該搬完了：' + last);
