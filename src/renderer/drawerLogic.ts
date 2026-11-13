export const DRAWER_DEFAULT_WIDTH = 480
export const DRAWER_MIN_WIDTH = 320
export const DRAWER_MAX_RATIO = 0.8
export const DRAWER_WIDTH_KEY = 'flagship.drawer.width'

/** 把宽度钳制到 [最小值, 窗口宽度的 80%]；窗口过窄导致上限小于最小值时以最小值为准。 */
export function clampDrawerWidth(width: number, windowWidth: number): number {
  const max = Math.max(DRAWER_MIN_WIDTH, Math.floor(windowWidth * DRAWER_MAX_RATIO))
  if (!Number.isFinite(width)) return Math.min(DRAWER_DEFAULT_WIDTH, max)
  return Math.min(max, Math.max(DRAWER_MIN_WIDTH, Math.round(width)))
}

/** 拖动左边缘：面板贴右，鼠标 x 越靠左面板越宽。 */
export function widthFromPointer(pointerX: number, panelRight: number, windowWidth: number): number {
  return clampDrawerWidth(panelRight - pointerX, windowWidth)
}

export function parseStoredWidth(raw: string | null): number | null {
  if (raw === null) return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** 这些元素上的 mousedown 不触发"点击外部收起"：面板自身，以及会切换详情的入口。 */
export const DRAWER_KEEP_SELECTOR = '.drawer, .board-slot .item, .board-slot .add-worker, .event-ref'

interface ClosestTarget {
  closest(selector: string): unknown
}

/** 面板外的 mousedown 是否应收起面板。 */
export function shouldCloseOnOutsideMouseDown(target: ClosestTarget | null, resizing: boolean): boolean {
  if (resizing || target === null) return false
  return target.closest(DRAWER_KEEP_SELECTOR) === null
}
