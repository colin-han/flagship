import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent } from '../../src/shared/types'
import { buildRouting, findUndelivered, routeBadges, UNDELIVERED_MS, UNDELIVERED_WINDOW_MS, type Route } from '../../src/shared/routing'

const T0 = Date.parse('2026-02-01T12:00:00Z')
const at = (ms: number): string => new Date(T0 + ms).toISOString()
let seq = 0
const ev = (kind: EventKind, offsetMs: number, extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ({
  seq: ++seq,
  ts: at(offsetMs),
  actor: 'a',
  kind,
  text: kind,
  ...extra
})
const reset = (): void => {
  seq = 0
}
const MIN = 60_000

describe('findUndelivered', () => {
  it('超过 2 分钟没有转发记录的输入需要告警；未到时限不算', () => {
    reset()
    const events = [ev('user_input', 0)]
    expect(findUndelivered(events, T0 + UNDELIVERED_MS - 1)).toEqual([])
    expect(findUndelivered(events, T0 + UNDELIVERED_MS).map((e) => e.seq)).toEqual([1])
  })

  it('已有转发记录（inputSeq 关联）的不算；旧事件按顺序兜底关联也不算', () => {
    reset()
    const withSeq = [ev('user_input', 0), ev('routed', MIN, { inputSeq: 1, text: '→ p-a: x' })]
    expect(findUndelivered(withSeq, T0 + 10 * MIN)).toEqual([])
    reset()
    const legacy = [ev('user_input', 0), ev('routed', MIN, { text: '→ p-a: x' })]
    expect(findUndelivered(legacy, T0 + 10 * MIN)).toEqual([])
  })

  it('每次发送只告警一次：已有告警后不重复；重发后重新计时，再次超时才再告警', () => {
    reset()
    const base = [ev('user_input', 0)]
    expect(findUndelivered(base, T0 + 3 * MIN)).toHaveLength(1)
    const alerted = [...base, ev('error', 3 * MIN, { inputSeq: 1 })]
    expect(findUndelivered(alerted, T0 + 10 * MIN)).toEqual([])
    const resent = [...alerted, ev('input_resent', 5 * MIN, { inputSeq: 1 })]
    expect(findUndelivered(resent, T0 + 6 * MIN)).toEqual([]) // 重发后重新计时
    expect(findUndelivered(resent, T0 + 7 * MIN).map((e) => e.seq)).toEqual([1]) // 重发 2 分钟后仍没转发 → 再告警
    const alertedAgain = [...resent, ev('error', 7 * MIN, { inputSeq: 1 })]
    expect(findUndelivered(alertedAgain, T0 + 20 * MIN)).toEqual([])
  })

  it('只检查最近一段时间内的输入（更早的历史不再告警）', () => {
    reset()
    const events = [ev('user_input', 0)]
    expect(findUndelivered(events, T0 + UNDELIVERED_WINDOW_MS + MIN)).toEqual([])
  })

  it('带 ref（讨论转发）的 routed 不能证明输入已转发', () => {
    reset()
    const events = [ev('user_input', 0), ev('routed', MIN, { ref: 'D-1', text: '→ p-a: 讨论回复' })]
    expect(findUndelivered(events, T0 + 5 * MIN).map((e) => e.seq)).toEqual([1])
  })

  it('多条输入：只有没被转发的那条告警（seq 305 的场景）', () => {
    reset()
    const events = [
      ev('user_input', 0), // 1：正常
      ev('routed', 10_000, { inputSeq: 1, text: '→ p-a: x' }),
      ev('user_input', 5 * MIN), // 3：丢失
      ev('user_input', 7 * MIN), // 4：正常
      ev('routed', 7 * MIN + 10_000, { inputSeq: 4, text: '→ p-a: y' })
    ]
    expect(findUndelivered(events, T0 + 8 * MIN).map((e) => e.seq)).toEqual([3])
  })
})

describe('buildRouting().undelivered', () => {
  it('没有转发记录、且最近一次发送之后有告警的输入标为未送达；重发后（未再告警）恢复为分诊中；被转发后清除', () => {
    reset()
    const sent = [ev('user_input', 0), ev('error', 3 * MIN, { inputSeq: 1 })]
    expect([...buildRouting(sent).undelivered]).toEqual([1])
    const resent = [...sent, ev('input_resent', 4 * MIN, { inputSeq: 1 })]
    expect(buildRouting(resent).undelivered.size).toBe(0)
    const routed = [...resent, ev('routed', 5 * MIN, { inputSeq: 1, text: '→ p-a: x' })]
    expect(buildRouting(routed).undelivered.size).toBe(0)
    expect(buildRouting(routed).routes.has(1)).toBe(true)
  })
})

describe('routeBadges（@ 指名角标，TK-55）', () => {
  const route = (target: string, seq = 10, summary = 's'): Route => ({ target, summary, seq })

  it('用户 @ 指名后立即显示目标，未转发前为 pending（待确认）', () => {
    expect(routeBadges(['p-worker-2'], [], false)).toEqual([{ target: 'p-worker-2', state: 'pending' }])
  })

  it('收到该目标的关联 routed 后转为 confirmed（带摘要）', () => {
    expect(routeBadges(['p-worker-2'], [route('p-worker-2', 11, '调颜色')], false)).toEqual([{ target: 'p-worker-2', state: 'confirmed', summary: '调颜色' }])
  })

  it('多个 @：已转发的 confirmed，其余仍 pending', () => {
    expect(routeBadges(['p-a', 'p-b'], [route('p-b')], false)).toEqual([
      { target: 'p-a', state: 'pending' },
      { target: 'p-b', state: 'confirmed', summary: 's' }
    ])
  })

  it('整条输入未送达（没有任何转发且已超时）：未确认的目标为 undelivered；已有转发时不算未送达', () => {
    expect(routeBadges(['p-a', 'p-b'], [], true)).toEqual([
      { target: 'p-a', state: 'undelivered' },
      { target: 'p-b', state: 'undelivered' }
    ])
    expect(routeBadges(['p-a', 'p-b'], [route('p-b')], true).map((b) => b.state)).toEqual(['pending', 'confirmed'])
  })

  it('triage 转发给了没有被 @ 的会话：也显示为 confirmed，排在 @ 目标之后', () => {
    expect(routeBadges(['p-a'], [route('p-c'), route('p-a')], false).map((b) => [b.target, b.state])).toEqual([
      ['p-a', 'confirmed'],
      ['p-c', 'confirmed']
    ])
  })

  it('没有 @ 指名：只有已转发的角标（没有就没有）', () => {
    expect(routeBadges(undefined, [], false)).toEqual([])
    expect(routeBadges([], [route('p-x')], false)).toEqual([{ target: 'p-x', state: 'confirmed', summary: 's' }])
    expect(routeBadges(undefined, [], true)).toEqual([])
  })
})

describe('findUndelivered：直接投递到讨论 / 任务的消息（TK-230）', () => {
  it('带 targetRef 且没有 mentions 的消息不经 triage，不告警；阶段消息（mentions=architect）照常检测', () => {
    reset()
    const events = [ev('user_input', 0, { targetRef: 'D-3' }), ev('user_input', 0, { targetRef: 'P-2', mentions: ['p-architect'] })]
    expect(findUndelivered(events, T0 + UNDELIVERED_MS).map((e) => e.seq)).toEqual([2])
  })
})
