import type { AppMergeProgress } from './appMergeProgress'

/** app 自动合并（docs/requirements/lead-slot.md §5）推给界面的状态。 */
export interface AppMergeCurrent {
  /** sync：把主工作分支同步进父任务分支 */
  kind: 'merge' | 'stress' | 'sync'
  /** merge：正在合并的任务；sync：父任务 */
  taskId?: string
  /** merge：正在合并子任务时，它的父任务 */
  parentId?: string
  /** stress：覆盖的任务 */
  taskIds?: string[]
  /** 当前步骤，如「检查 2/4」 */
  step: string
  /** 正在执行的命令 */
  command?: string
  /** 开始时间（毫秒） */
  startedAt: number
  /** 按历史耗时的进度预估；历史不够时没有 */
  progress?: AppMergeProgress
}

/** 停在待合并、等用户手动重试的任务。 */
export interface AppMergeHeld {
  taskId: string
  reason: string
}

export interface AppMergeView {
  /** 开关已打开（关闭后把手上的做完时为 false，但 current 还在） */
  enabled: boolean
  current?: AppMergeCurrent
  /** 同步主线时同时在跑的压力段；只有压力段在跑时它就是 current */
  stress?: AppMergeCurrent
  /** 后面排队的任务（不含当前与停下的） */
  queue: string[]
  held: AppMergeHeld[]
  /** 暂时没有处理队列的原因（资源被独占、等 reviewer 收尾等） */
  waiting?: string
}

/** 最近一次合并 / 压力段的命令输出。 */
export interface AppMergeLog {
  title: string
  text: string
  /** 前面的输出已省略 */
  truncated: boolean
}

/** 正在做什么。同步和合入子任务要说清楚，免得看成父任务在合并。 */
export function currentWhat(c: AppMergeCurrent): string {
  const ids = c.taskIds ?? []
  if (c.kind === 'stress') return `压力段（${ids[0] ?? ''}${ids.length > 1 ? ` +${ids.length - 1}` : ''}）`
  if (c.kind === 'sync') return `正在把主线同步到父任务 ${c.taskId ?? ''}`
  return c.parentId !== undefined ? `正在把 ${c.taskId ?? ''} 合入父任务 ${c.parentId}` : (c.taskId ?? '')
}

export const currentLine = (c: AppMergeCurrent): string => `${currentWhat(c)} · ${c.step}`

/** 左栏「合并」行的说明文字。 */
export function appMergeLine(v: AppMergeView): string {
  const more = v.queue.length > 0 ? `，后面还有 ${v.queue.length} 个` : ''
  if (v.current) {
    return `${currentLine(v.current)}${more}`
  }
  if (v.queue.length > 0) return `${v.queue.length} 个待合并${v.waiting ? `：${v.waiting}` : ''}`
  if (v.held.length > 0) return `${v.held.map((h) => h.taskId).join('、')} 已停下，等你处理`
  return '空闲'
}
