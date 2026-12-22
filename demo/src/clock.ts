/**
 * 剧本时间：把页面里的 Date 换成「现在 = 当前拍的时间、时区固定为北京时间」的版本。
 * 观众的电脑在哪个时区、什么时候打开，看到的时间都一样。只在演示网页里安装，不影响 app。
 */
const ZONE = 'Asia/Shanghai'
const OFFSET_MS = 8 * 3_600_000
const RealDate = Date

const pad = (n: number): string => String(n).padStart(2, '0')

/** 讨论记录里的时间格式：YYYY-MM-DD HH:mm（北京时间）。 */
export function formatDemoMinute(iso: string): string {
  const d = new RealDate(RealDate.parse(iso) + OFFSET_MS)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

/** 控制条里的剧情时间：12-17 周四 20:12（北京时间）。 */
export function formatDemoClock(iso: string): string {
  const day = '日一二三四五六'[new RealDate(RealDate.parse(iso) + OFFSET_MS).getUTCDay()] ?? ''
  const text = formatDemoMinute(iso)
  return `${text.slice(5, 10)} 周${day} ${text.slice(11)}`
}

/** 带 Z / ±hh:mm 的按原样解析；纯日期按 UTC（ES 规范）；其余没写时区的按北京时间。 */
function parseInZone(text: string): number {
  const t = RealDate.parse(text)
  if (Number.isNaN(t) || /(Z|[+-]\d{2}:?\d{2}|GMT.*|UTC.*)\s*$/i.test(text.replace(/^\d{4}-\d{2}-\d{2}/, '')) || /^\d{4}(-\d{2}){0,2}$/.test(text)) return t
  const local = new RealDate(t)
  return RealDate.UTC(local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes(), local.getSeconds(), local.getMilliseconds()) - OFFSET_MS
}

const PARTS = ['FullYear', 'Month', 'Date', 'Hours', 'Minutes', 'Seconds', 'Milliseconds'] as const

export function createDemoDate(now: () => number): DateConstructor {
  class DemoDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(now())
      else if (args.length === 1) {
        const v = args[0]
        super(typeof v === 'string' ? parseInZone(v) : v instanceof RealDate ? v.getTime() : Number(v))
      } else super(RealDate.UTC(...(args as [number, number])) - OFFSET_MS)
    }
    static override now(): number {
      return now()
    }
    static override parse(text: string): number {
      return parseInZone(text)
    }
    override getTimezoneOffset(): number {
      return -OFFSET_MS / 60_000
    }
    override getDay(): number {
      return new RealDate(this.getTime() + OFFSET_MS).getUTCDay()
    }
    override toLocaleString(locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions): string {
      return super.toLocaleString(locales, { timeZone: ZONE, ...options })
    }
    override toLocaleDateString(locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions): string {
      return super.toLocaleDateString(locales, { timeZone: ZONE, ...options })
    }
    override toLocaleTimeString(locales?: Intl.LocalesArgument, options?: Intl.DateTimeFormatOptions): string {
      return super.toLocaleTimeString(locales, { timeZone: ZONE, ...options })
    }
  }
  // 按「先平移到 UTC、读写 UTC 字段、再平移回来」实现本地字段的读写
  const proto = DemoDate.prototype as unknown as Record<string, (...a: number[]) => number>
  for (const part of PARTS) {
    proto[`get${part}`] = function (this: unknown): number {
      const shifted = new RealDate((this as Date).getTime() + OFFSET_MS) as unknown as Record<string, () => number>
      return shifted[`getUTC${part}`]?.() ?? NaN
    }
    proto[`set${part}`] = function (this: unknown, ...a: number[]): number {
      const shifted = new RealDate((this as Date).getTime() + OFFSET_MS)
      ;(shifted as unknown as Record<string, (...v: number[]) => number>)[`setUTC${part}`]?.(...a)
      return (this as Date).setTime(shifted.getTime() - OFFSET_MS)
    }
  }
  return DemoDate as unknown as DateConstructor
}
