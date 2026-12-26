#!/usr/bin/env node
// 替既有文章算語意搜尋的向量（src/semantic.ts）
//
//   node tools/embed-all.mjs           替還沒算過的文章排工作，然後每 30 秒回報進度，直到連續 3 次沒變化
//   node tools/embed-all.mjs status    只看目前進度
//   node tools/embed-all.mjs redo      全部重算（換模型、改切段方式時用）
//   node tools/embed-all.mjs --after <文件 id>   排工作中斷時，從那個 id 之後接著排（避免已排的重排、多算一次）
//
// 新存的文章不用跑這支：存檔時就會自動排工作。這支給「語意搜尋上線前就在的文章」，以及從備份還原後
// （向量不在備份裡，還原後全部當作還沒算）。可以重跑：已算過的不會重算（redo 除外）。
// 費用：全部 6.5K 篇約 25M token，Workers AI 約 $0.3（docs/mcp-plan.md §5.1）
// 連線設定從環境變數或專案根目錄 .env 讀：JREADER_URL、JREADER_TOKEN

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
const BASE = (process.env.JREADER_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.JREADER_TOKEN;
if (!BASE || !TOKEN) { console.error('缺 JREADER_URL / JREADER_TOKEN'); process.exit(1); }

// 5xx 重試 3 次（2026-11-25 正式環境補算時遇過一次偶發 500，重打就好）
async function call(p, method = 'GET') {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(BASE + p, { method, headers: { Authorization: `Token ${TOKEN}` } });
    if (res.ok) return res.json();
    const body = await res.text();
    if (res.status >= 500 && attempt < 4) { console.error(`${method} ${p} HTTP ${res.status}，${attempt * 5} 秒後重試`); await new Promise((r) => setTimeout(r, attempt * 5000)); continue; }
    console.error(`${method} ${p} 失敗：HTTP ${res.status} ${body}`);
    process.exit(1);
  }
}
const line = (s) => `算好 ${s.done} 篇（共 ${s.chunks} 段）、還沒算 ${s.pending} 篇`;

const ai = process.argv.indexOf('--after');
const startAfter = ai > 0 ? process.argv[ai + 1] : '';
const mode = ai === 2 ? undefined : process.argv[2];
if (mode !== undefined && mode !== 'status' && mode !== 'redo') { console.error(`不認得的子指令「${mode}」。用法：embed-all.mjs [status|redo] [--after <id>]`); process.exit(2); }
const first = await call('/api/v1/embed/status');
if (!first.enabled) { console.error('伺服器的語意搜尋沒開（沒綁 AI / VECTORIZE）'); process.exit(1); }
if (mode === 'status') { console.log(line(first)); process.exit(0); }

let after = startAfter;
let queued = 0;
while (after !== null) {
  const r = await call(`/api/v1/embed/all?after=${encodeURIComponent(after)}&limit=500${mode === 'redo' ? '&redo=1' : ''}`, 'POST');
  queued += r.queued;
  after = r.next;
}
console.log(`排了 ${queued} 篇`);

let last = '';
let same = 0;
while (same < 3) {
  await new Promise((r) => setTimeout(r, 30_000));
  const s = await call('/api/v1/embed/status');
  const l = line(s);
  console.log(new Date().toLocaleTimeString('zh-TW'), l);
  if (s.pending === 0 && mode !== 'redo') break;
  same = l === last ? same + 1 : 0;
  last = l;
}
