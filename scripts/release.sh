#!/usr/bin/env bash
# 【维护者专用】发布与推送面向仓库维护者，贡献者不需要运行：
#   - 会向 git remote 列出的全部远端推送 main 与 tag（--no-push 只在本地发布）；
#   - 敏感信息扫描用仓库外的本机清单（FLAGSHIP_SENSITIVE_PATTERNS），没有清单只警告；
#   - 安装包签名见 scripts/sign-mac.sh：没有签名证书时自动回退 ad-hoc 并提示，不会失败；
#   - 没装 Volta 时检查命令改用 PATH 里的 yarn。
# 发布：从 main 建发布临时分支，合并 develop，升版本号，跑全部检查，通过后让 main 快进到发布临时分支并打本地 tag。
# 用法：bash scripts/release.sh [patch|minor|major|<x.y.z>] [--no-sync-develop] [--no-push] [--dry-run] [--allow-test-failures] [--commit <提交>] [--remote <名>]... [--skip-unreachable] [--catch-up]     （默认 patch）
# --skip-unreachable（app 的自动发布用）：fetch / 读 tag 时连不上（网络、超时）的远端跳过，其余照常发布；认证失败、仓库不存在等照旧中止，
#   至少要有一个远端能连上。跳过的远端用本地上次 fetch 的 <远端>/main 版本与本地 tag 算版本号（看不到别处刚发布的版本，版本号可能重复）。
#   网络操作限时 FLAGSHIP_RELEASE_NET_TIMEOUT 秒（默认 60）。
# --catch-up：不发布，只把落后远端的 main 与漏推的版本 tag 补上（记录在 <git 公共目录>/flagship-release-pending；不强推、不推 develop）。
# --commit：发布 develop 上的这个提交（必须是 develop 当前或更早的提交），合并、敏感信息扫描、版本号都以它为准；
#   develop 已有更新的提交时不动 develop，版本号提交留在 main，下一次发布合并时带上。
#
# 全量测试发现的稳定失败还没修好时拒绝发布：app 在 <git 公共目录>/flagship-release-blocked 写入修复任务（每行：fix<TAB>任务号<TAB>说明），修好后删除。
#   文件存在时本脚本在动任何东西之前报错退出（含 --dry-run）；--allow-test-failures 显式跳过（只输出警告）。旧名 flagship-stress-pending / --allow-stress-pending 仍认。
#
# 远端同步与版本号（TK-346）：推送前远端可能已有别处发布的 main / tag（D-58），所以发布前先
#   1. `git fetch --no-tags <远端>` 拉取全部目标远端的分支，并用 `git ls-remote --tags` 读远端 tag 名（不写入本地：本地与远端同名但指向不同的旧 tag 会让 fetch --tags 被拒）（即会推送的远端：--remote 指定的或 git remote 列出的全部；--no-push 时不涉及远端，跳过本步）；
#      fetch 失败直接报错退出（不悄悄跳过——否则版本号会撞 tag、推送会被拒）；
#   2. 版本基准 = 本地 main、各 <远端>/main 上 package.json 版本与本地、各远端所有 v* tag 里的最大 semver，
#      patch / minor / major 在它上面计算；显式 x.y.z 必须大于它；
#   3. 在发布临时分支上先合入各 <远端>/main（没有的跳过；本地 main 的祖先无需处理；领先则快进，分叉则合并提交），再合并 develop。
#      选择“在发布临时分支合入”而不是先快进本地 main：main 只在检查全部通过后才动，任何一步失败都不留下半截状态。
#      合并有冲突就失败退出、main 不动，提示先在 develop 上解决（计划任务的“同步各 remote 到 develop”任务就是做这个的）。
#   合入后各远端 main 都是发布提交的祖先，推送时一律快进。
# --dry-run：只做 fetch、算版本、在临时 worktree 里试合并，输出计划后退出；不改 main / develop / tag / 分支，不跑检查、不推送。
# 敏感信息检查（仓库公开）：fetch 之后、动任何东西之前，用 scripts/sensitive-scan.mjs 扫描即将发布的提交（提交信息 + 新增内容），
#   命中本机敏感词清单（FLAGSHIP_SENSITIVE_PATTERNS，默认 ~/.config/flagship/sensitive-patterns.txt）就中止；清单不存在只警告。--dry-run 也会扫描。
#
# 任一步失败都不会动 main：
#   - 冲突 / 检查失败：保留发布临时分支 release/v<版本> 以便排查（脚本不自动删除，提示删除命令）
#   - main 已在某个 worktree 检出且工作区不干净：拒绝
# push：本脚本是仓库里唯一被授权 push 的地方——发布成功（main 已快进、tag 已打、develop 已同步）之后，
#   默认推送到 `git remote` 列出的全部远端（按名字排序逐个推）：每个远端先 git push <remote> main:main，再 git push <remote> refs/tags/v<版本>
#   （不加 --force / -u，不改 git 配置，不推 develop）。远端 main 不是本地 main 的祖先（远端被别人更新过）时该远端拒绝，绝不强推。
#   某个远端失败不影响其他远端（继续推完）；只要有远端失败，整体 FLAGSHIP_PUSH=failed，不回滚本地发布，
#   以退出码 3 结束并逐个远端提示重试命令。没有任何远端则 skipped。
#   --remote <名> 可重复，只推这些远端；指定的远端不存在则在发布开始前报错退出。--no-push 或 FLAGSHIP_RELEASE_PUSH=0 跳过推送。
# develop 只会被"快进"（绝不产生新提交）：
#   1. 发布临时分支合并 develop 得到合并提交 M 后（升版本号与检查之前）：develop 快进到 M，
#      发布期间 reviewer 新合并的任务直接建立在 M 之上，不会分叉；
#   2. main 快进并打 tag 之后：develop 再快进到 main（带上升版本号提交），使 develop == main。
#   快进的前提：develop 是目标的祖先；develop 若在某个 worktree 检出，则该目录必须干净且没有 MERGE_HEAD。
#   任一前提不满足就不动 develop，只输出提示（发布本身不受影响，脚本仍以 0 退出）。
#   同步期间创建 <git 公共目录>/flagship-release.lock，reviewer 看到它应暂缓合并；退出时（trap）删除。
#   app 正在写入 Artifact（<git 公共目录>/flagship-artifact.lock，TK-339）时先等它结束（最多 ARTIFACT_LOCK_WAIT 秒，默认 60），仍在则跳过同步。
#   --no-sync-develop 跳过以上两步。
# 脚本结束时输出机器可读行：FLAGSHIP_RELEASED=<版本>（本地发布已完成）、FLAGSHIP_DEVELOP_SYNC=synced|unsynced|skipped（及 _REASON）、
#   FLAGSHIP_PUSH=pushed|skipped|failed（及 _REASON）、FLAGSHIP_PUSH_REMOTES=origin:pushed,github:failed（每个远端的结果，有推送时才输出）。
# 发布前预检本机 C 工具链（cc 能否编译链接空程序，install 要重编原生模块）；失败立即退出并给出提示。
#   FLAGSHIP_RELEASE_SKIP_TOOLCHAIN_CHECK=1 跳过，FLAGSHIP_RELEASE_CC 指定编译器。
# 同名发布临时分支 release/v<版本> 是上次失败的遗留（没有 tag v<版本>即该版本未发布过、未被 worktree 检出）时，自动改名为 release/v<版本>-failed-<时间戳> 留档后重新发布，只保留最近 3 个。
# 测试用：RELEASE_CHECK_COMMANDS 可覆盖检查命令（每行一条，在临时 worktree 中依次执行）。
set -euo pipefail

