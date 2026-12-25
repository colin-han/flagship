#!/usr/bin/env bash
# 更新守护：app 重启切换到新版本后，等待新版本写出 <dataDir>/launch-ok（内容为新提交）。
# 超时仍没有：先抄一份启动日志末尾进本日志，然后弹系统确认框（osascript，不依赖新版本主进程）让用户选
# 「继续等待」或「回滚到上一版」；弹框期间照常盯 launch-ok，出现了就关框按成功收尾。
# 选回滚 / 按 Esc / 无人应答 / osascript 不可用或失败 / FLAGSHIP_E2E=1 / FLAGSHIP_WATCHDOG_NO_PROMPT=1：
# 走原有回滚流程（杀新 app、用备份恢复并重新打开，写 <dataDir>/update-failed.json，reason 区分路径）。
# 「继续等待」最多连续 3 次（每次再等 EXTRA_WAIT 秒），仍未启动则自动回滚。
# 由 app 在重启前以 detached 子进程启动（app 退出后继续运行）。
#
# 用法：bash scripts/update-watchdog.sh <dataDir> <commit> <appPath> <prevPath> [<timeoutSec>=90]
# 仅测试用：FLAGSHIP_WATCHDOG_PROMPT_TIMEOUT_SEC（确认框无人应答时限，默认 120）、
#          FLAGSHIP_WATCHDOG_EXTRA_WAIT_SEC（继续等待的时长，默认 300）、FLAGSHIP_WATCHDOG_POLL_SEC（轮询间隔，默认 2）、
#          FLAGSHIP_WATCHDOG_NAP_SEC（每轮实际睡多久，默认等于轮询间隔；等待时长按轮数累计，调小它只是跑得快，经过的轮数不变）。
set -uo pipefail

DATA_DIR="${1:?缺少 dataDir}"
COMMIT="${2:?缺少 commit}"
APP="${3:?缺少 appPath}"
PREV="${4:?缺少 prevPath}"
TIMEOUT="${5:-90}"
PROMPT_TIMEOUT="${FLAGSHIP_WATCHDOG_PROMPT_TIMEOUT_SEC:-120}"
EXTRA_WAIT="${FLAGSHIP_WATCHDOG_EXTRA_WAIT_SEC:-300}"
POLL="${FLAGSHIP_WATCHDOG_POLL_SEC:-2}"
NAP="${FLAGSHIP_WATCHDOG_NAP_SEC:-$POLL}"
LOG="$DATA_DIR/logs/update-watchdog.log"
mkdir -p "$DATA_DIR/logs"
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "$LOG"; }

check_launch() { [ -f "$DATA_DIR/launch-ok" ] && [ "$(tr -d '[:space:]' < "$DATA_DIR/launch-ok")" = "$COMMIT" ]; }

waited_total=0
# 在 $1 秒内每 POLL 秒盯一次 launch-ok；出现立即返回 0
watch_window() {
  local waited=0
  while [ "$waited" -lt "$1" ]; do
    if check_launch; then return 0; fi
    sleep "$NAP"
    waited=$((waited + POLL))
    waited_total=$((waited_total + POLL))
  done
  check_launch && return 0
  return 1
}

# 是否具备弹确认框的条件（e2e / 显式关闭 / 没有 osascript / 非图形登录会话都不弹）
can_prompt() {
  [ "${FLAGSHIP_E2E:-}" = "1" ] && return 1
  [ "${FLAGSHIP_WATCHDOG_NO_PROMPT:-}" = "1" ] && return 1
  command -v osascript >/dev/null 2>&1 || return 1
  [ "$(launchctl managername 2>/dev/null)" = "Aqua" ] || return 1
  return 0
}

