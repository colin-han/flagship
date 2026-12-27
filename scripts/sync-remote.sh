#!/usr/bin/env bash
# 定期同步远端（D-3 / TK-2）：把远端 origin 上的新提交快进到本地 main / develop。
#
# 纪律边界（CLAUDE.md「定期同步远端」一节）：这是「除 reviewer 外不修改 develop」的
# 唯一例外，且只允许通过本脚本执行。脚本只拉取、只快进：不推送、不重置、不清理
# 工作区、不检出其他分支、不删除分支。任何无法安全快进的情形都以非 0 退出码结束，
# 不改动任何本地引用，等待人工排查（app 会按输出自动建任务）。
#
# 例外中的最后一步（D-13 / 本机看板 TK-81）：前面的快进全部成功后，若本地 develop
# 落后本地 main 且是它的祖先（另一台机器发布后远端 develop 不跟随发布，本机 develop
# 会落后），就一并把 develop 纯快进到 main，写法与上面同样的安全前提。这一步是尽力
# 而为：做不了（工作区不干净等）时只输出原因，不影响退出码；develop 有本机的新提交
# （不是 main 的祖先）时不动——那些提交会在下次发布时合进 main。
#
# 输出约定：
#   成功：REMOTE_URL=<脱敏后的远端地址>
#        [RETRIED=1]                              （仅当网络类 fetch 失败自动重试过一次才输出）
#        [DEVELOP_SYNCED_TO_MAIN=1]               （仅当 develop 被对齐到 main 时输出）
#        [DEVELOP_SYNC=skipped-dirty|skipped-failed <说明>]  （仅当对齐没做成时输出，不影响退出码）
#        SYNC_OK updated=<分支列表或 none> skipped=<分支列表>   退出码 0
#   失败：REMOTE_URL=<脱敏后的远端地址>（部分早期参数 / 锁失败可能没有）
#        SYNC_ISSUE=<代码> <人话说明>              退出码 2
#   SYNC_ISSUE 代码：
#     bad-args         参数错误 / 不在 git 仓库里
#     release-running  发布正在进行（flagship-release.lock）
#     artifact-lock    app 正在写仓库文档（flagship-artifact.lock）
#     fetch-auth       git fetch 认证失败（SSH 公钥或 HTTPS 凭据），不重试
#     fetch-network    git fetch 网络异常（自动重试一次后仍失败）
#     fetch-failed     git fetch 其他失败（含 stderr 为空）
#     diverged-<分支>  本地分支与远端分叉，需要人工比对
#     dirty-<分支>     分支检出的工作区不干净 / 有进行中的合并、变基、拣选
#     ff-failed-<分支> 快进失败（旧值校验不通过等并发改动）
#     internal-<分支>  判定分支状态时出现意外错误
#   fetch 失败的说明里附脱敏后的第一条关键报错（URL 里的用户名密码与常见令牌形态替换为 ***，最多 200 字符）。
#
# 用法：sync-remote.sh [--remote <名>] [--main <分支>] [--develop <分支>]
# 兼容 macOS 自带 bash 3.2。

set -u

REMOTE=origin
MAIN_BRANCH=main
DEVELOP_BRANCH=develop

while [ $# -gt 0 ]; do
  case "$1" in
    --remote) [ $# -ge 2 ] || { echo "SYNC_ISSUE=bad-args --remote 需要一个参数" >&2; exit 2; }; REMOTE="$2"; shift 2 ;;
    --main) [ $# -ge 2 ] || { echo "SYNC_ISSUE=bad-args --main 需要一个参数" >&2; exit 2; }; MAIN_BRANCH="$2"; shift 2 ;;
    --develop) [ $# -ge 2 ] || { echo "SYNC_ISSUE=bad-args --develop 需要一个参数" >&2; exit 2; }; DEVELOP_BRANCH="$2"; shift 2 ;;
    *) echo "SYNC_ISSUE=bad-args 未知的参数：$1" >&2; exit 2 ;;
  esac
done

