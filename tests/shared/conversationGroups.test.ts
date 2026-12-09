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
const arrange = (events: FlagshipEvent[]): { order: number[]; grouped: number[] } => {
  const routing = buildRouting(events)
  const shown = events.filter((e) => !routing.hidden.has(e.seq))
  const r = arrangeConversations(shown, responsesByInput(events, routing))
  return { order: r.ordered.map((e) => e.seq), grouped: [...r.grouped].sort((a, b) => a - b) }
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

describe('isMainEntryView', () => {
  it('只认 timeline / grouped', () => {
    expect(isMainEntryView('timeline')).toBe(true)
    expect(isMainEntryView('grouped')).toBe(true)
    expect(isMainEntryView('tree')).toBe(false)
  })
})