# 整个脚本包在函数里再调用：bash 会先完整解析函数体再执行，
# 之后 develop 快进（可能改写主工作目录里的本脚本文件）不会影响正在运行的脚本。
# 声明：本脚本支持 --commit（app 的自动发布据此判断；注释里提到不算，TK-692）
RELEASE_SUPPORTS_COMMIT=1
# 声明：本脚本支持 --skip-unreachable 与 --catch-up
RELEASE_SUPPORTS_SKIP_UNREACHABLE=1

main() {

SYNC_DEVELOP=1
PUSH=1
[ "${FLAGSHIP_RELEASE_PUSH:-1}" != "0" ] || PUSH=0
REMOTE_ARGS=()
BUMP=""
DRY_RUN=0
ALLOW_TEST_FAILURES=0
COMMIT=""
SKIP_UNREACHABLE=0
CATCH_UP=0
while [ $# -gt 0 ]; do
  arg="$1"; shift
  case "$arg" in
    --no-sync-develop) SYNC_DEVELOP=0 ;;
    --no-push) PUSH=0 ;;
    --dry-run) DRY_RUN=1 ;;
    --skip-unreachable) SKIP_UNREACHABLE=1 ;;
    --catch-up) CATCH_UP=1 ;;
    # --allow-stress-pending 是旧名，旧版 app 与习惯用法仍可用
    --allow-test-failures|--allow-stress-pending) ALLOW_TEST_FAILURES=1 ;;
    --commit)
      [ $# -gt 0 ] || { echo "[release] 错误：--commit 需要提交号" >&2; exit 1; }
      COMMIT="$1"; shift ;;
    --remote)
      [ $# -gt 0 ] || { echo "[release] 错误：--remote 需要远端名" >&2; exit 1; }
      REMOTE_ARGS+=("$1"); shift ;;
    -*) echo "[release] 错误：未知选项 $arg" >&2; exit 1 ;;
    *) [ -z "$BUMP" ] || { echo "[release] 错误：多余的参数 $arg" >&2; exit 1; }; BUMP="$arg" ;;
  esac
done
BUMP="${BUMP:-patch}"
REPO_ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
g() { git -C "$REPO_ROOT" "$@"; }
die() { echo "[release] 错误：$*" >&2; exit 1; }
info() { echo "[release] $*"; }

# 推送目标远端：--remote 指定的（发布开始前校验存在），否则 git remote 列出的全部（按名字排序）。--no-push 时不检查。
REMOTES=()
if [ "$PUSH" = 1 ]; then
  if [ "${#REMOTE_ARGS[@]}" -gt 0 ]; then
    for r in "${REMOTE_ARGS[@]}"; do
      g remote get-url "$r" >/dev/null 2>&1 || die "远端 $r 不存在（--remote），请检查名字；可用远端：$(g remote | sort | tr '\n' ' ')"
      case " ${REMOTES[*]+"${REMOTES[*]}"} " in *" $r "*) ;; *) REMOTES+=("$r") ;; esac
    done
  else
    while IFS= read -r r; do [ -z "$r" ] || REMOTES+=("$r"); done < <(g remote | LC_ALL=C sort)
  fi
fi

# Volta 不是必需：装了就用 `volta run yarn`，没装就用 PATH 里的 yarn。
if command -v volta >/dev/null 2>&1; then YARN_CMD="volta run yarn"; else YARN_CMD="yarn"; fi
# node 同理（本机看板 TK-71）：agent 会话是经 volta 拉起的，环境里带着 volta 的递归保护变量
# _VOLTA_TOOL_RECURSION，此时裸 `node` 解析不到项目 pin、本机又没有默认 runtime，会报「Node is not available」；
# 必须走 `volta run node`（按当前目录项目的 pin 选版本，本仓库 pin node 22.16.0）。没有 volta 时才用 PATH 里的 node。
if command -v volta >/dev/null 2>&1; then NODE_CMD="volta run node"; else NODE_CMD="node"; fi
DEFAULT_CHECKS="$YARN_CMD install --immutable
$YARN_CMD lint
$YARN_CMD typecheck
$YARN_CMD test
$YARN_CMD build"
CHECKS="${RELEASE_CHECK_COMMANDS:-$DEFAULT_CHECKS}"

GIT_COMMON="$(g rev-parse --path-format=absolute --git-common-dir)"
# --- 网络与补推 ---
# 漏推记录（每行：远端<TAB>版本 tag）：推送前记下，推成功才删，所以只会补推本地发布过的版本 tag
PENDING_FILE="$GIT_COMMON/flagship-release-pending"
NET_TIMEOUT="${FLAGSHIP_RELEASE_NET_TIMEOUT:-60}"
if [ "$SKIP_UNREACHABLE" = 1 ]; then
  # 无人值守：不等交互，连接限时
  export GIT_TERMINAL_PROMPT=0
  export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes -o ConnectTimeout=20}"
