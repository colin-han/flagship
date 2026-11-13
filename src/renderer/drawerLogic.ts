export const DRAWER_DEFAULT_WIDTH = 480
export const DRAWER_MIN_WIDTH = 320
export const DRAWER_MAX_RATIO = 0.8
/** 旧版（像素宽度）存储键：读到后换算成比例并迁移。 */
export const DRAWER_WIDTH_KEY = 'flagship.drawer.width'
/** 面板宽度占窗口宽度的比例（0~1）；只有用户拖拽才改变它。 */
export const DRAWER_RATIO_KEY = 'flagship.drawer.ratio'
export const DRAWER_DEFAULT_RATIO = 0.38

/** 把宽度钳制到 [最小值, 窗口宽度的 80%]；窗口过窄导致上限小于最小值时以最小值为准。 */
export function clampDrawerWidth(width: number, windowWidth: number): number {
  const max = Math.max(DRAWER_MIN_WIDTH, Math.floor(windowWidth * DRAWER_MAX_RATIO))
  if (!Number.isFinite(width)) return Math.min(DRAWER_DEFAULT_WIDTH, max)
  return Math.min(max, Math.max(DRAWER_MIN_WIDTH, Math.round(width)))
}

/** 显示用宽度 = clamp(比例 × 窗口宽度)；钳制只影响显示，不改写保存的比例。 */
export function widthFromRatio(ratio: number, windowWidth: number): number {
  return clampDrawerWidth((Number.isFinite(ratio) && ratio > 0 ? ratio : DRAWER_DEFAULT_RATIO) * windowWidth, windowWidth)
}

/** 拖拽结束时要保存的比例：先按显示规则钳制宽度，再除以窗口宽度。 */
export function ratioOfWidth(width: number, windowWidth: number): number {
  if (!(windowWidth > 0)) return DRAWER_DEFAULT_RATIO
  return clampDrawerWidth(width, windowWidth) / windowWidth
}

export function parseStoredRatio(raw: string | null): number | null {
  if (raw === null) return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : null
}

interface RatioStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/**
 * 读取保存的比例；没有时尝试旧的像素宽度（按当前窗口宽度换算一次并迁移：写入比例、删除旧键）；都没有用默认比例。
 * 存储不可用（抛错）时返回默认比例。
 */
export function loadDrawerRatio(storage: RatioStorage, windowWidth: number): number {
  try {
    const ratio = parseStoredRatio(storage.getItem(DRAWER_RATIO_KEY))
    if (ratio !== null) return ratio
    const legacy = parseStoredWidth(storage.getItem(DRAWER_WIDTH_KEY))
    if (legacy !== null) {
      const migrated = ratioOfWidth(legacy, windowWidth)
      storage.setItem(DRAWER_RATIO_KEY, String(migrated))
      storage.removeItem(DRAWER_WIDTH_KEY)
      return migrated
    }
  } catch {
    /* localStorage 不可用 */
  }
  return DRAWER_DEFAULT_RATIO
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
