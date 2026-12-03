import { describe, expect, it } from 'vitest'
import { createToggleGuard, isProjectSettingsKey, isSearchKey, isShortcutsKey, type KeyInput } from '../../src/main/shortcutsKey'

const key = (o: Partial<KeyInput> = {}): KeyInput => ({ type: 'keyDown', key: '/', code: 'Slash', meta: true, control: false, alt: false, shift: false, ...o })

describe('isShortcutsKey：⌘/ 按键判断', () => {
  it('macOS：⌘ 加 /（key 为 /，或 code 为 Slash）触发', () => {
    expect(isShortcutsKey(key(), true)).toBe(true)
    expect(isShortcutsKey(key({ key: '÷', code: 'Slash' }), true)).toBe(true)
  })
  it('不触发：⌘?（带 ⇧）、⌥⌘/、⌃⌘/、单独 /、其他键', () => {
    expect(isShortcutsKey(key({ key: '?', shift: true }), true)).toBe(false)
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

describe('isProjectSettingsKey：⌘. 按键判断（TK-392）', () => {
  const dot = (o: Partial<KeyInput> = {}): KeyInput => key({ key: '.', code: 'Period', ...o })
  it('macOS：⌘ 加 .（key 为 . 或 code 为 Period）触发', () => {
    expect(isProjectSettingsKey(dot(), true)).toBe(true)
    expect(isProjectSettingsKey(dot({ key: '≥' }), true)).toBe(true)
  })
  it('不触发：带 ⇧ / ⌥ / ⌃、单独 .、其他键、keyUp 与重复事件', () => {
    expect(isProjectSettingsKey(dot({ shift: true }), true)).toBe(false)
    expect(isProjectSettingsKey(dot({ alt: true }), true)).toBe(false)
    expect(isProjectSettingsKey(dot({ control: true }), true)).toBe(false)
    expect(isProjectSettingsKey(dot({ meta: false }), true)).toBe(false)
    expect(isProjectSettingsKey(key(), true)).toBe(false)
    expect(isProjectSettingsKey(dot({ type: 'keyUp' }), true)).toBe(false)
    expect(isProjectSettingsKey(dot({ isAutoRepeat: true }), true)).toBe(false)
  })
  it('其他平台用 Ctrl', () => {
    expect(isProjectSettingsKey(dot({ meta: false, control: true }), false)).toBe(true)
    expect(isProjectSettingsKey(dot(), false)).toBe(false)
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

describe('isSearchKey：⌘P 全局搜索（TK-320）', () => {
  const p = (o: Partial<KeyInput> = {}): KeyInput => key({ key: 'p', code: 'KeyP', ...o })
  it('macOS ⌘P、其他平台 Ctrl+P 触发；非英文布局按 code 判断', () => {
    expect(isSearchKey(p(), true)).toBe(true)
    expect(isSearchKey(p({ key: 'π' }), true)).toBe(true)
    expect(isSearchKey(p({ meta: false, control: true }), false)).toBe(true)
  })
  it('不触发：⇧⌘P、⌥⌘P、重复按键、松开、单独 P', () => {
    expect(isSearchKey(p({ shift: true }), true)).toBe(false)
    expect(isSearchKey(p({ alt: true }), true)).toBe(false)
    expect(isSearchKey(p({ isAutoRepeat: true }), true)).toBe(false)
    expect(isSearchKey(p({ type: 'keyUp' }), true)).toBe(false)
    expect(isSearchKey(p({ meta: false }), true)).toBe(false)
    expect(isSearchKey(key(), true)).toBe(false)
  })
})
