/** 合并 / 压力段的进度预估（docs/requirements/lead-slot.md §5「界面」）：纯函数，时间由参数传入。 */

/** 执行中最多显示到这里，真正结束（进度条消失）前不到 100%。 */
export const PROGRESS_CAP = 0.95
/** 每个步骤至少要有这么多次历史才给预估。 */
export const PROGRESS_MIN_SAMPLES = 2
/** 当前步骤超出预估这么久才算「比平时久」，免得几毫秒的步骤闪一下。 */
export const OVERDUE_GRACE_MS = 5000

/** 主进程在步骤变化时推给界面的预估快照。 */
export interface AppMergeProgress {
  /** 已完成步骤的预估时长之和 */
  doneMs: number
  /** 全部步骤的预估时长之和（含重跑的） */
  totalMs: number
  /** 正在执行的步骤；等待合入等没在执行时没有，进度停住 */
  current?: { startedAt: number; estimateMs: number }
  /** 这次运行里已经走到过的进度，之后不低于它 */
  floor: number
  /** 按最近几次估算（各步骤里最少的次数） */
  samples: number
}

export interface ProgressAt {
  /** 0 ~ PROGRESS_CAP */
  ratio: number
  remainingMs: number
  overdue: boolean
}

export function median(values: readonly number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = s.length >> 1
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

export function progressAt(p: AppMergeProgress, now: number): ProgressAt {
  const elapsed = p.current ? Math.max(0, now - p.current.startedAt) : 0
  const spent = p.current ? Math.min(elapsed, p.current.estimateMs) : 0
  const raw = p.totalMs > 0 ? (p.doneMs + spent) / p.totalMs : 0
  return {
    ratio: Math.min(PROGRESS_CAP, Math.max(p.floor, raw)),
    remainingMs: Math.max(0, p.totalMs - p.doneMs - spent),
    overdue: p.current !== undefined && elapsed > p.current.estimateMs + OVERDUE_GRACE_MS
  }
}

/** 进度条的说明（悬停与合并页面）。progress 为空 = 历史不够，不给数字。 */
export function progressText(p: AppMergeProgress | undefined, now: number): string {
  if (!p) return '进行中（历史记录不够，暂时估不出时间）'
  const at = progressAt(p, now)
  const basis = `（按最近 ${p.samples} 次估算）`
  if (at.overdue) return `比平时久${basis}`
  if (at.remainingMs < 60_000) return `预计还要不到 1 分钟${basis}`
  return `预计还要约 ${Math.ceil(at.remainingMs / 60_000)} 分钟${basis}`
}
