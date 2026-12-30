// pre-commit 钩子的决策逻辑（纯函数，便于单测；TK-188）。
// 输入暂存文件列表（git diff --cached --name-only --diff-filter=ACMR），输出要跑什么：
// - lint：要交给 eslint 的暂存文件（ts / tsx / mts / cts / mjs）；
// - typecheck：是否跑 typecheck（有 ts 类系文件或 tsconfig 变化才跑；纯文档 / 提示词 / 脚本 / package.json 提交跳过）。
// - 合并提交（MERGE_HEAD 存在，如 reviewer 在主工作目录完成合并）一律跳过：合并前已跑过完整检查。

const LINT_RE = /\.(?:tsx?|mts|cts|mjs)$/
const TYPE_RE = /\.(?:tsx?|mts|cts)$|(?:^|\/)tsconfig[^/]*\.json$/

/**
 * @param {readonly string[]} stagedFiles
 * @param {{ merging?: boolean }} [opts]
 * @returns {{ lint: string[]; typecheck: boolean }}
 */
export function planPreCommit(stagedFiles, opts = {}) {
  if (opts.merging) return { lint: [], typecheck: false }
  return {
    lint: stagedFiles.filter((f) => LINT_RE.test(f)),
    typecheck: stagedFiles.some((f) => TYPE_RE.test(f))
  }
}
