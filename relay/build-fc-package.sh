#!/usr/bin/env bash
# 打 FC 部署包：dist-fc/ 里放 server.mjs、package.json 与手机网页（mobile/），再压成 flagship-relay.zip。
# 在仓库里运行（需要 ../mobile）：bash relay/build-fc-package.sh。兼容 macOS 自带 bash 3.2。
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
out="$here/dist-fc"
rm -rf "$out" "$here/flagship-relay.zip"
mkdir -p "$out/mobile"
cp "$here/server.mjs" "$here/package.json" "$out/"
cp -R "$here/../mobile/." "$out/mobile/"
(cd "$out" && zip -qr "$here/flagship-relay.zip" .)
echo "已生成 $out 与 $here/flagship-relay.zip（server.mjs 会自动使用同目录的 mobile/）"
