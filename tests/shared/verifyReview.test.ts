import { describe, expect, it } from 'vitest'
import type { VerifyRecord } from '../../src/shared/verify'
import { scoreHint, scoreView, verifyScore, type VerifyMiss } from '../../src/shared/verifyReview'

const MIN = 60_000
const now = Date.parse('2026-12-30T12:00:00Z')
const ago = (days: number): string => new Date(now - days * 24 * 60 * MIN).toISOString()
const rec = (taskId: string, over: Partial<VerifyRecord> = {}): VerifyRecord => ({
  n: 1, taskId, base: 'b', head: 'h', changed: 1, startedAt: ago(1), at: ago(1), outcome: 'passed', tests: [], skipped: [], reference: [],
  runs: [{ group: '单元', files: 1, ms: 2 * MIN, ok: true }, { group: '界面', files: 1, ms: MIN, ok: true }], stable: [], flaky: [], usage: [], memory: 'm', ...over
})
const miss = (taskId: string, at = ago(1)): VerifyMiss => ({ id: 1, at, taskId, fixId: 'TK-9', tests: [], files: [], record: { n: 1, base: 'b', head: 'h', reference: [] }, output: '' })
const view = (x: Partial<Parameters<typeof scoreView>[0]>): ReturnType<typeof scoreView> => scoreView({ now, records: [], misses: [], changes: [], fullRuns: [{ at: ago(1), ms: 21 * MIN }], ...x })

describe('得分公式', () => {
  // 设计文档第 3 节的例子：20 个任务，全量 21 分钟
  it.each([
    ['每次都全跑', 420, 0, 0],
    ['什么都不跑，漏 2 个', 0, 2, 0],
    ['每次 3 分钟，漏 1 个', 60, 1, 36],
    ['每次 3 分钟，都没漏', 60, 0, 86]
  ])('%s', (_name, minutes, missed, score) => {
    expect(verifyScore({ tasks: 20, testMs: minutes * MIN, fullMs: 21 * MIN, missed })).toBe(score)
  })

  it('没有任务、没有全量用时：算不出来', () => {
    expect(verifyScore({ tasks: 0, testMs: 0, fullMs: MIN, missed: 0 })).toBeUndefined()
    expect(verifyScore({ tasks: 1, testMs: 0, fullMs: 0, missed: 0 })).toBeUndefined()
  })
})

describe('最近 30 天', () => {
  it('只算 30 天内的；没验证成的不算；同一个任务反复没通过算一个问题；别的任务在修的不算发现', () => {
    const failed = { outcome: 'failed' as const, stable: ['x > 甲'] }
    const v = view({
      records: [rec('TK-0', { at: ago(31) }), rec('TK-1', failed), rec('TK-1', failed), rec('TK-1'), rec('TK-2'), rec('TK-3', { outcome: 'fallback' }), rec('TK-4', { ...failed, known: ['x > 甲'] })],
      misses: [miss('TK-2'), miss('TK-0', ago(31))]
    })
    expect(v).toMatchObject({ tasks: 3, testMs: 15 * MIN, caught: 1, missed: 1, detection: 0.5, fullMs: 21 * MIN })
    expect(scoreHint(v)).toBeUndefined()
  })

  it('没有问题的时期：说明得分不可信，没有检出率；没跑过全量时没有得分', () => {
    const v = view({ records: [rec('TK-1')] })
    expect([v.score, v.detection]).toEqual([86, undefined])
    expect(scoreHint(v)).toContain('不可信')
    const none = view({ records: [rec('TK-1')], fullRuns: [] })
    expect(none.score).toBeUndefined()
    expect(scoreHint(none)).toContain('算不出')
    expect(scoreHint(view({}))).toContain('还没有验证过')
  })
})
