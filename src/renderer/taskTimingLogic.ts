import { isTaskUnsubmitted } from '@flagship/board-core'
import type { Task, TaskSchedule } from '@shared/types'
import type { TaskTimingPatch } from '@shared/ipc'
import { normalizeSchedule } from '@shared/schedule'

/** 「等到某时间」的两种选择（D-150）：某个时间之后（notBefore）、每天某时段（schedule）；both 只给两样都设过的旧任务 */
export type TimingMode = 'none' | 'after' | 'daily' | 'both'

/** 任务详情里「等到某时间」表单的值（TK-106）。 */
export interface TaskTimingForm {
  mode: TimingMode
  /** 窗口 HH:MM-HH:MM；空 = 不设置（清除） */
  window: string
  /** IANA 时区；空 = 本机 */
  tz: string
  /** `datetime-local` 的值（YYYY-MM-DDTHH:mm，本机时区）；空 = 不设置（清除） */
  notBefore: string
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** ISO 时间 → `datetime-local` 输入的值（本机时区）。 */
export function toLocalInput(iso: string | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export const modeOfTask = (t: Pick<Task, 'schedule' | 'notBefore'>): TimingMode => (t.schedule && t.notBefore ? 'both' : t.schedule ? 'daily' : t.notBefore ? 'after' : 'none')

export const formOfTask = (t: Pick<Task, 'schedule' | 'notBefore'>): TaskTimingForm => ({
  mode: modeOfTask(t),
  window: t.schedule?.window ?? '',
  tz: t.schedule?.tz ?? '',
  notBefore: toLocalInput(t.notBefore)
})

/** 哪些状态能改每天时段 / notBefore：时段在未完成的任务上都可改；notBefore 只有 todo 才有意义（后端也只允许 todo）。 */
export const canEditSchedule = (t: Pick<Task, 'status'>): boolean => isTaskUnsubmitted(t)
export const canEditNotBefore = (t: Pick<Task, 'status'>): boolean => t.status === 'todo'

/** 下拉框里要列出的选项：同时有两种设置的任务必须能显示「两个都要」（即使 notBefore 已不能改，TK-654）。 */
export function timingModeOptions(t: Pick<Task, 'status' | 'schedule' | 'notBefore'>): TimingMode[] {
  const cur = modeOfTask(t)
  const opts: TimingMode[] = ['none']
  if (canEditNotBefore(t) || cur === 'after' || cur === 'both') opts.push('after')
  opts.push('daily')
  if (cur === 'both') opts.push('both')
  return opts
}

/** 「某个时间之后」的时间是否只读展示：任务已不是 todo、但仍带着 notBefore（保存时保留，不提交）。 */
export const notBeforeReadOnly = (t: Pick<Task, 'status' | 'notBefore'>): boolean => !canEditNotBefore(t) && t.notBefore !== undefined

export type BuildResult = { ok: true; patch: TaskTimingPatch } | { ok: false; error: string }

/**
 * 表单与当前任务比较，生成要提交的修改（只含有变化的项）。窗口 / 时区不合法时返回错误（与后端同一套校验）。
 * 没有任何变化返回 ok=true 且 patch 为空对象。
 */
export function buildTimingPatch(task: Pick<Task, 'schedule' | 'notBefore' | 'status'>, form: TaskTimingForm): BuildResult {
  const patch: TaskTimingPatch = {}
  // 没选中的那一种视为清除
  const daily = form.mode === 'daily' || form.mode === 'both'
  const after = form.mode === 'after' || form.mode === 'both'
  if (form.mode === 'daily' && form.window.trim() === '') return { ok: false, error: '请填写每天的时段，如 18:00-09:00' }
  if (form.mode === 'after' && form.notBefore.trim() === '') return { ok: false, error: '请填写时间' }
  if (canEditSchedule(task)) {
    const window = daily ? form.window.trim() : ''
    let next: TaskSchedule | null = null
    if (window !== '') {
      try {
        next = normalizeSchedule({ window, ...(form.tz.trim() ? { tz: form.tz.trim() } : {}) })
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }
    // 跳过标记（skipUntil）不算表单里的内容：时段没改就不提交，免得把它清掉
    const current = task.schedule ? { window: task.schedule.window, ...(task.schedule.tz ? { tz: task.schedule.tz } : {}) } : null
    if (JSON.stringify(next) !== JSON.stringify(current)) patch.schedule = next
  }
  if (canEditNotBefore(task)) {
    const raw = after ? form.notBefore.trim() : ''
    if (raw === '') {
      if (task.notBefore !== undefined) patch.notBefore = null
    } else {
      const ms = new Date(raw).getTime()
      if (Number.isNaN(ms)) return { ok: false, error: `时间不合法：${raw}` }
      const iso = new Date(ms).toISOString()
      if (iso !== task.notBefore) patch.notBefore = iso
    }
  }
  return { ok: true, patch }
}
