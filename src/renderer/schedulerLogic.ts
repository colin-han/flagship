import type { Scheduler } from '@shared/types'
import { formatNotBefore } from '@shared/taskWait'

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六']
const p2 = (n: string | number): string => String(n).padStart(2, '0')
const isNum = (s: string): boolean => /^\d+$/.test(s)

/** 星期字段 → "周一、周三" / "工作日"；不认识返回 undefined。 */
function weekdayText(f: string): string | undefined {
  if (f === '1-5') return '工作日'
  if (f === '0,6' || f === '6,0' || f === '6,7') return '周末'
  const parts = f.split(',')
  if (!parts.every((x) => isNum(x) && Number(x) <= 7)) return undefined
  return parts.map((x) => `周${WEEKDAY[Number(x) % 7]}`).join('、')
}

/** 5 段 cron → 人话；常见写法转换，其余返回 cron 原文。 */
export function cronToText(cron: string): string {
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5) return cron
  const [m, h, dom, mon, dow] = f as [string, string, string, string, string]
  const hm = isNum(m) && isNum(h) ? `${p2(h)}:${p2(m)}` : undefined
  if (mon === '*') {
    if (hm && dom === '*' && dow === '*') return `每天 ${hm}`
    if (hm && dom === '*') {
      const w = weekdayText(dow)
      if (w) return `${w === '工作日' || w === '周末' ? '每个' : '每'}${w} ${hm}`
    }
    if (hm && isNum(dom) && dow === '*') return `每月 ${Number(dom)} 日 ${hm}`
    if (dom === '*' && dow === '*') {
      const mm = /^\*\/(\d+)$/.exec(m)
      if (mm && h === '*') return `每 ${mm[1]} 分钟`
      const hh = /^\*\/(\d+)$/.exec(h)
      if (hh && isNum(m)) return m === '0' ? `每 ${hh[1]} 小时` : `每 ${hh[1]} 小时（第 ${Number(m)} 分）`
      if (isNum(m) && h === '*') return `每小时第 ${Number(m)} 分`
    }
  }
  return cron
}

/** 下次触发的显示文字：已停用 / 已归档 / 无下次时给出说明。 */
export function nextRunText(s: Pick<Scheduler, 'enabled' | 'archived' | 'nextRunAt'>, now: Date = new Date()): string {
  if (s.archived) return '已归档'
  if (!s.enabled) return '已停用'
  return s.nextRunAt ? `下次 ${formatNotBefore(s.nextRunAt, now)}` : '无下次触发'
}

/** 左栏列出的计划任务：不含已归档；按编号顺序。 */
export function visibleSchedulers(list: readonly Scheduler[]): Scheduler[] {
  const num = (id: string): number => Number(id.replace(/^\D+/, '')) || 0
  return list.filter((s) => !s.archived).sort((a, b) => num(a.id) - num(b.id))
}

export const schedulerCollapsedKey = (slug: string): string => `flagship.sidebar.schedulers.${slug}`

/** 折叠状态（默认展开）；存储不可用时用默认。 */
export function loadSchedulerCollapsed(slug: string): boolean {
  try {
    return localStorage.getItem(schedulerCollapsedKey(slug)) === '1'
  } catch {
    return false
  }
}

export function saveSchedulerCollapsed(slug: string, collapsed: boolean): void {
  try {
    localStorage.setItem(schedulerCollapsedKey(slug), collapsed ? '1' : '0')
  } catch {
    // 存储不可用时仅本次运行有效
  }
}

export type RunKind = 'trigger' | 'catchup' | 'manual'

export interface RunLogEntry {
  /** 原始行（去掉列表符号）；无法识别时只有 raw */
  raw: string
  at?: string
  kind?: RunKind
  /** 手动运行的操作者 */
  actor?: string
  result?: 'created' | 'skipped'
  taskId?: string
  reason?: string
}

const RUN_LINE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) · (触发|补跑|手动运行（(.+?)）)：(?:生成 (TK-\d+)|跳过（(.*)）)\s*$/

/** 解析一行运行记录（schedulerService 写入的格式）；认不出的行只保留原文。 */
export function parseRunLine(line: string): RunLogEntry {
  const raw = line.trim().replace(/^[-*]\s*/, '')
  const m = RUN_LINE.exec(raw)
  if (!m) return { raw }
  const kind: RunKind = m[2] === '补跑' ? 'catchup' : m[2] === '触发' ? 'trigger' : 'manual'
  return {
    raw,
    at: m[1] as string,
    kind,
    ...(m[3] !== undefined ? { actor: m[3] } : {}),
    ...(m[4] !== undefined ? { result: 'created' as const, taskId: m[4] } : { result: 'skipped' as const, reason: m[5] ?? '' })
  }
}

/** 运行记录 → 按时间倒序（文件里是追加顺序，最新在最后）。空行忽略。 */
export function parseRunLog(log: string): RunLogEntry[] {
  return log
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map(parseRunLine)
    .reverse()
}

export const RUN_KIND_LABEL: Record<RunKind, string> = { trigger: '定时触发', catchup: '补跑', manual: '手动运行' }

/** 默认只显示最近这么多条运行记录，其余折叠。 */
export const RUN_LOG_VISIBLE = 10

/** 与 now 的相对时间：未来 "3 小时后"，过去 "3 小时前"；1 分钟内 "即将" / "刚刚"。 */
export function relativeToNow(iso: string | undefined, now: Date): string {
  const t = iso ? new Date(iso).getTime() : NaN
  if (Number.isNaN(t)) return ''
  const diff = t - now.getTime()
  const abs = Math.abs(diff)
  const suffix = diff >= 0 ? '后' : '前'
  const min = Math.floor(abs / 60_000)
  if (min < 1) return diff >= 0 ? '即将' : '刚刚'
  if (min < 60) return `${min} 分钟${suffix}`
  if (min < 60 * 24) return `${Math.floor(min / 60)} 小时${suffix}`
  return `${Math.floor(min / (60 * 24))} 天${suffix}`
}

export type SchedulerState = 'enabled' | 'disabled' | 'archived'

/** 触发规则编辑的界面预校验（TK-282）：只查段数；完整校验（各段取值 / 时区）交给后端，错误原样显示。 */
export function cronFormatProblem(cron: string): string | undefined {
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5 || f.some((x) => x === '')) return 'cron 需为 5 段（分 时 日 月 周），如 `0 9 * * 1-5`'
  return undefined
}
/** 摘要卡状态徽标：文字与样式后缀。 */
export function schedulerBadge(s: Pick<Scheduler, 'enabled' | 'archived'>): { state: SchedulerState; text: string } {
  if (s.archived) return { state: 'archived', text: '已归档' }
  return s.enabled ? { state: 'enabled', text: '已启用' } : { state: 'disabled', text: '已停用' }
}

/** 摘要卡"上次触发"：优先取运行记录里最新一条的结果，没有记录时退回 lastRunAt / lastTaskId。 */
export function lastRunSummary(s: Pick<Scheduler, 'lastRunAt' | 'lastTaskId'>, entries: readonly RunLogEntry[]): { when?: string; taskId?: string; skipped?: string } | undefined {
  const e = entries.find((x) => x.result !== undefined)
  if (e) return { ...(e.at ? { when: e.at } : {}), ...(e.taskId ? { taskId: e.taskId } : {}), ...(e.result === 'skipped' ? { skipped: e.reason ?? '' } : {}) }
  if (!s.lastRunAt) return undefined
  return { when: s.lastRunAt, ...(s.lastTaskId ? { taskId: s.lastTaskId } : {}) }
}
