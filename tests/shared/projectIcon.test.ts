import { describe, expect, it } from 'vitest'
import { defaultColorOf, defaultLetterOf, filterIcons, hashString, ICON_COLORS, ICON_LIBRARY, isFileIcon, isIconName, normalizeIcon, validateIconPath } from '../../src/shared/projectIcon'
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
    for (const s of ['flagship', 'demo-app', 'elm-query', 'a', '']) {
      expect(ICON_COLORS).toContain(defaultColorOf(s))
      expect(defaultColorOf(s)).toBe(defaultColorOf(s))
    }
    expect(new Set(['flagship', 'demo-app', 'elm-query'].map(defaultColorOf)).size).toBe(3)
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

describe('validateIconPath（TK-99）', () => {
  it('合法相对路径：规范化为正斜杠、去掉 ./ 与多余分隔符，扩展名不区分大小写', () => {
    expect(validateIconPath('resources/icon.png')).toEqual({ path: 'resources/icon.png' })
    expect(validateIconPath('./docs//logo.SVG')).toEqual({ path: 'docs/logo.SVG' })
    expect(validateIconPath('a\\b\\c.webp')).toEqual({ path: 'a/b/c.webp' })
    expect(validateIconPath('a/../b/icon.ico')).toEqual({ path: 'b/icon.ico' })
    for (const ext of ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'icns']) expect(validateIconPath(`x.${ext}`).error).toBeUndefined()
  })
  it('拒绝：空、绝对路径、盘符、UNC、越界、NUL、超长、不支持的格式', () => {
    for (const bad of ['', '  ', '/etc/x.png', 'C:\\x.png', 'c:/x.png', '\\\\h\\s\\x.png', '../x.png', 'a/../../x.png', 'x\0.png', `${'a/'.repeat(300)}x.png`, 'x.txt', 'x', 'x.png.exe', '.png']) {
      expect(validateIconPath(bad).error, bad).toBeDefined()
    }
  })
})

describe('normalizeIcon：仓库文件与旧数据兼容（TK-99）', () => {
  it('仓库文件图标：路径被规范化；kind=file', () => {
    expect(normalizeIcon({ kind: 'file', path: './resources//icon.png' })).toEqual({ icon: { kind: 'file', path: 'resources/icon.png' } })
    expect(isFileIcon(normalizeIcon({ kind: 'file', path: 'a.svg' }).icon)).toBe(true)
  })
  it('不合法的文件路径 / 缺 path / 未知 kind：回退并给出 warn', () => {
    expect(normalizeIcon({ kind: 'file', path: '../x.png' }).warn).toContain('越出')
    expect(normalizeIcon({ kind: 'file' }).warn).toBeDefined()
    expect(normalizeIcon({ kind: 'file', path: 'x.txt' }).icon).toBeUndefined()
    expect(normalizeIcon({ kind: 'url', path: 'x.png' }).warn).toContain('未知的图标类型')
  })
  it('旧数据（没有 kind）视为图标库图标；显式 kind=library 同样接受', () => {
    const legacy = { name: 'Rocket', color: ICON_COLORS[1] }
    expect(normalizeIcon(legacy)).toEqual({ icon: legacy })
    expect(normalizeIcon({ kind: 'library', ...legacy })).toEqual({ icon: legacy })
    expect(isFileIcon(normalizeIcon(legacy).icon)).toBe(false)
  })
})
