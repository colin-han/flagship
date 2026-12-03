import type { Task, TaskStatus } from '@shared/types'
import { TASK_STATUS_LABEL } from './components/labels'

/** 界面上展示的任务状态（仅显示层）：D-32 起 claimed 已废弃，直接是任务状态；保留函数让调用方不变。 */
export function displayStatus(task: Pick<Task, 'status'>): TaskStatus {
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

/** 任务时间的显示（TK-379）：今天 `HH:mm`，今年 `MM-DD HH:mm`，跨年 `YYYY-MM-DD HH:mm`；无法解析返回空串。 */
export function formatTaskTime(iso: string | undefined, now: Date = new Date()): string {
  const d = iso ? new Date(iso) : undefined
  if (!d || Number.isNaN(d.getTime())) return ''
  const p = (n: number): string => String(n).padStart(2, '0')
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  if (d.toDateString() === now.toDateString()) return hm
  if (d.getFullYear() === now.getFullYear()) return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`
}

/** 完整时间（悬停提示用）：`YYYY-MM-DD HH:mm:ss`。 */
function fullTaskTime(iso: string): string {
  const d = new Date(iso)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * 任务行固定显示的时间（TK-379，放在状态标签之后、不参与折叠）：
 * merged / released 显示合并时间（mergedAt，缺失回退 updatedAt）；done 显示完成时间（updatedAt）；cancelled 显示取消时间（updatedAt）。
 * 其他状态不显示，返回 undefined。
 */
export function taskTimeOf(t: Pick<Task, 'status' | 'mergedAt' | 'updatedAt'>, now: Date = new Date()): { text: string; title: string } | undefined {
  let label: string
  let iso: string | undefined
  switch (t.status) {
    case 'merged':
    case 'released':
      label = '合并于'
      iso = t.mergedAt ?? t.updatedAt
      break
    case 'done':
      label = '完成于'
      iso = t.updatedAt
      break
    case 'cancelled':
      label = '取消于'
      iso = t.updatedAt
      break
    default:
      return undefined
  }
  if (!iso) return undefined
  const text = formatTaskTime(iso, now)
  return text === '' ? undefined : { text, title: `${label} ${fullTaskTime(iso)}` }
}
