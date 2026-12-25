import { describe, expect, it } from 'vitest'
import { bucketStarts, busyBuckets, busyIntervals, flowDurations, latencyStats, longestTurns, MAX_TURN_MS, mergeIntervals, sleepIntervals, summarize } from '../../../src/main/runStats/aggregate'
import type { StatMessage } from '../../../src/shared/runStats'
import type { EventKind, FlagshipEvent } from '../../../src/shared/types'

const MIN = 60_000
const local = (d: number, h: number, m = 0): number => new Date(2026, 0, d, h, m).getTime()
const msg = (sentAt: number, repliedAt?: number, o: Partial<StatMessage> = {}): StatMessage => ({ project: 'demo', source: 'main', sentAt, ref: '#1', preview: 'p', inferred: false, resultInferred: false, ...(repliedAt !== undefined ? { repliedAt, resultAt: repliedAt } : {}), ...o })
let seq = 0
const ev = (t: number, kind: EventKind, text: string, ref?: string): FlagshipEvent => ({ seq: ++seq, ts: new Date(t).toISOString(), actor: 'flagship', kind, text, ...(ref ? { ref } : {}) })
const query = { days: 3, granularity: 'day' as const, excludeInferred: false, deductSleep: true }

describe('休眠', () => {
  it('从唤醒事件反推区间，多个项目的重复记录合并', () => {
    const e = ev(local(5, 3), 'session_status', '系统曾休眠约 60 分钟，期间 agent 暂停；已恢复')
    expect(mergeIntervals([...sleepIntervals([e]), ...sleepIntervals([e])])).toEqual([[local(5, 2), local(5, 3)]])
  })

  it('跨休眠的响应时间扣除休眠，可关闭', () => {
    const messages = [msg(local(5, 1, 50), local(5, 3, 5))]
    const sleep = [[local(5, 2), local(5, 3)]] as const
    expect(latencyStats({ messages, sleep, now: local(5, 4), query }).total.avgMs).toBe(15 * MIN)
    expect(latencyStats({ messages, sleep, now: local(5, 4), query: { ...query, deductSleep: false } }).total.avgMs).toBe(75 * MIN)
  })
})

