import { execFileSync } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'

/** 只对测试进程生效的 git 配置：临时仓库用完就删，不需要落盘保证，也不需要后台清理。 */
const TEST_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['core.fsync', 'none'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false']
]

const firstGit = (path: string): string | undefined =>
  path.split(delimiter).filter(Boolean).map((d) => join(d, 'git')).find((f) => {
    try {
      accessSync(f, constants.X_OK)
      return true
    } catch {
      return false
    }
  })

const xcrunGit = (): string => execFileSync('/usr/bin/xcrun', ['-f', 'git'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/**
 * 测试进程的 git 环境（TK-572），由 vitest.config.ts 设给所有测试进程，不改用户的 git 配置。
 *
 * macOS 的 /usr/bin/git 是转发程序，每次先找到真正的 git 再启动它，多用十几毫秒；耗时测试要启动上万次 git。
 * 会用到它时，把真正的 git 所在目录放到 PATH 最前面；用户装了别的 git、不是 macOS、或找不到时，PATH 不变。
 */
export function testGitEnv(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, findGit: () => string = xcrunGit): Record<string, string> {
  const out: Record<string, string> = {}
  // 接在已有的 GIT_CONFIG_* 之后，不覆盖
  const start = Number(env.GIT_CONFIG_COUNT) || 0
  TEST_GIT_CONFIG.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = key
    out[`GIT_CONFIG_VALUE_${start + i}`] = value
  })
  out.GIT_CONFIG_COUNT = String(start + TEST_GIT_CONFIG.length)

  const path = env.PATH ?? ''
  if (platform !== 'darwin' || firstGit(path) !== '/usr/bin/git') return out
  try {
    const git = findGit()
    accessSync(git, constants.X_OK)
    out.PATH = [dirname(git), path].join(delimiter)
  } catch {
    // 没装命令行工具等：保持原样
  }
  return out
}
