/**
 * token 限额（5 小时 / 每周 / 第三方限流）的错误识别与展示（TK-224）。
 * 纯函数：不依赖 Electron / 文件系统，主进程与界面共用。
 */

export type QuotaKind = '5h' | 'weekly' | 'other'

export interface ParsedQuota {
  kind: QuotaKind
  /** 重置时间（epoch ms）；解析不出来为 undefined */
  resetAt?: number
}

/** 一个 Model Provider（账号）当前的限额状态；官方账号的 profile 键为 `official`。 */
export interface QuotaLimit {
  profile: string
  kind: QuotaKind
  resetAt?: number
  /** 原始错误文本（悬停提示用） */
  text: string
  /** 最先读到限额的会话名 */
  source: string
  /** 进入限额状态的时间（epoch ms） */
  since: number
  /** 解除限额状态、唤醒会话的时间（epoch ms）：resetAt + 1 分钟；解析不出时间的每 30 分钟试一次 */
  resumeAt: number
  /** 因限额休眠的会话：project slug + role（重置后唤醒这些） */
  sessions: { slug: string; role: string }[]
  /** 限额期间被跳过的自动唤醒（合并请求、派单、@、留言、批次等）：目标会话在重置后一并唤醒（TK-275）；旧数据没有该字段 */
  wakeLater?: { slug: string; role: string }[]
}

/** 重置后多等一会儿再拉起，避开边界抖动。 */
export const QUOTA_RESUME_DELAY_MS = 60_000
/** 解析不出重置时间时，试探性唤醒的间隔。 */
export const QUOTA_RETRY_MS = 30 * 60_000
/** 重置时间距现在超过这个时长（通常是每周限额）时，进行中的任务释放给别的账号的 worker 接手。 */
export const QUOTA_LONG_MS = 6 * 3600_000
/** 官方账号在限额状态里的 profile 键。 */
export const OFFICIAL_QUOTA_PROFILE = 'official'
/** 智谱的重置时间不带时区，按北京时间解释。 */
const GLM_TZ = 'Asia/Shanghai'

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** tz 时区在 epoch ms 时刻相对 UTC 的偏移（毫秒）。时区名无效时返回 undefined。 */
function tzOffsetMs(epoch: number, tz: string): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(epoch))
    const get = (t: string): number => Number(parts.find((p) => p.type === t)?.value)
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
    return asUtc - Math.floor(epoch / 1000) * 1000
  } catch {
    return undefined
  }
}

/** tz 时区里的墙上时间 → epoch ms（本机时区兜底）。 */
function zonedToEpoch(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string | undefined): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s)
  if (!tz) return new Date(y, mo - 1, d, h, mi, s).getTime()
  const off1 = tzOffsetMs(guess, tz)
  if (off1 === undefined) return new Date(y, mo - 1, d, h, mi, s).getTime()
  const t = guess - off1
  const off2 = tzOffsetMs(t, tz) ?? off1 // 跨夏令时边界时再校一次
  return guess - off2
}

/** epoch ms 在 tz 时区里的年月日。 */
function zonedYmd(epoch: number, tz: string | undefined): { y: number; m: number; d: number } {
  if (!tz) {
    const dt = new Date(epoch)
    return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() }
  }
  const off = tzOffsetMs(epoch, tz) ?? -new Date(epoch).getTimezoneOffset() * 60_000
  const dt = new Date(epoch + off)
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() }
}

function to24(h: number, ampm: string): number {
  const pm = ampm.toLowerCase() === 'pm'
  return (h % 12) + (pm ? 12 : 0)
}

