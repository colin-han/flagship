import { describe, expect, it } from 'vitest'
import { createToggleGuard, isShortcutsKey, type KeyInput } from '../../src/main/shortcutsKey'

const key = (o: Partial<KeyInput> = {}): KeyInput => ({ type: 'keyDown', key: '?', code: 'Slash', meta: true, control: false, alt: false, shift: true, ...o })

describe('isShortcutsKey：⌘? 按键判断', () => {
  it('macOS：⌘ 加 ? 触发（key 为 ?，或 / 键加 ⇧）', () => {
    expect(isShortcutsKey(key(), true)).toBe(true)
    expect(isShortcutsKey(key({ key: '/', code: 'Slash', shift: true }), true)).toBe(true)
    expect(isShortcutsKey(key({ key: '?', code: 'Minus', shift: true }), true)).toBe(true) // 其他布局：字符是 ? 即可
  })
  it('不触发：⌘/（没按 ⇧）、⌥⌘?、⌃⌘?、单独 ?、只有 ⇧?', () => {
    expect(isShortcutsKey(key({ key: '/', shift: false }), true)).toBe(false)
    expect(isShortcutsKey(key({ alt: true }), true)).toBe(false)
    expect(isShortcutsKey(key({ control: true }), true)).toBe(false)
    expect(isShortcutsKey(key({ meta: false }), true)).toBe(false)
    expect(isShortcutsKey(key({ key: 'a', code: 'KeyA' }), true)).toBe(false)
  })
  it('只响应按下：keyUp 与按住不放的重复事件不触发', () => {
    expect(isShortcutsKey(key({ type: 'keyUp' }), true)).toBe(false)
    expect(isShortcutsKey(key({ isAutoRepeat: true }), true)).toBe(false)
  })
  it('其他平台用 Ctrl，⌘（Win 键）不算', () => {
    expect(isShortcutsKey(key({ meta: false, control: true }), false)).toBe(true)
    expect(isShortcutsKey(key({ meta: true, control: false }), false)).toBe(false)
  })
})

describe('createToggleGuard：一次按键只切换一次', () => {
  it('窗口内重复触发只算一次，过了窗口再按才算新的一次；各窗口互不影响', () => {
    let t = 1000
    const once = createToggleGuard(() => t, 250)
    expect(once(1)).toBe(true)
    t += 10
    expect(once(1)).toBe(false) // 菜单 accelerator 与按键拦截同时响应
    expect(once(2)).toBe(true)
    t += 300
    expect(once(1)).toBe(true)
  })
})
