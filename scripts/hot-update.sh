#!/usr/bin/env bash
# 热更新（D-24 / TK-181）：在临时 git worktree 中检出指定 ref，跑 lint / typecheck / test 后构建，
# 把 renderer 产物（out/renderer）复制到输出目录；不打包、不安装、不动正在运行的 app。
# 用法：bash scripts/hot-update.sh <git-ref> <输出目录（必须不存在，由脚本创建）>
# 任一步失败即非 0 退出，调用方（app）退回完整安装。
set -euo pipefail

REF="${1:?用法：hot-update.sh <git-ref> <输出目录>}"
OUT="${2:?用法：hot-update.sh <git-ref> <输出目录>}"
REPO_ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"

case "$OUT" in
  /*) ;;
  *) echo "[hot] 错误：输出目录必须是绝对路径（当前：${OUT}）" >&2; exit 1 ;;
esac
if [ -e "$OUT" ]; then
  echo "[hot] 错误：输出目录已存在：$OUT" >&2
  exit 1
fi

SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "$REF^{commit}" || true)"
if [ -z "$SHA" ]; then
  echo "[hot] 错误：无法解析 git ref：$REF" >&2
  exit 1
fi

# 临时 worktree（路径由 mktemp 创建，trap 只清理脚本自己创建的路径）
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/flagship-hot.XXXXXX")"
WORKTREE="$TMP_ROOT/wt"
cleanup() {
  if [ -d "$WORKTREE" ]; then
    echo "[hot] 清理临时 worktree：$WORKTREE"
    git -C "$REPO_ROOT" worktree remove --force "$WORKTREE" 2>/dev/null || rm -rf "$WORKTREE"
    git -C "$REPO_ROOT" worktree prune || true
  fi
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

echo "[hot] 在临时 worktree 构建 $REF ($SHA) -> $WORKTREE"
git -C "$REPO_ROOT" worktree add --detach "$WORKTREE" "$SHA"

# Volta 不是必需：装了就用 `volta run yarn`（锁定 package.json 里的 node / yarn 版本），没装就直接用 PATH 里的 yarn。
if command -v volta >/dev/null 2>&1; then YARN="volta run yarn"; else YARN="yarn"; fi
cd "$WORKTREE"
$YARN install --immutable
if [ -n "${FLAGSHIP_HOT_SKIP_CHECKS:-}" ]; then
  echo "[hot] 已由发布脚本验证，跳过重复检查（lint / typecheck / test）"
else
  echo "[hot] 运行检查：lint / typecheck / test"
  $YARN lint
  $YARN typecheck
  $YARN test
fi
# electron-vite 一次构建 main / preload / renderer（秒级）；只取 renderer 产物，不打包。
$YARN build

if [ ! -f "$WORKTREE/out/renderer/index.html" ]; then
  echo "[hot] 错误：未找到构建产物 out/renderer/index.html" >&2
  exit 1
fi
mkdir -p "$(dirname "$OUT")"
cp -R "$WORKTREE/out/renderer" "$OUT"
echo "[hot] 完成：renderer 产物已复制到 $OUT"
