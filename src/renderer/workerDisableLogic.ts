import type { WorkerDisabled } from '@shared/types'

/** 禁用对话框里的"自动恢复时间"预设（TK-215）。 */
export interface DisablePreset {
  key: 'none' | '1h' | 'tonight' | 'morning' | 'custom'
  label: string
  /** 预设对应的恢复时间（ISO）；none / custom 没有 */
  until?: string
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** 本地时间 → `datetime-local` 输入框的值（YYYY-MM-DDTHH:mm）。 */
export function toLocalInput(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 预设：不填（一直禁用）、1 小时后、今晚 22:00（已过则不提供）、明早 9:00（下一个 9:00）、自定义。 */
export function disablePresets(now: Date): DisablePreset[] {
  const hour = new Date(now.getTime() + 3600_000)
  const tonight = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 22, 0, 0, 0)
  const morning = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0, 0)
  if (morning.getTime() <= now.getTime()) morning.setDate(morning.getDate() + 1)
  return [
    { key: 'none', label: '一直禁用（手动启用）' },
    { key: '1h', label: '1 小时后', until: hour.toISOString() },
    ...(tonight.getTime() > now.getTime() ? [{ key: 'tonight' as const, label: '今晚 22:00', until: tonight.toISOString() }] : []),
    { key: 'morning', label: '明早 9:00', until: morning.toISOString() },
    { key: 'custom', label: '自定义…' }
  ]
}

/** 自定义时间（datetime-local 的值）→ ISO；为空 / 非法 / 已过去返回错误文案。 */
export function parseCustomUntil(local: string, now: Date): { until: string } | { error: string } {
  if (local.trim() === '') return { error: '请选择自动恢复时间' }
  const t = new Date(local)
  if (Number.isNaN(t.getTime())) return { error: '时间格式不正确' }
  if (t.getTime() <= now.getTime()) return { error: '自动恢复时间必须晚于现在' }
  return { until: t.toISOString() }
}

/** 左栏 worker 行的"已禁用"标签：带恢复时间（本地时间 MM-DD HH:mm）。 */
export function disabledLabel(d: WorkerDisabled): { text: string; title: string } {
  const until = d.until ? new Date(d.until) : undefined
  const when = until ? `${pad(until.getMonth() + 1)}-${pad(until.getDate())} ${pad(until.getHours())}:${pad(until.getMinutes())}` : undefined
  return {
    text: when ? `已禁用 · ${when} 恢复` : '已禁用',
    title: `已临时禁用：不再接受派单，手上任务做完后下线${when ? `；${when} 自动恢复` : '；手动启用前一直禁用'}${d.reason ? `\n原因：${d.reason}` : ''}`
  }
}
