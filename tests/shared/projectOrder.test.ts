import { describe, expect, it } from 'vitest'
import { projectAt, projectNumbers, StartOrder } from '../../src/shared/projectOrder'
import { projectSwitchIndex } from '../../src/renderer/shortcuts'

describe('StartOrder（TK-180）', () => {
  it('按启动顺序编号，重复启动不改变位置', () => {
    const o = new StartOrder()
    expect(o.add('a')).toBe(true)
    expect(o.add('b')).toBe(true)
    expect(o.add('a')).toBe(false)
    expect(o.list()).toEqual(['a', 'b'])
  })
  it('关闭后移出，后面的依次前移；重新启动排到最后', () => {
    const o = new StartOrder()
    for (const s of ['a', 'b', 'c']) o.add(s)
    expect(o.remove('a')).toBe(true)
    expect(o.remove('zzz')).toBe(false)
    expect(o.list()).toEqual(['b', 'c'])
    expect([...projectNumbers(o.list())]).toEqual([['b', 1], ['c', 2]])
    o.add('a')
    expect(o.list()).toEqual(['b', 'c', 'a'])
  })
  it('list 返回副本，外部修改不影响内部', () => {
    const o = new StartOrder()
    o.add('a')
    o.list().push('x')
    expect(o.list()).toEqual(['a'])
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
  it('非 mac 不启用（Ctrl 是主修饰键，已用于打开讨论 / 任务）', () => {
    expect(projectSwitchIndex(key('Digit1', { ctrlKey: true }), false)).toBeNull()
  })
})