issue() {
  echo "SYNC_ISSUE=$1 $2"
  exit 2
}

# ---- fetch 失败的分类与脱敏（本机看板 TK-44）----

# 脱敏：URL 里的 `scheme://user:password@host` 整段替换为 `scheme://***@`；常见令牌形态（ghp_ / gho_ /
# ghs_ / ghu_ / github_pat_ 前缀、URL 里的 token= 参数）遮掉；结果截断到 200 字符。
redact() {
  printf '%s' "$1" |
    sed -E 's#(ssh|https?|git|ftp)://[^/@[:space:]]+:[^/@[:space:]]+@#\1://***@#g' |
    sed -E 's/(ghp_|gho_|ghs_|ghu_|github_pat_)[A-Za-z0-9_]{6,}/\1***/g' |
    sed -E 's/([?&]token=)[A-Za-z0-9_.%+-]{6,}/\1***/g' |
    cut -c 1-200
}

# stderr 文件 → 输出 auth / network / other（按内容分类，不区分大小写）
classify_fetch_err() {
  if grep -Eiq 'Permission denied \(publickey|Permission denied \(password|Authentication failed|could not read Username|invalid credentials|HTTP Basic: Access denied' "$1"; then
    echo auth
  elif grep -Eiq 'Could not resolve host|Connection timed out|Operation timed out|Failed to connect|Connection refused|Empty reply from server|The requested URL returned error: 5|unexpected disconnect|early EOF' "$1"; then
    echo network
  elif grep -Eiq 'unable to access' "$1" && ! grep -Eiq 'returned error: (401|403|404)' "$1"; then
    echo network
  else
    echo other
  fi
}

# stderr 文件 → 脱敏后的第一条关键报错（没有关键行就取第一条非空行）
first_err() {
  local line
  line="$(grep -Eim1 'fatal|error|permission denied|could not|failed|timed out|refused' "$1" 2>/dev/null)"
  if [ -z "$line" ]; then line="$(grep -m1 . "$1" 2>/dev/null)"; fi
  redact "$line"
}

# fetch 失败的统一出口：REMOTE_URL 一行 + 带分类代码与脱敏报错的 SYNC_ISSUE
fetch_issue() {
  echo "REMOTE_URL=$(redact "$remote_url")"
  case "$1" in
    auth) issue fetch-auth "git fetch $REMOTE 认证失败（SSH 公钥或 HTTPS 凭据）：$2" ;;
    network) issue fetch-network "git fetch $REMOTE 网络异常（已自动重试一次仍失败）：$2" ;;
    *) issue fetch-failed "git fetch $REMOTE 失败：远端不可用或配置异常；报错：$2" ;;
  esac
}

