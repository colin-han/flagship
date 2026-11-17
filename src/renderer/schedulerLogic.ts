import type { Scheduler } from '@shared/types'
import { formatNotBefore } from './taskDisplay'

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

/** 运行记录里的任务号（TK-n）→ 片段，供详情里做可点击链接。 */
export function splitTaskRefs(text: string): Array<{ text: string; taskId?: string }> {
  const out: Array<{ text: string; taskId?: string }> = []
  let last = 0
  for (const m of text.matchAll(/\bTK-\d+\b/g)) {
    const i = m.index ?? 0
    if (i > last) out.push({ text: text.slice(last, i) })
    out.push({ text: m[0], taskId: m[0] })
    last = i + m[0].length
  }
  if (last < text.length) out.push({ text: text.slice(last) })
  return out
}
