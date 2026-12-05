// pre-commit 钩子入口（TK-188）：先扫描暂存内容里的敏感信息（scripts/sensitive-scan.mjs）；
// 再只对暂存的 ts / tsx 文件跑 eslint，有 ts 改动时再跑 typecheck；纯文档提交跳过 eslint / typecheck。
// 由 .githooks/pre-commit 调用；失败（退出码非 0）会拦下提交。禁止用 --no-verify 绕过。
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import process from 'node:process'
import { planPreCommit } from './pre-commit-plan.mjs'

const git = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])
  .split('\0')
  .filter((f) => f !== '')
const mergeHead = git(['rev-parse', '--git-path', 'MERGE_HEAD'])
const plan = planPreCommit(staged, { merging: existsSync(mergeHead) })

const yarn = (args) => {
  const useVolta = spawnSync('volta', ['--version'], { stdio: 'ignore' }).status === 0
  const cmd = useVolta ? 'volta' : 'yarn'
  const full = useVolta ? ['run', 'yarn', ...args] : args
  return spawnSync(cmd, full, { stdio: 'inherit' }).status === 0
}

// 公开仓库防护：暂存的新增内容命中本机敏感词清单就拦下（合并提交也扫；清单不存在时只警告）。
if (spawnSync(process.execPath, ['scripts/sensitive-scan.mjs', '--staged'], { stdio: 'inherit' }).status !== 0) {
  process.stderr.write('[pre-commit] 敏感信息检查未通过：请修复后再提交（不要用 --no-verify 绕过）' + '\n')
  process.exit(1)
}

if (plan.lint.length > 0) {
  process.stdout.write(`[pre-commit] eslint（${plan.lint.length} 个暂存文件）` + '\n')
  if (!yarn(['eslint', '--no-warn-ignored', '--max-warnings=-1', ...plan.lint])) {
    process.stderr.write('[pre-commit] eslint 未通过：请修复后再提交（不要用 --no-verify 绕过）' + '\n')
    process.exit(1)
  }
}
if (plan.typecheck) {
  process.stdout.write('[pre-commit] typecheck' + '\n')
  if (!yarn(['typecheck'])) {
    process.stderr.write('[pre-commit] typecheck 未通过：请修复后再提交（不要用 --no-verify 绕过）' + '\n')
    process.exit(1)
  }
}
