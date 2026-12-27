import { describe, expect, it } from 'vitest'
import { MERGE_PAGE, escFocusTarget, escLeavesReadonlyTerminal, interventionBar, isEndInterveneKey, isInterveneShortcut, reduceIntervention, shouldEndInterveneOnKey, terminalFocusRef, type FocusView, type InterventionState } from '../../src/renderer/interventionLogic'

describe('干预状态机', () => {
  it('默认只读；进入、结束', () => {
    let s: InterventionState = null
    s = reduceIntervention(s, { type: 'enter', session: 'a' })
    expect(s).toBe('a')
    s = reduceIntervention(s, { type: 'end' })
    expect(s).toBeNull()
  })
  it('切换到其他会话 / 主入口 / 其他视图自动结束；仍在同一会话保持', () => {
    expect(reduceIntervention('a', { type: 'view', session: 'a' })).toBe('a')
    expect(reduceIntervention('a', { type: 'view', session: 'b' })).toBeNull()
    expect(reduceIntervention('a', { type: 'view', session: null })).toBeNull()
    expect(reduceIntervention(null, { type: 'view', session: 'b' })).toBeNull()
  })
  it('进入另一个会话取代当前的；重启 / 重新加载复位（不持久化）', () => {
    expect(reduceIntervention('a', { type: 'enter', session: 'b' })).toBe('b')
    expect(reduceIntervention('b', { type: 'reset' })).toBeNull()
  })
})

describe('快捷键与提示条', () => {
  const key = (o: Partial<Parameters<typeof isInterveneShortcut>[0]>): Parameters<typeof isInterveneShortcut>[0] => ({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: '', ...o })
  it('只有 Cmd+Shift+I 触发（Ctrl+Shift+I 是 Windows / Linux 的开发者工具，不占用）', () => {
    expect(isInterveneShortcut(key({ metaKey: true, shiftKey: true, key: 'I' }))).toBe(true)
    expect(isInterveneShortcut(key({ metaKey: true, shiftKey: true, key: 'i' }))).toBe(true)
    expect(isInterveneShortcut(key({ ctrlKey: true, shiftKey: true, key: 'I' }))).toBe(false)
    expect(isInterveneShortcut(key({ metaKey: true, key: 'i' }))).toBe(false)
    expect(isInterveneShortcut(key({ metaKey: true, shiftKey: true, altKey: true, key: 'i' }))).toBe(false)
  })
  it('提示条文案', () => {
    expect(interventionBar('p-w1', false)).toEqual({ text: '只读 · 正在观察 p-w1', button: '我要干预' })
    expect(interventionBar('p-w1', true)).toEqual({ text: '干预中 · 你的输入会直接发给 p-w1', button: '结束干预' })
  })
})

describe('TK-322：⌃C 结束干预与 Esc 后的焦点去向', () => {
  const key = (o: Partial<Parameters<typeof isEndInterveneKey>[0]>): Parameters<typeof isEndInterveneKey>[0] => ({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: '', ...o })

  it('⌃C 只在干预中拦截；只读时不处理；⌘C（复制）/ ⌃⇧C / ⌥⌃C / 其他键不拦截', () => {
    expect(isEndInterveneKey(key({ ctrlKey: true, key: 'c' }))).toBe(true)
    expect(isEndInterveneKey(key({ ctrlKey: true, key: 'C' }))).toBe(true)
    expect(shouldEndInterveneOnKey(true, key({ ctrlKey: true, key: 'c' }))).toBe(true)
    expect(shouldEndInterveneOnKey(false, key({ ctrlKey: true, key: 'c' }))).toBe(false)
    expect(shouldEndInterveneOnKey(true, key({ metaKey: true, key: 'c' }))).toBe(false)
    expect(shouldEndInterveneOnKey(true, key({ ctrlKey: true, shiftKey: true, key: 'c' }))).toBe(false)
    expect(shouldEndInterveneOnKey(true, key({ ctrlKey: true, altKey: true, key: 'c' }))).toBe(false)
    expect(shouldEndInterveneOnKey(true, key({ ctrlKey: true, key: 'd' }))).toBe(false)
    expect(shouldEndInterveneOnKey(true, key({ key: 'c' }))).toBe(false)
  })

  const view = (o: Partial<FocusView> = {}): FocusView => ({ hasProject: true, selected: 'main', intervening: null, overlayOpen: false, ...o })
  it('Esc 收起详情面板后：主入口 → 聚焦输入框；只读终端 → 回主入口；干预中终端 → 回到终端；其他视图不变', () => {
    expect(escFocusTarget(view())).toBe('main-input')
    expect(escFocusTarget(view({ selected: 'p-worker-1' }))).toBe('back-to-main')
    expect(escFocusTarget(view({ selected: 'p-worker-1', intervening: 'p-worker-1' }))).toBe('terminal')
    // 干预的是别的会话（理论上切换会话已自动结束）：当前终端仍是只读
    expect(escFocusTarget(view({ selected: 'p-worker-1', intervening: 'p-worker-2' }))).toBe('back-to-main')
    expect(escFocusTarget(view({ overlayOpen: true }))).toBe('none')
    expect(escFocusTarget(view({ selected: 'p-worker-1', overlayOpen: true }))).toBe('none')
    expect(escFocusTarget(view({ hasProject: false }))).toBe('none')
  })

  it('只读终端里按 Esc 回主入口（面板开没开都一样）；干预中不拦截；别处已处理 / 在终端外的输入框里 / 有对话框时不抢', () => {
    const base = { intervening: false, key: 'Escape', defaultPrevented: false, editableOutsideTerminal: false, dialogOpen: false }
    expect(escLeavesReadonlyTerminal(base)).toBe(true)
    expect(escLeavesReadonlyTerminal({ ...base, intervening: true })).toBe(false)
    expect(escLeavesReadonlyTerminal({ ...base, key: 'Enter' })).toBe(false)
    expect(escLeavesReadonlyTerminal({ ...base, defaultPrevented: true })).toBe(false)
    expect(escLeavesReadonlyTerminal({ ...base, editableOutsideTerminal: true })).toBe(false)
    expect(escLeavesReadonlyTerminal({ ...base, dialogOpen: true })).toBe(false)
  })

  it('terminalFocusRef 区分会话', () => {
    expect(terminalFocusRef('a')).toBe('terminal:a')
  })
})

describe('合并页面的 Esc（TK-594）', () => {
  it('收起详情后停在合并页面', () => {
    expect(escFocusTarget({ hasProject: true, selected: MERGE_PAGE, intervening: null, overlayOpen: false })).toBe('none')
  })
})
