import { detailKindOf } from './components/labels'

export const DRAWER_DEFAULT_WIDTH = 480
export const DRAWER_MIN_WIDTH = 320
export const DRAWER_MAX_RATIO = 0.8
/** 旧版（像素宽度）存储键：读到后换算成比例并迁移。 */
export const DRAWER_WIDTH_KEY = 'flagship.drawer.width'
/** 面板宽度占窗口宽度的比例（0~1）；只有用户拖拽才改变它。 */
export const DRAWER_RATIO_KEY = 'flagship.drawer.ratio'
export const DRAWER_DEFAULT_RATIO = 0.38

/**
 * 中间区域（`.center`）宽度小于该阈值时，面板放不下"贴着右栏左侧弹出"，退回覆盖方式（盖住右栏，与 TK-26 一致）。
 * 取最小面板宽度 + 240：面板之外至少还要留出约 240px 的中间区域可点（用于点击收起与阅读）。
 */
export const DRAWER_BESIDE_MIN_CENTER = DRAWER_MIN_WIDTH + 240

/**
 * 主入口输入框获得焦点时是否关闭详情面板（TK-196）：面板开着（detailRef 非空）就关；没开则不动（不触发多余更新）。
 * 只用于主入口输入框的 onFocus——话题 / 任务详情面板内部的输入框获得焦点时不调用，不会关掉自己所在的面板。
 */
export const shouldCloseDrawerOnMainFocus = (detailRef: string | null, pinned = false): boolean => detailRef !== null && !pinned

/** 面板是否可以贴着右栏左侧弹出（中间区域够宽）。 */
export const canDockBesideBoard = (centerWidth: number): boolean => !Number.isNaN(centerWidth) && centerWidth >= DRAWER_BESIDE_MIN_CENTER

/**
 * 把宽度钳制到 [最小值, 窗口宽度的 80%]；窗口过窄导致上限小于最小值时以最小值为准。
 * `limit` 为可用宽度上限（贴右栏模式下是中间区域宽度），不传则只受窗口 80% 限制。
 */
export function clampDrawerWidth(width: number, windowWidth: number, limit: number = Infinity): number {
  const max = Math.max(DRAWER_MIN_WIDTH, Math.min(Math.floor(windowWidth * DRAWER_MAX_RATIO), Math.floor(limit)))
  if (!Number.isFinite(width)) return Math.min(DRAWER_DEFAULT_WIDTH, max)
  return Math.min(max, Math.max(DRAWER_MIN_WIDTH, Math.round(width)))
}

/** 显示用宽度 = clamp(比例 × 窗口宽度)；钳制只影响显示，不改写保存的比例。 */
export function widthFromRatio(ratio: number, windowWidth: number, limit: number = Infinity): number {
  return clampDrawerWidth((Number.isFinite(ratio) && ratio > 0 ? ratio : DRAWER_DEFAULT_RATIO) * windowWidth, windowWidth, limit)
}

