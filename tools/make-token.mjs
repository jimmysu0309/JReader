#!/usr/bin/env node
// 產生 JReader API token 與它的 SHA-256。
//
//   node tools/make-token.mjs                         印出 token 與雜湊（本機第一次設定用）
//   node tools/make-token.mjs --write .env.production 不印 token：把 JREADER_TOKEN、API_TOKEN_HASH 寫進（或換掉）
//                                                     那個檔案的同名兩行，權限設 600。換正式 token 用（deploy-runbook §11）
//
// token 填進 JRead options 的「JReader token」；雜湊設成 Worker secret：
//   本機：寫進 .dev.vars 的 API_TOKEN_HASH
//   正式：npx wrangler secret put API_TOKEN_HASH -c wrangler.production.jsonc
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const token = randomBytes(24).toString('base64url');
const hash = createHash('sha256').update(token).digest('hex');

const i = process.argv.indexOf('--write');
if (i === -1) {
  console.log(`token:          ${token}`);
  console.log(`API_TOKEN_HASH: ${hash}`);
} else {
  const file = process.argv[i + 1];
  if (!file) { console.error('用法：--write <檔案>'); process.exit(1); }
  let s = existsSync(file) ? readFileSync(file, 'utf8') : '';
  for (const [k, v] of [['JREADER_TOKEN', token], ['API_TOKEN_HASH', hash]]) {
    const re = new RegExp(`^${k}=.*$`, 'm');
    s = re.test(s) ? s.replace(re, `${k}=${v}`) : `${s}${s && !s.endsWith('\n') ? '\n' : ''}${k}=${v}\n`;
  }
  writeFileSync(file, s);
  chmodSync(file, 0o600);
  console.log(`已把新的 JREADER_TOKEN、API_TOKEN_HASH 寫進 ${file}（token 不印出）`);
}
