import type { SessionRuntime, Task, TaskStatus } from '@shared/types'
import { TASK_STATUS_LABEL } from './components/labels'

/**
 * 界面上展示的任务状态（仅显示层，不改数据）：历史数据里的 `claimed`（已认领、未开始）——
 * 只要负责人会话正在忙碌，就按"执行中"显示（认领后直接开干、没更新状态的旧任务）。
 */
export function displayStatus(task: Pick<Task, 'status' | 'assignee'>, sessions: readonly Pick<SessionRuntime, 'name' | 'status'>[]): TaskStatus {
  if (task.status === 'claimed' && task.assignee && sessions.some((s) => s.name === task.assignee && s.status === 'busy')) return 'in_progress'
  return task.status
}

export const statusLabel = (status: TaskStatus): string => TASK_STATUS_LABEL[status]

/** 右栏 / 详情里的状态文案（TK-67）：设置了发布分支时 merged = 待发布；未设置时 merged 直接显示已完成；released 始终已完成。 */
export function stageLabel(status: TaskStatus, hasRelease: boolean): string {
  if (status === 'merged') return hasRelease ? '待发布' : '已完成'
  return TASK_STATUS_LABEL[status]
}

/** 短 sha（7 位）。 */
export const shortCommit = (sha: string | undefined): string => (sha ? sha.slice(0, 7) : '')

/** 合并时间的简短形式 MM-DD HH:mm（本地时间）；无法解析返回空串。 */
/**
 * 暂停任务的 notBefore 显示（TK-104）：今天 → `今天 18:00`；明天 → `明天 09:00`；今年其他日期 → `11-20 09:00`；
 * 非今年 → `2099-01-01 00:00`（带年份，避免 2099 年被误读成"今年 1 月 1 日"）。
 */
export function formatNotBefore(iso: string | undefined, now: Date = new Date()): string {
  const d = iso ? new Date(iso) : undefined
  if (!d || Number.isNaN(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  const dayStart = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((dayStart(d) - dayStart(now)) / 86_400_000)
  if (days === 0) return `今天 ${hm}`
  if (days === 1) return `明天 ${hm}`
  if (d.getFullYear() !== now.getFullYear()) return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
}

export function formatMergedAt(iso: string | undefined): string {
  const d = iso ? new Date(iso) : undefined
  if (!d || Number.isNaN(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
