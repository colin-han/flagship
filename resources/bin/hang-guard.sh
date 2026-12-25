#!/bin/bash
# 卡死守护（TK-564）：主进程之外的独立小进程，检查主进程是否还在响应。
#
# 主进程每 10 秒把「计数 pid 状态」写进 <dataDir>/hang-guard/heartbeat（经异步文件读写，线程池被堵住也会停）。
# 计数连续 STALL 秒不变 = 卡死：先留证（调用栈、内存与交换区、子进程列表），再结束主进程并重新打开 app。
# 不触发：状态为 quit（主动退出）；busy（更新 / 发布，最多宽限 BUSY_MAX 秒）；两轮检查间隔过大（系统休眠 / 刚唤醒，重新计时）。
# WINDOW 秒内最多自动重启 MAX 次，之后只通知。只按 pid 结束主进程，结束前核对启动时间；claude 会话由 claude 守护进程管理，不受影响。
#
# 用法：hang-guard.sh <dataDir> <pid> <App.app 路径 | ->      （- = 未打包，按 FLAGSHIP_HANG_RELAUNCH 重新启动）
# 证据与日志只含数字、进程名与调用栈，不含命令行参数、环境变量、消息内容。
# 兼容 macOS 自带的 bash 3.2；平时每轮只启动一个 sleep。
# 仅测试用：FLAGSHIP_HANG_CLOCK = 时钟文件。时间由测试写进这个文件来推进，每处理完一轮把当时的时间写进 <文件>.done，不等真实时间。
set -uo pipefail

main() {
  DATA_DIR="${1:?缺少 dataDir}"
  PID="${2:?缺少 pid}"
  APP="${3:?缺少 app 路径}"
  POLL="${FLAGSHIP_HANG_POLL_SEC:-15}"
  STALL="${FLAGSHIP_HANG_STALL_SEC:-180}"
  GAP="${FLAGSHIP_HANG_GAP_SEC:-60}"
  BUSY_MAX="${FLAGSHIP_HANG_BUSY_MAX_SEC:-3600}"
  WINDOW="${FLAGSHIP_HANG_WINDOW_SEC:-3600}"
  MAX="${FLAGSHIP_HANG_MAX_RESTARTS:-2}"
  VERIFY="${FLAGSHIP_HANG_VERIFY_SEC:-90}"
  CLOCK="${FLAGSHIP_HANG_CLOCK:-}"
  # 等待子进程时每秒检查几次、每次睡多久；等新实例时每次睡多久
  PER_SEC=5 NAP=0.2 VERIFY_NAP=1
  [ -n "$CLOCK" ] && PER_SEC=50 NAP=0.02 VERIFY_NAP=0.02
  NOW=0
  KEEP=5
  DIR="$DATA_DIR/hang-guard"
  HB="$DIR/heartbeat"
  LOGS="$DATA_DIR/logs"
  LOG="$LOGS/hang-guard.log"
  mkdir -p "$DIR" "$LOGS"
  BASE=$(($(date +%s) - SECONDS))
  STARTED="$(identity)"
  [ -n "$STARTED" ] || exit 0

  now
  local last="" last_change=$NOW prev=$NOW limit
  EVIDENCE="" NOTIFIED=0
  while :; do
    next_round
    kill -0 "$PID" 2>/dev/null || exit 0
    read_beat
    [ "$STATE" = quit ] && exit 0
    [ -n "$OWNER" ] && [ "$OWNER" != "$PID" ] && exit 0 # 已经是另一个实例
    if [ $((NOW - prev)) -gt $((POLL + GAP)) ] || [ "$NOW" -lt "$prev" ]; then
      last_change=$NOW # 系统休眠过（或本进程也没被调度）：重新计时
    fi
    prev=$NOW
    if [ "$BEAT" != "$last" ]; then
      [ -n "$EVIDENCE" ] && log "主进程恢复响应"
      last="$BEAT" last_change=$NOW EVIDENCE="" NOTIFIED=0
      continue
    fi
    limit=$STALL
    [ "$STATE" = busy ] && limit=$BUSY_MAX
    [ $((NOW - last_change)) -ge "$limit" ] || continue
    on_hang "$last" "$last_change"
    now
    prev=$NOW # 留证用掉的时间不算休眠
  done
}

log() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }
# 当前秒数放进 NOW
now() {
  if [ -z "$CLOCK" ]; then NOW=$SECONDS; else read -r NOW 2>/dev/null < "$CLOCK"; fi
  return 0
}
# 等到下一轮
next_round() {
  if [ -z "$CLOCK" ]; then
    sleep "$POLL"
    now
    return 0
  fi
  local target=$((NOW + POLL))
  echo "$NOW" > "$CLOCK.done"
  while now && [ "$NOW" -lt "$target" ] && kill -0 "$PID" 2>/dev/null; do sleep "$NAP"; done
}
identity() { LC_ALL=C ps -o lstart= -p "$PID" 2>/dev/null; }

# 读心跳到 BEAT / OWNER / STATE；正好读到写了一半的空文件时保留上一次的值
BEAT="" OWNER="" STATE=""
read_beat() {
  local b="" o="" s=""
  read -r b o s 2>/dev/null < "$HB"
  [ -n "$s" ] && BEAT="$b" OWNER="$o" STATE="$s"
  return 0
}

# 最多运行 $1 秒：内存不足时系统命令也可能很慢
limited() {
  local left=$(($1 * PER_SEC)) p
  shift
  "$@" &
  p=$!
  while kill -0 "$p" 2>/dev/null; do
    if [ "$left" -le 0 ]; then
      kill -9 "$p" 2>/dev/null
      break
    fi
    sleep "$NAP"
    left=$((left - 1))
  done
  wait "$p" 2>/dev/null
}

notify() {
  log "通知：$1"
  [ "${FLAGSHIP_E2E:-}" = 1 ] && return 0
  limited 10 osascript -e "display notification \"$1\" with title \"Flagship\"" > /dev/null 2>&1
}

# 留证到 logs/hang-<时间>/，只保留最近 KEEP 份
capture() {
  local name d old
  name="hang-$(date '+%Y%m%d-%H%M%S')"
  d="$LOGS/$name"
  mkdir -p "$d" || return 0
  {
    echo "主进程 pid：$PID"
    echo "没有响应：$1 秒"
    echo "进程状态（stat 含 T = 被系统暂停，R = 正在占用 CPU，U = 卡在系统调用）："
    limited 10 ps -o pid,stat,pcpu,rss,etime,comm -p "$PID"
  } > "$d/process.txt" 2>&1
  {
    limited 10 sysctl vm.swapusage kern.memorystatus_vm_pressure_level vm.loadavg
    limited 10 vm_stat
    limited 10 df -h "$DATA_DIR"
  } > "$d/memory.txt" 2>&1
  limited 15 ps -axo pid,ppid,stat,rss,etime,comm > "$d/ps.tmp" 2>/dev/null
  {
    echo "== 主进程的子进程（含更下层）"
    awk -v root="$PID" 'NR == 1 { print; next } { pid[NR] = $1; pp[$1] = $2; line[NR] = $0 }
      END { for (i = 2; i <= NR; i++) { p = pid[i]; n = 0; while (p > 1 && p != root && n++ < 50) p = pp[p]; if (p == root) print line[i] } }' "$d/ps.tmp"
    echo "== 占用内存最多的 25 个进程（rss，KB）"
    sort -k4,4nr "$d/ps.tmp" | head -25
  } > "$d/processes.txt" 2>&1
  rm -f "$d/ps.tmp"
  limited 60 sample "$PID" 3 -file "$d/sample.txt" > /dev/null 2>&1
  EVIDENCE="$name"
  log "已留证：$d"
  for old in $(cd "$LOGS" && ls -d hang-[0-9]* 2>/dev/null | sort -r | tail -n +$((KEEP + 1))); do
    rm -rf "${LOGS:?}/$old"
  done
}

# WINDOW 秒内自动重启过几次（restarts 每行一个时间戳）
recent_restarts() {
  local n=0 t at
  now
  at=$((BASE + NOW))
  if [ -f "$DIR/restarts" ]; then
    while read -r t; do
      case "$t" in '' | *[!0-9]*) continue ;; esac
      [ $((at - t)) -lt "$WINDOW" ] && n=$((n + 1))
    done < "$DIR/restarts"
  fi
  echo "$n"
}

