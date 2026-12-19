#!/usr/bin/env bash
# 本地安装：在临时 git worktree 中构建指定 ref（默认 main），并覆盖安装 Flagship.app。
# 用法：[INSTALL_DIR=<绝对路径>] [INSTALL_APP_NAME=<Flagship.app>] bash scripts/install-local.sh [<git-ref>=main]
# 默认安装目录：/Applications 可写则用之，否则回退到 ~/Applications；显式 INSTALL_DIR 优先且必须可写。
set -euo pipefail

REF="${1:-main}"
REPO_ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"

# --- 1. 前置校验（全部在构建之前，快速失败） ---
if [ -n "${INSTALL_DIR:-}" ]; then
  case "$INSTALL_DIR" in
    /*) ;;
    *) echo "[install] 错误：INSTALL_DIR 必须是绝对路径（当前：${INSTALL_DIR}）" >&2; exit 1 ;;
  esac
  mkdir -p "$INSTALL_DIR" 2>/dev/null || true
  if [ ! -d "$INSTALL_DIR" ] || [ ! -w "$INSTALL_DIR" ]; then
    echo "[install] 错误：安装目录不可写：$INSTALL_DIR" >&2
    exit 1
  fi
elif [ -w /Applications ]; then
  INSTALL_DIR="/Applications"
else
  INSTALL_DIR="$HOME/Applications"
  mkdir -p "$INSTALL_DIR" 2>/dev/null || true
  if [ ! -w "$INSTALL_DIR" ]; then
    echo "[install] 错误：/Applications 不可写，且无法使用 $INSTALL_DIR" >&2
    exit 1
  fi
fi
APP_NAME="${INSTALL_APP_NAME:-Flagship.app}"
DEST="$INSTALL_DIR/$APP_NAME"
echo "[install] 安装目录：$INSTALL_DIR"

SHA="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "$REF^{commit}" || true)"
if [ -z "$SHA" ]; then
  echo "[install] 错误：无法解析 git ref：$REF" >&2
  exit 1
fi

# --- 2. 临时 worktree（路径由 mktemp 创建，trap 只清理脚本自己创建的路径） ---
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/flagship-build.XXXXXX")"
WORKTREE="$TMP_ROOT/wt"
cleanup() {
  if [ -d "$WORKTREE" ]; then
    echo "[install] 清理临时 worktree：$WORKTREE"
    git -C "$REPO_ROOT" worktree remove --force "$WORKTREE" 2>/dev/null || rm -rf "$WORKTREE"
    git -C "$REPO_ROOT" worktree prune || true
  fi
  rm -rf "$TMP_ROOT"
}
trap cleanup EXIT

echo "[install] 在临时 worktree 构建 $REF ($SHA) -> $WORKTREE"
git -C "$REPO_ROOT" worktree add --detach "$WORKTREE" "$SHA"

# 阶段耗时（TK-228）：每个阶段结束时打印耗时，便于对比。
T_PHASE=$SECONDS
phase_done() { echo "[install] 耗时：$1 $((SECONDS - T_PHASE)) 秒"; T_PHASE=$SECONDS; }

# Volta 不是必需：装了就用 `volta run yarn`（锁定 package.json 里的 node / yarn 版本），没装就直接用 PATH 里的 yarn。
if command -v volta >/dev/null 2>&1; then YARN="volta run yarn"; else YARN="yarn"; fi
# node 同理（本机看板 TK-71）：agent 会话带着 volta 的递归保护变量 _VOLTA_TOOL_RECURSION，裸 `node` 会报
# 「Node is not available」，必须走 `volta run node`（按当前目录项目的 pin 选版本）。没有 volta 时才用 PATH 里的 node。
if command -v volta >/dev/null 2>&1; then NODE="volta run node"; else NODE="node"; fi
cd "$WORKTREE"
$YARN install --immutable
phase_done "install"
if [ -n "${FLAGSHIP_INSTALL_RUN_CHECKS:-}" ]; then
  # 自动更新用：检查不通过就不安装（set -e：任一失败即退出，app 按"构建失败"处理）。
  echo "[install] 运行检查：lint / typecheck / test"
  $YARN lint
  $YARN typecheck
  $YARN test
  phase_done "检查（lint/typecheck/test）"
else
  echo "[install] 已由发布脚本验证，跳过重复检查（lint / typecheck / test）"
fi
# 正式安装包：appId=com.flagship.app（`yarn dist` 是 dev 构建，带 .dev 后缀，避免与正式版混淆）
# 打包为什么需要网络（TK-463）：electron-builder 每次都会重新下载 Electron 发布页的 SHASUMS256.txt（github.com）
# 用来校验本机缓存的 electron zip——即使 zip 已缓存也如此，离线 / DNS 故障时报 ENOTFOUND github.com。
# 这里在缓存根目录预置 SHASUMS256.txt-<版本>（@electron/get 的 seeded checksums），校验即可离线完成；
# 缓存里没有 zip 时什么都不做（仍走在线下载，行为不变）。
seed_electron_checksums() {
  local ver arch cache zip file
  ver="$($NODE -p "require('./node_modules/electron/package.json').version" 2>/dev/null)" || return 0
  case "$(uname -m)" in arm64) arch=arm64 ;; x86_64) arch=x64 ;; *) return 0 ;; esac
  cache="${ELECTRON_CACHE:-$HOME/Library/Caches/electron}"
  file="electron-v$ver-darwin-$arch.zip"
  [ -f "$cache/SHASUMS256.txt-$ver" ] && return 0
  zip="$(find "$cache" -mindepth 2 -maxdepth 2 -name "$file" 2>/dev/null | head -n 1)"
  [ -n "$zip" ] || return 0
  echo "$(shasum -a 256 "$zip" | cut -d' ' -f1) *$file" >"$cache/SHASUMS256.txt-$ver" \
    && echo "[install] 已预置 Electron 校验和（$cache/SHASUMS256.txt-$ver），打包校验不再联网" || true
}
seed_electron_checksums
$YARN dist:release
phase_done "构建与签名（dist:release）"

APP="$(find "$WORKTREE/dist" -maxdepth 2 -name 'Flagship.app' -type d | head -n 1)"
if [ -z "$APP" ]; then
  echo "[install] 错误：未找到构建产物 Flagship.app" >&2
  exit 1
fi

# 仅退出该安装路径下正在运行的 Flagship
running() { pgrep -f -- "$DEST/Contents/MacOS/Flagship" >/dev/null 2>&1; }
if [ -n "${FLAGSHIP_INSTALL_SKIP_QUIT:-}" ]; then
  # 由正在运行的 app 自己触发安装：不替它退出，安装完成后由 app 提示并重启。
  echo "[install] FLAGSHIP_INSTALL_SKIP_QUIT 已设置：不退出正在运行的 Flagship"
elif running; then
  echo "[install] 退出正在运行的 Flagship"
  osascript -e 'quit app "Flagship"' || true
  for _ in $(seq 1 20); do
    running || break
    sleep 0.5
  done
  if running; then
    echo "[install] 错误：Flagship 在 10 秒内未退出，请手动退出后重试" >&2
    exit 1
  fi
fi

echo "[install] 安装到 $DEST"
# 备份上一版（覆盖上一个备份），供启动失败时回滚；用 mv（同卷改名），正在运行的旧 app 不受影响。
PREV="$INSTALL_DIR/.$APP_NAME.prev"
if [ -d "$DEST" ]; then
  rm -rf "$PREV"
  mv "$DEST" "$PREV"
  echo "[install] 已备份上一版到 $PREV"
fi
ditto "$APP" "$DEST"
phase_done "安装"
# 刷新图标缓存：先 mv 旧包再 ditto 新包，LaunchServices / Dock 仍会沿用缓存的旧图标。
# touch 更新包的修改时间，再用 lsregister 重新登记；都不需要 sudo，失败一律忽略；不 killall Dock。
LSREGISTER="${FLAGSHIP_LSREGISTER:-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}"
touch "$DEST" 2>/dev/null || true
if [ -x "$LSREGISTER" ] && "$LSREGISTER" -f "$DEST" >/dev/null 2>&1; then
  echo "[install] 已刷新图标注册（touch + lsregister）：$DEST"
else
  echo "[install] 跳过图标注册（lsregister 不可用或执行失败，不影响安装）"
fi
# 未签名应用：去掉隔离属性，避免 Gatekeeper 拦截
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

echo "[install] 完成。若首次启动被 Gatekeeper 拦截，可执行："
echo "  xattr -dr com.apple.quarantine \"$DEST\""
echo "或在 系统设置 > 隐私与安全性 中点击“仍要打开”。"
