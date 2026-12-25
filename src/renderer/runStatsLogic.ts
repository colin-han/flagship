import type { StatGranularity } from '@shared/runStats'

/** 时长的短写法：`45 秒`、`3 分 20 秒`、`2 小时 5 分`、`1 天 3 小时`；null 显示「—」。 */
export function formatDuration(ms: number | null): string {
  if (ms === null) return '—'
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} 分 ${s % 60} 秒` : `${m} 分`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`
  return h % 24 ? `${Math.floor(h / 24)} 天 ${h % 24} 小时` : `${Math.floor(h / 24)} 天`
}

export const DAY_RANGES: Record<StatGranularity, ReadonlyArray<{ days: number; label: string }>> = {
  day: [
    { days: 7, label: '近 7 天' },
    { days: 30, label: '近 30 天' },
    { days: 90, label: '近 90 天' }
  ],
  hour: [
    { days: 1, label: '今天' },
    { days: 2, label: '昨天起' },
    { days: 7, label: '近 7 天' }
  ]
}

export const DEFAULT_DAYS: Record<StatGranularity, number> = { day: 30, hour: 2 }

export const percent = (part: number, whole: number): string => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—')

/** `MM-DD HH:mm`（本地时间） */
export function formatTime(t: number): string {
  const d = new Date(t)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
