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
 * 带 `followUpOf`（TK-609，architect 标记的「接着上一条说」）的同样处理。
 *
 * 返回新数组（不修改入参），并给出被排到组内的消息 seq 集合 grouped（界面据此缩进、不折叠）、其中的追问输入 followUps（界面不再重复显示引用摘要），
 * 以及每条所在的位置 at（它或它的组排在入参的第几个）。入参需按时间升序。
 * settled 给出时，组的位置只看其中满足它的成员：用户正在看旧消息时，新来的回应不会把整组挪走。
 */
export function arrangeConversations(
  events: readonly FlagshipEvent[],
  responses: ReadonlyMap<number, readonly FlagshipEvent[]>,
  settled?: (e: FlagshipEvent) => boolean
): { ordered: FlagshipEvent[]; grouped: Set<number>; followUps: Set<number>; at: Map<number, number> } {
  const present = new Map(events.map((e, i) => [e.seq, i]))
  const index = (seq: number): number => present.get(seq) ?? -1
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
    const target = e.kind === 'user_input' ? (e.replyTo?.seq ?? e.followUpOf) : undefined
    if (target === undefined || !present.has(target) || index(target) >= index(e.seq)) continue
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
  const at = new Map(present)
  const grouped = new Set<number>()
  for (const [root, set] of members) {
    if (set.size < 2) continue
    const all = [...set]
    const old = settled ? all.filter((m) => settled(events[index(m)] as FlagshipEvent)) : all
    const last = Math.max(...(old.length > 0 ? old : all).map(index))
    for (const m of set) {
      at.set(m, last)
      if (m !== root) grouped.add(m)
    }
  }
  const place = (e: FlagshipEvent): number => at.get(e.seq) as number
  const ordered = [...events].sort((a, b) => place(a) - place(b) || index(a.seq) - index(b.seq))
  return { ordered, grouped, followUps, at }
}
