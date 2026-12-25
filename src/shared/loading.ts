/** 启动加载阶段（main 按窗口推送，renderer 订阅）。顺序即进度顺序。 */
export const LOAD_STAGES = ['starting', 'restoring', 'loading-board', 'reconciling-sessions', 'ready'] as const
export type LoadStage = (typeof LOAD_STAGES)[number]

export interface LoadingState {
  stage: LoadStage
  /** 正在加载的项目 slug（重试时用） */
  slug: string
  /** 项目名（未知时回落 slug） */
  projectName: string
  /** reconciling-sessions 阶段：已连接 / 总会话数 */
  connected?: number
  total?: number
  /** 当前阶段里耗时较长的一步（如迁移消息数据库）：代替阶段文案显示 */
  note?: string
  /** 任一阶段失败：错误信息；设置后 stage 保持失败时所在阶段 */
  error?: string
}

/** 加载页最短显示时间，避免一闪而过。 */
export const MIN_SHOW_MS = 300
/** 超过该时间仍未 ready，提示"仍在加载…"并提供【查看日志】【跳过等待】。 */
export const SLOW_AFTER_MS = 15_000

/** 各阶段进度区间 [起点, 终点]；reconciling-sessions 按会话数在区间内插值。 */
const RANGES: Record<LoadStage, readonly [number, number]> = {
  starting: [0, 0.1],
  restoring: [0.1, 0.3],
  'loading-board': [0.3, 0.55],
  'reconciling-sessions': [0.55, 1],
  ready: [1, 1]
}

/** 进度 0..1：阶段起点；会话连接阶段按 connected/total 在区间内插值。 */
export function loadingProgress(s: Pick<LoadingState, 'stage' | 'connected' | 'total'>): number {
  const [from, to] = RANGES[s.stage]
  if (s.stage === 'reconciling-sessions' && s.total !== undefined && s.total > 0) {
    const ratio = Math.min(1, Math.max(0, (s.connected ?? 0) / s.total))
    return from + (to - from) * ratio
  }
  return from
}

/** 阶段文案。 */
export function loadingMessage(s: LoadingState): string {
  if (s.note) return s.note
  switch (s.stage) {
    case 'starting':
      return '正在启动…'
    case 'restoring':
      return `正在恢复项目 ${s.projectName}…`
    case 'loading-board':
      return '正在读取讨论、任务与事件…'
    case 'reconciling-sessions':
      return s.total !== undefined && s.total > 0 ? `正在连接 ${s.total} 个 agent 会话（${s.connected ?? 0}/${s.total}）…` : '正在连接 agent 会话…'
    case 'ready':
      return '加载完成'
  }
}

export interface LoadingViewInput {
  state: LoadingState | null
  /** 加载页首次显示的时间；未显示过为 undefined */
  shownAt: number | undefined
  now: number
  /** 用户点了【跳过等待】 */
  skipped: boolean
}

export interface LoadingView {
  visible: boolean
  progress: number
  message: string
  /** 已超过 15 秒仍未就绪（且没有出错）：显示"仍在加载…"与操作按钮 */
  slow: boolean
  error?: string
}

/** 加载页的显示状态（纯函数）：无状态 / 已跳过 / 就绪且已满最短显示时间 → 不显示。 */
export function loadingView(i: LoadingViewInput): LoadingView {
  const hidden: LoadingView = { visible: false, progress: 1, message: '', slow: false }
  const s = i.state
  if (!s) return hidden
  if (s.error !== undefined) return { visible: true, progress: loadingProgress(s), message: loadingMessage(s), slow: false, error: s.error }
  if (i.skipped) return hidden
  const elapsed = i.shownAt === undefined ? 0 : i.now - i.shownAt
  if (s.stage === 'ready' && elapsed >= MIN_SHOW_MS) return hidden
  return { visible: true, progress: loadingProgress(s), message: loadingMessage(s), slow: s.stage !== 'ready' && elapsed >= SLOW_AFTER_MS }
}

/** 就绪后还需继续显示多久（毫秒）才满足最短显示时间。 */
export function minShowRemaining(shownAt: number | undefined, now: number): number {
  return shownAt === undefined ? 0 : Math.max(0, MIN_SHOW_MS - (now - shownAt))
}

/** 已连接的会话数：idle / busy / waiting 视为已连接。 */
export function connectedCount(statuses: readonly string[]): number {
  return statuses.filter((s) => s === 'idle' || s === 'busy' || s === 'waiting').length
}
