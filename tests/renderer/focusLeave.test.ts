import { describe, expect, it } from 'vitest'
import { focusLeaves, setFocusLeaveHandler } from '../../src/renderer/focusLeave'

describe('焦点移走时关闭协调者浮动窗口（TK-650）', () => {
  it('焦点移走：调用登记的关闭动作；未登记时不报错', () => {
    expect(() => focusLeaves()).not.toThrow()
    let calls = 0
    setFocusLeaveHandler(() => {
      calls += 1
    })
    focusLeaves()
    focusLeaves()
    expect(calls).toBe(2)
  })
})
