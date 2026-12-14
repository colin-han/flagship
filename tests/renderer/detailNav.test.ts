import { describe, expect, it } from 'vitest'
import { EMPTY_DETAIL_NAV, DETAIL_NAV_LIMIT, canGoBack, canGoForward, detailNavDirection, isEditableTarget, pushDetailNav, stepDetailNav, type DetailNav } from '../../src/renderer/drawerLogic'

const open = (nav: DetailNav, current: string | null, ref: string): DetailNav => pushDetailNav(nav, current, ref)

describe('详情面板浏览历史（TK-459）', () => {
  it('面板关着时打开：历史从头开始，前进 / 后退都不可用', () => {
    const nav = open(EMPTY_DETAIL_NAV, null, 'TK-1')
    expect(nav.stack).toEqual(['TK-1'])
    expect(canGoBack(nav)).toBe(false)
    expect(canGoForward(nav)).toBe(false)
  })

  it('连续打开 3 个对象，后退 3 次依次回到原对象，再前进可恢复', () => {
    let nav = open(EMPTY_DETAIL_NAV, null, 'D-1')
    nav = open(nav, 'D-1', 'TK-2')
    nav = open(nav, 'TK-2', 'P-3')
    nav = open(nav, 'P-3', 'S-4')
    expect(nav.stack).toEqual(['D-1', 'TK-2', 'P-3', 'S-4'])
    const seen: string[] = []
    for (let i = 0; i < 3; i++) {
      nav = stepDetailNav(nav, 'back') as DetailNav
      seen.push(nav.stack[nav.index])
    }
    expect(seen).toEqual(['P-3', 'TK-2', 'D-1'])
    expect(canGoBack(nav)).toBe(false)
    expect(canGoForward(nav)).toBe(true)
    expect(stepDetailNav(nav, 'back')).toBeNull()
    for (let i = 0; i < 3; i++) nav = stepDetailNav(nav, 'forward') as DetailNav
    expect(nav.stack[nav.index]).toBe('S-4')
    expect(canGoForward(nav)).toBe(false)
    expect(stepDetailNav(nav, 'forward')).toBeNull()
  })

  it('打开同一对象不重复入栈', () => {
    const nav = open(EMPTY_DETAIL_NAV, null, 'D-1')
    expect(open(nav, 'D-1', 'D-1')).toBe(nav)
  })

  it('后退后打开新对象：丢弃前进分支；后退 / 前进到达标记 restore，新打开清除', () => {
    let nav = open(open(open(EMPTY_DETAIL_NAV, null, 'A-1'), 'A-1', 'B-2'), 'B-2', 'C-3')
    nav = stepDetailNav(nav, 'back') as DetailNav
    expect(nav.restore).toBe(true)
    nav = open(nav, 'B-2', 'D-4')
    expect(nav.stack).toEqual(['A-1', 'B-2', 'D-4'])
    expect(nav.restore).toBe(false)
    expect(canGoForward(nav)).toBe(false)
  })

  it('栈里当前项与面板实际显示的对象对不上时（历史已失效）重新开始', () => {
    const nav = open(EMPTY_DETAIL_NAV, null, 'D-1')
    expect(open(nav, 'TK-9', 'TK-2').stack).toEqual(['TK-2'])
  })

  it('历史条数有上限', () => {
    let nav = EMPTY_DETAIL_NAV
    let cur: string | null = null
    for (let i = 0; i < DETAIL_NAV_LIMIT + 10; i++) {
      nav = open(nav, cur, `TK-${i}`)
      cur = `TK-${i}`
    }
    expect(nav.stack).toHaveLength(DETAIL_NAV_LIMIT)
    expect(nav.stack[nav.index]).toBe(`TK-${DETAIL_NAV_LIMIT + 9}`)
  })
})

describe('detailNavDirection（⌘← / ⌘→）', () => {
  const key = (k: string, mods: Partial<{ metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }> = {}, target?: unknown) => ({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, target, ...mods })

  it('mac：⌘← 后退、⌘→ 前进', () => {
    expect(detailNavDirection(key('ArrowLeft', { metaKey: true }), true)).toBe('back')
    expect(detailNavDirection(key('ArrowRight', { metaKey: true }), true)).toBe('forward')
  })

  it('⌥⌘← / ⌥⌘→（分屏切焦点）、⇧⌘←、单独的方向键都不触发', () => {
    expect(detailNavDirection(key('ArrowLeft', { metaKey: true, altKey: true }), true)).toBeNull()
    expect(detailNavDirection(key('ArrowRight', { metaKey: true, shiftKey: true }), true)).toBeNull()
    expect(detailNavDirection(key('ArrowLeft'), true)).toBeNull()
    expect(detailNavDirection(key('ArrowUp', { metaKey: true }), true)).toBeNull()
  })

  it('非 mac：Alt+←/→；Ctrl+Alt+←/→（分屏切焦点）不触发', () => {
    expect(detailNavDirection(key('ArrowLeft', { altKey: true }), false)).toBe('back')
    expect(detailNavDirection(key('ArrowRight', { altKey: true, ctrlKey: true }), false)).toBeNull()
  })

  it('焦点在输入框 / 文本域 / 下拉框 / 可编辑区域里不触发（保持系统默认的光标移动）', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) expect(detailNavDirection(key('ArrowLeft', { metaKey: true }, { tagName }), true)).toBeNull()
    expect(detailNavDirection(key('ArrowLeft', { metaKey: true }, { tagName: 'DIV', isContentEditable: true }), true)).toBeNull()
    expect(detailNavDirection(key('ArrowLeft', { metaKey: true }, { tagName: 'DIV' }), true)).toBe('back')
  })

  it('isEditableTarget 容忍缺失的目标', () => {
    expect(isEditableTarget(undefined)).toBe(false)
    expect(isEditableTarget(null)).toBe(false)
  })
})
