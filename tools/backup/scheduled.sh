#!/bin/bash
# 每天自動跑增量備份（macOS launchd；2026-12-06。原本每週、同日改每天：出事時最多少一天的資料）
#
#   tools/backup/scheduled.sh            launchd 每天 03:00 呼叫：備份一次（那時 Mac 在睡＝醒來後補跑；失敗＝隔天再跑）
#   tools/backup/scheduled.sh run        不看日期，現在就備份一次（手動測）
#   tools/backup/scheduled.sh install    產生 ~/Library/LaunchAgents/app.jread.jreader-backup.plist 並載入
#   tools/backup/scheduled.sh uninstall  卸載並刪掉 plist
#   tools/backup/scheduled.sh status     上次成功時間、排程有沒有載入
#
# 成功的判準：node 結束碼 0，而且這次的 snapshots/<名稱>/manifest.json 存在（工具最後才寫它，沒有＝沒備份完）。
# 失敗、逾時、或超過 WARN_DAYS 天沒有成功 → macOS 通知。成功不通知。
# 伺服器的「備份」頁（/admin/backups）也看得到每次結果：工具自己回報（tools/backup/index.mjs runReporter）。
# 這條驗 X、不驗 Y：只驗「備份工具說它做完了」；備份內容能不能還原要另外演練（restore 到本機空的 JReader）
#
# token 由 index.mjs 從它所在那一份的根目錄 .env 讀（排程那一份在 $APP/.env，權限 600），不寫進 plist。launchd 的環境沒有 PATH，node 用完整路徑

set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LABEL="app.jread.jreader-backup"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
APP="$HOME/Library/Application Support/JReader-backup"   # 排程實際執行的那一份（install 複製過去）
# 備份資料夾跟 index.mjs 讀同一個設定：環境變數優先，其次是這一份根目錄的 .env，都沒有才用預設
DIR="${JREADER_BACKUP_DIR:-}"
[ -z "$DIR" ] && [ -f "$ROOT/.env" ] && DIR="$(sed -n 's/^JREADER_BACKUP_DIR=//p' "$ROOT/.env" | tail -1 | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//')"
DIR="${DIR:-$HOME/JReader-backups}"
LOGS="$DIR/logs"
LAST_OK="$DIR/.last-success"       # 內容：成功時間（epoch 秒）
TIMEOUT_SEC=$((2 * 3600))          # 整次備份的上限；第一次全量約 7GB 也夠
WARN_DAYS=3
NODE="$(command -v node || true)"
for c in /usr/local/bin/node /opt/homebrew/bin/node; do [ -z "$NODE" ] && [ -x "$c" ] && NODE="$c"; done