# 重启后的 app 读它，告诉用户何时卡死、停了多久、证据在哪
write_report() {
  now
  printf '{"stalledAt":%s,"detectedAt":%s,"evidence":"%s","restarted":%s}\n' "$1" "$((BASE + NOW))" "$EVIDENCE" "$2" > "$DIR/last-hang.json.tmp" &&
    mv -f "$DIR/last-hang.json.tmp" "$DIR/last-hang.json"
}

# 主进程直接启动的 Monitor 脚本（bash <dataDir>/…，各自独立进程组）：主进程被强制结束后没人管它们，重启后会重复运行
monitor_scripts() {
  ps -axo pid=,ppid=,pgid=,command= 2>/dev/null | FL_MARK="bash $DATA_DIR/" awk -v root="$PID" '$2 == root && $1 == $3 && index($0, ENVIRON["FL_MARK"]) { print $1 }'
}

relaunch() {
  if [ "$APP" != - ]; then
    # 上次是被强制结束的：不让系统弹「重新打开窗口」的确认框
    limited 30 open "$APP" --args -ApplePersistenceIgnoreState YES
  else
    local cmd=() part
    while IFS= read -r part; do [ -n "$part" ] && cmd+=("$part"); done <<< "${FLAGSHIP_HANG_RELAUNCH:-}"
    [ "${#cmd[@]}" -gt 0 ] || return 0
    "${cmd[@]}" < /dev/null > /dev/null 2>&1 &
  fi
}

on_hang() {
  local beat="$1" since="$2" stalled i try scripts p
  stalled=$((BASE + since))
  if [ -z "$EVIDENCE" ]; then
    log "主进程 ${PID} 已 $((NOW - since)) 秒没有响应"
    capture "$((NOW - since))"
  fi
  # 留证要几秒：动手前再确认一次仍是同一个进程、仍没有响应、也不是在退出 / 更新
  read_beat
  if [ "$BEAT" != "$beat" ] || [ "$STATE" = quit ]; then return 0; fi
  if [ "$(identity)" != "$STARTED" ]; then
    log "pid ${PID} 已不是原来的主进程，不处理"
    exit 0
  fi
  if [ "$(recent_restarts)" -ge "$MAX" ]; then
    if [ "$NOTIFIED" = 0 ]; then
      NOTIFIED=1
      write_report "$stalled" false
      notify "Flagship 又没有响应了。短时间内已自动重启 ${MAX} 次，这次不再自动重启，请手动处理。"
    fi
    return 0
  fi
  now
  echo "$((BASE + NOW))" >> "$DIR/restarts"
  tail -n 20 "$DIR/restarts" > "$DIR/restarts.tmp" && mv -f "$DIR/restarts.tmp" "$DIR/restarts"
  write_report "$stalled" true
  log "结束主进程 ${PID} 并重新启动"
  scripts="$(monitor_scripts)"
  kill -9 "$PID" 2>/dev/null
  i=0
  while kill -0 "$PID" 2>/dev/null && [ "$i" -lt $((10 * PER_SEC)) ]; do
    sleep "$NAP"
    i=$((i + 1))
  done
  if kill -0 "$PID" 2>/dev/null; then
    notify "Flagship 没有响应，也无法结束，请重启电脑。"
    exit 0
  fi
  for p in $scripts; do kill -TERM -- "-$p" 2>/dev/null; done
  for try in 1 2; do
    relaunch
    i=0
    while [ "$i" -lt "$VERIFY" ]; do
      sleep "$VERIFY_NAP"
      i=$((i + 1))
      read_beat
      if [ "$OWNER" != "$PID" ]; then
        log "已重新启动（新 pid ${OWNER}）"
        exit 0
      fi
    done
    log "第 ${try} 次重新启动后没有等到新实例"
  done
  notify "Flagship 没有响应，已结束，但没能自动重新打开，请手动打开。"
  exit 0
}

main "$@"
exit 0
