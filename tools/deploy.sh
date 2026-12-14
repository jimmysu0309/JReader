#!/usr/bin/env bash
# 部署正式環境（第一次架設見 docs/SETUP.md）
#
#   npm run deploy
#
# 需要：wrangler.production.jsonc（從 wrangler.production.example.jsonc 複製後填好）、
#       .env.production（JREADER_URL＝正式環境網址、JREADER_TOKEN＝API token；部署後拿來確認線上版本）
#
# 1. 工作目錄要乾淨：線上的程式碼一定對得到某個 commit
# 2. 正式環境 D1 不能有還沒套用的 migration（有就停，先另外問過再 apply）
# 3. typecheck＋npm test
# 4. wrangler deploy --tag <commit> --message <commit 標題>：Cloudflare 後台版本清單看得到 commit
# 5. 打正式環境 GET /api/v1/version，commit 與 web core 版號要跟本機一致
# 6. 打本機 git tag deploy-<日期>-<當天第幾次>（不推上遠端：哪天部署了什麼是自己環境的紀錄）
#
# 驗：線上 commit、web core 版號、migration 名稱跟本機一致
# 不驗：網頁版實際畫面、JRead 擴充 / iOS 行為（照 runbook 的驗收另外做）
set -euo pipefail
cd "$(dirname "$0")/.."

CONF=wrangler.production.jsonc
[ -f "$CONF" ] || { echo "找不到 $CONF：先照 docs/SETUP.md 從 wrangler.production.example.jsonc 複製並填好" >&2; exit 1; }
[ -f .env.production ] || { echo "找不到 .env.production：要有 JREADER_URL 與 JREADER_TOKEN 兩行（docs/SETUP.md）" >&2; exit 1; }

if [ -n "$(git status --porcelain)" ]; then
  echo "工作目錄有沒 commit 的改動，先 commit 再部署：" >&2
  git status --short >&2
  exit 1
fi

echo "== 檢查正式環境 migration"
mig=$(npx wrangler d1 migrations list jreader --remote -c "$CONF" 2>&1) || { echo "$mig" >&2; exit 1; }
if ! grep -q "No migrations to apply" <<<"$mig"; then
  echo "$mig" >&2
  echo "正式環境有還沒套用的 migration。先確認後跑 npx wrangler d1 migrations apply jreader --remote -c $CONF，再重跑這支" >&2
  exit 1
fi

echo "== typecheck＋測試"
npm run typecheck
npm test

commit=$(git rev-parse --short=12 HEAD)
# --message 上限 100 字元；用 node 依字元截，避免把中文切成半個位元組
msg=$(git log -1 --format=%s | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write([...s.trim()].slice(0,100).join("")))')

echo "== 部署 $commit「$msg」"
out=$(npx wrangler deploy -c "$CONF" --tag "$commit" --message "$msg" 2>&1 | tee /dev/stderr)
vid=$(sed -n 's/.*Current Version ID: \([0-9a-f-]*\).*/\1/p' <<<"$out")
[ -n "$vid" ] || { echo "抓不到 Version ID，部署可能沒成功" >&2; exit 1; }

echo "== 確認線上版本"
# token 只在子程序裡用，不印出來
check=$(
  set -a; . ./.env.production; set +a
  for i in 1 2 3 4 5 6; do
    body=$(curl -s -H "Authorization: Token $JREADER_TOKEN" "$JREADER_URL/api/v1/version" || true)
    if grep -q "\"$commit\"" <<<"$body"; then echo "$body"; exit 0; fi
    sleep 5
  done
  echo "$body"; exit 1
) || { echo "線上 commit 跟本機（$commit）對不上：$check" >&2; exit 1; }
echo "$check"
want_core=$(node -p 'require("./public/core/core-manifest.json").version')
got_core=$(node -p 'JSON.parse(process.argv[1]).webCore' "$check")
[ "$got_core" = "$want_core" ] || { echo "線上 web core 是 $got_core，本機是 $want_core" >&2; exit 1; }
want_mig=$(ls migrations | sort | tail -1)
got_mig=$(node -p 'JSON.parse(process.argv[1]).migration' "$check")
[ "$got_mig" = "$want_mig" ] || { echo "線上 migration 是 $got_mig，本機最後一個是 $want_mig" >&2; exit 1; }

day=$(date +%Y-%m-%d)
n=1
while git rev-parse -q --verify "refs/tags/deploy-$day-$n" >/dev/null; do n=$((n + 1)); done
tag="deploy-$day-$n"
git tag -a "$tag" -m "Cloudflare version $vid" "$commit"
echo
echo "部署完成：$tag／commit $commit／版本 ${vid:0:8}／web core $got_core／migration $got_mig"
