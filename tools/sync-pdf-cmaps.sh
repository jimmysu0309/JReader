#!/usr/bin/env bash
# 把 pdf.js 的字碼表（.bcmap）複製到 public/pdf-cmaps/（src/pdf.ts 抽舊式中日韓 PDF 的文字要讀）。
# 來源是 devDependency pdfjs-dist；升級 unpdf / pdfjs-dist 後重跑一次。原地同步、不整個刪掉重建（同 sync-jread.sh：
# 專案在 iCloud 同步的資料夾底下）
set -euo pipefail
cd "$(dirname "$0")/.."
src=node_modules/pdfjs-dist/cmaps
[ -d "$src" ] || { echo "找不到 $src，先 npm install" >&2; exit 1; }
mkdir -p public/pdf-cmaps
rtmp=$(mktemp -d)
trap 'rm -rf "$rtmp"' EXIT
rsync -a --delete --checksum --temp-dir="$rtmp" --include='*.bcmap' --include='LICENSE' --exclude='*' "$src"/ public/pdf-cmaps/
echo "已同步 $(ls public/pdf-cmaps/*.bcmap | wc -l | tr -d ' ') 個字碼表到 public/pdf-cmaps"
