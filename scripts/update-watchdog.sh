#!/usr/bin/env bash
# 更新守护：app 重启切换到新版本后，等待新版本写出 <dataDir>/launch-ok（内容为新提交）。
# 超时仍没有，则认为新版本启动失败：杀掉新 app、用备份的上一版恢复并重新打开，写 <dataDir>/update-failed.json。
# 由 app 在重启前以 detached 子进程启动（app 退出后继续运行）。
#
# 用法：bash scripts/update-watchdog.sh <dataDir> <commit> <appPath> <prevPath> [<timeoutSec>=90]
set -uo pipefail

DATA_DIR="${1:?缺少 dataDir}"
COMMIT="${2:?缺少 commit}"
APP="${3:?缺少 appPath}"
PREV="${4:?缺少 prevPath}"
TIMEOUT="${5:-90}"
LOG="$DATA_DIR/logs/update-watchdog.log"
mkdir -p "$DATA_DIR/logs"
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG"; }

log "开始守护：等待新版本 $COMMIT 启动（超时 ${TIMEOUT}s）"
waited=0
while [ "$waited" -lt "$TIMEOUT" ]; do
  if [ -f "$DATA_DIR/launch-ok" ] && [ "$(tr -d '[:space:]' < "$DATA_DIR/launch-ok")" = "$COMMIT" ]; then
    log "新版本已启动成功，守护结束"
    exit 0
  fi
  sleep 2
  waited=$((waited + 2))
done

log "新版本 ${TIMEOUT}s 内未启动成功，开始回滚"
if [ ! -d "$PREV" ]; then
  log "错误：找不到备份 ${PREV}，无法回滚"
  printf '{"commit":"%s","reason":"%s","at":"%s"}\n' "$COMMIT" "启动超时且没有可回滚的备份" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$DATA_DIR/update-failed.json"
  exit 1
fi

# 只杀掉该安装路径下的 Flagship（含启动到一半的新版本）
pkill -f -- "$APP/Contents/MacOS/Flagship" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10; do
  pgrep -f -- "$APP/Contents/MacOS/Flagship" >/dev/null 2>&1 || break
  sleep 0.5
done
pkill -9 -f -- "$APP/Contents/MacOS/Flagship" 2>/dev/null || true

rm -rf "$APP"
if ! mv "$PREV" "$APP"; then
  log "错误：恢复备份失败"
  printf '{"commit":"%s","reason":"%s","at":"%s"}\n' "$COMMIT" "启动超时，回滚时恢复备份失败" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$DATA_DIR/update-failed.json"
  exit 1
fi
printf '{"commit":"%s","reason":"%s","at":"%s"}\n' "$COMMIT" "启动后 ${TIMEOUT} 秒内未能完成初始化" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$DATA_DIR/update-failed.json"
log "已回滚到上一版，重新打开"
open "$APP"
