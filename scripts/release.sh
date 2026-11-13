#!/usr/bin/env bash
# 发布：从 main 建发布分支，合并 develop，升版本号，跑全部检查，通过后让 main 快进到发布分支并打本地 tag。
# 用法：bash scripts/release.sh [patch|minor|major|<x.y.z>]     （默认 patch）
#
# 任一步失败都不会动 main：
#   - 冲突 / 检查失败：保留发布分支 release/v<版本> 以便排查（脚本不自动删除，提示删除命令）
#   - main 已在某个 worktree 检出且工作区不干净：拒绝
# 不修改 develop，不 push。
# 测试用：RELEASE_CHECK_COMMANDS 可覆盖检查命令（每行一条，在临时 worktree 中依次执行）。
set -euo pipefail

BUMP="${1:-patch}"
REPO_ROOT="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
g() { git -C "$REPO_ROOT" "$@"; }
die() { echo "[release] 错误：$*" >&2; exit 1; }
info() { echo "[release] $*"; }

DEFAULT_CHECKS='volta run yarn install --immutable
volta run yarn lint
volta run yarn typecheck
volta run yarn test
volta run yarn build'
CHECKS="${RELEASE_CHECK_COMMANDS:-$DEFAULT_CHECKS}"

# --- 1. 前置校验（全部在动任何东西之前，快速失败） ---
g rev-parse --verify --quiet "refs/heads/main" >/dev/null || die "仓库中不存在 main 分支"
g rev-parse --verify --quiet "refs/heads/develop" >/dev/null || die "仓库中不存在 develop 分支"
OLD_MAIN="$(g rev-parse refs/heads/main)"
DEVELOP_SHA="$(g rev-parse refs/heads/develop)"

if g merge-base --is-ancestor "$DEVELOP_SHA" "$OLD_MAIN"; then
  die "develop 没有 main 之外的新提交，没有可发布的内容"
fi

CURRENT="$(g show main:package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s).version;if(typeof v!=="string")throw new Error("version 不是字符串");console.log(v)}catch(e){console.error(e.message);process.exit(1)}})')" \
  || die "无法读取 main 上 package.json 的版本号"

# 计算新版本：patch / minor / major 或显式 x.y.z；必须是合法 semver 且大于当前版本。
NEW="$(node -e '
const [cur, bump] = process.argv.slice(1)
const re = /^(\d+)\.(\d+)\.(\d+)$/
const m = re.exec(cur)
if (!m) { console.error("当前版本 " + cur + " 不是 x.y.z 形式"); process.exit(1) }
const [a, b, c] = m.slice(1).map(Number)
let next
if (bump === "patch") next = [a, b, c + 1]
else if (bump === "minor") next = [a, b + 1, 0]
else if (bump === "major") next = [a + 1, 0, 0]
else {
  const n = re.exec(bump)
  if (!n) { console.error("版本参数必须是 patch | minor | major | x.y.z，收到：" + bump); process.exit(1) }
  next = n.slice(1).map(Number)
}
const cmp = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
if (cmp(next, [a, b, c]) <= 0) { console.error("新版本 " + next.join(".") + " 必须大于当前版本 " + cur); process.exit(1) }
console.log(next.join("."))
' "$CURRENT" "$BUMP")" || die "无法确定新版本号"

RELEASE_BRANCH="release/v$NEW"
TAG="v$NEW"
if g rev-parse --verify --quiet "refs/heads/$RELEASE_BRANCH" >/dev/null; then
  die "分支 $RELEASE_BRANCH 已存在（可能是上次失败的发布，确认无用后用 git branch -D $RELEASE_BRANCH 删除）"
fi
if g rev-parse --verify --quiet "refs/tags/$TAG" >/dev/null; then
  die "tag $TAG 已存在"
fi

# main 若已在某个 worktree 检出，工作区必须干净（最后要在那里快进）。
MAIN_WT="$(g worktree list --porcelain | awk '/^worktree /{p=substr($0,10)} /^branch refs\/heads\/main$/{print p; exit}')"
if [ -n "$MAIN_WT" ] && [ -n "$(git -C "$MAIN_WT" status --porcelain)" ]; then
  die "main 已在 $MAIN_WT 检出，且工作区不干净；请先清理后再发布"
fi

