import { readFile } from 'node:fs/promises'

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

/** 一个窗口的可恢复状态：打开的项目（null = 空窗口）、位置大小、最大化 / 全屏、所在显示器。 */
export interface WindowRecord {
  slug: string | null
  bounds: WindowBounds
  isMaximized: boolean
  isFullScreen: boolean
  displayId?: number
}

/** state.json：应用退出时需要恢复的窗口状态。 */
export interface AppState {
  /** 当前各窗口打开的项目（按窗口绑定顺序，不重复）。 */
  openProjects: string[]
  /** 最近一次打开的项目；所有窗口都关闭后下次启动用它恢复一个窗口。 */
  lastProject?: string
  /** 各窗口的位置 / 大小 / 项目，按前后顺序（最后一个在最前）；旧文件没有该字段 */
  windows?: WindowRecord[]
  /** 后台运行中（已启动、没有窗口，D-57）的项目；下次启动时以后台方式恢复 */
  backgroundProjects?: string[]
  /** 上次关闭时未能停止的会话名；下次启动时提示 */
  unstopped?: string[]
  /** 成本面板窗口的位置 / 大小（单独一项：不是项目窗口，不参与恢复项目、不触发关窗停 agent） */
  costWindow?: Omit<WindowRecord, 'slug'>
  /** 总览窗口的位置 / 大小（同成本面板：单独一项，不参与恢复项目） */
  overviewWindow?: Omit<WindowRecord, 'slug'>
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function parseWindow(raw: unknown): WindowRecord | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const { slug, bounds, isMaximized, isFullScreen, displayId } = raw as Record<string, unknown>
  if (typeof bounds !== 'object' || bounds === null) return undefined
  const { x, y, width, height } = bounds as Record<string, unknown>
  if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || width < 1 || height < 1) return undefined
  return {
    slug: typeof slug === 'string' && slug !== '' ? slug : null,
    bounds: { x, y, width, height },
    isMaximized: isMaximized === true,
    isFullScreen: isFullScreen === true,
    ...(finite(displayId) ? { displayId } : {})
  }
}

/** 解析 state.json 内容；兼容旧格式 `{ lastProject }`（视为只打开了这一个项目）。 */
export function parseAppState(raw: unknown): AppState {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { openProjects: [] }
  const { openProjects, lastProject, windows, unstopped, costWindow, overviewWindow, backgroundProjects } = raw as Record<string, unknown>
  const last = typeof lastProject === 'string' && lastProject !== '' ? lastProject : undefined
  const extra: Pick<AppState, 'windows' | 'unstopped' | 'costWindow' | 'overviewWindow' | 'backgroundProjects'> = {}
  const cost = parseWindow(costWindow)
  if (cost) {
    const { slug: _slug, ...rest } = cost
    void _slug
    extra.costWindow = rest
  }
  const overview = parseWindow(overviewWindow)
  if (overview) {
    const { slug: _s, ...rest } = overview
    void _s
    extra.overviewWindow = rest
  }
  if (Array.isArray(windows)) {
    const list = windows.map(parseWindow).filter((w): w is WindowRecord => w !== undefined)
    if (list.length > 0) extra.windows = list
  }
  if (Array.isArray(backgroundProjects)) {
    const slugs = [...new Set(backgroundProjects.filter((s): s is string => typeof s === 'string' && s !== ''))]
    if (slugs.length > 0) extra.backgroundProjects = slugs
  }
  if (Array.isArray(unstopped)) {
    const names = unstopped.filter((n): n is string => typeof n === 'string' && n !== '')
    if (names.length > 0) extra.unstopped = names
  }
  if (Array.isArray(openProjects)) {
    const slugs = [...new Set(openProjects.filter((s): s is string => typeof s === 'string' && s !== ''))]
    return { openProjects: slugs, lastProject: last, ...extra }
  }
  return { openProjects: last ? [last] : [], lastProject: last, ...extra }
}

export function serializeAppState(state: AppState): string {
  return `${JSON.stringify(state, null, 2)}\n`
}

/** 读取 state.json；文件不存在返回空状态，其他错误（含 JSON 损坏）向上抛出。 */
export async function loadAppState(file: string): Promise<AppState> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { openProjects: [] }
    throw e
  }
  return parseAppState(JSON.parse(text))
}
