import type { TaskSchedule } from './types'

/** 任务"每天时段"（TK-103）：每天重复的时间窗口 `HH:MM-HH:MM`，可跨午夜（如 18:00-09:00）；时区缺省为本机。 */

const WINDOW_RE = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/

/** 解析窗口为"一天中的分钟数"区间；格式不对（或起止相同）返回 undefined。 */
export function parseWindow(window: string): { startMin: number; endMin: number } | undefined {
  const m = WINDOW_RE.exec(window.trim())
  if (!m) return undefined
  const [h1, m1, h2, m2] = m.slice(1).map(Number)
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return undefined
  const startMin = h1 * 60 + m1
  const endMin = h2 * 60 + m2
  return startMin === endMin ? undefined : { startMin, endMin }
}

function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** 校验并规范化（窗口补零成 HH:MM-HH:MM）；不合法抛出带原因的错误。 */
export function normalizeSchedule(s: TaskSchedule): TaskSchedule {
  const w = parseWindow(s.window)
  if (!w) throw new Error(`每天时段格式必须是 HH:MM-HH:MM（起止不能相同，可跨午夜，如 18:00-09:00），收到：${s.window}`)
  const tz = s.tz?.trim()
  if (tz && !validTz(tz)) throw new Error(`未知的时区：${tz}（应为 IANA 时区名，如 Asia/Shanghai）`)
  const p = (n: number): string => String(n).padStart(2, '0')
  const window = `${p(Math.floor(w.startMin / 60))}:${p(w.startMin % 60)}-${p(Math.floor(w.endMin / 60))}:${p(w.endMin % 60)}`
  return { window, ...(tz ? { tz } : {}) }
}

/** 某时刻在指定时区（缺省本机）的"一天中的分钟数"。 */
export function minuteOfDay(now: number, tz?: string): number {
  if (!tz) {
    const d = new Date(now)
    return d.getHours() * 60 + d.getMinutes()
  }
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now))
  const get = (t: string): number => Number(parts.find((p) => p.type === t)?.value ?? 0)
  return (get('hour') % 24) * 60 + get('minute')
}

/** 此刻是否在窗口内（含起点、不含终点），或正在跳过本次等待（skipUntil 之前）。窗口不合法视为"一直在窗口内"，避免任务永远派不出去。 */
export function inWindow(schedule: TaskSchedule | undefined, now: number): boolean {
  if (!schedule) return true
  if (schedule.skipUntil !== undefined && now < Date.parse(schedule.skipUntil)) return true
  const w = parseWindow(schedule.window)
  if (!w) return true
  const m = minuteOfDay(now, schedule.tz)
  return w.startMin < w.endMin ? m >= w.startMin && m < w.endMin : m >= w.startMin || m < w.endMin
}

/** now 之后下一个窗口的开始时间（按任务时区）；窗口不合法返回 undefined。 */
export function nextWindowStart(schedule: TaskSchedule, now: number): number | undefined {
  const w = parseWindow(schedule.window)
  if (!w) return undefined
  const minute = 60_000
  const from = Math.floor(now / minute) * minute
  const ahead = (w.startMin - minuteOfDay(from, schedule.tz) + 1440) % 1440 || 1440
  const guess = from + ahead * minute
  // 中间跨了夏令时切换时差一个偏移量，按目标时刻的实际钟点修正
  const drift = ((w.startMin - minuteOfDay(guess, schedule.tz) + 2160) % 1440) - 720
  return guess + drift * minute
}

/** 展示用：`18:00–09:00`（en dash）。 */
export function formatWindow(schedule: TaskSchedule): string {
  return schedule.window.replace('-', '–')
}