fi

# net <输出文件> <git 参数>…：--skip-unreachable 时超过 NET_TIMEOUT 秒结束 git
net() {
  local out="$1" pid killer rc=0
  shift
  if [ "$SKIP_UNREACHABLE" != 1 ]; then git -C "$REPO_ROOT" "$@" >"$out" 2>&1; return $?; fi
  git -C "$REPO_ROOT" "$@" >"$out" 2>&1 &
  pid=$!
  ( s=""; trap '[ -z "$s" ] || kill "$s" 2>/dev/null; exit 0' TERM
    sleep "$NET_TIMEOUT" & s=$!
    wait "$s" && { echo "flagship-net-timeout" >>"$out"; kill "$pid" 2>/dev/null; } ) >/dev/null 2>&1 &
  killer=$!
  wait "$pid" || rc=$?
  kill "$killer" 2>/dev/null || true
  wait "$killer" 2>/dev/null || true
  return "$rc"
}
# 只有网络 / 超时算连不上；认证失败、仓库不存在等不算
unreachable() {
  grep -qiE "flagship-net-timeout|could(n't| not) resolve host|name or service not known|nodename nor servname|(connection|operation|resolving) timed out|connection refused|connection reset by peer|network is unreachable|no route to host|host is down|failed to connect to|couldn't connect to server" "$1"
}

pending_tags() {
  [ -f "$PENDING_FILE" ] || return 0
  awk -F '\t' -v r="$1" '$1 == r { print $2 }' "$PENDING_FILE"
}
pending_add() {
  [ -f "$PENDING_FILE" ] && grep -qxF "$(printf '%s\t%s' "$1" "$2")" "$PENDING_FILE" && return 0
  printf '%s\t%s\n' "$1" "$2" >> "$PENDING_FILE"
}
pending_clear() {
  [ -f "$PENDING_FILE" ] || return 0
  awk -F '\t' -v r="$1" '$1 != r' "$PENDING_FILE" > "$PENDING_FILE.tmp" && mv "$PENDING_FILE.tmp" "$PENDING_FILE"
}

# 敏感信息扫描：scan_or_die <sensitive-scan.mjs --commits 的参数>…
scan_or_die() {
  local scan="$REPO_ROOT/scripts/sensitive-scan.mjs"
  [ -f "$scan" ] || die "找不到敏感信息扫描脚本 $scan，已中止发布"
  $NODE_CMD "$scan" --repo "$REPO_ROOT" "$@" || die "敏感信息检查未通过：即将发布的提交里有命中敏感词清单的内容，已中止发布（main、develop、远端均未改动）。请在 develop 上修正后再发布"
}
# 落后的远端（有漏推记录）还没有的提交也要扫描
scan_behind() {
  local r="$1" main_sha="$2"
  if g rev-parse --verify --quiet "refs/remotes/$r/main" >/dev/null; then
    scan_or_die --commits "$main_sha" --not "refs/remotes/$r/main"
  else
    scan_or_die --commits "$main_sha"
  fi
}

PUSH_RESULTS=()      # 每个远端："名:pushed|failed|skipped"
FAILED_REMOTES=()
SKIPPED_REMOTES=()
PUSH_REASONS=""
add_reason() { PUSH_REASONS="${PUSH_REASONS}${PUSH_REASONS:+；}$1"; }
# 推 main 与记录里漏推的版本 tag（不强推、不推 develop）。成功清掉记录；失败写 PUSH_ONE_REASON。
push_one() {
  local remote="$1" tag f
  # 不交互：凭据 / 主机密钥提示会让发布卡住（不覆盖用户自己的 GIT_SSH_COMMAND）。
  export GIT_TERMINAL_PROMPT=0
  export GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o BatchMode=yes}"
  f="$(mktemp "${TMPDIR:-/tmp}/flagship-push.XXXXXX")"
  info "推送 main 到 ${remote}（不强推）"
  if ! net "$f" push "$remote" main:main; then
    if grep -qiE 'non-fast-forward|fetch first|rejected' "$f"; then
      PUSH_ONE_REASON="远端 main 被更新过（不是本地 main 的祖先），已拒绝，不会强推；请先手动处理（fetch 后合并 / 核对）"
    else
      PUSH_ONE_REASON="推送 main 失败：$(tail -n 1 "$f")"
    fi
    rm -f "$f"; return 1
  fi
  for tag in $(pending_tags "$remote"); do
    g rev-parse --verify --quiet "refs/tags/$tag" >/dev/null || continue
    info "推送 tag $tag 到 $remote"
    if ! net "$f" push "$remote" "refs/tags/$tag"; then
      PUSH_ONE_REASON="main 已推送，但推送 tag $tag 失败：$(tail -n 1 "$f")"
      rm -f "$f"; return 1
    fi
  done
  rm -f "$f"
  pending_clear "$remote"
}
push_to() {
  local remote="$1" PUSH_ONE_REASON=""
  if push_one "$remote"; then
    PUSH_RESULTS+=("$remote:pushed")
  else
    PUSH_RESULTS+=("$remote:failed")
    FAILED_REMOTES+=("$remote")
    add_reason "${remote}：${PUSH_ONE_REASON}"
  fi
}
skip_push() {
  PUSH_RESULTS+=("$1:skipped")
  add_reason "$1 连不上，没有推送，下次发布时补推"
}
# 推送结果摘要：origin:pushed,github:failed
push_remotes_summary() { local IFS=,; echo "${PUSH_RESULTS[*]+"${PUSH_RESULTS[*]}"}"; }
# 由各远端结果得出 PUSH_STATE / PUSH_REASON
finish_push() {
  PUSH_REASON="$PUSH_REASONS"
  if [ "${#FAILED_REMOTES[@]}" -gt 0 ]; then PUSH_STATE="failed"
  else case " $(push_remotes_summary | tr ',' ' ') " in *":pushed "*) PUSH_STATE="pushed" ;; *) PUSH_STATE="skipped" ;; esac
  fi
}
print_push_markers() {
  echo "FLAGSHIP_PUSH=$PUSH_STATE"
  [ -z "$PUSH_REASON" ] || echo "FLAGSHIP_PUSH_REASON=$PUSH_REASON"
  [ "${#PUSH_RESULTS[@]}" -eq 0 ] || echo "FLAGSHIP_PUSH_REMOTES=$(push_remotes_summary)"
  if [ "$PUSH_STATE" = "failed" ]; then
    echo "[release] 本地发布成功，推送失败：${PUSH_REASON}" >&2
    local remote
    for remote in "${FAILED_REMOTES[@]}"; do echo "[release] 可稍后重试：git push $remote main ${TAG:-$(pending_tags "$remote" | tr '\n' ' ')}" >&2; done
    return 3
  fi
}

