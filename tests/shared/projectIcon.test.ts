import { describe, expect, it } from 'vitest'
import { defaultColorOf, defaultLetterOf, filterIcons, hashString, ICON_COLORS, ICON_LIBRARY, isIconName, normalizeIcon } from '../../src/shared/projectIcon'
import { PROJECT_ICON_COMPONENTS } from '../../src/renderer/projectIcons'

describe('图标库', () => {
  it('键名唯一、数量在合理范围；渲染端映射与库一一对应（不会出现选了却画不出来）', () => {
    const names = ICON_LIBRARY.map((i) => i.name)
    expect(new Set(names).size).toBe(names.length)
    expect(names.length).toBeGreaterThanOrEqual(60)
    expect(Object.keys(PROJECT_ICON_COMPONENTS).sort()).toEqual([...names].sort())
    for (const n of names) expect(PROJECT_ICON_COMPONENTS[n]).toBeTruthy()
    expect(ICON_COLORS).toHaveLength(8)
    expect(isIconName('Sailboat')).toBe(true)
    expect(isIconName('Nope')).toBe(false)
  })
})

describe('默认图标', () => {
  it('首字母：取项目名第一个字（大写，支持汉字）；名称为空取 slug；都没有为 ?', () => {
    expect(defaultLetterOf('flagship', 'flagship')).toBe('F')
    expect(defaultLetterOf('  成本面板', 'x')).toBe('成')
    expect(defaultLetterOf('', 'elm-query')).toBe('E')
    expect(defaultLetterOf('', '')).toBe('?')
  })
  it('哈希配色稳定：同一 slug 永远同色且在预设内；三个常用项目各不相同', () => {
    expect(hashString('flagship')).toBe(hashString('flagship'))
    for (const s of ['flagship', 'lupin', 'elm-query', 'a', '']) {
      expect(ICON_COLORS).toContain(defaultColorOf(s))
      expect(defaultColorOf(s)).toBe(defaultColorOf(s))
    }
    expect(new Set(['flagship', 'lupin', 'elm-query'].map(defaultColorOf)).size).toBe(3)
  })
})

describe('配置校验与回退', () => {
  it('合法配置原样通过；缺省不算错误', () => {
    const icon = { name: 'Rocket', color: ICON_COLORS[2] }
    expect(normalizeIcon(icon)).toEqual({ icon })
    expect(normalizeIcon(undefined)).toEqual({})
    expect(normalizeIcon(null)).toEqual({})
  })
  it('未知图标名 / 颜色不在预设 / 形状不对：回退默认并给出 warn', () => {
    expect(normalizeIcon({ name: 'Nope', color: ICON_COLORS[0] }).icon).toBeUndefined()
    expect(normalizeIcon({ name: 'Nope', color: ICON_COLORS[0] }).warn).toContain('Nope')
    expect(normalizeIcon({ name: 'Rocket', color: '#123456' }).warn).toContain('#123456')
    expect(normalizeIcon('x').warn).toBeDefined()
    expect(normalizeIcon([]).warn).toBeDefined()
    expect(normalizeIcon({ color: ICON_COLORS[0] }).warn).toBeDefined()
  })
})

describe('选择器搜索', () => {
  it('空串返回全部；中英文关键词都能命中；多词需同时命中；不区分大小写', () => {
    expect(filterIcons('')).toHaveLength(ICON_LIBRARY.length)
    expect(filterIcons('火箭').map((i) => i.name)).toEqual(['Rocket'])
    expect(filterIcons('DATABASE').map((i) => i.name)).toContain('Database')
    expect(filterIcons('帆船 sail').map((i) => i.name)).toEqual(['Sailboat'])
    expect(filterIcons('火箭 database')).toEqual([])
    expect(filterIcons('zzzz-no-match')).toEqual([])
  })
})
