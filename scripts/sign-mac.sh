#!/usr/bin/env bash
# 用本机自签名证书给 .app 签名（由 scripts/after-pack.mjs 在打包后调用）。
# 用法：bash scripts/sign-mac.sh <App 路径> <appId>
# 证书不存在时保持 ad-hoc 签名并警告，绝不让构建 / 发布失败。
# 环境变量：FLAGSHIP_SIGN_IDENTITY 证书名（默认 "Flagship Local Signing"）；
#   FLAGSHIP_SIGN_KEYCHAIN 指定钥匙串（默认搜索全部）；FLAGSHIP_SIGN_DISABLE=1 跳过。
set -uo pipefail
# 注意：macOS 自带 bash 3.2 下 set -u 展开空数组会报 unbound variable，空数组一律用 ${ARR[@]+"${ARR[@]}"} 写法。

APP="${1:?缺少 .app 路径}"
APP_ID="${2:?缺少 appId}"
NAME="${FLAGSHIP_SIGN_IDENTITY:-Flagship Local Signing}"

if [ -n "${FLAGSHIP_SIGN_DISABLE:-}" ]; then
  echo "[signing] FLAGSHIP_SIGN_DISABLE 已设置：保持 ad-hoc 签名"
  exit 0
fi

KC_ARGS=()
[ -n "${FLAGSHIP_SIGN_KEYCHAIN:-}" ] && KC_ARGS=("${FLAGSHIP_SIGN_KEYCHAIN}")

if ! security find-identity -p codesigning ${KC_ARGS[@]+"${KC_ARGS[@]}"} 2>/dev/null | grep -qF "\"$NAME\""; then
  echo "[signing] 警告：未找到代码签名证书「${NAME}」，保持 ad-hoc 签名。" >&2
  echo "[signing] 每次更新后 macOS 隐私授权会失效；运行 bash scripts/setup-signing.sh 创建证书后重新构建。" >&2
  codesign --force --deep --sign - --identifier "$APP_ID" "$APP" >/dev/null 2>&1 || true
  exit 0
fi

SIGN_KC=()
[ -n "${FLAGSHIP_SIGN_KEYCHAIN:-}" ] && SIGN_KC=(--keychain "${FLAGSHIP_SIGN_KEYCHAIN}")
if codesign --force --deep --sign "$NAME" --identifier "$APP_ID" ${SIGN_KC[@]+"${SIGN_KC[@]}"} "$APP"; then
  echo "[signing] 已用「${NAME}」签名：${APP}（identifier=${APP_ID}）"
else
  echo "[signing] 警告：签名失败，回退为 ad-hoc 签名（构建继续）。" >&2
  codesign --force --deep --sign - --identifier "$APP_ID" "$APP" >/dev/null 2>&1 || true
fi
exit 0