# --catch-up：只补推。已发布的内容，不受全量测试拦截标记影响。
if [ "$CATCH_UP" = 1 ]; then
  TAG=""
  for r in ${REMOTES[@]+"${REMOTES[@]}"}; do
    [ -n "$(pending_tags "$r")" ] || continue
    f="$(mktemp "${TMPDIR:-/tmp}/flagship-fetch.XXXXXX")"
    if ! net "$f" fetch --no-tags "$r"; then
      if [ "$SKIP_UNREACHABLE" = 1 ] && unreachable "$f"; then skip_push "$r"
      else
        PUSH_RESULTS+=("$r:failed"); FAILED_REMOTES+=("$r"); add_reason "${r}：fetch 失败：$(tail -n 1 "$f")"
      fi
      rm -f "$f"; continue
    fi
    rm -f "$f"
    if g rev-parse --verify --quiet "refs/remotes/$r/main" >/dev/null && ! g merge-base --is-ancestor "refs/remotes/$r/main" refs/heads/main; then
      PUSH_RESULTS+=("$r:failed"); FAILED_REMOTES+=("$r"); add_reason "${r}：远端 main 被更新过（不是本地 main 的祖先），不会强推；请先手动处理（fetch 后合并 / 核对）"
      continue
    fi
    scan_behind "$r" refs/heads/main
    push_to "$r"
  done
  if [ "${#PUSH_RESULTS[@]}" -eq 0 ]; then info "没有需要补推的远端"; return 0; fi
  finish_push
  print_push_markers || exit 3
  return 0
fi

# --- 1. 前置校验（全部在动任何东西之前，快速失败） ---
# 全量测试发现的问题还没修好（app 写的标记）时拒绝发布
# flagship-stress-pending 是旧文件名：旧版 app 只写它
BLOCK_FILE="$GIT_COMMON/flagship-release-blocked"
[ -f "$BLOCK_FILE" ] || BLOCK_FILE="$GIT_COMMON/flagship-stress-pending"
if [ -f "$BLOCK_FILE" ]; then
  if [ "$ALLOW_TEST_FAILURES" = 1 ]; then
    echo "[release] 警告：全量测试发现的问题还没修好（--allow-test-failures 已跳过拦截）：" >&2
    sed 's/^/[release]   /' "$BLOCK_FILE" >&2
  else
    echo "[release] 全量测试发现的问题还没修好：" >&2
    sed 's/^/[release]   /' "$BLOCK_FILE" >&2
    die "全量测试发现的问题还没修好（$(cut -f2 "$BLOCK_FILE" | tr '\n' ' ' | sed 's/ *$//')）：修复任务合并后再发布；确需发布用 --allow-test-failures"
  fi
fi
g rev-parse --verify --quiet "refs/heads/main" >/dev/null || die "仓库中不存在 main 分支"
g rev-parse --verify --quiet "refs/heads/develop" >/dev/null || die "仓库中不存在 develop 分支"
OLD_MAIN="$(g rev-parse refs/heads/main)"
DEVELOP_SHA="$(g rev-parse refs/heads/develop)"
# --commit：只发布 develop 上的这个提交（测过的那个），之后合入的留到下一次
OLDER_COMMIT=0
if [ -n "$COMMIT" ]; then
  target="$(g rev-parse --verify --quiet "$COMMIT^{commit}")" || die "找不到提交 $COMMIT"
  g merge-base --is-ancestor "$target" "$DEVELOP_SHA" || die "提交 $COMMIT 不在 develop 上"
  [ "$target" = "$DEVELOP_SHA" ] || OLDER_COMMIT=1
  DEVELOP_SHA="$target"
fi

if g merge-base --is-ancestor "$DEVELOP_SHA" "$OLD_MAIN"; then
  die "develop 没有 main 之外的新提交，没有可发布的内容"
fi

# 读取某个提交上 package.json 的版本号（失败时返回非 0）
pkg_version_at() {
  g show "$1:package.json" | $NODE_CMD -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s).version;if(typeof v!=="string")throw new Error("version 不是字符串");console.log(v)}catch(e){console.error(e.message);process.exit(1)}})'
}
CURRENT="$(pkg_version_at main)" || die "无法读取 main 上 package.json 的版本号"

# 发布前先 fetch 目标远端（含 tag），拿到各 <远端>/main；fetch 失败直接退出（TK-346）。--no-push 时不碰远端。
REMOTE_MAINS=()   # 存在 refs/remotes/<远端>/main 的远端名
VERSION_SOURCES="main $CURRENT"
# 版本基准里加上某个远端 main 的版本（本地有跟踪引用时）
add_main_version() {
  g rev-parse --verify --quiet "refs/remotes/$1/main" >/dev/null || return 0
  rv="$(pkg_version_at "refs/remotes/$1/main")" || die "无法读取 $1/main 上 package.json 的版本号"
  VERSION_SOURCES="$VERSION_SOURCES
$1/main $rv"
}
if [ "${#REMOTES[@]}" -gt 0 ]; then
  REACHABLE=()
  NET_OUT="$(mktemp "${TMPDIR:-/tmp}/flagship-fetch.XXXXXX")"
  for r in "${REMOTES[@]}"; do
    info "fetch ${r}（分支；tag 只读名字参与版本基准，不写入本地）"
    # --no-tags：本地与远端同名但指向不同的旧 tag 会让 fetch --tags 因 clobber 被拒；版本基准只需要远端 tag 的名字，用 ls-remote 读
    failed=""
    if ! net "$NET_OUT" fetch --no-tags "$r"; then failed="fetch $r 失败，无法确认远端的 main 与版本号"
    elif ! net "$NET_OUT" ls-remote --tags --refs "$r"; then failed="读取 $r 的 tag 列表失败，无法确认版本号"
    fi
    if [ -n "$failed" ]; then
      if [ "$SKIP_UNREACHABLE" = 1 ] && unreachable "$NET_OUT"; then
        info "跳过 ${r}：连不上（本次按本地上次 fetch 的 $r/main 算版本号，看不到别处刚发布的版本）"
        SKIPPED_REMOTES+=("$r")
        add_main_version "$r"
        continue
      fi
      tail -n 5 "$NET_OUT" >&2
      rm -f "$NET_OUT"
      die "${failed}，已中止发布（不会跳过远端）"
    fi
    REACHABLE+=("$r")
    while IFS= read -r tline; do
      tname="${tline##*refs/tags/}"
      case "$tname" in v[0-9]*) VERSION_SOURCES="$VERSION_SOURCES
