import { Cron } from 'croner'

/** 校验 IANA 时区名；缺省（本机）视为合法。 */
export function validateTz(tz: string | undefined): void {
  if (tz === undefined || tz === '') return
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz })
  } catch {
    throw new Error(`时区不是合法的 IANA 时区名：${tz}（例：Asia/Shanghai、America/New_York）`)
  }
}

/** 只接受标准 5 段 cron（分 时 日 月 周），不接受 6 段（带秒）与宏，避免高频触发。 */
function parseCron(expr: string, tz: string | undefined): Cron {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) throw new Error(`cron 必须是 5 段（分 时 日 月 周），例如 "0 9 * * *"（每天 9:00），收到：${expr}`)
  validateTz(tz)
  try {
    return new Cron(fields.join(' '), { timezone: tz || undefined })
  } catch (e) {
    throw new Error(`cron 表达式不合法：${expr}（${e instanceof Error ? e.message : String(e)}）`, { cause: e })
  }
}

/** 校验 cron + 时区，不合法抛出带原因的错误。 */
export function validateCron(expr: string, tz?: string): void {
  parseCron(expr, tz)
}

/** `after` 之后（不含）的前 n 次触发时间。 */
export function nextRuns(expr: string, tz: string | undefined, after: Date, n: number): Date[] {
  const cron = parseCron(expr, tz)
  const out: Date[] = []
  let cursor = after
  for (let i = 0; i < n; i++) {
    const next = cron.nextRun(cursor)
    if (!next) break
    out.push(next)
    cursor = next
  }
  return out
}

/** `after` 之后的下一次触发时间；没有（如 2 月 30 日）返回 undefined。 */
export function nextRun(expr: string, tz: string | undefined, after: Date): Date | undefined {
  return nextRuns(expr, tz, after, 1)[0]
}

/** 把时间格式化为指定时区（缺省本机）的 `YYYY-MM-DD HH:mm`。 */
export function formatInTz(d: Date, tz?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || undefined,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(d)
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`
}
