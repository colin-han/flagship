import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 包边界（D-108 M0 / TK-503）：board-core 只放纯规则，供 Flagship、通用 MCP server 与 DSH 插件共用。
 * 不得 import app 源码（src/**、@shared）、Electron、终端（node-pty）与文件系统 / 子进程；eslint 也有同样的规则。
 */
const SRC = join(__dirname, '..', 'src')
const FORBIDDEN = [/^electron$/, /^node-pty$/, /^(node:)?fs(\/promises)?$/, /^(node:)?child_process$/, /^@shared\//, /(^|\/)src\/(main|shared|renderer|preload)(\/|$)/, /^\.\.\/\.\.\//]

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []
  })
}

describe('board-core 包边界', () => {
  it('src 下的模块不依赖 app 源码、Electron、终端、文件系统与子进程', () => {
    const bad: string[] = []
    for (const f of files(SRC)) {
      const text = readFileSync(f, 'utf8')
      for (const m of text.matchAll(/(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const spec = m[1] ?? m[2]
        if (FORBIDDEN.some((re) => re.test(spec))) bad.push(`${relative(SRC, f)} → ${spec}`)
      }
    }
    expect(bad).toEqual([])
  })
})