info "当前版本 $CURRENT → 新版本 ${NEW}（分支 ${RELEASE_BRANCH}，main=$(echo "$OLD_MAIN" | cut -c1-7)，develop=$(echo "$DEVELOP_SHA" | cut -c1-7)）"

# --- 2. 临时 worktree（路径由 mktemp 创建，trap 只清理脚本自己创建的路径） ---
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/flagship-release.XXXXXX")"
WORKTREE="$TMP_ROOT/wt"
OK=""
cleanup() {
  if [ -d "$WORKTREE" ]; then
    g worktree remove --force "$WORKTREE" 2>/dev/null || rm -rf "$WORKTREE"
    g worktree prune || true
  fi
  rm -rf "$TMP_ROOT"
  if [ -z "$OK" ] && g rev-parse --verify --quiet "refs/heads/$RELEASE_BRANCH" >/dev/null; then
    echo "[release] 发布失败，main 未改动。发布分支 $RELEASE_BRANCH 已保留以便排查；确认无用后可删除：" >&2
    echo "  git -C \"$REPO_ROOT\" branch -D $RELEASE_BRANCH" >&2
  fi
}
trap cleanup EXIT

g worktree add -b "$RELEASE_BRANCH" "$WORKTREE" main >/dev/null
w() { git -C "$WORKTREE" "$@"; }

# --- 3. 合并 develop ---
info "合并 develop 到 $RELEASE_BRANCH"
if ! w merge --no-ff --no-edit develop >/dev/null 2>&1; then
  CONFLICTS="$(w diff --name-only --diff-filter=U || true)"
  w merge --abort 2>/dev/null || true
  {
    echo "[release] 错误：develop 与 main 合并冲突，冲突文件："
    echo "$CONFLICTS" | sed 's/^/  - /'
  } >&2
  exit 1
fi

# --- 4. 升版本号（只改 version 字段，不重排格式） ---
info "更新 package.json 版本号 → $NEW"
(cd "$WORKTREE" && node -e '
const fs = require("fs")
const v = process.argv[1]
const s = fs.readFileSync("package.json", "utf8")
const re = /("version"\s*:\s*")[^"]*(")/
if (!re.test(s)) { console.error("package.json 中找不到 version 字段"); process.exit(1) }
const out = s.replace(re, "$1" + v + "$2")
if (JSON.parse(out).version !== v) { console.error("版本号写入后校验失败"); process.exit(1) }
fs.writeFileSync("package.json", out)
' "$NEW")
w add package.json
w commit -q -m "chore(release): v$NEW"

# --- 5. 检查（任一失败即退出，main 不动） ---
info "运行检查"
while IFS= read -r cmd; do
  [ -z "$cmd" ] && continue
  info "$ $cmd"
  if ! (cd "$WORKTREE" && bash -c "$cmd"); then
    die "检查失败：$cmd"
  fi
done <<< "$CHECKS"

# --- 6. 快进 main ---
NEW_SHA="$(w rev-parse HEAD)"
[ "$(g rev-parse refs/heads/main)" = "$OLD_MAIN" ] || die "发布过程中 main 前进了，请重新运行发布"
g merge-base --is-ancestor "$OLD_MAIN" "$NEW_SHA" || die "main 不是发布分支的祖先，无法快进"
if [ -n "$MAIN_WT" ]; then
  [ -z "$(git -C "$MAIN_WT" status --porcelain)" ] || die "main 已在 $MAIN_WT 检出，且工作区不干净；请先清理后再发布"
  info "在 $MAIN_WT 快进 main"
  git -C "$MAIN_WT" merge --ff-only "$RELEASE_BRANCH" >/dev/null
else
  info "快进 main（update-ref，带旧值保护）"
  g update-ref refs/heads/main "$NEW_SHA" "$OLD_MAIN"
fi

# --- 7. 本地 tag 与摘要（不 push） ---
g tag -a "$TAG" -m "Release $TAG" "$NEW_SHA"
OK=1
info "发布完成：v$NEW"
echo "  main：$(echo "$OLD_MAIN" | cut -c1-7) → $(echo "$NEW_SHA" | cut -c1-7)"
echo "  tag： ${TAG}（仅本地，未 push）"
echo "  发布分支 $RELEASE_BRANCH 已保留（可用 git branch -d 删除）"
echo "  本次包含的合并提交："
g log --oneline --merges "$OLD_MAIN..main" | sed 's/^/    /'
