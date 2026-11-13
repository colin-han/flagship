#!/usr/bin/env bash
# 本地安装：在临时 git worktree 中构建指定 ref（默认 main），并覆盖安装到 /Applications/Flagship.app。
# 用法：[INSTALL_DIR=<目录>] bash scripts/install-local.sh [<git-ref>=main]（默认安装到 /Applications，需当前用户对其有写权限）
set -euo pipefail

REF="${1:-main}"
REPO_ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
TS="$(date +%Y%m%d-%H%M%S)"
TMP_BASE="${TMPDIR:-/tmp}"
WORKTREE="${TMP_BASE%/}/flagship-build-$TS"
INSTALL_DIR="${INSTALL_DIR:-/Applications}"
DEST="$INSTALL_DIR/Flagship.app"
mkdir -p "$INSTALL_DIR"

cleanup() {
  if [ -d "$WORKTREE" ]; then
    echo "[install] 清理临时 worktree：$WORKTREE"
    git -C "$REPO_ROOT" worktree remove --force "$WORKTREE" || true
    git -C "$REPO_ROOT" worktree prune || true
  fi
}
trap cleanup EXIT

echo "[install] 在临时 worktree 构建 $REF -> $WORKTREE"
git -C "$REPO_ROOT" worktree add --detach "$WORKTREE" "$REF"

cd "$WORKTREE"
volta run yarn install --frozen-lockfile
volta run yarn dist

APP="$(find "$WORKTREE/dist" -maxdepth 2 -name 'Flagship.app' -type d | head -n 1)"
if [ -z "$APP" ]; then
  echo "[install] 错误：未找到构建产物 Flagship.app" >&2
  exit 1
fi

# 仅退出名为 "Flagship" 的应用
if pgrep -f "$DEST/Contents/MacOS/Flagship" >/dev/null 2>&1; then
  echo "[install] 退出正在运行的 Flagship"
  osascript -e 'quit app "Flagship"' || true
  for _ in $(seq 1 20); do
    pgrep -f "$DEST/Contents/MacOS/Flagship" >/dev/null 2>&1 || break
    sleep 0.5
  done
fi

echo "[install] 安装到 $DEST"
rm -rf "$DEST"
ditto "$APP" "$DEST"
# 未签名应用：去掉隔离属性，避免 Gatekeeper 拦截
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

echo "[install] 完成。若首次启动被 Gatekeeper 拦截，可执行："
echo "  xattr -dr com.apple.quarantine $DEST"
echo "或在 系统设置 > 隐私与安全性 中点击“仍要打开”。"