/** "resets 2:10pm (Asia/Shanghai)" / "resets Oct 25 at 9am (Asia/Shanghai)" → epoch ms；解析失败 undefined。 */
function parseClaudeReset(text: string, now: number): number | undefined {
  const m = /resets\s+(?:([A-Za-z]{3,9})\s+(\d{1,2})\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i.exec(text)
  if (!m) return undefined
  const tz = m[6]?.trim()
  const hour = to24(Number(m[3]), m[5])
  const minute = m[4] ? Number(m[4]) : 0
  if (Number.isNaN(hour) || minute > 59) return undefined
  const today = zonedYmd(now, tz)
  if (m[1] && m[2]) {
    // 有日期无年份：取今年；已过去就取明年
    const mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1
    if (mo === 0) return undefined
    let at = zonedToEpoch(today.y, mo, Number(m[2]), hour, minute, 0, tz)
    if (at <= now) at = zonedToEpoch(today.y + 1, mo, Number(m[2]), hour, minute, 0, tz)
    return at
  }
  // 只有时刻：取 now 之后最近的那个时刻
  let at = zonedToEpoch(today.y, today.m, today.d, hour, minute, 0, tz)
  if (at <= now) {
    const tomorrow = zonedYmd(at + 36 * 3600_000, tz) // 跨月 / 跨年安全：取"明天"的日期
    at = zonedToEpoch(tomorrow.y, tomorrow.m, tomorrow.d, hour, minute, 0, tz)
  }
  return at
}

/** GLM：「您的限额将在 2026-11-20 17:47:32 重置」（北京时间）。 */
function parseGlmReset(text: string): number | undefined {
  const m = /将在\s*(\d{4})-(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\s*重置/.exec(text)
  if (!m) return undefined
  return zonedToEpoch(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), GLM_TZ)
}

/**
 * 识别限额错误文本（assistant 消息里 `isApiErrorMessage` 的内容）：
 * - Claude：`You've hit your 5-hour limit · resets 2:10pm (Asia/Shanghai)`、`You've hit your weekly limit · resets Oct 25 at 9am (Asia/Shanghai)`；
 * - GLM：`API Error: Request rejected (429) · [1308][已达到 5 小时的使用上限。您的限额将在 2026-11-20 17:47:32 重置。][…]`；
 * - 其他限流（`rate_limit`，如 Fable 单独限额）：kind=other，没有重置时间。
 * 不是限额错误返回 null。`rateLimited` 为 true 表示消息带 `error: "rate_limit"` 标记，文本认不出时按 other 处理。
 */
export function parseQuotaError(text: string, now: number, rateLimited = false): ParsedQuota | null {
  const claude = /hit your (5-hour|weekly|\d+-hour)\s+limit/i.exec(text)
  if (claude) {
    const kind: QuotaKind = /weekly/i.test(claude[1]) ? 'weekly' : '5h'
    const resetAt = parseClaudeReset(text, now)
    return { kind, ...(resetAt !== undefined ? { resetAt } : {}) }
  }
  if (/\(429\)/.test(text) && /\[1308\]|使用上限|限额/.test(text)) {
    const resetAt = parseGlmReset(text)
    const kind: QuotaKind = /每周|周/.test(text) ? 'weekly' : /5\s*小时/.test(text) ? '5h' : 'other'
    return { kind, ...(resetAt !== undefined ? { resetAt } : {}) }
  }
  if (rateLimited || /reached your .* limit/i.test(text)) return { kind: 'other' }
  return null
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 左栏 / 等待原因里的重置时间：今天显示 HH:MM，其他日子带 MM-DD；未知显示「时间未知」。 */
export function quotaResetText(resetAt: number | undefined, now: number): string {
  if (resetAt === undefined) return '时间未知'
  const d = new Date(resetAt)
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  const n = new Date(now)
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return sameDay ? hm : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
}

export const QUOTA_KIND_LABEL: Record<QuotaKind, string> = { '5h': '5 小时', weekly: '每周', other: '' }

/** 徽标文案：「限额中 · HH:MM 重置」。 */
export function quotaBadgeText(q: { resetAt?: number }, now: number): string {
  return q.resetAt === undefined ? '限额中 · 重置时间未知' : `限额中 · ${quotaResetText(q.resetAt, now)} 重置`
}

/** 派单等待原因：「限额中，HH:MM 重置」。 */
export function quotaWaitText(q: { resetAt?: number }, now: number): string {
  return q.resetAt === undefined ? '限额中，重置时间未知' : `限额中，${quotaResetText(q.resetAt, now)} 重置`
}

/** 用户消息气泡上的排队提示（TK-296）：triage 所属账号限额、消息在待投递队列里等额度恢复后补送。 */
export function quotaQueuedText(q: { resetAt?: number }, now: number): string {
  return q.resetAt === undefined ? '排队中 · 额度恢复后补送（重置时间未知）' : `排队中 · 预计 ${quotaResetText(q.resetAt, now)} 恢复（额度重置）`
}

/** 状态的恢复时间：有重置时间 → resetAt + 1 分钟；没有 → now + 30 分钟。 */
export function quotaResumeAt(resetAt: number | undefined, now: number): number {
  return resetAt === undefined ? now + QUOTA_RETRY_MS : Math.max(now, resetAt) + QUOTA_RESUME_DELAY_MS
}
