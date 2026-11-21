#!/usr/bin/env bash
# 生成中继管理口令（256 位随机，base64url，43 个字符）。兼容 macOS 自带 bash 3.2。
#
# 用法：
#   bash gen-admin-token.sh            # 只打印口令（复制到 FC 环境变量 RELAY_ADMIN_TOKEN 与电脑端设置页）
#   bash gen-admin-token.sh <文件>     # 写入文件（权限 600，已存在则拒绝覆盖），供自建服务器的 RELAY_ADMIN_TOKEN_FILE 使用
#
# 口令只在你自己手里：中继只比较它的 SHA-256；不要提交进仓库、不要写进聊天。
set -eu

gen() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand 32 | openssl base64 -A | tr '+/' '-_' | tr -d '=\n'
  else
    head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'
  fi
}

if [ "$#" -ge 1 ]; then
  target="$1"
  if [ -e "$target" ]; then
    echo "拒绝覆盖已存在的文件：${target}" >&2
    exit 1
  fi
  umask 077
  gen > "$target"
  chmod 600 "$target"
  echo "已写入 ${target}（权限 600）"
else
  gen
  echo
fi