tag:$r/$tname ${tname#v}" ;; esac
    done < "$NET_OUT"
    if g rev-parse --verify --quiet "refs/remotes/$r/main" >/dev/null; then
      REMOTE_MAINS+=("$r")
      add_main_version "$r"
    fi
  done
  rm -f "$NET_OUT"
  [ "${#REACHABLE[@]}" -gt 0 ] || die "所有远端都连不上（${SKIPPED_REMOTES[*]}），已中止发布"
  REMOTES=("${REACHABLE[@]}")
fi

# 公开仓库防护：扫描这次会发布出去的提交（提交信息 + 新增内容），命中本机敏感词清单就中止，main / develop / 远端都不动。
# 推送时范围 = develop 与本地 main 中各远端 main 还没有的提交；不推送时 = develop 中本地 main 没有的提交。
# 清单不存在时 scripts/sensitive-scan.mjs 只警告放行；扫描脚本缺失则中止（不静默跳过）。
if [ "${#REMOTES[@]}" -gt 0 ]; then
  SCAN_NOT=()
  for r in ${REMOTE_MAINS[@]+"${REMOTE_MAINS[@]}"}; do SCAN_NOT+=("refs/remotes/$r/main"); done
  for r in ${SKIPPED_REMOTES[@]+"${SKIPPED_REMOTES[@]}"}; do
    if g rev-parse --verify --quiet "refs/remotes/$r/main" >/dev/null; then SCAN_NOT+=("refs/remotes/$r/main"); fi
  done
  SCAN_ARGS=(--commits "$DEVELOP_SHA" "$OLD_MAIN")
  [ "${#SCAN_NOT[@]}" -eq 0 ] || SCAN_ARGS+=(--not "${SCAN_NOT[@]}")
else
  SCAN_ARGS=(--commits "$DEVELOP_SHA" --not "$OLD_MAIN")
fi
info "敏感信息检查（即将发布的提交）"
scan_or_die "${SCAN_ARGS[@]}"
for r in ${REMOTES[@]+"${REMOTES[@]}"} ${SKIPPED_REMOTES[@]+"${SKIPPED_REMOTES[@]}"}; do
  if [ -n "$(pending_tags "$r")" ]; then scan_behind "$r" "$OLD_MAIN"; fi
done

# 版本基准 = 本地 main、各远端 main 的 package.json 版本与本地、各远端所有 v* tag 里的最大 semver；
# 在基准上算 patch / minor / major，显式 x.y.z 必须大于基准。
BASE_INFO="$( { printf '%s\n' "$VERSION_SOURCES"; g tag -l 'v*' | sed 's/^v\(.*\)$/tag:v\1 \1/'; } | $NODE_CMD -e '
const lines = require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)
const re = /^(\d+)\.(\d+)\.(\d+)$/
const cmp = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
let best = null, from = ""
for (const l of lines) {
  const [src, ver] = l.split(" ")
  const m = re.exec(ver || "")
  if (!m) { if (!src.startsWith("tag:")) { console.error(src + " 的版本 " + ver + " 不是 x.y.z 形式"); process.exit(1) } continue }
  const v = m.slice(1).map(Number)
  if (!best || cmp(v, best) > 0) { best = v; from = src }
}
if (!best) { console.error("找不到任何版本号"); process.exit(1) }
console.log(best.join(".") + " " + from)
')" || die "无法确定版本基准"
BASE="${BASE_INFO%% *}"
BASE_FROM="${BASE_INFO#* }"

NEW="$($NODE_CMD -e '
const [cur, bump] = process.argv.slice(1)
const re = /^(\d+)\.(\d+)\.(\d+)$/
const m = re.exec(cur)
if (!m) { console.error("当前版本 " + cur + " 不是 x.y.z 形式"); process.exit(1) }
const [a, b, c] = m.slice(1).map(Number)
let next
if (bump === "patch") next = [a, b, c + 1]
else if (bump === "minor") next = [a, b + 1, 0]
else if (bump === "major") next = [a + 1, 0, 0]
else {
  const n = re.exec(bump)
  if (!n) { console.error("版本参数必须是 patch | minor | major | x.y.z，收到：" + bump); process.exit(1) }
  next = n.slice(1).map(Number)
}
const cmp = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
if (cmp(next, [a, b, c]) <= 0) { console.error("新版本 " + next.join(".") + " 必须大于当前最大版本 " + cur); process.exit(1) }
console.log(next.join("."))
' "$BASE" "$BUMP")" || die "无法确定新版本号"

RELEASE_BRANCH="release/v$NEW"
TAG="v$NEW"
if g rev-parse --verify --quiet "refs/tags/$TAG" >/dev/null; then
  die "tag $TAG 已存在（该版本已发布过），请确认版本号；不自动处理"
fi

