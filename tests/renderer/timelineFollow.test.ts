import { describe, expect, it } from 'vitest'
import { anchorOffsetFor, createFollowGate, tickMenuAnchor, type MenuAnchorOffset } from '../../src/renderer/timelineFollow'

/**
 * 时间线「贴底自动滚动」与「右键菜单」的协同（本机看板 TK-35）：
 * MainEntry 的贴底 effect 在菜单打开期间不再自动滚（FollowGate 从源头阻止程序滚动），
 * 菜单关闭后按贴底状态补一次「滚到最新」；菜单随所在行移动（tickMenuAnchor）。
 * 用户自己滚动仍然关闭菜单由 PopMenu 现有行为保证（本任务未改动 PopMenu）。
 */

describe('FollowGate（菜单打开期间暂停自动贴底）', () => {
  it('菜单打开期间的滚动是程序修正位置（上方内容消失等），不改贴底状态', () => {
    const gate = createFollowGate()
    expect(gate.stickAfterScroll(true, false)).toBe(false) // 平时：离开底部就不再跟随
    gate.pause()
    expect(gate.stickAfterScroll(true, false)).toBe(true)
    expect(gate.stickAfterScroll(false, true)).toBe(false)
    expect(gate.resume(gate.stickAfterScroll(true, false))).toBe(true) // 关闭后补滚
    expect(gate.stickAfterScroll(false, true)).toBe(true)
  })
  it('默认放行：贴底时新事件自动滚到底', () => {
    const gate = createFollowGate()
    expect(gate.allowsScroll()).toBe(true)
  })
  it('菜单打开后不放行：贴底状态下来了新事件也不自动滚；关闭后恢复', () => {
    const gate = createFollowGate()
    gate.pause()
    expect(gate.allowsScroll()).toBe(false)
    // 一次完整的开关后恢复放行
    expect(gate.resume(true)).toBe(true)
    expect(gate.allowsScroll()).toBe(true)
  })
  it('菜单关闭（归零）且用户仍贴底：恢复放行并要求补一次「滚到最新」', () => {
    const gate = createFollowGate()
    gate.pause()
    expect(gate.resume(true)).toBe(true)
    expect(gate.allowsScroll()).toBe(true)
  })
  it('菜单关闭但用户已滚离底部（菜单被自己的滚动关掉）：不补滚', () => {
    const gate = createFollowGate()
    gate.pause()
    expect(gate.resume(false)).toBe(false)
  })
  it('计数制：多次 pause 要等全部 resume 才放行', () => {
    const gate = createFollowGate()
    gate.pause()
    gate.pause()
    expect(gate.allowsScroll()).toBe(false)
    expect(gate.resume(true)).toBe(false)
    expect(gate.allowsScroll()).toBe(false)
    expect(gate.resume(true)).toBe(true)
    expect(gate.allowsScroll()).toBe(true)
  })
  it('没有 pause 过时 resume 不触发补滚（防御：菜单本就没开）', () => {
    const gate = createFollowGate()
    expect(gate.resume(true)).toBe(false)
    gate.pause()
    expect(gate.resume(true)).toBe(true)
    expect(gate.resume(true)).toBe(false) // 计数已归零，再次 resume 无效
    expect(gate.allowsScroll()).toBe(true)
  })
})

describe('菜单跟随所在行（anchorOffsetFor / tickMenuAnchor）', () => {
  const row = { left: 100, top: 500 }
  it('打开时记下鼠标相对行的偏移', () => {
    expect(anchorOffsetFor(140, 530, row)).toEqual<MenuAnchorOffset>({ dx: 40, dy: 30 })
  })
  it('行位置变化后菜单跟随（上面的内容增删 / 图片加载推着行走）', () => {
    const offset = anchorOffsetFor(140, 530, row)
    // 行被推下去 120px：菜单跟着移到同一相对位置
    expect(tickMenuAnchor(offset, { left: 100, top: 620 }, { x: 140, y: 530 })).toEqual({ x: 140, y: 650 })
    // 行被横向移出（列表宽度变化等）：x 跟随、y 不变
    expect(tickMenuAnchor(offset, { left: 160, top: 500 }, { x: 140, y: 530 })).toEqual({ x: 200, y: 530 })
  })
  it('位置没变返回 null：rAF 循环里跳过 setState，不做每帧无谓重渲染', () => {
    const offset = anchorOffsetFor(140, 530, row)
    expect(tickMenuAnchor(offset, row, { x: 140, y: 530 })).toBeNull()
  })
  it('首帧（无上一次位置）返回当前应处的坐标', () => {
    const offset = anchorOffsetFor(140, 530, row)
    expect(tickMenuAnchor(offset, row, null)).toEqual({ x: 140, y: 530 })
  })
})
