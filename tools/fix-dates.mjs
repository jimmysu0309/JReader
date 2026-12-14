#!/usr/bin/env node
// 修 Readwise 匯入的錯發布日期（2026-11-25，BIOS monthly 山知道那篇：原站 2016、Readwise 給 2023）
//
//   node tools/fix-dates.mjs scan            找出「發布日期比存入日期晚 30 天以上」的文章，逐篇重抓原文找日期，
//                                            結果寫到 out/fix-dates-<時間>.json，不改資料
//   node tools/fix-dates.mjs retry <檔案>    把 scan 結果裡被擋（429）或逾時的重抓一次，一篇一篇、每篇間隔 5 秒，改寫同一個檔
//   node tools/fix-dates.mjs apply <檔案>    照 scan 的結果寫進正式環境（規則見 decide）
//
// 日期解析和伺服器抓網頁用同一份 src/published-date.ts（Node 22 直接讀 .ts）。
// 只下載網頁這段是本工具自己的：fetch-article.ts 的 download 綁著 Workers 環境，而且這裡要從本機抓
// （舊中文站常是 Big5，所以也看 <meta charset>）。
// 讀寫正式環境 D1 走 wrangler d1 execute --remote -c wrangler.production.jsonc（要已 wrangler login）。
// 寫入不動 updated_at：不讓這兩百篇跳到 Inbox / Later 最上面。
// apply 有防呆：只改 published_date 還是 scan 當時那個值的文章；scan 檔本身就是還原紀錄（old 欄位）。

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { findPublishedDate } from '../src/published-date.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'out');
const GAP_DAYS = 30;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

function d1(args) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'jreader', '--remote', '-c', 'wrangler.production.jsonc', '--json', ...args],
    { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  // --file 時 wrangler 會先印上傳進度才印 JSON，從第一個 '[' 開始解析
  return JSON.parse(out.slice(out.indexOf('[')));
}

async function download(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', 'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8' },
    redirect: 'follow', signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP_${res.status}`);
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (type && !type.includes('html') && !type.includes('xml')) throw new Error('NOT_HTML');
  const buf = Buffer.from(await res.arrayBuffer());
  const head = buf.subarray(0, 4096).toString('latin1');
  const charset = /charset=([\w-]+)/.exec(type)?.[1] || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] || 'utf-8';
  try { return new TextDecoder(charset).decode(buf); } catch { return new TextDecoder().decode(buf); }
}

async function check(r) {
  let found = null, reason = null;
  try {
    found = findPublishedDate(parseHTML(await download(r.url)).document);
    if (!found) reason = 'NO_DATE';
    // 原站給的日期還是比存入晚很多：也不可信（多半是改版後的日期），當作找不到
    else if ((Date.parse(found) - Date.parse(r.created_at.slice(0, 10))) / 86_400_000 > GAP_DAYS) { reason = `STILL_LATE(${found})`; found = null; }
  } catch (e) { reason = e.name === 'TimeoutError' ? 'TIMEOUT' : String(e.cause?.code || e.message); }
  return { found, reason };
}

async function retry(file) {
  const results = JSON.parse(readFileSync(file, 'utf8'));
  const todo = results.filter((r) => /^(HTTP_429|HTTP_5\d\d|TIMEOUT|UND_ERR_CONNECT_TIMEOUT)$/.test(r.reason || ''));
  console.log(`重抓 ${todo.length} 篇（每篇間隔 5 秒）`);
  for (const r of todo) {
    const { found, reason } = await check({ url: r.url, created_at: r.saved });
    r.new = found; r.reason = reason;
    console.log(`  ${found || reason}  ${r.url}`);
    await new Promise((ok) => setTimeout(ok, 5000));
  }
  writeFileSync(file, JSON.stringify(results, null, 1));
}

async function scan() {
  const rows = d1(['--command', `SELECT id, url, title, created_at, published_date FROM documents
    WHERE deleted_at IS NULL AND published_date IS NOT NULL
      AND julianday(substr(published_date,1,10)) - julianday(substr(created_at,1,10)) > ${GAP_DAYS}
    ORDER BY created_at`])[0].results;
  console.log(`候選 ${rows.length} 篇，開始重抓（同時 6 篇）`);
  const results = [];
  let i = 0, done = 0;
  async function worker() {
    while (i < rows.length) {
      const r = rows[i++];
      const { found, reason } = await check(r);
      results.push({ id: r.id, url: r.url, title: r.title, saved: r.created_at.slice(0, 10), old: r.published_date, new: found, reason });
      if (++done % 20 === 0) console.log(`  ${done}/${rows.length}`);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  results.sort((a, b) => a.saved.localeCompare(b.saved));
  mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `fix-dates-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(file, JSON.stringify(results, null, 1));
  const fixed = results.filter((r) => r.new);
  const reasons = {};
  for (const r of results) if (!r.new) { const k = r.reason.replace(/\(.*/, ''); reasons[k] = (reasons[k] || 0) + 1; }
  console.log(`\n找到正確日期 ${fixed.length} 篇、要清空 ${results.length - fixed.length} 篇`);
  console.log('清空的原因：', reasons);
  console.log(`\n結果：${path.relative(ROOT, file)}（確認後跑 node tools/fix-dates.mjs apply ${path.relative(ROOT, file)}）`);
}

// scan 結果 → 要寫的值：
// - 原站有日期就以原站為準：STILL_LATE 的也用原站日期；跟現有值一樣就不動
// - 抓到 YYYY-01-01 當成網站預設值（天空部落給 1997-01-01），算沒有日期
// - 其他抓不到的清空
function decide(r) {
  let v = r.new ?? /^STILL_LATE\((.+)\)$/.exec(r.reason || '')?.[1] ?? null;
  if (v && v.endsWith('-01-01')) v = null;
  return v;
}

function apply(file) {
  const plan = JSON.parse(readFileSync(file, 'utf8'))
    .map((r) => ({ ...r, new: decide(r) }))
    .filter((r) => r.new !== String(r.old).slice(0, 10));
  const q = (v) => (v === null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
  const sql = plan.map((r) => `UPDATE documents SET published_date = ${q(r.new)} WHERE id = ${q(r.id)} AND published_date = ${q(r.old)};`).join('\n');
  const sqlFile = file.replace(/\.json$/, '.sql');
  writeFileSync(sqlFile, sql + '\n');
  const res = d1(['--file', sqlFile]);
  const changes = res.reduce((n, x) => n + (x.meta?.changes || 0), 0);
  console.log(`已寫入：${plan.length} 筆指令、實際改了 ${changes} 篇（改 ${plan.filter((r) => r.new).length}、清空 ${plan.filter((r) => !r.new).length}）`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'scan') await scan();
else if (cmd === 'retry' && arg) await retry(path.resolve(arg));
else if (cmd === 'apply' && arg) apply(path.resolve(arg));
else { console.error('用法：node tools/fix-dates.mjs scan | retry <檔> | apply <out/fix-dates-….json>'); process.exit(1); }
