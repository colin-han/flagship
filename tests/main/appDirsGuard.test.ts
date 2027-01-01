import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 守护（TK-733）：app 管理的目录（合并、全量测试、验证、试跑、父任务目录）的登记文件名和路径只在
 * src/main/git/appDirs.ts 里写。别处要目录列表用 ownedAppDirs，要判断重名用 nameTaken。
 */
const ROOT = resolve(__dirname, '../..')
const DEFINITION = 'src/main/git/appDirs.ts'

const NAMES = `(MERGE_DIR_NAME|FULL_TEST_DIR_NAME|VERIFY_DIR_NAME|TRIAL_DIR_NAME|parentDirName\\(|['"\`](merge|full-test|verify|check-trial)['"\`]|['"\`]parent-)`
const RULES: readonly RegExp[] = [
  /(merge-dir|full-test-dir|verify-dir|check-trial-dir|parent-dirs)\.json/,
  // 把目录名作为路径拼接的参数（字符串的 .join(', ') 不算）
  new RegExp(`(\\bpath\\.|(?<![.\\w]))join\\([^\\n]*,\\s*${NAMES}`),
  /worktreeRoot\}\/(parent-|merge\b|full-test\b|verify\b|check-trial\b)/
]

const violates = (line: string): boolean => !/^\s*(\/\/|\*|\/\*)/.test(line) && !line.includes("'logs'") && RULES.some((r) => r.test(line))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name)
    if (d.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(d.name) ? [path] : []
  })
}

describe('app 管理的目录只在一处拼', () => {
  it('规则认得出这些写法', () => {
    const bad = [
      "const d = join(cfg.worktreeRoot, MERGE_DIR_NAME)",
      "path.join(cfg.worktreeRoot, parentDirName(id))",
      "join(root, 'full-test')",
      "join(cfg.worktreeRoot, TRIAL_DIR_NAME)",
      "`${cfg.worktreeRoot}/parent-${id}`",
      "join(dataDir, 'verify-dir.json')"
    ]
    expect(bad.filter((l) => !violates(l))).toEqual([])
    expect(["join(cfg.worktreeRoot, s.role)", "join(worktreeRoot, 'integration')", "join(dir, 'logs', 'full-test')"].filter(violates)).toEqual([])
  })

  it('src 里没有模型之外的写法', () => {
    const found = sourceFiles(join(ROOT, 'src')).flatMap((file) => {
      const rel = relative(ROOT, file)
      if (rel === DEFINITION) return []
      return readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((l, i) => (violates(l) ? [`${rel}:${i + 1} ${l.trim()}`] : []))
    })
    expect(found).toEqual([])
  })
})
