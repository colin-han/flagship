/** 协调者浮动窗口的关闭判断（docs/requirements/coordinator.md §5）。纯函数，单测直接用。 */

/** 浮动窗口自己弹出的菜单、图片预览和确认框，以及它的开关按钮（按钮自己处理开合）：点这些不算点外面。 */
export const COORDINATOR_KEEP_SELECTOR =
  '.coordinator-float, [data-coordinator-toggle], .context-menu, .topic-float, .lightbox, .modal-backdrop, .network-confirm-backdrop, .agent-confirm-backdrop'

/** 盖在浮动窗口上面、自己处理 Esc 的弹层。 */
export const COORDINATOR_ABOVE_SELECTOR = '.context-menu, .topic-float, .lightbox, .modal-backdrop, .network-confirm-backdrop, .agent-confirm-backdrop'

export function isOutsideCoordinator(target: { closest(selector: string): unknown } | null): boolean {
  return target !== null && target.closest(COORDINATOR_KEEP_SELECTOR) === null
}

/**
 * Esc 怎么处理：`close` 关浮动窗口；`ime` 留给输入法（只拦住，别让底下的面板跟着关）；
 * `pass` 交给盖在上面的弹层。
 */
export function coordinatorEscape(e: { isComposing: boolean; keyCode: number }, popupAbove: boolean): 'close' | 'ime' | 'pass' {
  if (e.isComposing || e.keyCode === 229) return 'ime'
  return popupAbove ? 'pass' : 'close'
}