/** 拖拽结束时要保存的比例：先按显示规则钳制宽度，再除以窗口宽度。 */
export function ratioOfWidth(width: number, windowWidth: number, limit: number = Infinity): number {
  if (!(windowWidth > 0)) return DRAWER_DEFAULT_RATIO
  return clampDrawerWidth(width, windowWidth, limit) / windowWidth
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
export function widthFromPointer(pointerX: number, panelRight: number, windowWidth: number, limit: number = Infinity): number {
  return clampDrawerWidth(panelRight - pointerX, windowWidth, limit)
}

export function parseStoredWidth(raw: string | null): number | null {
  if (raw === null) return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

/** 这些元素上的 mousedown 不触发"点击外部收起"：面板自身、面板里打开的对话框（如文档改名，TK-340），以及会切换详情的入口。 */
export const DRAWER_KEEP_SELECTOR = '.drawer, .topic-float, .modal-backdrop, .coordinator-float, [data-testid="add-worker"], .board-slot .item, .event-ref'

/** 贴右栏模式：整个右栏（含空白处与分组标题）都不算"面板外"，点右栏条目直接切换内容。 */
export const DRAWER_KEEP_SELECTOR_BESIDE = '.drawer, .topic-float, .modal-backdrop, .coordinator-float, .board-slot, .event-ref'

interface ClosestTarget {
  closest(selector: string): unknown
}

/** 面板外的 mousedown 是否应收起面板。 */
export function shouldCloseOnOutsideMouseDown(target: ClosestTarget | null, resizing: boolean, beside: boolean = false): boolean {
  if (resizing || target === null) return false
  return target.closest(beside ? DRAWER_KEEP_SELECTOR_BESIDE : DRAWER_KEEP_SELECTOR) === null
}

/** 钉住状态的存储键（TK-341）：值 '1' = 钉住。 */
export const DRAWER_PINNED_KEY = 'flagship.drawer.pinned'

export function loadDrawerPinned(storage: Pick<RatioStorage, 'getItem'>): boolean {
  try {
    return storage.getItem(DRAWER_PINNED_KEY) === '1'
  } catch {
    return false
  }
}

/** 分屏时左栏（主入口 / 终端）至少保留的宽度：面板宽度上限 = 中间区域宽度 - 它。 */
export const PIN_LEFT_MIN_WIDTH = 320

/** 分屏（钉住）模式下面板宽度的可用上限；中间区域还没量出来（Infinity / NaN）时不限制。 */
export function pinnedWidthLimit(centerWidth: number): number {
  return Number.isFinite(centerWidth) ? centerWidth - PIN_LEFT_MIN_WIDTH : Infinity
}

/** ⌥⌘← / ⌥⌘→（非 macOS 为 Ctrl+Alt+←/→）：在分屏的两栏之间切换焦点。 */
export function splitFocusDirection(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }, isMac: boolean): 'left' | 'right' | null {
  if (!e.altKey || e.shiftKey) return null
  if (isMac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return null
  return e.key === 'ArrowLeft' ? 'left' : e.key === 'ArrowRight' ? 'right' : null
}

/** 当前焦点元素是否在详情面板内（⌘W 据此决定是关面板还是关窗口）。 */
export const isFocusInDrawer = (active: { closest(selector: string): unknown } | null): boolean => active !== null && active.closest('.drawer') !== null

/** 详情面板标题栏的 Pin 目标（TK-354）：只有话题可 Pin（已绑定仓库文件的话题同样，D-74）；其余面板没有 Pin 功能，返回 null（不显示按钮、快捷键不生效）。 */
export type DetailPinTarget = { id: string; pinned: boolean }

export function detailPinTarget(ref: string | null, discussions: readonly { id: string; pinned?: boolean }[]): DetailPinTarget | null {
  if (ref === null || detailKindOf(ref) !== 'discussion') return null
  const d = discussions.find((x) => x.id === ref)
  return d ? { id: d.id, pinned: d.pinned === true } : null
}

/** ⇧⌘P：切换当前详情面板的 Pin（TK-354）。 */
export const isPinToggleKey = (e: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; code: string }, isMac: boolean): boolean =>
  (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyP'

/** ⇧⌘\：切换钉住（分屏）（TK-354）。 */
export const isSplitToggleKey = (e: { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; code: string }, isMac: boolean): boolean =>
  (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && e.shiftKey && !e.altKey && e.code === 'Backslash'

/** 话题详情标题（TK-396）：`D-n 标题`；标题里已带的 `D-n` 前缀去掉，避免显示成「D-50 D-50 …」。 */
export function discussionPanelTitle(d: { id: string; title: string }): string {
  const rest = d.title.trim()
  // 前缀后必须是分隔符或结尾：D-5 不能误吃 D-50 的前缀
  const stripped = rest.replace(new RegExp(`^${d.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)[\\s:：·\\-—]*`), '')
  return `${d.id} ${stripped || rest}`
}

// ---------- 详情面板浏览历史（TK-459） ----------

/** 详情面板的浏览历史：stack 为依次打开的对象，index 指向当前；restore = 本次是后退 / 前进到达的（要恢复滚动位置）。 */
export interface DetailNav {
  stack: readonly string[]
  index: number
  restore: boolean
}

export const EMPTY_DETAIL_NAV: DetailNav = { stack: [], index: -1, restore: false }

/** 历史最多保留的条数（超出丢弃最早的）。 */
export const DETAIL_NAV_LIMIT = 50

/**
 * 打开 `next`：与当前对象相同不入栈；否则丢弃「前进」分支后追加。
 * `current` 为打开前面板显示的对象（null = 面板是关着的，历史从头开始）。
 */
export function pushDetailNav(nav: DetailNav, current: string | null, next: string): DetailNav {
  if (current === null || nav.index < 0 || nav.stack[nav.index] !== current) return { stack: [next], index: 0, restore: false }
  if (current === next) return nav.restore ? { ...nav, restore: false } : nav
  const stack = [...nav.stack.slice(0, nav.index + 1), next].slice(-DETAIL_NAV_LIMIT)
  return { stack, index: stack.length - 1, restore: false }
}

/** 后退 / 前进一步；走不动返回 null。 */
export function stepDetailNav(nav: DetailNav, dir: 'back' | 'forward'): DetailNav | null {
  const index = nav.index + (dir === 'back' ? -1 : 1)
  if (index < 0 || index >= nav.stack.length) return null
  return { ...nav, index, restore: true }
}

export const canGoBack = (nav: DetailNav): boolean => nav.index > 0
export const canGoForward = (nav: DetailNav): boolean => nav.index >= 0 && nav.index < nav.stack.length - 1

/**
 * ⌘← / ⌘→（非 macOS 为 Alt+←/→）：详情面板后退 / 前进。不带其他修饰键，⌥⌘←/→（分屏切焦点）与之互斥。
 * 焦点在输入框、文本域、下拉框或可编辑区域（含终端的输入层）时返回 null：保持系统默认的光标移动。
 */
export function detailNavDirection(
  e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; target?: unknown },
  isMac: boolean
): 'back' | 'forward' | null {
  if (e.shiftKey) return null
  if (isMac ? !e.metaKey || e.ctrlKey || e.altKey : !e.altKey || e.ctrlKey || e.metaKey) return null
  if (isEditableTarget(e.target)) return null
  return e.key === 'ArrowLeft' ? 'back' : e.key === 'ArrowRight' ? 'forward' : null
}

/** 事件目标是否是会自己处理光标移动的可编辑元素。 */
export function isEditableTarget(target: unknown): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean; closest?: (s: string) => unknown } | null | undefined
  if (!el || typeof el.tagName !== 'string') return false
  if (el.isContentEditable === true) return true
  const tag = el.tagName.toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (typeof el.closest === 'function' && el.closest('[contenteditable=""],[contenteditable="true"]') !== null)
}
