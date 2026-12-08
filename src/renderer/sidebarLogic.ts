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

/**
 * 左栏项目名按钮上的快捷键提示（TK-222）：当前项目的 ⌃n 编号。
 * 只有 mac 有 ⌃数字 切换项目；当前项目没有编号（未启动 / 未登记）或没有当前项目时返回 undefined（不渲染提示）。
 */
export function projectSwitchHintKeys(numbers: ReadonlyMap<string, number>, currentSlug: string | null, isMac: boolean): string | undefined {
  if (!isMac || currentSlug === null) return undefined
  const n = numbers.get(currentSlug)
  return n === undefined ? undefined : `⌃${n}`
}

/** 项目切换按钮的悬停说明：mac 上带上 ⌃1~9 快捷键。 */
export function projectSwitchTitle(isMac: boolean): string {
  return isMac ? '切换项目（⌃1~9 切换已启动的项目）' : '切换项目'
}

/**
 * 左栏底部工具栏的溢出计算（TK-465）：一行里依次放 count 个图标按钮、（放不下时的）「⋯」按钮与固定在行尾的主按钮。
 * 全部放得下就都显示（不出现「⋯」）；放不下时留出「⋯」的位置，从后往前收起按钮，返回能显示的图标按钮个数（可为 0）。
 * 宽度单位都是 px；gap 是相邻元素的间距。
 */
export function visibleToolbarCount(opts: { container: number; count: number; item: number; gap: number; fixed: number; more: number }): number {
  const { container, count, item, gap, fixed, more } = opts
  if (count <= 0) return 0
  // n 个图标按钮 + 行尾主按钮（n + 1 个元素，n 个间距）
  const widthOf = (n: number, withMore: boolean): number => n * item + (withMore ? more : 0) + fixed + (n + (withMore ? 1 : 0)) * gap
  if (widthOf(count, false) <= container) return count
  for (let n = count - 1; n > 0; n--) if (widthOf(n, true) <= container) return n
  return 0
}
