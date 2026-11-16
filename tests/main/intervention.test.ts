import { describe, expect, it } from 'vitest'
import { InterventionTracker } from '../../src/main/session/intervention'

describe('InterventionTracker', () => {
  it('进入、结束；重复设置同一状态没有变化', () => {
    const t = new InterventionTracker()
    expect(t.set(1, 'a')).toEqual({ started: 'a' })
    expect(t.set(1, 'a')).toEqual({})
    expect(t.set(1, null)).toEqual({ ended: 'a' })
    expect(t.set(1, null)).toEqual({})
  })
  it('切换到另一个会话 = 先结束再开始', () => {
    const t = new InterventionTracker()
    t.set(1, 'a')
    expect(t.set(1, 'b')).toEqual({ ended: 'a', started: 'b' })
    expect(t.allows(1, 'a')).toBe(false)
    expect(t.allows(1, 'b')).toBe(true)
  })
  it('按窗口 + 会话校验：别的窗口 / 别的会话都不允许', () => {
    const t = new InterventionTracker()
    t.set(1, 'a')
    expect(t.allows(1, 'a')).toBe(true)
    expect(t.allows(2, 'a')).toBe(false)
    expect(t.allows(1, 'b')).toBe(false)
  })
  it('isActive：任一窗口在干预该会话；窗口关闭 / 重启后复位', () => {
    const t = new InterventionTracker()
    t.set(1, 'a')
    t.set(2, 'b')
    expect(t.isActive('a')).toBe(true)
    expect(t.isActive('c')).toBe(false)
    expect(t.clearWindow(1)).toEqual({ ended: 'a' })
    expect(t.isActive('a')).toBe(false)
    expect(t.clearWindow(1)).toEqual({})
    expect(t.isActive('b')).toBe(true)
  })
})
