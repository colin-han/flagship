import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { allStyles, styleImports } from '../helpers/styles'

const dir = join(__dirname, '..', '..', 'src', 'renderer')

describe('样式拆分（TK-461）', () => {
  it('入口 styles.css 只有 @import 与注释，没有样式规则', () => {
    const entry = readFileSync(join(dir, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rest = entry.replace(/^@import\s+'[^']+';\s*$/gm, '').trim()
    expect(rest).toBe('')
  })

  it('styles/ 下每个文件都被入口导入，且只导入一次（不会有文件漏掉）', () => {
    const imported = styleImports()
    expect(new Set(imported).size).toBe(imported.length)
    const onDisk = readdirSync(join(dir, 'styles')).filter((f) => f.endsWith('.css')).map((f) => `./styles/${f}`)
    expect([...imported].sort()).toEqual([...onDisk].sort())
  })

  it('导入顺序按文件名编号递增（层叠顺序靠它保证，新文件追加到末尾）', () => {
    const names = styleImports()
    expect([...names].sort()).toEqual(names)
  })

  it('拼接后的样式非空且括号配平', () => {
    const css = allStyles().replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css.length).toBeGreaterThan(10_000)
    expect((css.match(/\{/g) ?? []).length).toBe((css.match(/\}/g) ?? []).length)
  })
})
