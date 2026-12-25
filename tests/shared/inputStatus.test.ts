import { describe, expect, it } from 'vitest'
import { deriveInputStatuses } from '../../src/shared/inputStatus'
import { buildRouting, directRouteText, directSummary } from '../../src/shared/routing'
import type { EventKind, FlagshipEvent } from '../../src/shared/types'

/** 主入口输入处理状态的推导（D-96 M3）。 */

let seq = 0
const ev = (kind: EventKind, actor: string, extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ({ seq: ++seq, ts: '2026-12-08T10:00:00.000Z', actor, kind, text: kind, ...extra })
const run = (events: FlagshipEvent[], busy: string[] = []): ReturnType<typeof deriveInputStatuses> => deriveInputStatuses(events, buildRouting(events), new Set(busy))
const routedTo = (input: number, target: string, actor = 'p-triage'): FlagshipEvent => ev('routed', actor, { inputSeq: input, text: `→ ${target}: x` })

describe('deriveInputStatuses', () => {
  it('没有转发记录：不产生状态（仍由「分诊中 / 未送达」表达）', () => {
    seq = 0
    expect(run([ev('user_input', 'user')]).size).toBe(0)
  })

  it('已转交 → 收件人忙碌时是处理中', () => {
    seq = 0
    const events = [ev('user_input', 'user'), routedTo(1, 'p-architect')]
    expect(run(events).get(1)).toEqual({ kind: 'routed', target: 'p-architect' })
    expect(run(events, ['p-architect']).get(1)).toEqual({ kind: 'working', target: 'p-architect' })
  })

  it('显式 inputSeq 的回应：已回复；建讨论 / 任务：已转成 D-n / TK-n', () => {
    seq = 0
    const events = [ev('user_input', 'user'), routedTo(1, 'p-architect'), ev('message_to_user', 'p-architect', { inputSeq: 1 })]
    expect(run(events).get(1)).toEqual({ kind: 'replied', target: 'p-architect', seq: 3 })
    seq = 0
    const d = [ev('user_input', 'user'), routedTo(1, 'p-architect'), ev('discussion_created', 'p-architect', { inputSeq: 1, ref: 'D-7' })]
    expect(run(d).get(1)).toMatchObject({ kind: 'created', ref: 'D-7' })
    seq = 0
    const t = [ev('user_input', 'user'), routedTo(1, 'p-task-manager'), ev('task_created', 'p-task-manager', { inputSeq: 1, ref: 'TK-9' })]
    expect(run(t).get(1)).toMatchObject({ kind: 'created', ref: 'TK-9' })
  })

  it('显式 inputSeq 精确匹配：回应的是更早的输入时不会算到后一条', () => {
    seq = 0
    const events = [ev('user_input', 'user'), routedTo(1, 'p-architect'), ev('user_input', 'user'), routedTo(3, 'p-architect'), ev('message_to_user', 'p-architect', { inputSeq: 3 })]
    expect(run(events, ['p-architect']).get(1)).toEqual({ kind: 'working', target: 'p-architect' })
    expect(run(events).get(3)).toMatchObject({ kind: 'replied', seq: 5 })
  })

  it('没带 inputSeq：退回启发式——转发之后收件人的第一条回应；每条回应只认领一次', () => {
    seq = 0
    const events = [ev('user_input', 'user'), routedTo(1, 'p-architect'), ev('message_to_user', 'p-architect'), ev('user_input', 'user'), routedTo(4, 'p-architect')]
    const s = run(events)
    expect(s.get(1)).toMatchObject({ kind: 'replied', seq: 3 })
    expect(s.get(4)).toEqual({ kind: 'routed', target: 'p-architect' })
    // 别的会话的回应、转发之前的回应不算
    seq = 0
    const other = [ev('message_to_user', 'p-architect'), ev('user_input', 'user'), routedTo(2, 'p-architect'), ev('message_to_user', 'p-worker-1')]
    expect(run(other).get(2)).toEqual({ kind: 'routed', target: 'p-architect' })
  })

  it('提问卡片（question_to_user 带讨论号）算已转成讨论', () => {
    seq = 0
    const events = [ev('user_input', 'user'), routedTo(1, 'p-architect'), ev('question_to_user', 'p-architect', { ref: 'D-3' })]
    expect(run(events).get(1)).toMatchObject({ kind: 'created', ref: 'D-3' })
  })

  it('handoff：以最新一次转发的收件人为准', () => {
    seq = 0
    const events = [ev('user_input', 'user'), routedTo(1, 'p-architect'), routedTo(1, 'p-task-manager', 'p-architect')]
    expect(run(events, ['p-task-manager']).get(1)).toEqual({ kind: 'working', target: 'p-task-manager' })
    const replied = [...events, ev('message_to_user', 'p-task-manager')]
    expect(run(replied).get(1)).toMatchObject({ kind: 'replied', target: 'p-task-manager', seq: 4 })
  })
})

describe('直接送达时收件人正忙（TK-555）', () => {
  it('显示 busy；它停下来后回到 routed；有回应后为 replied', () => {
    const e = (seq: number, kind: FlagshipEvent['kind'], actor: string, text: string, inputSeq?: number): FlagshipEvent => ({ seq, ts: '2026-01-01T00:00:00.000Z', kind, actor, text, ...(inputSeq === undefined ? {} : { inputSeq }) }) as FlagshipEvent
    const events = [e(1, 'user_input', 'user', '停'), e(2, 'routed', 'flagship-app', directRouteText('demo-architect', true), 1)]
    expect(run(events, ['demo-architect']).get(1)).toEqual({ kind: 'busy', target: 'demo-architect' })
    expect(run(events).get(1)).toEqual({ kind: 'routed', target: 'demo-architect' })
    expect(run([...events, e(3, 'message_to_user', 'demo-architect', '已停', 1)], ['demo-architect']).get(1)?.kind).toBe('replied')
  })
})

describe('先回一句（TK-567）', () => {
  it('只有 ack：处理中（可跳到那句话）；给出结果后变已回复', () => {
    seq = 0
    const events = [ev('user_input', 'user'), routedTo(1, 'p-architect'), ev('message_to_user', 'p-architect', { inputSeq: 1, ack: true })]
    expect(run(events).get(1)).toEqual({ kind: 'processing', target: 'p-architect', seq: 3 })
    events.push(ev('message_to_user', 'p-architect', { inputSeq: 1 }))
    expect(run(events).get(1)).toEqual({ kind: 'replied', target: 'p-architect', seq: 4 })
  })

  it('结果之后又补一句 ack：仍是已回复', () => {
    seq = 0
    const events = [ev('user_input', 'user'), routedTo(1, 'p-architect'), ev('message_to_user', 'p-architect', { inputSeq: 1 }), ev('message_to_user', 'p-architect', { inputSeq: 1, ack: true })]
    expect(run(events).get(1)).toMatchObject({ kind: 'replied', seq: 3 })
  })
})

describe('按送达记录与答复关系（TK-560）', () => {
  const to = (session: string, note?: string): FlagshipEvent['deliveredTo'] => [{ session, at: '2026-12-08T10:00:01.000Z', ...(note ? { note } : {}) }]

  it('直接送达：没有 routed 事件也有状态，正忙时照旧显示', () => {
    seq = 0
    const e = ev('user_input', 'user', { deliveredTo: to('p-architect', directSummary(true)) })
    expect(run([e], ['p-architect']).get(1)).toEqual({ kind: 'busy', target: 'p-architect' })
    expect(run([e]).get(1)).toEqual({ kind: 'routed', target: 'p-architect' })
    expect(buildRouting([e]).pending.size).toBe(0)
  })

  it('推断的答复关系算回复；对应不上的不按时间猜', () => {
    seq = 0
    const e = ev('user_input', 'user', { deliveredTo: to('p-architect', directSummary(false)) })
    expect(run([e, ev('message_to_user', 'p-architect')]).get(1)).toMatchObject({ kind: 'routed' })
    expect(run([e, ev('message_to_user', 'p-architect', { answers: { seq: 1, guessed: true } })]).get(1)).toMatchObject({ kind: 'replied', seq: 3 })
  })

  it('发到讨论里的话：先回一句是处理中，给了结果是已回复，都能打开讨论', () => {
    seq = 0
    const e = ev('user_input', 'user', { targetRef: 'D-1', entryNo: 2, deliveredTo: to('p-architect') })
    const ack = ev('discussion_replied', 'p-architect', { ref: 'D-1', inputSeq: 1, ack: true })
    expect(run([e, ack]).get(1)).toEqual({ kind: 'processing', target: 'p-architect', seq: 2, ref: 'D-1' })
    expect(run([e, ack, ev('discussion_replied', 'p-architect', { ref: 'D-1', inputSeq: 1 })]).get(1)).toEqual({ kind: 'replied', target: 'p-architect', seq: 3, ref: 'D-1' })
  })
})