# 本机 C 工具链预检（TK-161）：install 的 postinstall 会重编原生模块（node-pty），链接不了就别白等 install。
# FLAGSHIP_RELEASE_SKIP_TOOLCHAIN_CHECK=1 跳过；FLAGSHIP_RELEASE_CC 指定编译器（默认 cc）。
if [ "${FLAGSHIP_RELEASE_SKIP_TOOLCHAIN_CHECK:-}" != "1" ]; then
  PF_DIR="$(mktemp -d "${TMPDIR:-/tmp}/flagship-cc.XXXXXX")"
  printf 'int main(void) { return 0; }\n' > "$PF_DIR/t.c"
  if ! PF_OUT="$(cd "$PF_DIR" && ${FLAGSHIP_RELEASE_CC:-cc} t.c -o t 2>&1)"; then
    rm -rf "$PF_DIR"
    echo "$PF_OUT" | head -n 8 >&2
    die "本机 C 工具链无法编译并链接一个空程序，install 会重编原生模块失败（常见原因：Command Line Tools 与 Xcode 版本不匹配）；可尝试 sudo xcode-select -s /Library/Developer/CommandLineTools 或更新 Xcode，编译器报错见上方"
  fi
  rm -rf "$PF_DIR"
fi

# 上次失败遗留的同名发布临时分支（TK-161；本机看板 TK-58）：发布与否只认 tag——tag v<版本> 不存在（该版本没发布过）
# 且没被 worktree 检出时，改名留档（release/vX-failed-<时间戳>）后重新发布，只保留最近 3 个 -failed- 分支；
# tag 已存在（该版本发布过，本地 tag 在前面已拦、远端 tag 已参与版本基准）或分支被 worktree 检出时报错退出。
# 「分支是 main 的祖先」不说明版本发布过：失败遗留的分支可能恰好指向了当时 main 的位置。
if [ "$DRY_RUN" != 1 ] && g rev-parse --verify --quiet "refs/heads/$RELEASE_BRANCH" >/dev/null; then
  if g worktree list --porcelain | grep -qx "branch refs/heads/$RELEASE_BRANCH"; then
    die "分支 $RELEASE_BRANCH 已在某个 worktree 检出，请先处理（git worktree list 查看）"
  fi
  FAILED_BRANCH="$RELEASE_BRANCH-failed-$(date +%Y%m%d%H%M%S)"
  g rev-parse --verify --quiet "refs/heads/$FAILED_BRANCH" >/dev/null && FAILED_BRANCH="$FAILED_BRANCH-$$"
  g branch -m "$RELEASE_BRANCH" "$FAILED_BRANCH"
  info "分支 $RELEASE_BRANCH 是上次失败遗留的发布临时分支（没有 tag ${TAG}，该版本未发布过），已改名为 $FAILED_BRANCH 留档，继续发布"
  g for-each-ref --format='%(refname:short)' 'refs/heads/release/v*-failed-*' \
    | awk '{ n = $0; sub(/.*-failed-/, "", n); print n, $0 }' | sort -r | awk 'NR > 3 { print $2 }' \
    | while read -r old; do if g branch -D "$old" >/dev/null 2>&1; then info "已清理更早的失败发布临时分支 $old"; fi; done
fi

# main 若已在某个 worktree 检出，工作区必须干净（最后要在那里快进）。
MAIN_WT="$(g worktree list --porcelain | awk '/^worktree /{p=substr($0,10)} /^branch refs\/heads\/main$/{print p; exit}')"
if [ -n "$MAIN_WT" ] && [ -n "$(git -C "$MAIN_WT" status --porcelain)" ]; then
  die "main 已在 $MAIN_WT 检出，且工作区不干净；请先清理后再发布"
fi

info "版本基准 ${BASE}（来自 ${BASE_FROM}；本地 main ${CURRENT}）→ 新版本 ${NEW}（分支 ${RELEASE_BRANCH}，main=$(echo "$OLD_MAIN" | cut -c1-7)，develop=$(echo "$DEVELOP_SHA" | cut -c1-7)）"

# --- 2. 临时 worktree（路径由 mktemp 创建，trap 只清理脚本自己创建的路径） ---
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/flagship-release.XXXXXX")"
WORKTREE="$TMP_ROOT/wt"
OK=""
LOCK_FILE=""
SYNC_STATE="skipped"
SYNC_REASON=""
PUSH_STATE="skipped"
PUSH_REASON=""
cleanup() {
  [ -z "$LOCK_FILE" ] || rm -f "$LOCK_FILE"
  if [ -d "$WORKTREE" ]; then
    g worktree remove --force "$WORKTREE" 2>/dev/null || rm -rf "$WORKTREE"
    g worktree prune || true
  fi
  rm -rf "$TMP_ROOT"
  if [ "$DRY_RUN" = 1 ]; then g branch -D "$RELEASE_BRANCH" >/dev/null 2>&1 || true; return 0; fi
  if [ -z "$OK" ] && g rev-parse --verify --quiet "refs/heads/$RELEASE_BRANCH" >/dev/null; then
    echo "[release] 发布失败，main 未改动。发布临时分支 $RELEASE_BRANCH 已保留以便排查；确认无用后可删除：" >&2
    echo "  git -C \"$REPO_ROOT\" branch -D $RELEASE_BRANCH" >&2
  fi
}
trap cleanup EXIT

if [ "$DRY_RUN" = 1 ]; then
  # dry-run：用一次性的临时分支，结束时删除，不碰真正的发布临时分支名
  RELEASE_BRANCH="release/dry-run-$$"
fi
g worktree add -b "$RELEASE_BRANCH" "$WORKTREE" main >/dev/null
w() { git -C "$WORKTREE" "$@"; }

