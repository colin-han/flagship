#!/usr/bin/env bash
# 给 .app 签名（由 scripts/after-pack.mjs 在打包后调用）。
# 用法：bash scripts/sign-mac.sh <App 路径> <appId>
# 签名身份选择顺序（TK-261，D-47 方案 A）：
#   1. 环境变量 FLAGSHIP_SIGN_IDENTITY（SHA-1 或证书名），手动指定；找不到则警告并继续往下；
#   2. 钥匙串里有效的 "Apple Development:" 身份（有 Team ID，钥匙串分区固定为 teamid:…，更新后不再反复弹密码）；多个取第一个，用 SHA-1 指定；
#   3. 自签名 "Flagship Local Signing"（没有 Team ID，分区只能用 cdhash，每次发布都要重新授权）；
#   4. ad-hoc（警告）。
# 任何情况下都不让构建 / 发布失败。仓库里不写死个人证书名称 / Team ID，运行时从钥匙串查找。
# 其他环境变量：FLAGSHIP_SIGN_KEYCHAIN 指定钥匙串（默认搜索全部）；FLAGSHIP_SIGN_DISABLE=1 跳过。
set -uo pipefail
# 注意：macOS 自带 bash 3.2 下 set -u 展开空数组会报 unbound variable，空数组一律用 ${ARR[@]+"${ARR[@]}"} 写法。

APP="${1:?缺少 .app 路径}"
APP_ID="${2:?缺少 appId}"
LOCAL_NAME="Flagship Local Signing"

if [ -n "${FLAGSHIP_SIGN_DISABLE:-}" ]; then
  echo "[signing] FLAGSHIP_SIGN_DISABLE 已设置：保持 ad-hoc 签名"
  exit 0
fi

KC_ARGS=()
[ -n "${FLAGSHIP_SIGN_KEYCHAIN:-}" ] && KC_ARGS=("${FLAGSHIP_SIGN_KEYCHAIN}")
SIGN_KC=()
[ -n "${FLAGSHIP_SIGN_KEYCHAIN:-}" ] && SIGN_KC=(--keychain "${FLAGSHIP_SIGN_KEYCHAIN}")

# 全部（含未受信的）/ 仅有效的签名身份列表，行形如：  1) <SHA-1> "<证书名>"
ALL_IDS="$(security find-identity -p codesigning ${KC_ARGS[@]+"${KC_ARGS[@]}"} 2>/dev/null || true)"
VALID_IDS="$(security find-identity -v -p codesigning ${KC_ARGS[@]+"${KC_ARGS[@]}"} 2>/dev/null || true)"

SIGN_ID=""   # 传给 codesign --sign 的值（SHA-1 或名称）
SIGN_LABEL="" # 日志里显示的证书通用名称

# 1. 手动指定（SHA-1 或证书名）
if [ -n "${FLAGSHIP_SIGN_IDENTITY:-}" ]; then
  WANT="$FLAGSHIP_SIGN_IDENTITY"
  LINE="$(printf '%s\n' "$ALL_IDS" | grep -F -- "$WANT" | head -n 1)"
  if [ -n "$LINE" ]; then
    SIGN_ID="$WANT"
    SIGN_LABEL="$(printf '%s\n' "$LINE" | sed -n 's/^[^"]*"\(.*\)".*$/\1/p')"
    [ -n "$SIGN_LABEL" ] || SIGN_LABEL="$WANT"
  else
    echo "[signing] 警告：FLAGSHIP_SIGN_IDENTITY 指定的身份未在钥匙串中找到，继续按默认顺序选择。" >&2
  fi
fi

# 2. 有效的 Apple Development 身份
if [ -z "$SIGN_ID" ]; then
  LINE="$(printf '%s\n' "$VALID_IDS" | grep -F '"Apple Development:' | head -n 1)"
  if [ -n "$LINE" ]; then
    SIGN_ID="$(printf '%s\n' "$LINE" | awk '{print $2}')"
    SIGN_LABEL="$(printf '%s\n' "$LINE" | sed -n 's/^[^"]*"\(.*\)".*$/\1/p')"
  fi
fi

# 3. 自签名证书
if [ -z "$SIGN_ID" ] && printf '%s\n' "$ALL_IDS" | grep -qF "\"$LOCAL_NAME\""; then
  SIGN_ID="$LOCAL_NAME"
  SIGN_LABEL="$LOCAL_NAME"
  echo "[signing] 提示：未找到有效的 Apple Development 身份，使用自签名证书（没有 Team ID，钥匙串授权每次发布后都可能要重新确认）。" >&2
fi

# 4. ad-hoc
if [ -z "$SIGN_ID" ]; then
  echo "[signing] 警告：未找到可用的代码签名身份（Apple Development / ${LOCAL_NAME}），保持 ad-hoc 签名。" >&2
  echo "[signing] 每次更新后 macOS 隐私授权会失效；登录 Apple Development 证书，或运行 bash scripts/setup-signing.sh 创建自签名证书后重新构建。" >&2
  codesign --force --deep --sign - --identifier "$APP_ID" "$APP" >/dev/null 2>&1 || true
  exit 0
fi

if codesign --force --deep --sign "$SIGN_ID" --identifier "$APP_ID" ${SIGN_KC[@]+"${SIGN_KC[@]}"} "$APP"; then
  TEAM="$(codesign -dv "$APP" 2>&1 | sed -n 's/^TeamIdentifier=//p' | head -n 1)"
  echo "[signing] 已用「${SIGN_LABEL}」签名：${APP}（identifier=${APP_ID}，TeamIdentifier=${TEAM:-未知}）"
  if [ "${TEAM:-not set}" = "not set" ]; then
    echo "[signing] 注意：签名结果没有 Team ID，钥匙串分区只能按 cdhash 授权。" >&2
  fi
else
  echo "[signing] 警告：签名失败，回退为 ad-hoc 签名（构建继续）。" >&2
  codesign --force --deep --sign - --identifier "$APP_ID" "$APP" >/dev/null 2>&1 || true
fi
exit 0
