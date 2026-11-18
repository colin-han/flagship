import { describe, expect, it } from 'vitest'
import { THEME_COLORS, isThemeColor, themeColorOf, themeColors } from '../../src/shared/projectTheme'
import { composerPlaceholder } from '../../src/renderer/composerLogic'
import { settingsFormOf, settingsFormProblem, settingsPatchOf } from '../../src/renderer/newProjectLogic'
import type { ProjectConfig } from '../../src/shared/types'

const cfg = (slug: string, themeColor?: string): ProjectConfig => ({ slug, name: slug, repoPath: '/r', mainBranch: 'develop', goal: '', worktreeRoot: '/w', sessions: [], ...(themeColor ? { themeColor } : {}) })

describe('默认主题色分配', () => {
  it('按 slug 稳定：同一项目重复计算、与传入顺序无关', () => {
    const a = [{ slug: 'alpha' }, { slug: 'beta' }, { slug: 'gamma' }]
    const x = themeColors(a)
    const y = themeColors([...a].reverse())
    expect([...x.entries()].sort()).toEqual([...y.entries()].sort())
    expect(themeColorOf({ slug: 'alpha' }, a)).toBe(x.get('alpha'))
  })
  it('已有项目之间尽量不撞色（预设色数量内必不重复）', () => {
    const ps = Array.from({ length: THEME_COLORS.length }, (_, i) => ({ slug: `proj-${i}` }))
    expect(new Set(themeColors(ps).values()).size).toBe(THEME_COLORS.length)
  })
  it('用尽预设色后允许重复，不抛错', () => {
    const ps = Array.from({ length: THEME_COLORS.length + 3 }, (_, i) => ({ slug: `p${i}` }))
    expect(themeColors(ps).size).toBe(ps.length)
  })
})

describe('设置的主题色生效', () => {
  it('合法 themeColor 优先，并让其他项目避开它', () => {
    const m = themeColors([{ slug: 'a', themeColor: '#123456' }, { slug: 'b' }])
    expect(m.get('a')).toBe('#123456')
    expect([...m.values()].filter((c) => c === '#123456')).toHaveLength(1)
  })
  it('非法值忽略，回退到自动分配', () => {
    expect(isThemeColor('red')).toBe(false)
    expect(THEME_COLORS).toContain(themeColors([{ slug: 'a', themeColor: 'red' }]).get('a'))
  })
  it('设置表单：修改与清除生成 patch，非法值被拒', () => {
    const c = cfg('a')
    const f = settingsFormOf(c)
    expect(settingsPatchOf(c, f)).toBeUndefined()
    expect(settingsPatchOf(c, { ...f, themeColor: '#abcdef' })).toEqual({ themeColor: '#abcdef' })
    expect(settingsPatchOf(cfg('a', '#abcdef'), { ...f, themeColor: '' })).toEqual({ themeColor: null })
    expect(settingsFormProblem({ ...f, themeColor: 'blue' })).toBe('主题色必须是 #rrggbb')
  })
})

describe('主入口占位文字', () => {
  it('写明项目名', () => {
    expect(composerPlaceholder('Flagship')).toContain('发给 Flagship 的消息')
  })
})