# 把 develop 快进到 $1（描述 $2）。只快进：不是祖先 / 目录脏 / 正在合并时不动 develop，只提示。结果写入 SYNC_STATE / SYNC_REASON。
sync_develop() {
  local target="$1" label="$2" cur wt
  if [ "$SYNC_DEVELOP" != 1 ]; then SYNC_STATE="skipped"; SYNC_REASON="已指定 --no-sync-develop"; return 0; fi
  cur="$(g rev-parse refs/heads/develop)"
  if [ "$cur" = "$target" ]; then SYNC_STATE="synced"; SYNC_REASON=""; return 0; fi
  if [ "$OLDER_COMMIT" = 1 ] && ! g merge-base --is-ancestor "$cur" "$target"; then
    # 指定了较早的提交：版本号提交留在 main，下一次发布把 develop 合进来时自然带上
    SYNC_STATE="skipped"; SYNC_REASON="develop 在指定的提交之后还有新提交，不动 develop，下次发布时合并"
    info "提示：$SYNC_REASON"
    return 0
  fi
  if ! g merge-base --is-ancestor "$cur" "$target"; then
    SYNC_STATE="unsynced"; SYNC_REASON="develop 在发布期间有新提交，无法快进到${label}"
    info "提示：${SYNC_REASON}；请在下次发布时自然合并，或执行 git -C <主工作目录> merge --no-ff main"
    return 0
  fi
  LOCK_FILE="$(g rev-parse --path-format=absolute --git-common-dir)/flagship-release.lock"
  echo "$$" > "$LOCK_FILE"
  # app 正在主工作目录写入 Artifact（TK-339，flagship-artifact.lock）：先写发布锁、再等它结束（app 看到发布锁会让路），最多等 ARTIFACT_LOCK_WAIT 秒
  local artifact_lock waited=0
  artifact_lock="$(dirname "$LOCK_FILE")/flagship-artifact.lock"
  while [ -e "$artifact_lock" ] && [ "$waited" -lt "${ARTIFACT_LOCK_WAIT:-60}" ]; do
    sleep 1; waited=$((waited + 1))
  done
  if [ -e "$artifact_lock" ]; then
    SYNC_STATE="unsynced"; SYNC_REASON="app 正在写入 Artifact（flagship-artifact.lock 超过 ${ARTIFACT_LOCK_WAIT:-60} 秒仍在），未快进到${label}"
    info "提示：${SYNC_REASON}；稍后可执行 git -C <主工作目录> merge --ff-only ${target}"
    rm -f "$LOCK_FILE"; LOCK_FILE=""
    return 0
  fi
  wt="$(g worktree list --porcelain | awk '/^worktree /{p=substr($0,10)} /^branch refs\/heads\/develop$/{print p; exit}')"
  if [ -n "$wt" ]; then
    if [ -n "$(git -C "$wt" status --porcelain)" ] || git -C "$wt" rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
      SYNC_STATE="unsynced"; SYNC_REASON="develop 所在的主工作目录 $wt 不干净或正在合并，未快进到${label}"
      info "提示：${SYNC_REASON}；清理后可执行 git -C $wt merge --ff-only ${target}"
    elif git -C "$wt" merge --ff-only "$target" >/dev/null 2>&1; then
      SYNC_STATE="synced"; SYNC_REASON=""
      info "develop 已快进到${label}（$(echo "$target" | cut -c1-7)，在 ${wt}）"
    else
      SYNC_STATE="unsynced"; SYNC_REASON="在 $wt 快进 develop 到${label}失败"
      info "提示：$SYNC_REASON"
    fi
  elif g update-ref refs/heads/develop "$target" "$cur" 2>/dev/null; then
    SYNC_STATE="synced"; SYNC_REASON=""
    info "develop 已快进到${label}（$(echo "$target" | cut -c1-7)，update-ref）"
  else
    SYNC_STATE="unsynced"; SYNC_REASON="develop 在同步时被改动，未快进到${label}"
    info "提示：$SYNC_REASON"
  fi
  rm -f "$LOCK_FILE"; LOCK_FILE=""
}

# --- 3. 合入各远端 main，再合并 develop（任一冲突都失败退出，main 不动） ---
merge_or_die() {
  local what="$1" out conflicts
  shift
  if ! out="$(w merge --no-edit "$@" 2>&1)"; then
    conflicts="$(w diff --name-only --diff-filter=U || true)"
    w merge --abort 2>/dev/null || true
    {
      echo "[release] 错误：合入 $what 时冲突，冲突文件："
      echo "$conflicts" | sed 's/^/  - /'
      if [ "$what" = "develop" ]; then
        base_ref="main"
        if [ "${#REMOTE_MAINS[@]}" -gt 0 ]; then base_ref="refs/remotes/${REMOTE_MAINS[0]}/main"; fi
        ahead="$(g rev-list --count "develop..$base_ref")"
        echo "[release] 本地 develop 与 main 已分叉（$base_ref 有 $ahead 个 develop 没有的提交）：请让 Architect 建一个「把 $base_ref 合入 develop」的任务（即同步各 remote 到 develop），合并后再重新发布；main 未改动。"
      else
        echo "[release] 请先在 develop 上解决（同步各 remote 到 develop 的任务就是做这个的），再重新发布；main 未改动。"
      fi
    } >&2
    exit 1
  fi
}
if [ "${#REMOTE_MAINS[@]}" -gt 0 ]; then
  for r in "${REMOTE_MAINS[@]}"; do
    if w merge-base --is-ancestor "refs/remotes/$r/main" HEAD; then
      info "$r/main 已包含在发布临时分支中，无需合入"
    else
      info "合入 $r/main（$(g rev-parse --short "refs/remotes/$r/main")）到 $RELEASE_BRANCH"
      merge_or_die "$r/main" "refs/remotes/$r/main"
    fi
  done
fi
info "合并 develop 到 $RELEASE_BRANCH"
if [ "$OLDER_COMMIT" = 1 ]; then
  merge_or_die "develop" --no-ff -m "Merge branch 'develop' at $(echo "$DEVELOP_SHA" | cut -c1-7) into $RELEASE_BRANCH" "$DEVELOP_SHA"
else
  merge_or_die "develop" --no-ff develop
fi

# 合入远端后发布临时分支上的版本号不能超过将要发布的版本（远端与 develop 的 package.json 版本不一致时的兜底）
MERGED_VERSION="$(git -C "$WORKTREE" show HEAD:package.json | $NODE_CMD -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).version))')" || die "无法读取合入后 package.json 的版本号"
if ! $NODE_CMD -e 'const re=/^(\d+)\.(\d+)\.(\d+)$/;const a=re.exec(process.argv[1]),b=re.exec(process.argv[2]);if(!a||!b)process.exit(1);const x=a.slice(1).map(Number),y=b.slice(1).map(Number);process.exit((x[0]-y[0]||x[1]-y[1]||x[2]-y[2])<0?0:1)' "$MERGED_VERSION" "$NEW"; then
  die "合入后发布临时分支的 package.json 版本 ${MERGED_VERSION} 不小于将发布的 ${NEW}，请核对远端 main 与 develop 的版本号"
