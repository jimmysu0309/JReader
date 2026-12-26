#!/usr/bin/env bash
# 把 JRead 的 web core 解開到 public/core/（SPEC §7）
#
#   tools/sync-jread.sh <版號>           從 ../JRead/dist/jread-web-core-<版號>.zip
#   tools/sync-jread.sh <版號> <zip 路徑>
#
# hostContract 跟 src/web.ts 的 HOST_CONTRACT 對不上就停下來、不動 public/core/。
# 換完跑 npm test；部署另外跑。
set -euo pipefail
cd "$(dirname "$0")/.."

ver="${1:?用法：tools/sync-jread.sh <版號> [zip 路徑]}"
zip="${2:-../JRead/dist/jread-web-core-${ver}.zip}"
[ -f "$zip" ] || { echo "找不到 $zip" >&2; exit 1; }

want=$(sed -n 's/^export const HOST_CONTRACT = \([0-9]*\);.*/\1/p' src/web.ts)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unzip -q "$zip" -d "$tmp"

got=$(node -e 'const m=require(process.argv[1]);process.stdout.write(String(m.hostContract)+" "+m.version)' "$tmp/core-manifest.json")
contract=${got%% *}; zipver=${got#* }
if [ "$contract" != "$want" ]; then
  echo "hostContract 不符：web core 是 $contract，JReader 依據的是 $want。先照 JRead SPEC「Host 合約」改 host，再改 src/web.ts 的 HOST_CONTRACT" >&2
  exit 1
fi
[ "$zipver" = "$ver" ] || { echo "zip 內版號是 $zipver，不是 $ver" >&2; exit 1; }

# 原地同步、不整個刪掉重建：專案在 iCloud 同步的 Documents 底下，刪掉再建同名檔案會讓
# iCloud 產生「styler 3.js」這類衝突副本。--delete 只清掉 public/core 裡來源沒有的檔案
#（public/core 整個由這支腳本產生，沒有手寫檔案）
mkdir -p public/core
chmod -R u+rwX,go+rX "$tmp"
# 暫存檔放 public/ 外面：rsync 預設在目標資料夾寫 .檔名.XXXX 再改名，本機 `wrangler dev` 監看到這種
# 一閃即逝的檔案會 ENOENT 當掉（2026-11-24 實際發生）
rtmp=$(mktemp -d)
trap 'rm -rf "$tmp" "$rtmp"' EXIT
rsync -a --delete --checksum --temp-dir="$rtmp" "$tmp"/ public/core/
# Safari 喜好項目／iOS 主畫面用的 180px 圖示（src/web.ts ICON_LINK）：web core 沒帶，從 JRead 的官網素材複製（只讀不改 JRead）
touch_icon="../JRead/docs/apple-touch-icon.png"   # 相對專案根（上面已經 cd 過去）
if [ -f "$touch_icon" ]; then cp "$touch_icon" public/apple-touch-icon.png; cp "$touch_icon" public/apple-touch-icon-precomposed.png; else echo "注意：找不到 $touch_icon，public/apple-touch-icon*.png 沿用舊的"; fi
echo "已更新 public/core 到 JRead web core $ver（hostContract $contract）"
