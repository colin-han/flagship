import type { FlagshipEvent } from './types'

/**
 * 主入口显示方式（D-99，全局设置）：grouped = 对话分组（T2，默认，12-16 起）；timeline = 按时间线（用户显式选过的保持不变）。
 */
export type MainEntryView = 'timeline' | 'grouped'
export const MAIN_ENTRY_VIEWS: readonly MainEntryView[] = ['grouped', 'timeline']
export const DEFAULT_MAIN_ENTRY_VIEW: MainEntryView = 'grouped'
export const MAIN_ENTRY_VIEW_LABEL: Record<MainEntryView, string> = { grouped: '对话分组（默认）', timeline: '时间线' }
export const isMainEntryView = (v: unknown): v is MainEntryView => v === 'timeline' || v === 'grouped'

/**
 * 对话分组排列（D-99 T2，纯函数）：用户的一条输入和关联到它的回应（responses：输入 seq → 回应事件）组成一组，回应紧跟在输入下方；
 * 组的位置 = 组内最后一条消息的位置（有新回应时整组移到底部）；没有关联到任何输入的事件保持原有的时间顺序。
 * 只处理 events 里实际存在的成员；输入不在 events 里（被过滤 / 已移走）时它的回应保持原位，不成组。
 *
 * 回复 / 追问（TK-482）：带 `replyTo` 的 user_input 归入被引用消息所在的组，它与它的全部回应追加到该组、组内按时间（seq）排列；
 * 被引用消息不属于任何组（agent 主动汇报、app 事件）时以它为组首另起一组；链式回复递归归到根组；
 * 被引用消息不在 events 里（已归档 / 被过滤 / 已移走）时，这条输入照旧自成一组。
 *
 * 返回新数组（不修改入参），并给出被排到组内的消息 seq 集合 grouped（界面据此缩进、不折叠）与其中的追问输入 followUps（界面加连接标记）。入参需按 seq 升序。
 */
export function arrangeConversations(
  events: readonly FlagshipEvent[],
  responses: ReadonlyMap<number, readonly FlagshipEvent[]>
): { ordered: FlagshipEvent[]; grouped: Set<number>; followUps: Set<number> } {
  const present = new Set(events.map((e) => e.seq))
  const rootOf = new Map<number, number>() // 成员 seq → 组首 seq
  const members = new Map<number, Set<number>>() // 组首 seq → 成员（含组首）
  const ensure = (root: number): Set<number> => {
    let set = members.get(root)
    if (!set) {
      set = new Set([root])
      members.set(root, set)
      rootOf.set(root, root)
    }
    return set
  }
  const add = (root: number, seq: number): void => {
    ensure(root).add(seq)
    rootOf.set(seq, root)
  }
  for (const [input, list] of responses) {
    if (!present.has(input)) continue
    const ms = list.filter((e) => present.has(e.seq))
    if (ms.length === 0) continue
    ensure(input)
    for (const e of ms) add(input, e.seq)
  }
  // 回复 / 追问：按时间顺序处理，被引用消息的组一定先于回复本身确定（链式回复因此递归到根组）
  const followUps = new Set<number>()
  for (const e of events) {
    const target = e.kind === 'user_input' ? e.replyTo?.seq : undefined
    if (target === undefined || target >= e.seq || !present.has(target)) continue
    const root = rootOf.get(target) ?? target
    ensure(root)
    // 这条输入自己已有的组（它的回应）整体并入
    const own = members.get(e.seq)
    if (own && e.seq !== root) {
      members.delete(e.seq)
      for (const m of own) add(root, m)
    }
    add(root, e.seq)
    followUps.add(e.seq)
  }
  const key = new Map<number, number>() // 成员 seq → 组位置（组内最大 seq）
  const grouped = new Set<number>()
  for (const [root, set] of members) {
    if (set.size < 2) continue
    const last = Math.max(...set)
    for (const m of set) {
      key.set(m, last)
      if (m !== root) grouped.add(m)
    }
  }
  const ordered = [...events].sort((a, b) => (key.get(a.seq) ?? a.seq) - (key.get(b.seq) ?? b.seq) || a.seq - b.seq)
  return { ordered, grouped, followUps }
}
