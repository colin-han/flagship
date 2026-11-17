#!/usr/bin/env bash
# 在登录钥匙串创建本机自签名代码签名证书（默认名 "Flagship Local Signing"）。
# 已存在则跳过；不需要 sudo。用途：让每次构建的 designated requirement 稳定，
# 这样 macOS 隐私授权（TCC：网络卷、文稿、桌面等）跨版本更新依然有效。
# 用法：[FLAGSHIP_SIGN_IDENTITY=<证书名>] [FLAGSHIP_SIGN_KEYCHAIN=<钥匙串路径>] bash scripts/setup-signing.sh
set -euo pipefail

NAME="${FLAGSHIP_SIGN_IDENTITY:-Flagship Local Signing}"
KEYCHAIN="${FLAGSHIP_SIGN_KEYCHAIN:-$HOME/Library/Keychains/login.keychain-db}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/flagship-signing.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# 不加 -v 列出"存在的"，加 -v 列出"被信任、可用的"：自签名证书必须设为代码签名受信任，codesign 才肯用。
exists() { security find-identity -p codesigning "$KEYCHAIN" 2>/dev/null | grep -qF "\"$NAME\""; }
usable() { security find-identity -v -p codesigning "$KEYCHAIN" 2>/dev/null | grep -qF "\"$NAME\""; }

if ! exists; then
  PASS="flagship-$$-$RANDOM"
  # 用系统自带 LibreSSL：Homebrew 的 OpenSSL 3 导出的 p12 加密算法 security import 读不了。
  OPENSSL=/usr/bin/openssl
  "$OPENSSL" req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout "$TMP/key.pem" -out "$TMP/cert.pem" \
    -subj "/CN=$NAME" \
    -addext "basicConstraints=critical,CA:false" \
    -addext "keyUsage=critical,digitalSignature" \
    -addext "extendedKeyUsage=critical,codeSigning" 2>/dev/null
  "$OPENSSL" pkcs12 -export -inkey "$TMP/key.pem" -in "$TMP/cert.pem" \
    -name "$NAME" -passout "pass:$PASS" -out "$TMP/cert.p12"
  security import "$TMP/cert.p12" -k "$KEYCHAIN" -P "$PASS" -T /usr/bin/codesign >/dev/null
  echo "[signing] 已创建代码签名证书：${NAME}（${KEYCHAIN}）"
fi

if usable; then
  echo "[signing] 证书已受信任，可用于签名：${NAME}"
  exit 0
fi

# 仅对这一张证书设置"代码签名"信任（用户域，不改系统域）；macOS 会弹出一次密码确认。
security find-certificate -c "$NAME" -p "$KEYCHAIN" > "$TMP/trust.pem"
echo "[signing] 设置证书的代码签名信任（macOS 会弹出密码确认，一次即可）"
security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$TMP/trust.pem"
if usable; then
  echo "[signing] 完成。首次签名时钥匙串若弹出访问确认，点“始终允许”。"
else
  echo "[signing] 错误：证书仍不可用于签名，请在“钥匙串访问”中把该证书的“代码签名”设为“始终信任”" >&2
  exit 1
fi