fi

if [ "$DRY_RUN" = 1 ]; then
  info "dry-run：将发布 v${NEW}，包含远端 main：${REMOTE_MAINS[*]+${REMOTE_MAINS[*]}}；合并无冲突；未改动任何分支 / tag，未跑检查、未推送"
  echo "FLAGSHIP_DRY_RUN=$NEW"
  # 回显将要发布的提交（TK-692：app 发布前核对它与测过的提交一致）
  echo "FLAGSHIP_DRY_RUN_COMMIT=$DEVELOP_SHA"
  OK=1
  exit 0
fi

# 第一步同步：develop 快进到合并提交 M（不含版本号提交；即使之后检查失败、main 不动，develop 也不会带入未发布的改动）。
sync_develop "$(w rev-parse HEAD)" "合并提交"

# --- 4. 升版本号（只改 version 字段，不重排格式） ---
info "更新 package.json 版本号 → $NEW"
(cd "$WORKTREE" && $NODE_CMD -e '
const fs = require("fs")
const v = process.argv[1]
const s = fs.readFileSync("package.json", "utf8")
const re = /("version"\s*:\s*")[^"]*(")/
if (!re.test(s)) { console.error("package.json 中找不到 version 字段"); process.exit(1) }
const out = s.replace(re, "$1" + v + "$2")
if (JSON.parse(out).version !== v) { console.error("版本号写入后校验失败"); process.exit(1) }
fs.writeFileSync("package.json", out)
' "$NEW")
w add package.json
w commit -q -m "chore(release): v$NEW"

# --- 5. 检查（任一失败即退出，main 不动） ---
info "运行检查"
while IFS= read -r cmd; do
  [ -z "$cmd" ] && continue
  info "$ $cmd"
  if ! (cd "$WORKTREE" && bash -c "$cmd"); then
    die "检查失败：$cmd"
  fi
done <<< "$CHECKS"

# --- 6. 快进 main ---
NEW_SHA="$(w rev-parse HEAD)"
# 全部检查通过：写验证标记 <git common dir>/flagship-verified/<sha>（TK-228），app 自动更新据此跳过对同一提交的重复检查；保留最近 20 个。
write_verified_marker() {
  local common dir
  common="$(g rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 0
  dir="$common/flagship-verified"
  mkdir -p "$dir" || return 0
  printf '%s release.sh v%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$NEW" > "$dir/$NEW_SHA" || return 0
  ls -t "$dir" | tail -n +21 | while IFS= read -r old; do rm -f "$dir/$old"; done
  info "已写验证标记：$(echo "$NEW_SHA" | cut -c1-7)（自动更新将跳过重复检查）"
}
write_verified_marker
[ "$(g rev-parse refs/heads/main)" = "$OLD_MAIN" ] || die "发布过程中 main 前进了，请重新运行发布"
g merge-base --is-ancestor "$OLD_MAIN" "$NEW_SHA" || die "main 不是发布临时分支的祖先，无法快进"
if [ -n "$MAIN_WT" ]; then
  [ -z "$(git -C "$MAIN_WT" status --porcelain)" ] || die "main 已在 $MAIN_WT 检出，且工作区不干净；请先清理后再发布"
  info "在 $MAIN_WT 快进 main"
  git -C "$MAIN_WT" merge --ff-only "$RELEASE_BRANCH" >/dev/null
else
  info "快进 main（update-ref，带旧值保护）"
  g update-ref refs/heads/main "$NEW_SHA" "$OLD_MAIN"
fi

# 推送 main 与版本 tag 到全部目标远端（不强推、不推 develop）。某个远端失败不影响其他远端；失败只记录结果，不回滚本地发布。
push_release() {
  local remote
  if [ "$PUSH" != 1 ]; then PUSH_STATE="skipped"; PUSH_REASON="已指定 --no-push（或 FLAGSHIP_RELEASE_PUSH=0）"; return 0; fi
  if [ "${#REMOTES[@]}" -eq 0 ]; then
    PUSH_STATE="skipped"; PUSH_REASON="仓库没有配置远端，已跳过推送"
    info "提示：$PUSH_REASON"
    return 0
  fi
  for remote in "${REMOTES[@]}"; do
    pending_add "$remote" "$TAG"
    push_to "$remote"
  done
  for remote in ${SKIPPED_REMOTES[@]+"${SKIPPED_REMOTES[@]}"}; do
    pending_add "$remote" "$TAG"
    skip_push "$remote"
  done
  finish_push
}

# --- 7. 本地 tag；第二步同步：develop 快进到 main（带上升版本号提交） ---
g tag -a "$TAG" -m "Release $TAG" "$NEW_SHA"
sync_develop "$NEW_SHA" " main"
OK=1
echo "FLAGSHIP_RELEASED=$NEW"
push_release
info "发布完成：v$NEW"
echo "  main：$(echo "$OLD_MAIN" | cut -c1-7) → $(echo "$NEW_SHA" | cut -c1-7)"
if [ "${#PUSH_RESULTS[@]}" -gt 0 ]; then
  echo "  tag： ${TAG}（推送结果：$(push_remotes_summary | sed 's/:pushed/ 已推送/g; s/:failed/ 失败/g; s/:skipped/ 连不上、没推送/g; s/,/；/g')）"
else
  echo "  tag： ${TAG}（仅本地）"
fi
echo "  发布临时分支 $RELEASE_BRANCH 已保留（可用 git branch -d 删除）"
echo "  本次包含的合并提交："
g log --oneline --merges "$OLD_MAIN..main" | sed 's/^/    /'
if [ "$SYNC_STATE" = "synced" ]; then
  echo "  develop：已与 main 一致（$(echo "$NEW_SHA" | cut -c1-7)）"
elif [ "$SYNC_STATE" = "unsynced" ]; then
  echo "[release] 警告：develop 未同步到 main —— $SYNC_REASON" >&2
fi
echo "FLAGSHIP_DEVELOP_SYNC=$SYNC_STATE"
[ -z "$SYNC_REASON" ] || echo "FLAGSHIP_DEVELOP_SYNC_REASON=$SYNC_REASON"
print_push_markers || exit 3
}
main "$@"; exit $?
