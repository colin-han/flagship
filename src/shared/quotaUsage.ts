/**
 * Claude 账号 5 小时 / 周额度的读数（TK-266，docs/requirements/mobile.md 第 8 节）。
 * 纯函数与类型：不依赖 Electron / 文件系统，主进程、总览窗口与手机快照共用。
 * 这里只有数字和说明文字——任何凭据、token 都不会出现在这些类型里。
 */
import { quotaResetText } from './quota'

/** 一个额度窗口：已用百分比（0~100）与重置时间（ISO，可缺）。 */
export interface QuotaWindow {
  usedPct: number
  resetsAt?: string
}

/** provider 读到的原始数字（至少有一个窗口才算读到）。 */
export interface QuotaReading {
  fiveHour?: QuotaWindow
  weekly?: QuotaWindow
}

/** 数据来源可插拔：读取方式（如将来经用户同意的 OAuth usage 接口）放在 provider 里，失败就抛错，由服务记录原因。 */
export interface QuotaUsageProvider {
  /** 数据来源说明（写进 source，如 `oauth-usage`） */
  readonly name: string
  read(): Promise<QuotaReading>
}

/** 官方账号当前的限额事件（TK-224）：取不到额度数字时退回它。 */
export interface QuotaUsageLimit {
  kind: '5h' | 'weekly' | 'other'
  /** 重置时间（ISO） */
  resetsAt?: string
}

export interface QuotaUsage {
  fiveHour?: QuotaWindow
  weekly?: QuotaWindow
  /** 这份读数的时间（ISO）；没有读数时是最近一次尝试 / 生成的时间 */
  updatedAt: string
  /** 数据来源：provider 名；没有接入 provider 为 `none`；退回限额事件为 `limit-event` */
  source: string
  /** 取不到数字的原因（已去掉凭据特征，可显示、可写日志） */
  error?: string
  /** 取不到数字、但官方账号处于限额状态：显示「已触顶，预计 hh:mm 重置」 */
  limited?: QuotaUsageLimit
}

/** 给手机快照的额度（只有数字和来源；没有任何数字时不提供）。 */
export interface RemoteQuota {
  fiveHour?: QuotaWindow
  weekly?: QuotaWindow
  updatedAt: string
  source: string
}

export const QUOTA_NOT_CONNECTED = '额度未接入'
/** 「如何接入」说明（TK-453）：额度读取本机 Claude Code 的订阅登录状态 */
export const QUOTA_HOW_TO = '在终端运行 claude 并用订阅账号登录后，约 5 分钟内会自动显示；只用 API key 的账号没有订阅额度。'
/** 读取额度的最小间隔（任务要求不高于每 5 分钟一次）。 */
export const QUOTA_USAGE_MIN_INTERVAL_MS = 5 * 60_000

const clampPct = (v: number): number => Math.min(100, Math.max(0, v))
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function parseWindow(raw: unknown): QuotaWindow | undefined {
  if (!isRecord(raw)) return undefined
  const util = raw['utilization']
  if (typeof util !== 'number' || !Number.isFinite(util)) return undefined
  const reset = raw['resets_at']
  const t = typeof reset === 'string' ? Date.parse(reset) : NaN
  return { usedPct: clampPct(util), ...(Number.isFinite(t) ? { resetsAt: new Date(t).toISOString() } : {}) }
}

/**
 * 解析 `/api/oauth/usage` 形状的响应：`{ five_hour: { utilization, resets_at }, seven_day: { … }, … }`
 * （utilization 为 0~100 的已用百分比；其他桶忽略）。两个窗口都解析不出来返回 undefined。
 * 只取数字与时间，其余字段一律丢弃。
 */
export function parseUsageResponse(raw: unknown): QuotaReading | undefined {
  if (!isRecord(raw)) return undefined
  const fiveHour = parseWindow(raw['five_hour'])
  const weekly = parseWindow(raw['seven_day'])
  if (!fiveHour && !weekly) return undefined
  return { ...(fiveHour ? { fiveHour } : {}), ...(weekly ? { weekly } : {}) }
}

/** 抹掉文本里像凭据的片段（Bearer / sk-… / 长的 token 串 / Authorization 头），再截断：错误原因要进日志和界面。 */
export function sanitizeReason(text: string): string {
  return text
    .replace(/authorization\s*[:=]\s*\S+(\s+\S+)?/gi, 'authorization: [已隐藏]')
    .replace(/bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [已隐藏]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[已隐藏]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[已隐藏]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

/** 窗口一行文字：「已用 42% · 15:30 重置」。 */
export function quotaWindowText(w: QuotaWindow, now: number): string {
  const pct = `已用 ${Math.round(w.usedPct)}%`
  return w.resetsAt === undefined ? pct : `${pct} · ${quotaResetText(Date.parse(w.resetsAt), now)} 重置`
}

/** 没有额度数字时的说明：已触顶（有重置时间就带上）/ 取数失败原因 / 额度未接入。 */
export function quotaFallbackText(u: QuotaUsage, now: number): string {
  if (u.limited) {
    const reset = u.limited.resetsAt === undefined ? undefined : Date.parse(u.limited.resetsAt)
    return reset === undefined ? '已触顶，重置时间未知' : `已触顶，预计 ${quotaResetText(reset, now)} 重置`
  }
  return u.error ? `${QUOTA_NOT_CONNECTED}：${u.error}` : QUOTA_NOT_CONNECTED
}

/** 手机快照用：只含数字与来源；两个窗口都没有时返回 undefined（快照省略 quota）。 */
export function toRemoteQuota(u: QuotaUsage): RemoteQuota | undefined {
  if (!u.fiveHour && !u.weekly) return undefined
  return { ...(u.fiveHour ? { fiveHour: u.fiveHour } : {}), ...(u.weekly ? { weekly: u.weekly } : {}), updatedAt: u.updatedAt, source: u.source }
}
