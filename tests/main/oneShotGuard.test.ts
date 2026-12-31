import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 守护（TK-734）：`claude -p` 只在 src/main/session/oneShotClaude.ts 里启动。新增一次性 agent 用 readOnlyArgs 与 runOneShot。
 * 确实要自己带 `-p` 的登记在下面并写明原因。
 */
const ROOT = resolve(__dirname, '../..')
const DEFINITION = 'src/main/session/oneShotClaude.ts'

const ALLOWED: Record<string, string> = {
  'src/main/activity/summarizer.ts': '活动总结：不给任何工具、最小环境，参数自定；仍由 runOneShot 启动',
  'src/main/coordinator/prompt.ts': '总协调者：对话式多轮会话',
  'src/main/project/setupAssistant.ts': '建项目助手：对话式多轮会话',
  'src/main/session/claudeCli.ts': '设置页测试 Model Provider 连通性：发一句 ping，不是 agent'
}

/** `-p` / `--print` 作为 claude 的参数：数组开头（或单独成行），后面还是一个字符串。git、ps、lsof 的 -p 不在开头或后面是变量。 */
const PRINT_MODE = /(\[\s*|^\s*)['"](-p|--print)['"]\s*,\s*['"]/m

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const path = join(dir, d.name)
    if (d.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(d.name) ? [path] : []
  })
}

describe('claude -p 只在一处启动', () => {
  const found = sourceFiles(join(ROOT, 'src'))
    .filter((f) => PRINT_MODE.test(readFileSync(f, 'utf8')))
    .map((f) => relative(ROOT, f))
    .filter((f) => f !== DEFINITION)

  it('规则认得出这些写法', () => {
    for (const bad of ["spawn(bin, ['-p', '--model', m])", "const a = [\n  '-p',\n  '--model'\n]", "return ['--print', 'x']"]) expect(PRINT_MODE.test(bad)).toBe(true)
    for (const ok of ["run('ps', ['-o', 'pid=', '-p', pid])", "['commit-tree', tree, '-p', base]"]) expect(PRINT_MODE.test(ok)).toBe(false)
  })

  it('src 里没有登记之外的启动处', () => {
    expect(found.filter((f) => ALLOWED[f] === undefined)).toEqual([])
  })

  it('登记的例外都还在用', () => {
    expect(Object.keys(ALLOWED).filter((f) => !found.includes(f))).toEqual([])
  })
})
