import { describe, expect, it } from 'vitest'
import { menuProjects, orderStartedProjects, projectAt, projectNumbers, sortProjectsByName, StartedProjects } from '../../src/shared/projectOrder'
import { projectSwitchIndex } from '../../src/renderer/shortcuts'

const p = (slug: string, name: string) => ({ slug, name })

describe('StartedProjects（TK-186：只是集合）', () => {
  it('加入 / 移除 / 重复加入', () => {
    const o = new StartedProjects()
    expect(o.add('a')).toBe(true)
    expect(o.add('a')).toBe(false)
    expect(o.add('b')).toBe(true)
    expect(o.remove('a')).toBe(true)
    expect(o.remove('zzz')).toBe(false)
    expect(o.list()).toEqual(['b'])
  })
  it('list 返回副本', () => {
    const o = new StartedProjects()
    o.add('a')
    o.list().push('x')
    expect(o.list()).toEqual(['a'])
  })
})

describe('orderStartedProjects：按显示名字母序', () => {
  it('不区分大小写、数字按数值（自然排序）', () => {
    const projects = [p('s1', 'beta'), p('s2', 'Alpha'), p('s3', 'proj10'), p('s4', 'proj2'), p('s5', 'Gamma')]
    expect(orderStartedProjects(['s1', 's2', 's3', 's4', 's5'], projects)).toEqual(['s2', 's1', 's5', 's4', 's3'])
  })
  it('启动先后不影响顺序', () => {
    const projects = [p('b', 'B'), p('a', 'A')]
    expect(orderStartedProjects(['b', 'a'], projects)).toEqual(['a', 'b'])
    expect(orderStartedProjects(['a', 'b'], projects)).toEqual(['a', 'b'])
  })
  it('同名时按 slug 排序，结果稳定', () => {
    const projects = [p('z-proj', 'Same'), p('a-proj', 'same')]
    expect(orderStartedProjects(['z-proj', 'a-proj'], projects)).toEqual(['a-proj', 'z-proj'])
    expect(orderStartedProjects(['a-proj', 'z-proj'], projects)).toEqual(['a-proj', 'z-proj'])
  })
  it('改名后重新编号', () => {
    const before = [p('x', 'Apple'), p('y', 'Banana')]
    expect(orderStartedProjects(['x', 'y'], before)).toEqual(['x', 'y'])
    const after = [p('x', 'Zebra'), p('y', 'Banana')]
    expect(orderStartedProjects(['x', 'y'], after)).toEqual(['y', 'x'])
  })
  it('未启动的项目不编号；配置里没有的 slug 忽略', () => {
    const projects = [p('a', 'A'), p('b', 'B'), p('c', 'C')]
    expect(orderStartedProjects(['c', 'a', 'ghost'], projects)).toEqual(['a', 'c'])
    expect([...projectNumbers(orderStartedProjects(['c', 'a'], projects))]).toEqual([['a', 1], ['c', 2]])
  })
  it('不修改入参', () => {
    const projects = [p('b', 'B'), p('a', 'A')]
    sortProjectsByName(projects)
    expect(projects.map((x) => x.slug)).toEqual(['b', 'a'])
  })
})

describe('projectNumbers / projectAt', () => {
  const many = Array.from({ length: 12 }, (_, i) => `p${i + 1}`)
  it('超过 9 个只给前 9 个编号', () => {
    const m = projectNumbers(many)
    expect(m.size).toBe(9)
    expect(m.get('p9')).toBe(9)
    expect(m.has('p10')).toBe(false)
  })
  it('projectAt：按编号取项目，越界 / 0 / 10 返回 undefined', () => {
    expect(projectAt(many, 1)).toBe('p1')
    expect(projectAt(many, 9)).toBe('p9')
    expect(projectAt(many, 10)).toBeUndefined()
    expect(projectAt(many, 0)).toBeUndefined()
    expect(projectAt(['a'], 2)).toBeUndefined()
  })
})

describe('menuProjects：项目菜单顺序', () => {
  it('已启动的按名字母序在前，未启动的在后并保持原顺序', () => {
    const projects = [p('d', 'Delta'), p('c', 'Charlie'), p('b', 'Bravo'), p('a', 'Alpha')]
    expect(menuProjects(projects, ['c', 'a']).map((x) => x.slug)).toEqual(['a', 'c', 'd', 'b'])
  })
  it('都没启动时保持原顺序', () => {
    const projects = [p('b', 'B'), p('a', 'A')]
    expect(menuProjects(projects, []).map((x) => x.slug)).toEqual(['b', 'a'])
  })
})

describe('projectSwitchIndex：⌃数字（TK-180）', () => {
  const key = (code: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods })
  it('⌃1~9 触发', () => {
    expect(projectSwitchIndex(key('Digit1', { ctrlKey: true }), true)).toBe(1)
    expect(projectSwitchIndex(key('Digit9', { ctrlKey: true }), true)).toBe(9)
    expect(projectSwitchIndex(key('Numpad3', { ctrlKey: true }), true)).toBe(3)
  })
  it('⌘数字、⌥⌘数字、单独数字、⌃0 与组合修饰键不触发', () => {
    expect(projectSwitchIndex(key('Digit1', { metaKey: true }), true)).toBeNull()
    expect(projectSwitchIndex(key('Digit1', { metaKey: true, altKey: true }), true)).toBeNull()
    expect(projectSwitchIndex(key('Digit1'), true)).toBeNull()
    expect(projectSwitchIndex(key('Digit0', { ctrlKey: true }), true)).toBeNull()
    expect(projectSwitchIndex(key('Digit1', { ctrlKey: true, metaKey: true }), true)).toBeNull()
    expect(projectSwitchIndex(key('Digit1', { ctrlKey: true, shiftKey: true }), true)).toBeNull()
  })
  it('非 mac 不启用', () => {
    expect(projectSwitchIndex(key('Digit1', { ctrlKey: true }), false)).toBeNull()
  })
})
