import type { Task, TaskSchedule } from '@shared/types'
import type { TaskTimingPatch } from '@shared/ipc'
import { formatWindow, inWindow, normalizeSchedule } from '@shared/schedule'

/** 任务详情里"执行时段 / 不早于"编辑表单的值（TK-106）。 */
export interface TaskTimingForm {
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

export const formOfTask = (t: Pick<Task, 'schedule' | 'notBefore'>): TaskTimingForm => ({
  window: t.schedule?.window ?? '',
  tz: t.schedule?.tz ?? '',
  notBefore: toLocalInput(t.notBefore)
})

/** 哪些状态能改执行时段 / notBefore：执行时段在未完成的任务上都可改；notBefore 只有 todo 才有意义（后端也只允许 todo）。 */
export const canEditSchedule = (t: Pick<Task, 'status'>): boolean => t.status === 'todo' || t.status === 'in_progress' || t.status === 'rejected'
export const canEditNotBefore = (t: Pick<Task, 'status'>): boolean => t.status === 'todo'

export type BuildResult = { ok: true; patch: TaskTimingPatch } | { ok: false; error: string }

/**
 * 表单与当前任务比较，生成要提交的修改（只含有变化的项）。窗口 / 时区不合法时返回错误（与后端同一套校验）。
 * 没有任何变化返回 ok=true 且 patch 为空对象。
 */
export function buildTimingPatch(task: Pick<Task, 'schedule' | 'notBefore' | 'status'>, form: TaskTimingForm): BuildResult {
  const patch: TaskTimingPatch = {}
  if (canEditSchedule(task)) {
    const window = form.window.trim()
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
    const raw = form.notBefore.trim()
    if (raw === '') {
      if (task.notBefore !== undefined) patch.notBefore = null
    } else {
      const ms = new Date(raw).getTime()
      if (Number.isNaN(ms)) return { ok: false, error: `"不早于"不是合法的时间：${raw}` }
      const iso = new Date(ms).toISOString()
      if (iso !== task.notBefore) patch.notBefore = iso
    }
  }
  return { ok: true, patch }
}

/** 正挡着派单的时间限制（D-146）：给出说明和一键解除要提交的修改。只解除此刻挡着的那几项（执行时段只跳过本次）；没有就返回 undefined。 */
export function timingHold(t: Pick<Task, 'status' | 'schedule' | 'notBefore'>, now: number = Date.now()): { text: string; patch: TaskTimingPatch } | undefined {
  if (t.status !== 'todo') return undefined
  const paused = t.notBefore !== undefined && Date.parse(t.notBefore) > now
  const outside = t.schedule !== undefined && !inWindow(t.schedule, now)
  if (!paused && !outside) return undefined
  const text = [paused ? `${toLocalInput(t.notBefore).replace('T', ' ')} 之前不派` : '', outside && t.schedule ? `只在 ${formatWindow(t.schedule)} 执行` : ''].filter(Boolean).join('；')
  return { text, patch: { ...(paused ? { notBefore: null } : {}), ...(outside ? { skipSchedule: true as const } : {}) } }
}
