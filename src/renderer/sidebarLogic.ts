/** 左栏宽度（TK-77）：默认 280px，可拖拽 220~420px，双击恢复默认，存入 localStorage。 */
export const SIDEBAR_DEFAULT_WIDTH = 280
export const SIDEBAR_MIN_WIDTH = 220
export const SIDEBAR_MAX_WIDTH = 420
export const SIDEBAR_WIDTH_KEY = 'flagship.sidebar.width'

/** 钳制到 [220, 420]；非数字回到默认值。 */
export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)))
}

/** 读取保存的宽度；缺失 / 非法（含超出范围的旧值）回退默认或被钳制。 */
export function parseStoredSidebarWidth(raw: string | null): number {
  if (raw === null || raw.trim() === '') return SIDEBAR_DEFAULT_WIDTH
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? clampSidebarWidth(n) : SIDEBAR_DEFAULT_WIDTH
}

interface WidthStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** 存储不可用（抛错）时使用默认宽度。 */
export function loadSidebarWidth(storage: Pick<WidthStorage, 'getItem'>): number {
  try {
    return parseStoredSidebarWidth(storage.getItem(SIDEBAR_WIDTH_KEY))
  } catch {
    return SIDEBAR_DEFAULT_WIDTH
  }
}

export function saveSidebarWidth(storage: Pick<WidthStorage, 'setItem'>, width: number): void {
  try {
    storage.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(width)))
  } catch {
    // 存储不可用时宽度只在本次运行内有效
  }
}

/** 拖动右边缘：左栏贴左，鼠标 x 即新宽度（相对左栏左边界）。 */
export function widthFromSidebarPointer(pointerX: number, sidebarLeft: number): number {
  return clampSidebarWidth(pointerX - sidebarLeft)
}
