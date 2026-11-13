import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(join(__dirname, '..', '..', 'src', 'renderer', 'styles.css'), 'utf8')

interface Rule {
  selector: string
  decls: Record<string, string>
}

/** 极简 CSS 解析：只处理本项目样式（无嵌套规则；忽略注释与 @keyframes）。 */
function parseRules(text: string): Rule[] {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules: Rule[] = []
  const re = /([^{}@]+)\{([^{}]*)\}/g
  for (let m = re.exec(stripped); m; m = re.exec(stripped)) {
    const decls: Record<string, string> = {}
    for (const d of m[2].split(';')) {
      const i = d.indexOf(':')
      if (i > 0) decls[d.slice(0, i).trim()] = d.slice(i + 1).trim()
    }
    rules.push({ selector: m[1].trim(), decls })
  }
  return rules
}

const rules = parseRules(css)
const ruleOf = (selector: string): Rule | undefined => rules.find((r) => r.selector === selector)

// 悬停 / 聚焦 / 展开状态只允许改这些不影响布局的属性。
const SAFE = new Set(['background', 'background-color', 'color', 'opacity', 'border-color', 'visibility', 'cursor', 'text-decoration', 'box-shadow', 'outline', 'transition'])

describe('悬停不改变布局（TK-43）', () => {
  const hoverRules = rules.filter((r) => /:(hover|focus-visible)/.test(r.selector) || /\[aria-expanded/.test(r.selector))

  it('样式表里有悬停规则可检查', () => {
    expect(hoverRules.length).toBeGreaterThan(5)
  })

  it('所有 :hover / :focus-visible / [aria-expanded] 规则只改背景色、颜色、透明度等，不改尺寸与排版', () => {
    const bad = hoverRules.flatMap((r) => Object.keys(r.decls).filter((p) => !SAFE.has(p)).map((p) => `${r.selector} { ${p} }`))
    expect(bad).toEqual([])
  })

  it('会话行：固定高度；标题行不换行、超出省略；操作按钮不用 display 切换（始终占位，只改透明度）', () => {
    const row = ruleOf('.session-row')
    expect(row?.decls['height']).toBeDefined()
    const title = ruleOf('.row-title')
    expect(title?.decls['flex-wrap']).toBe('nowrap')
    expect(title?.decls['overflow']).toBe('hidden')
    const btn = ruleOf('.row-menu-btn')
    expect(btn?.decls['opacity']).toBe('0')
    expect(btn?.decls['width']).toBeDefined()
    expect(btn?.decls['display']).not.toBe('none')
    expect(rules.some((r) => r.selector.includes('.row-actions'))).toBe(false)
  })

  it('菜单是浮层（fixed），不参与布局', () => {
    expect(ruleOf('.context-menu')?.decls['position']).toBe('fixed')
  })
})