# AppleScript 字符串里的值：转义 \ 与 "
esc_as() { printf '%s\n' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

# 回滚（与旧版行为一致：杀新 app → 恢复备份 → 写 update-failed.json → 重新打开）
rollback() {
  local reason="$1"
  log "回滚：$reason"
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
  printf '{"commit":"%s","reason":"%s","at":"%s"}\n' "$COMMIT" "$reason" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$DATA_DIR/update-failed.json"
  log "已回滚到上一版，重新打开"
  open "$APP"
}

log "开始守护：等待新版本 $COMMIT 启动（超时 ${TIMEOUT}s）"
if watch_window "$TIMEOUT"; then
  log "新版本已启动成功，守护结束"
  exit 0
fi

# 现场记录：把最新一份启动日志的末尾抄进守护日志，并取出最后一条阶段标记给确认框
STAGE_MARK=""
NEWEST_LOG=$(ls -t "$DATA_DIR"/logs/startup-*.log 2>/dev/null | head -n 1)
if [ -n "$NEWEST_LOG" ] && [ -f "$NEWEST_LOG" ]; then
  log "新版本启动日志末尾（${NEWEST_LOG##*/}，最近 30 行）："
  tail -n 30 "$NEWEST_LOG" | sed 's/^/  /' >> "$LOG"
  STAGE_MARK=$(grep -E '^\+[0-9]+ms' "$NEWEST_LOG" | tail -n 1)
fi
[ -n "$STAGE_MARK" ] || STAGE_MARK="（启动日志里没有阶段标记）"
SHORT_COMMIT=$(printf '%s' "$COMMIT" | cut -c 1-7)

if ! can_prompt; then
  log "当前环境不弹确认框（E2E / FLAGSHIP_WATCHDOG_NO_PROMPT / 无 osascript / 非图形会话），直接回滚"
  rollback "启动超时（不弹确认框的环境），自动回滚"
  exit 0
fi

DIALOG="display dialog \"新版本 $(esc_as "$SHORT_COMMIT") 在 ${TIMEOUT} 秒内没有完成启动；当前停在这一步：$(esc_as "$STAGE_MARK")。详情见 logs/ 目录下的启动日志。要继续等待还是回滚到上一版？\" with title \"Flagship\" buttons {\"继续等待\",\"回滚到上一版\"} default button \"回滚到上一版\" giving up after ${PROMPT_TIMEOUT}"

attempts=0
while [ "$attempts" -lt 3 ]; do
  attempts=$((attempts + 1))
  ANSWER_FILE="$DATA_DIR/logs/.watchdog-dialog.$$"
  rm -f "$ANSWER_FILE"
  log "第 ${attempts} 次弹确认框（${PROMPT_TIMEOUT}s 无人应答按回滚处理）"
  osascript -e "$DIALOG" >"$ANSWER_FILE" 2>&1 &
  DLG_PID=$!
  pwait=0
  while kill -0 "$DLG_PID" 2>/dev/null && [ "$pwait" -lt "$PROMPT_TIMEOUT" ]; do
    if check_launch; then
      kill "$DLG_PID" 2>/dev/null || true
      wait "$DLG_PID" 2>/dev/null || true
      rm -f "$ANSWER_FILE"
      log "弹框期间新版本写出 launch-ok，关闭确认框"
      log "新版本已启动成功（共等待 ${waited_total}s），守护结束"
      exit 0
    fi
    sleep "$NAP"
    pwait=$((pwait + POLL))
    waited_total=$((waited_total + POLL))
  done
  if check_launch; then
    kill "$DLG_PID" 2>/dev/null || true
    wait "$DLG_PID" 2>/dev/null || true
    rm -f "$ANSWER_FILE"
    log "新版本已启动成功（共等待 ${waited_total}s），守护结束"
    exit 0
  fi
  if kill -0 "$DLG_PID" 2>/dev/null; then
    # 超时无人应答：按 pid 结束弹框（默认保护：回滚）
    kill "$DLG_PID" 2>/dev/null || true
    wait "$DLG_PID" 2>/dev/null || true
    rm -f "$ANSWER_FILE"
    rollback "启动超时，确认框无人应答，自动回滚"
    exit 0
  fi
  ANSWER=$(cat "$ANSWER_FILE" 2>/dev/null)
  rm -f "$ANSWER_FILE"
  if printf '%s' "$ANSWER" | grep -q '继续等待'; then
    log "用户选择继续等待（第 ${attempts} 次），再等 ${EXTRA_WAIT}s"
    if watch_window "$EXTRA_WAIT"; then
      log "继续等待后启动成功（共等待 ${waited_total}s），守护结束"
      exit 0
    fi
    log "继续等待 ${EXTRA_WAIT}s 后仍未启动"
  else
    if printf '%s' "$ANSWER" | grep -q '回滚'; then
      rollback "启动超时，用户选择回滚（已等待 ${waited_total}s）"
    else
      # osascript 失败 / 按 Esc / 输出不是预期的按钮名：等同无人应答
      rollback "启动超时，确认框无人应答，自动回滚"
    fi
    exit 0
  fi
done
rollback "启动超时，继续等待 3 次后仍未启动，自动回滚"
exit 0
