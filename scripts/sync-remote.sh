#!/usr/bin/env bash
# 定期同步远端（D-3 / TK-2）：把远端 origin 上的新提交快进到本地 main / develop。
#
# 纪律边界（CLAUDE.md「定期同步远端」一节）：这是「除 reviewer 外不修改 develop」的
# 唯一例外，且只允许通过本脚本执行。脚本只拉取、只快进：不推送、不重置、不清理
# 工作区、不检出其他分支、不删除分支。任何无法安全快进的情形都以非 0 退出码结束，
# 不改动任何本地引用，等待人工排查（app 会按输出自动建任务）。
#
# 输出约定：
#   成功：SYNC_OK updated=<分支列表或 none> skipped=<分支列表>   退出码 0
#   失败：SYNC_ISSUE=<代码> <人话说明>                          退出码 2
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

git fetch --prune "$REMOTE" >/dev/null 2>&1 ||
  issue fetch-failed "git fetch $REMOTE 失败：远端不可用或网络异常，请检查远端配置"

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

[ -n "$updated" ] || updated=none
[ -n "$skipped" ] || skipped=none
echo "SYNC_OK updated=$updated skipped=$skipped"
exit 0
