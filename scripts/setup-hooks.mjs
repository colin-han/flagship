// postinstall：把 git 的 core.hooksPath 指向仓库内的 .githooks（TK-188）。
// 配置写在共享的 .git/config，所有 worktree 都生效；各 worktree 用自己检出的 .githooks（没有该目录的旧分支 git 会静默跳过）。
// 不在 git 仓库里（如源码包）时静默跳过。
import { execFileSync } from 'node:child_process'
import process from 'node:process'

try {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  if (root === '') process.exit(0)
  const cur = (() => {
    try {
      return execFileSync('git', ['config', '--get', 'core.hooksPath'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return ''
    }
  })()
  if (cur !== '.githooks') {
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, stdio: 'ignore' })
    process.stdout.write('[setup-hooks] 已设置 core.hooksPath=.githooks\n')
  }
} catch {
  // 没有 git 或不是仓库：跳过
}
