import { describe, expect, it } from 'vitest'
import { coordinatorEscape, isOutsideCoordinator } from '../../src/renderer/coordinatorFloatLogic'
import { shouldCloseOnOutsideMouseDown } from '../../src/renderer/drawerLogic'

/** 模拟一个位于 `inside` 这些选择器内部的元素 */
const within = (...inside: string[]): { closest(selector: string): unknown } => ({
  closest: (selector) => (selector.split(', ').some((s) => inside.includes(s)) ? {} : null)
})

describe('协调者浮动窗口的关闭判断', () => {
  it('点外面才关闭；点它自己、开关按钮和它弹出的菜单、预览、确认框不关', () => {
    expect(isOutsideCoordinator(within())).toBe(true)
    expect(isOutsideCoordinator(within('.drawer'))).toBe(true)
    for (const s of ['.coordinator-float', '[data-coordinator-toggle]', '.context-menu', '.lightbox', '.modal-backdrop', '.network-confirm-backdrop', '.agent-confirm-backdrop']) {
      expect(isOutsideCoordinator(within(s))).toBe(false)
    }
    expect(isOutsideCoordinator(null)).toBe(false)
  })

  it('Esc：输入法选词时留给输入法，上面有弹层时交给弹层', () => {
    expect(coordinatorEscape({ isComposing: false, keyCode: 27 }, false)).toBe('close')
    expect(coordinatorEscape({ isComposing: true, keyCode: 27 }, false)).toBe('ime')
    expect(coordinatorEscape({ isComposing: false, keyCode: 229 }, true)).toBe('ime')
    expect(coordinatorEscape({ isComposing: false, keyCode: 27 }, true)).toBe('pass')
  })

  it('点浮动窗口不收起底下的详情面板', () => {
    expect(shouldCloseOnOutsideMouseDown(within('.coordinator-float'), false)).toBe(false)
    expect(shouldCloseOnOutsideMouseDown(within('.coordinator-float'), false, true)).toBe(false)
  })
})
