import { describe, expect, it } from 'vitest'
import { arrangeConversations, isMainEntryView } from '../../src/shared/conversationGroups'
import { responsesByInput } from '../../src/shared/inputStatus'
import { buildRouting } from '../../src/shared/routing'
import type { EventKind, FlagshipEvent } from '../../src/shared/types'

/** 主入口「对话分组」排列（D-99 T2）：与 TK-471 的状态推导共用同一套 inputSeq 关联。 */

let seq = 0
const ev = (kind: EventKind, actor: string, extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ({ seq: ++seq, ts: '2026-12-08T10:00:00.000Z', actor, kind, text: kind, ...extra })
const input = (): FlagshipEvent => ev('user_input', 'user')
const routedTo = (n: number, target: string): FlagshipEvent => ev('routed', 'flagship-app', { inputSeq: n, text: `→ ${target}: x` })
/** 与界面一致：先去掉已并入输入角标的 routed 事件，再排列 */
const arrange = (events: FlagshipEvent[]): { order: number[]; grouped: number[]; followUps: number[] } => {
  const routing = buildRouting(events)
  const shown = events.filter((e) => !routing.hidden.has(e.seq))
  const r = arrangeConversations(shown, responsesByInput(events, routing))
  return { order: r.ordered.map((e) => e.seq), grouped: [...r.grouped].sort((a, b) => a - b), followUps: [...r.followUps].sort((a, b) => a - b) }
}

describe('arrangeConversations', () => {
  it('显式 inputSeq：回应排在输入正下方；两个输入各自成组，组按最后一条消息定位', () => {
    seq = 0
    // 1 输入A, 2 routed, 3 输入B, 4 routed, 5 对 A 的回应, 6 对 B 的回应
    const events = [input(), routedTo(1, 'p-a'), input(), routedTo(3, 'p-a'), ev('message_to_user', 'p-a', { inputSeq: 1 }), ev('message_to_user', 'p-a', { inputSeq: 3 })]
    const r = arrange(events)
    expect(r.order).toEqual([1, 5, 3, 6]) // A 组（最后=5）在 B 组（最后=6）前，回应紧跟输入
    expect(r.grouped).toEqual([5, 6])
  })

  it('有新回应：整组移到底部（位置 = 组内最后一条消息）', () => {
    seq = 0
    const base = [input(), routedTo(1, 'p-a'), ev('message_to_user', 'p-a', { inputSeq: 1 }), input(), routedTo(4, 'p-a'), ev('message_to_user', 'p-a', { inputSeq: 4 })]
    expect(arrange(base).order).toEqual([1, 3, 4, 6]) // A 组在前
    const more = [...base, ev('message_to_user', 'p-a', { inputSeq: 1 })] // 又来一条回应 A 的消息
    const r = arrange(more)
    expect(r.order).toEqual([4, 6, 1, 3, 7]) // A 组整体移到底部
    expect(r.grouped).toEqual([3, 6, 7])
  })

  it('没带 inputSeq：启发式——转发之后收件人的第一条回应归入该组', () => {
    seq = 0
    const events = [input(), routedTo(1, 'p-a'), ev('message_to_user', 'p-b'), ev('message_to_user', 'p-a')]
    const r = arrange(events)
    expect(r.order).toEqual([3, 1, 4]) // p-b 的消息不归组、按时间留在原处；输入与 p-a 的回应成组，组位置在 4
    expect(r.grouped).toEqual([4])
  })

  it('未关联的消息（主动汇报、app 事件）按时间单独排列，不进任何组', () => {
    seq = 0
    const events = [ev('message_to_user', 'p-a'), input(), routedTo(2, 'p-a'), ev('session_status', 'flagship-app'), ev('message_to_user', 'p-a', { inputSeq: 2 }), ev('error', 'flagship-app')]
    const r = arrange(events)
    expect(r.order).toEqual([1, 4, 2, 5, 6]) // 事件 4 在组位置（5）之前，保持时间顺序；组整体在 5
    expect(r.grouped).toEqual([5])
  })

  it('没有关联关系 / 输入不在列表里：输出与原列表完全相同（时间线模式的等价输入）', () => {
    seq = 0
    const events = [input(), ev('message_to_user', 'p-a'), input()]
    expect(arrange(events).order).toEqual([1, 2, 3])
    // 输入被过滤掉时，回应保持原位
    const kept = [events[1], ev('message_to_user', 'p-a', { inputSeq: 1 })]
    expect(arrangeConversations(kept, new Map([[1, [kept[1]]]])).ordered.map((e) => e.seq)).toEqual([2, 4])
  })

  it('不修改入参', () => {
    seq = 0
    const events = [input(), routedTo(1, 'p-a'), input(), ev('message_to_user', 'p-a', { inputSeq: 1 })]
    const copy = [...events]
    arrange(events)
    expect(events).toEqual(copy)
  })
})

describe('回复 / 追问并入原分组（TK-482）', () => {
  /** 一条已转发的输入：user_input + routed（与界面一致，routed 会被并入角标隐藏） */
  const sent = (target = 'p-a', extra: Partial<FlagshipEvent> = {}): { input: FlagshipEvent; routed: FlagshipEvent } => {
    const i = ev('user_input', 'user', extra)
    return { input: i, routed: routedTo(i.seq, target) }
  }
  const answer = (inputSeq: number): FlagshipEvent => ev('message_to_user', 'p-a', { inputSeq })
  const asReply = (target: FlagshipEvent): Partial<FlagshipEvent> => ({ replyTo: { seq: target.seq, actor: target.actor, excerpt: 'x' } })
  const seqs = (es: FlagshipEvent[]): number[] => es.map((e) => e.seq)

  it('回复组内的回应：新输入和它的回应追加到该组末尾，整组移到底部', () => {
    seq = 0
    const a = sent()
    const ra = answer(a.input.seq)
    const b = sent()
    const rb = answer(b.input.seq)
    const f = sent('p-a', asReply(ra)) // 回复 A 组里的回应
    const rf = answer(f.input.seq)
    const r = arrange([a.input, a.routed, ra, b.input, b.routed, rb, f.input, f.routed, rf])
    expect(r.order).toEqual(seqs([b.input, rb, a.input, ra, f.input, rf])) // B 组在前；A 组 = 输入、回应、追问、追问的回应（按时间）
    expect(r.grouped).toEqual(seqs([ra, rb, f.input, rf]))
    expect(r.followUps).toEqual([f.input.seq])
  })

  it('回复组首输入本身：同样并入该组', () => {
    seq = 0
    const a = sent()
    const ra = answer(a.input.seq)
    const b = sent()
    const rb = answer(b.input.seq)
    const f = sent('p-a', asReply(a.input))
    const r = arrange([a.input, a.routed, ra, b.input, b.routed, rb, f.input, f.routed])
    expect(r.order).toEqual(seqs([b.input, rb, a.input, ra, f.input]))
    expect(r.followUps).toEqual([f.input.seq])
  })

  it('回复未分组的消息（agent 主动汇报）：以它为组首另起一组', () => {
    seq = 0
    const report = ev('message_to_user', 'p-a') // 主动汇报
    const other = ev('message_to_user', 'p-b')
    const f = sent('p-a', asReply(report))
    const rf = answer(f.input.seq)
    const r = arrange([report, other, f.input, f.routed, rf])
    expect(r.order).toEqual(seqs([other, report, f.input, rf])) // 无关消息按时间留在前，新组以汇报为组首
    expect(r.grouped).toEqual(seqs([f.input, rf]))
    expect(r.followUps).toEqual([f.input.seq])
  })

  it('链式回复（回复的回复）递归归到根组；组随新消息移到底部', () => {
    seq = 0
    const a = sent()
    const ra = answer(a.input.seq)
    const f1 = sent('p-a', asReply(ra))
    const r1 = answer(f1.input.seq)
    const f2 = sent('p-a', asReply(r1))
    const unrelated = ev('message_to_user', 'p-b')
    const r = arrange([a.input, a.routed, ra, f1.input, f1.routed, r1, f2.input, f2.routed, unrelated])
    const all = [a.input, a.routed, ra, f1.input, f1.routed, r1, f2.input, f2.routed, unrelated]
    expect(r.order).toEqual(seqs([a.input, ra, f1.input, r1, f2.input, unrelated])) // 一条链都在根组里；组位置 = f2，仍在无关消息之前
    expect(r.followUps).toEqual(seqs([f1.input, f2.input]))
    // f2 又有新回应：整组移到底部，排在无关消息之后
    const r2 = answer(f2.input.seq)
    expect(arrange([...all, r2]).order).toEqual(seqs([unrelated, a.input, ra, f1.input, r1, f2.input, r2]))
  })

  it('被引用消息不在列表里（已归档 / 被过滤 / 已移走）：新输入照旧自成一组，不并入任何组', () => {
    seq = 0
    const gone = ev('message_to_user', 'p-a') // 不放进 events
    const f = sent('p-a', asReply(gone))
    const rf = answer(f.input.seq)
    const r = arrange([f.input, f.routed, rf])
    expect(r.order).toEqual(seqs([f.input, rf]))
    expect(r.grouped).toEqual([rf.seq])
    expect(r.followUps).toEqual([])
  })

  it('没有 replyTo 的输入不受影响（旧行为）', () => {
    seq = 0
    const a = sent()
    const ra = answer(a.input.seq)
    const b = sent()
    const r = arrange([a.input, a.routed, ra, b.input, b.routed])
    expect(r.order).toEqual(seqs([a.input, ra, b.input]))
    expect(r.followUps).toEqual([])
  })
})

describe('接着上一条说（TK-609）', () => {
  it('连续三条，后两条带 followUpOf：三条及回应串成一组、按时间排列', () => {
    seq = 0
    const a = input()
    const ra = ev('message_to_user', 'p-a', { inputSeq: a.seq })
    const b = ev('user_input', 'user', { followUpOf: a.seq })
    const other = ev('message_to_user', 'p-b')
    const rb = ev('message_to_user', 'p-a', { inputSeq: b.seq })
    const c = ev('user_input', 'user', { followUpOf: b.seq })
    const rc = ev('message_to_user', 'p-a', { inputSeq: c.seq })
    const events = [a, routedTo(a.seq, 'p-a'), ra, b, other, rb, c, rc, routedTo(b.seq, 'p-a'), routedTo(c.seq, 'p-a')]
    const r = arrange(events)
    expect(r.order).toEqual([other.seq, a.seq, ra.seq, b.seq, rb.seq, c.seq, rc.seq])
    expect(r.followUps).toEqual([b.seq, c.seq])
  })
})

describe('isMainEntryView', () => {
  it('只认 timeline / grouped', () => {
    expect(isMainEntryView('timeline')).toBe(true)
    expect(isMainEntryView('grouped')).toBe(true)
    expect(isMainEntryView('tree')).toBe(false)
  })
})