# 訊息當參數傳給 AppleScript，不拼進程式碼：log 內容裡的引號、反斜線不會讓通知發不出去
notify() { /usr/bin/osascript -e 'on run argv' -e 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Basso"' -e 'end run' "$1" "$2" >/dev/null 2>&1 || true; }
days_since_ok() {
  [ -f "$LAST_OK" ] || { echo 9999; return; }
  echo $(( ( $(date +%s) - $(cat "$LAST_OK") ) / 86400 ))
}

run_backup() {
  mkdir -p "$LOGS"
  local log="$LOGS/$(date +%Y-%m-%d_%H%M%S).log"
  [ -n "$NODE" ] || { echo "找不到 node" > "$log"; notify "JReader 備份失敗" "找不到 node"; return 1; }
  cd "$ROOT" || return 1
  JREADER_BACKUP_SCHEDULED=1 "$NODE" tools/backup/index.mjs backup > "$log" 2>&1 &
  local pid=$!
  # 看門狗：超過上限就中止（macOS 沒有內建 timeout 指令）
  ( sleep "$TIMEOUT_SEC"; kill "$pid" 2>/dev/null && echo "TIMEOUT：超過 $TIMEOUT_SEC 秒，已中止" >> "$log" ) 2>/dev/null &
  local dog=$!
  wait "$pid"; local code=$?
  pkill -P "$dog" 2>/dev/null; kill "$dog" 2>/dev/null; wait "$dog" 2>/dev/null
  local snap; snap="$(sed -n 's/^完成：\([0-9_-]*\).*/\1/p' "$log" | tail -1)"
  if [ "$code" -eq 0 ] && [ -n "$snap" ] && [ -f "$DIR/snapshots/$snap/manifest.json" ]; then
    date +%s > "$LAST_OK"
    echo "OK $snap" >> "$log"
    # 只留最近 60 份 log
    ls -1t "$LOGS"/*.log 2>/dev/null | tail -n +61 | while read -r f; do rm -f "$f"; done
    return 0
  fi
  echo "FAILED（結束碼 ${code}）" >> "$log"
  notify "JReader 備份失敗" "$(tail -2 "$log" | head -1 | cut -c1-120)（log：${log}）"
  return 1
}

case "${1:-auto}" in
  auto)
    # 每天備份；備份成功會順便同步第二份（NAS 上次沒掛載的也在這次補上）
    run_backup
    d=$(days_since_ok)
    if [ "$d" -ge "$WARN_DAYS" ]; then
      if [ "$d" -ge 9999 ]; then notify "JReader 備份" "還沒有成功的自動備份"; else notify "JReader 備份" "已經 $d 天沒有成功的備份"; fi
    fi
    ;;
  run) run_backup; exit $? ;;
  install)
    # launchd 的背景程式讀不到「文件」資料夾（macOS 隱私保護，實測 Operation not permitted），而專案就在「文件」裡。
    # 所以把備份工具（index.mjs 沒有 npm 相依）、這支腳本與連線設定複製到 $APP，排程跑那一份。
    # **兩份是同一份工具的雙實作**：改了 tools/backup/ 或換了 token（.env）都要重跑 install（status 會比對）
    [ "$ROOT" = "$APP" ] && { echo "請從專案裡的 tools/backup/scheduled.sh 執行 install"; exit 2; }
    mkdir -p "$LOGS" "$(dirname "$PLIST")" "$APP/tools/backup"
    cp "$ROOT/tools/backup/index.mjs" "$ROOT/tools/backup/scheduled.sh" "$APP/tools/backup/"
    ( umask 077; grep -E '^(JREADER_URL|JREADER_TOKEN|JREADER_BACKUP_DIR|JREADER_BACKUP_MIRROR)=' "$ROOT/.env" > "$APP/.env" )
    grep -q '^JREADER_TOKEN=' "$APP/.env" || { echo "專案 .env 沒有 JREADER_TOKEN"; exit 1; }
    cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$APP/tools/backup/scheduled.sh</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>
  <key>StandardOutPath</key><string>$LOGS/launchd.out</string>
  <key>StandardErrorPath</key><string>$LOGS/launchd.err</string>
  <!-- 不設 ProcessType=Background：macOS 會壓低背景工作的磁碟 / 網路 I/O 優先權，實測同步到 NAS 只剩每秒 4 個檔（同一支程式在終端機跑是 20 個以上） -->
</dict></plist>
PL
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
    launchctl bootstrap "gui/$(id -u)" "$PLIST" && echo "已載入：${PLIST}（每天 03:00 備份一次）"
    ;;
  uninstall)
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null; rm -f "$PLIST"; rm -rf "$APP"; echo "已卸載" ;;
  status)
    if [ -f "$LAST_OK" ]; then echo "上次成功：$(date -r "$(cat "$LAST_OK")" '+%Y-%m-%d %H:%M')（$(days_since_ok) 天前）"; else echo "還沒有成功的自動備份"; fi
    launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 && echo "排程：已載入" || echo "排程：沒有載入（tools/backup/scheduled.sh install）"
    if [ "$ROOT" != "$APP" ] && [ -d "$APP" ]; then
      same=1
      for f in index.mjs scheduled.sh; do cmp -s "$ROOT/tools/backup/$f" "$APP/tools/backup/$f" || same=0; done
      [ "$(grep -E '^(JREADER_URL|JREADER_TOKEN|JREADER_BACKUP_DIR|JREADER_BACKUP_MIRROR)=' "$ROOT/.env")" = "$(cat "$APP/.env")" ] || same=0
      [ "$same" = 1 ] && echo "排程用的那一份：與專案一致" || echo "排程用的那一份：與專案不同，請重跑 tools/backup/scheduled.sh install"
    fi
    ;;
  *) echo "用法：scheduled.sh [auto|run|install|uninstall|status]"; exit 2 ;;
esac