describe('分桶与汇总', () => {
  it('跨零点按发出日期归属；没有消息的时段是 null', () => {
    const r = latencyStats({ messages: [msg(local(4, 23, 50), local(5, 0, 10))], sleep: [], now: local(5, 12), query })
    expect(r.buckets.map((b) => [b.bucket, b.count, b.avgMs])).toEqual([
      ['2026-01-03', 0, null],
      ['2026-01-04', 1, 20 * MIN],
      ['2026-01-05', 0, null]
    ])
  })

  it('按小时分桶', () => {
    expect(bucketStarts(local(5, 2, 30), 1, 'hour')).toEqual([local(5, 0), local(5, 1), local(5, 2)])
  })

  it('未答复单独列出不进平均；推测可排除；不需要答复的只计数', () => {
    const messages = [msg(local(5, 1), local(5, 1, 2)), msg(local(5, 1, 5), local(5, 1, 25), { inferred: true }), msg(local(5, 2)), msg(local(5, 3), undefined, { noReply: 'closed' })]
    const r = latencyStats({ messages, sleep: [], now: local(5, 4), query: { ...query, excludeInferred: true } })
    expect(r.total).toMatchObject({ count: 1, avgMs: 2 * MIN })
    expect(r.inferredCount).toBe(1)
    expect(r.answeredCount).toBe(2)
    expect(r.unanswered.map((u) => u.ms)).toEqual([120 * MIN])
    expect(r.noReply.closed).toBe(1)
  })

  it('两段耗时只用有送达记录的消息；送达时是否正忙看忙碌记录', () => {
    const messages = [msg(local(5, 1), local(5, 1, 10), { deliveredAt: local(5, 1, 4) }), msg(local(5, 2), local(5, 2, 1))]
    const r = latencyStats({ messages, sleep: [], now: local(5, 4), query, architectBusy: () => ({ since: local(5, 0), intervals: [[local(5, 1, 3), local(5, 1, 6)]] }) })
    expect(r.deliver).toMatchObject({ count: 1, avgMs: 4 * MIN })
    expect(r.respond).toMatchObject({ count: 1, avgMs: 6 * MIN })
    expect(r.busyAtDelivery).toEqual({ busy: 1, known: 1 })
  })

  it('给出结果的时间单独统计；只回了一句的单独列出并附已等多久；旧记录两项相同', () => {
    const messages = [
      msg(local(5, 1), local(5, 1, 2), { resultAt: local(5, 1, 20) }),
      msg(local(5, 2), local(5, 2, 4), { resultAt: undefined }),
      msg(local(5, 3), local(5, 3, 1), { resultAt: undefined, noResult: 'closed' })
    ]
    const r = latencyStats({ messages, sleep: [], now: local(5, 4), query })
    expect(r.total).toMatchObject({ count: 3 })
    expect(r.result).toMatchObject({ count: 1, avgMs: 20 * MIN })
    expect(r.pending.map((p) => p.ms)).toEqual([120 * MIN])
    expect(r.buckets.at(-1)).toMatchObject({ avgMs: (7 / 3) * MIN, resultAvgMs: 20 * MIN })
    const old = latencyStats({ messages: [msg(local(5, 1), local(5, 1, 2))], sleep: [], now: local(5, 4), query })
    expect(old.result).toEqual(old.total)
  })

  it('分位数', () => {
    expect(summarize([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toEqual({ count: 10, avgMs: 5.5, medianMs: 5, p90Ms: 9 })
    expect(summarize([]).avgMs).toBeNull()
  })
})

describe('忙碌', () => {
  const rec = (t: number, busy: boolean): { at: number; session: string; busy: boolean } => ({ at: t, session: 'demo-architect', busy })

  it('配对忙闲记录；app 重启丢弃没闭合的区间；过长的截断', () => {
    const r = busyIntervals([rec(local(5, 1), true), rec(local(5, 1, 30), false), rec(local(5, 2), true), { at: local(5, 6), start: true }, rec(local(5, 7), true)], local(5, 20))
    expect(r.get('demo-architect')).toEqual([
      [local(5, 1), local(5, 1, 30)],
      [local(5, 7), local(5, 7) + MAX_TURN_MS]
    ])
  })

  it('占比只算记录开始之后；之前是 null', () => {
    const starts = [local(5, 0), local(5, 1), local(5, 2)]
    const out = busyBuckets(starts, local(5, 3), 'hour', [{ since: local(5, 1, 30), intervals: [[local(5, 1, 30), local(5, 1, 45)]] }], [])
    expect(out.map((b) => b.ratio)).toEqual([null, 0.5, 0])
  })

  it('最长几轮附上经手的消息与任务', () => {
    const events = [{ ...ev(local(5, 1, 5), 'task_created', '创建任务', 'TK-9'), actor: 'demo-architect' }]
    const out = longestTurns('demo', 'demo-architect', [[local(5, 1), local(5, 1, 20)]], events, [{ at: local(5, 1), key: 'input:7', session: 'demo-architect' }], 0, [])
    expect(out[0]).toMatchObject({ ms: 20 * MIN, handled: ['消息 #7', 'TK-9'] })
  })
})

describe('任务流转', () => {
  it('等派单、执行、等合并、合入与打回', () => {
    const t = (m: number): number => local(5, 0, m)
    const f = flowDurations(
      [
        ev(t(0), 'task_created', '创建任务', 'TK-1'),
        ev(t(2), 'task_updated', '派单 TK-1 → demo-worker-1（TK-1（2 级）→ …）', 'TK-1'),
        ev(t(12), 'merge_requested', '请求合并 TK-1', 'TK-1'),
        ev(t(13), 'merge_result', '合并 TK-1 被驳回，冲突文件：无', 'TK-1'),
        ev(t(14), 'task_updated', '更新任务 TK-1：状态 rejected → in_progress，追加进展', 'TK-1'),
        ev(t(20), 'merge_requested', '请求合并 TK-1', 'TK-1'),
        ev(t(25), 'merge_result', '已合并 TK-1', 'TK-1')
      ],
      0,
      []
    )
    expect(f).toEqual({ waitDispatch: [2 * MIN], execute: [10 * MIN, 6 * MIN], waitMerge: [1 * MIN, 5 * MIN], merged: 1, rejected: 1 })
  })
})
