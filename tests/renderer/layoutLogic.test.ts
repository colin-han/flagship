import { describe, expect, it } from 'vitest'
import { applyLayoutShortcut, layoutShortcut, loadPanelsCollapsed, parsePanelsCollapsed, PANELS_COLLAPSED_KEY, savePanelsCollapsed, toggleBoth } from '../../src/renderer/layoutLogic'

const key = (code: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods })

describe('layoutShortcut（TK-405）', () => {
  it('mac：⌘J 左栏、⌘K 右栏、⇧F12 两边', () => {
    expect(layoutShortcut(key('KeyJ', { metaKey: true }), true)).toBe('left')
    expect(layoutShortcut(key('KeyK', { metaKey: true }), true)).toBe('right')
    expect(layoutShortcut(key('F12', { shiftKey: true }), true)).toBe('both')
  })
  it('非 mac：Ctrl+J / Ctrl+K / Shift+F12', () => {
    expect(layoutShortcut(key('KeyJ', { ctrlKey: true }), false)).toBe('left')
    expect(layoutShortcut(key('KeyK', { ctrlKey: true }), false)).toBe('right')
    expect(layoutShortcut(key('F12', { shiftKey: true }), false)).toBe('both')
  })
  it('主修饰键不对（mac 上 ⌃J、非 mac 上 Meta+J）或多按了 ⌥ / ⇧ 不算', () => {
    expect(layoutShortcut(key('KeyJ', { ctrlKey: true }), true)).toBeNull()
    expect(layoutShortcut(key('KeyJ', { metaKey: true }), false)).toBeNull()
    expect(layoutShortcut(key('KeyJ', { metaKey: true, altKey: true }), true)).toBeNull()
    expect(layoutShortcut(key('KeyK', { metaKey: true, shiftKey: true }), true)).toBeNull()
    expect(layoutShortcut(key('KeyJ'), true)).toBeNull()
  })
  it('F12 必须恰好是 ⇧F12：单按、⌘F12、⌥⇧F12 都不算', () => {
    expect(layoutShortcut(key('F12'), true)).toBeNull()
    expect(layoutShortcut(key('F12', { shiftKey: true, metaKey: true }), true)).toBeNull()
    expect(layoutShortcut(key('F12', { shiftKey: true, altKey: true }), true)).toBeNull()
    expect(layoutShortcut(key('F12', { shiftKey: true, ctrlKey: true }), false)).toBeNull()
  })
  it('其他键不处理', () => {
    expect(layoutShortcut(key('KeyE', { metaKey: true }), true)).toBeNull()
    expect(layoutShortcut(key('F11', { shiftKey: true }), true)).toBeNull()
  })
})

describe('⇧F12 联动规则', () => {
  it('有一边展开着 → 两边都收起', () => {
    expect(toggleBoth({ left: false, right: false })).toEqual({ left: true, right: true })
    expect(toggleBoth({ left: true, right: false })).toEqual({ left: true, right: true })
    expect(toggleBoth({ left: false, right: true })).toEqual({ left: true, right: true })
  })
  it('两边都收起 → 两边都展开', () => {
    expect(toggleBoth({ left: true, right: true })).toEqual({ left: false, right: false })
  })
  it('applyLayoutShortcut：左右各自切换，不影响另一边', () => {
    expect(applyLayoutShortcut({ left: false, right: true }, 'left')).toEqual({ left: true, right: true })
    expect(applyLayoutShortcut({ left: false, right: true }, 'right')).toEqual({ left: false, right: false })
    expect(applyLayoutShortcut({ left: false, right: true }, 'both')).toEqual({ left: true, right: true })
  })
})

describe('状态持久化', () => {
  it('解析：缺失 / 非法 / 非对象回到全部展开；只认 true', () => {
    expect(parsePanelsCollapsed(null)).toEqual({ left: false, right: false })
    expect(parsePanelsCollapsed('not json')).toEqual({ left: false, right: false })
    expect(parsePanelsCollapsed('5')).toEqual({ left: false, right: false })
    expect(parsePanelsCollapsed('{"left":true,"right":"yes"}')).toEqual({ left: true, right: false })
  })
  it('保存后能读回；存储抛错时不崩溃并回到默认', () => {
    const mem = new Map<string, string>()
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) }
    savePanelsCollapsed(storage, { left: true, right: false })
    expect(mem.get(PANELS_COLLAPSED_KEY)).toBe('{"left":true,"right":false}')
    expect(loadPanelsCollapsed(storage)).toEqual({ left: true, right: false })
    const broken = {
      getItem: (): string => {
        throw new Error('denied')
      },
      setItem: (): void => {
        throw new Error('denied')
      }
    }
    expect(loadPanelsCollapsed(broken)).toEqual({ left: false, right: false })
    expect(() => savePanelsCollapsed(broken, { left: true, right: true })).not.toThrow()
  })
})
