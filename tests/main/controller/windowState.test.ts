import { describe, expect, it } from 'vitest'
import { WindowStateService, type WindowStateServiceHost } from '../../../src/main/controller/windowState'

/** 只测焦点顺序相关的纯逻辑：构造时宿主不会被调用。 */
const svc = (): WindowStateService => new WindowStateService({} as unknown as WindowStateServiceHost)

describe('WindowStateService.mostRecentlyFocused（TK-311：多窗口时取最近聚焦的那个）', () => {
  it('候选为空返回 undefined', () => {
    expect(svc().mostRecentlyFocused([])).toBeUndefined()
  })

  it('没有任何焦点记录时取第一个候选（保持原顺序）', () => {
    expect(svc().mostRecentlyFocused([3, 1, 2])).toBe(3)
  })

  it('取焦点记录最新的候选，与候选顺序无关', () => {
    const s = svc()
    s.noteWindowFocus(1)
    s.noteWindowFocus(2)
    s.noteWindowFocus(3)
    expect(s.mostRecentlyFocused([1, 2, 3])).toBe(3)
    expect(s.mostRecentlyFocused([3, 2, 1])).toBe(3)
    s.noteWindowFocus(1) // 1 重新获得焦点后成为最近
    expect(s.mostRecentlyFocused([1, 2, 3])).toBe(1)
  })

  it('有焦点记录的候选优先于没有记录的候选', () => {
    const s = svc()
    s.noteWindowFocus(2)
    expect(s.mostRecentlyFocused([5, 2, 7])).toBe(2)
  })
})