# 在仓库根目录运行（脚本可能从任意 worktree 里被调用）
top="$(git rev-parse --show-toplevel 2>/dev/null)" || issue bad-args "当前目录不在 git 仓库里"
cd "$top" || exit 2
common="$(git rev-parse --git-common-dir)"
case "$common" in /*) ;; *) common="$(pwd -P)/$common" ;; esac

# 发布正在进行：一个引用都不动（见 CLAUDE.md 发布流程，脚本期间 reviewer 也会暂缓合并）
if [ -e "$common/flagship-release.lock" ]; then
  issue release-running "发布正在进行（存在 flagship-release.lock），本次不同步，等发布结束后再试"
fi

# app 正在往仓库写文档（讨论定论入库 / 改路径期间持有此锁）：同样一个引用都不动
if [ -e "$common/flagship-artifact.lock" ]; then
  issue artifact-lock "app 正在写入仓库文档（存在 flagship-artifact.lock），本次不同步，等写入结束后再试"
fi

remote_url="$(git remote get-url "$REMOTE" 2>/dev/null || echo '')"
echo "REMOTE_URL=$(redact "$remote_url")"

tmp_err="$(mktemp "${TMPDIR:-/tmp}/sync-remote-err.XXXXXX")"
trap 'rm -f "$tmp_err"' EXIT

fetch_once() {
  git fetch --prune "$REMOTE" >"$tmp_err" 2>&1
}

# fetch 失败：分类报错（认证 / 网络 / 其他），网络类等 5 秒自动重试一次（认证类不重试；测试用 FLAGSHIP_SYNC_RETRY_SEC 缩短），
# 第二次仍失败才报 SYNC_ISSUE；报错内容经脱敏后附在说明里（TK-44）
if ! fetch_once; then
  kind="$(classify_fetch_err "$tmp_err")"
  if [ "$kind" = network ]; then
    retried=1
    sleep "${FLAGSHIP_SYNC_RETRY_SEC:-5}"
    if ! fetch_once; then
      fetch_issue "$(classify_fetch_err "$tmp_err")" "$(first_err "$tmp_err")"
    fi
  else
    fetch_issue "$kind" "$(first_err "$tmp_err")"
  fi
fi
if [ "${retried:-0}" = 1 ]; then
  echo "RETRIED=1"
fi

# 找出某个分支当前被哪个 worktree 检出（没有检出时输出空）
worktree_for_branch() {
  path=""
  found=""
  while IFS= read -r line; do
    case "$line" in
      worktree\ *) path="${line#worktree }" ;;
      "branch refs/heads/$1") found="$path" ;;
    esac
  done <<EOF
$(git worktree list --porcelain)
EOF
  printf '%s' "$found"
}

# 判定单个分支：输出 0=远端缺失（跳过）、1=已最新（跳过）、2=可快进（计划内）、3=分叉
classify_branch() {
  branch="$1"
  if ! git rev-parse --verify --quiet "refs/remotes/$REMOTE/$branch" >/dev/null 2>&1; then
    return 0
  fi
  if ! git rev-parse --verify --quiet "refs/heads/$branch" >/dev/null 2>&1; then
    return 0
  fi
  if git merge-base --is-ancestor "refs/remotes/$REMOTE/$branch" "refs/heads/$branch" >/dev/null 2>&1; then
    return 1
  fi
  if git merge-base --is-ancestor "refs/heads/$branch" "refs/remotes/$REMOTE/$branch" >/dev/null 2>&1; then
    return 2
  fi
  return 3
}

# 先对两个分支全部判定，全部可处理才执行：任一有问题就什么都不改
for b in "$MAIN_BRANCH" "$DEVELOP_BRANCH"; do
  classify_branch "$b"; c=$?
  case $c in
    0 | 1) ;;
    2) ;;
    3) issue "diverged-$b" "本地分支 $b 与 $REMOTE/$b 分叉（双方各有对方没有的提交），需要人工比对后处理，本次不改动任何引用" ;;
    *) issue "internal-$b" "判定分支 $b 状态时出现意外错误" ;;
  esac
done

updated=""
skipped=""

# 执行快进
for b in "$MAIN_BRANCH" "$DEVELOP_BRANCH"; do
  classify_branch "$b"; c=$?
  if [ "$c" = 0 ] || [ "$c" = 1 ]; then
    skipped="${skipped:+$skipped,}$b"
    continue
  fi

  new="$(git rev-parse "refs/remotes/$REMOTE/$b")"
  old="$(git rev-parse "refs/heads/$b")"
  wt="$(worktree_for_branch "$b")"

  if [ -n "$wt" ]; then
    # 分支被检出：该目录必须干净、且没有进行中的合并 / 变基 / 拣选
    if [ -n "$(git -C "$wt" status --porcelain)" ]; then
      issue "dirty-$b" "分支 ${b} 检出于 ${wt}，该目录有未提交改动，不能安全快进，请先处理工作区"
    fi
    for f in MERGE_HEAD CHERRY_PICK_HEAD rebase-merge rebase-apply; do
      p="$(git -C "$wt" rev-parse --git-path "$f")"
      case "$p" in /*) ;; *) p="$wt/$p" ;; esac
      if [ -e "$p" ]; then
        issue "dirty-$b" "分支 ${b} 检出于 ${wt}，该目录有进行中的合并 / 变基 / 拣选（${f}），不能安全快进"
      fi
    done
    if ! git -C "$wt" merge --ff-only "refs/remotes/$REMOTE/$b" >/dev/null 2>&1; then
      issue "ff-failed-$b" "在 $wt 对分支 $b 执行快进失败（可能是并发改动），本次不改动任何引用"
    fi
  else
    # 没有任何 worktree 检出该分支：直接改引用，带旧值保护（期间有人动了就放弃）
    if ! git update-ref "refs/heads/$b" "$new" "$old" 2>/dev/null; then
      issue "ff-failed-$b" "分支 $b 快进失败：旧值校验不通过（期间有人改动过该分支），本次不改动任何引用"
    fi
  fi
  updated="${updated:+$updated,}$b"
done

# develop 对齐 main（D-13 / 本机看板 TK-81）：前面的快进全部成功后才走到这里。
# 条件：两个分支都存在、不是同一提交、develop 是 main 的祖先（另一台机器发布后
# 远端 develop 不跟随发布，本机 develop 落后 main）。满足就纯快进；不满足（develop
# 有本机的新提交或已分叉）不动也不报错。这一步尽力而为：做不了时只输出原因，
# 不让脚本以非 0 退出（否则每日同步任务会去建排查任务，而前面的同步本身是成功的）。
if git rev-parse --verify --quiet "refs/heads/$DEVELOP_BRANCH" >/dev/null 2>&1 &&
  git rev-parse --verify --quiet "refs/heads/$MAIN_BRANCH" >/dev/null 2>&1 &&
  [ "$(git rev-parse "refs/heads/$DEVELOP_BRANCH")" != "$(git rev-parse "refs/heads/$MAIN_BRANCH")" ] &&
  git merge-base --is-ancestor "refs/heads/$DEVELOP_BRANCH" "refs/heads/$MAIN_BRANCH" 2>/dev/null; then
  main_sha="$(git rev-parse "refs/heads/$MAIN_BRANCH")"
  old_dev="$(git rev-parse "refs/heads/$DEVELOP_BRANCH")"
  wt="$(worktree_for_branch "$DEVELOP_BRANCH")"
  sync_fail=""
  sync_code="skipped-failed"
  if [ -n "$wt" ]; then
    # 与上面的快进同样的安全前提：检出的目录必须干净、且没有进行中的合并 / 变基 / 拣选
    if [ -n "$(git -C "$wt" status --porcelain)" ]; then
      sync_fail="该目录有未提交改动"
      sync_code="skipped-dirty"
    else
      for f in MERGE_HEAD CHERRY_PICK_HEAD rebase-merge rebase-apply; do
        p="$(git -C "$wt" rev-parse --git-path "$f")"
        case "$p" in /*) ;; *) p="$wt/$p" ;; esac
        if [ -e "$p" ]; then
          sync_fail="该目录有进行中的合并 / 变基 / 拣选（$f）"
          sync_code="skipped-dirty"
          break
        fi
      done
    fi
    if [ -z "$sync_fail" ] && ! git -C "$wt" merge --ff-only "refs/heads/$MAIN_BRANCH" >/dev/null 2>&1; then
      sync_fail="在 $wt 执行快进失败（可能是并发改动）"
    fi
  elif ! git update-ref "refs/heads/$DEVELOP_BRANCH" "$main_sha" "$old_dev" 2>/dev/null; then
    sync_fail="旧值校验不通过（期间有人改动过该分支）"
  fi
  if [ -n "$sync_fail" ]; then
    echo "DEVELOP_SYNC=$sync_code develop 对齐 main 跳过：${sync_fail}；下次同步再试"
  else
    updated="${updated:+$updated,}$DEVELOP_BRANCH"
    echo "DEVELOP_SYNCED_TO_MAIN=1"
  fi
fi

[ -n "$updated" ] || updated=none
[ -n "$skipped" ] || skipped=none
echo "SYNC_OK updated=$updated skipped=$skipped"
exit 0
