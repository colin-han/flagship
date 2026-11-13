#!/usr/bin/env bash
# 开发期脚本：把 SVG 图标渲染成 macOS 图标 resources/icon.icns（以及 512px 的 resources/icon.png）。
# 只在改图标时手动运行，产物提交进仓库；不是构建或运行时依赖。
#
# 依赖（本机工具，不进 package.json）：rsvg-convert（brew install librsvg）、iconutil（macOS 自带）。
# 用法：bash scripts/build-icon.sh [<svg>=resources/icon/flagship.svg]
set -euo pipefail

REPO_ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
SVG="${1:-$REPO_ROOT/resources/icon/flagship.svg}"
OUT_DIR="$REPO_ROOT/resources"

command -v rsvg-convert >/dev/null || { echo "[icon] 错误：需要 rsvg-convert（brew install librsvg）" >&2; exit 1; }
command -v iconutil >/dev/null || { echo "[icon] 错误：需要 iconutil（macOS 自带）" >&2; exit 1; }
[ -f "$SVG" ] || { echo "[icon] 错误：找不到 SVG：$SVG" >&2; exit 1; }

TMP="$(mktemp -d "${TMPDIR:-/tmp}/flagship-icon.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
SET="$TMP/icon.iconset"
mkdir -p "$SET"

# iconset 要求的 10 个尺寸（每个都直接从 SVG 渲染，不做二次缩放）
render() { rsvg-convert -w "$1" -h "$1" "$SVG" -o "$SET/$2"; }
render 16   icon_16x16.png
render 32   icon_16x16@2x.png
render 32   icon_32x32.png
render 64   icon_32x32@2x.png
render 128  icon_128x128.png
render 256  icon_128x128@2x.png
render 256  icon_256x256.png
render 512  icon_256x256@2x.png
render 512  icon_512x512.png
render 1024 icon_512x512@2x.png

iconutil -c icns "$SET" -o "$OUT_DIR/icon.icns"
rsvg-convert -w 512 -h 512 "$SVG" -o "$OUT_DIR/icon.png"
echo "[icon] 已生成 ${OUT_DIR}/icon.icns 与 icon.png（来源：${SVG}）"
