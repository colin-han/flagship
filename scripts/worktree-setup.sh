#!/bin/bash
# 本仓库 worktree 的依赖准备（TK-652 / D-157）：从主工作目录克隆 node_modules 再安装；已有 node_modules 时只安装。
#   bash scripts/worktree-setup.sh [--replace]     在要准备的 worktree 里运行
# 说明见仓库 CLAUDE.md「worktree 的依赖」。兼容 macOS 自带 bash 3.2。
set -eu
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# agent 会话里裸 node 不可用（见 CLAUDE.md「发布流程」）：有 volta 时经 volta
if command -v volta >/dev/null 2>&1; then
  NODE_CMD="${NODE_CMD:-volta run node}"
  YARN_CMD="${YARN_CMD:-volta run yarn}"
else
  NODE_CMD="${NODE_CMD:-node}"
  YARN_CMD="${YARN_CMD:-yarn}"
fi
# yarn 把 YARN_ 开头的环境变量当配置项（YARN_CMD 会让它直接报错），换个名字传给入口
export WORKTREE_SETUP_YARN="$YARN_CMD"
unset YARN_CMD
# shellcheck disable=SC2086
exec $NODE_CMD "$SCRIPT_DIR/worktree-setup.mjs" "$@"
