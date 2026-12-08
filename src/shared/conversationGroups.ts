import type { FlagshipEvent } from './types'

/** 主入口显示方式（D-99，全局设置）：timeline = 按时间线（默认，现状）；grouped = 对话分组（T2）。 */
export type MainEntryView = 'timeline' | 'grouped'
export const MAIN_ENTRY_VIEWS: readonly MainEntryView[] = ['timeline', 'grouped']
export const DEFAULT_MAIN_ENTRY_VIEW: MainEntryView = 'timeline'
export const MAIN_ENTRY_VIEW_LABEL: Record<MainEntryView, string> = { timeline: '时间线（默认）', grouped: '对话分组' }
export const isMainEntryView = (v: unknown): v is MainEntryView => v === 'timeline' || v === 'grouped'

/**
 * 对话分组排列（D-99 T2，纯函数）：用户的一条输入和关联到它的回应（responses：输入 seq → 回应事件）组成一组，回应紧跟在输入下方；
 * 组的位置 = 组内最后一条消息的位置（有新回应时整组移到底部）；没有关联到任何输入的事件保持原有的时间顺序。
 * 只处理 events 里实际存在的成员；输入不在 events 里（被过滤 / 已移走）时它的回应保持原位，不成组。
 * 返回新数组（不修改入参），并给出被排到输入下方的回应 seq 集合（界面据此缩进、不折叠）。入参需按 seq 升序。
 */
export function arrangeConversations(events: readonly FlagshipEvent[], responses: ReadonlyMap<number, readonly FlagshipEvent[]>): { ordered: FlagshipEvent[]; grouped: Set<number> } {
  const present = new Set(events.map((e) => e.seq))
  const key = new Map<number, number>() // 成员 seq → 组位置（组内最大 seq）
  const grouped = new Set<number>()
  for (const [input, list] of responses) {
    if (!present.has(input)) continue
    const members = list.filter((e) => present.has(e.seq))
    if (members.length === 0) continue
    const last = Math.max(input, ...members.map((e) => e.seq))
    key.set(input, last)
    for (const e of members) {
      key.set(e.seq, last)
      grouped.add(e.seq)
    }
  }
  const ordered = [...events].sort((a, b) => (key.get(a.seq) ?? a.seq) - (key.get(b.seq) ?? b.seq) || a.seq - b.seq)
  return { ordered, grouped }
}
