import { describe, expect, it } from 'vitest'
import { bucketOf, costByTask, costSummary, costTimeline, moduleOf, type CostProjectData } from '../../../src/main/cost/queries'
import type { UsageRecord } from '../../../src/main/cost/transcriptReader'
import type { FlagshipEvent } from '../../../src/shared/types'

const MIN = 60_000
const T0 = Date.parse('2026-11-13T09:00:00Z')
const rec = (id: string, n: string, min: number, over: Partial<UsageRecord> = {}): UsageRecord => ({ t: T0 + min * MIN, id, sid: 's', n, m: 'claude-sonnet-5-5', i: 0, o: 1_000_000, cw: 0, cr: 0, ...over })
const ev = (seq: number, min: number, actor: string, kind: FlagshipEvent['kind'], ref: string, text: string): FlagshipEvent => ({ seq, ts: new Date(T0 + min * MIN).toISOString(), actor, kind, ref, text })

const project = (over: Partial<CostProjectData> = {}): CostProjectData => ({
  slug: 'p',
  name: 'P',
  records: [rec('a', 'p-worker-1', 5), rec('b', 'p-worker-1', 6, { m: 'mystery-model' }), rec('c', 'p-reviewer', 12), rec('d', 'p-triage', 3), rec('e', 'p-architect', 100), rec('f', 'p-worker-2', 5)],
  events: [
    ev(1, 1, 'p-worker-1', 'task_updated', 'TK-1', '认领任务 TK-1 并开始执行'),
    ev(2, 10, 'p-worker-1', 'merge_requested', 'TK-1', '请求合并 TK-1'),
    ev(3, 14, 'p-reviewer', 'merge_result', 'TK-1', '已合并 TK-1')
  ],
  sessions: new Map([
    ['p-worker-1', { role: 'worker-1', group: 'worker' as const }],
    ['p-worker-2', { role: 'worker-2', group: 'worker' as const }],
    ['p-architect', { role: 'architect', group: 'worker' as const }],
    ['p-reviewer', { role: 'reviewer', group: 'infra' as const }],
    ['p-triage', { role: 'triage', group: 'infra' as const }]
  ]),
  tasks: new Map([['TK-1', { title: '任务一', status: 'merged' }]]),
  ...over
})

describe('costSummary', () => {
  it('按项目 → agent 汇总，未知模型只计 tokens 并标未定价', () => {
    const s = costSummary([project()], {})
    expect(s.totals.messages).toBe(6)
    expect(s.totals.unpricedMessages).toBe(1)
    expect(s.totals.costUsd).toBeCloseTo(5 * 10, 6) // 5 条已定价 × 1M output × $10
    const w1 = s.projects[0].agents.find((a) => a.role === 'worker-1')
    expect(w1?.totals).toMatchObject({ messages: 2, unpricedMessages: 1 })
    expect(w1?.totals.costUsd).toBeCloseTo(10, 6)
    expect(w1?.group).toBe('worker')
  })

  it('时间范围：含 from 不含 to', () => {
    const s = costSummary([project()], { from: new Date(T0 + 5 * MIN).toISOString(), to: new Date(T0 + 6 * MIN).toISOString() })
    expect(s.totals.messages).toBe(2) // a、f（t=5）
  })

  it('价格覆盖生效', () => {
    const s = costSummary([project()], {}, { 'mystery-model': { input: 0, output: 1, cacheWrite: 0, cacheRead: 0 } })
    expect(s.totals.unpricedMessages).toBe(0)
    expect(s.totals.costUsd).toBeCloseTo(51, 6)
  })
})

describe('costByTask', () => {
  it('任务按窗口归集并按角色拆分；其余进入类别', () => {
    const r = costByTask([project()], {})
    expect(r.tasks).toHaveLength(1)
    expect(r.tasks[0]).toMatchObject({ project: 'p', id: 'TK-1', title: '任务一', status: 'merged' })
    expect(r.tasks[0].totals.messages).toBe(3) // worker-1 的 a、b（窗口 1–10）+ reviewer 的 c（窗口 10–14）
    expect(r.tasks[0].byAgent.map((x) => x.role).sort()).toEqual(['reviewer', 'worker-1'])
    expect(r.categories.scheduling.messages).toBe(1) // triage
    expect(r.categories.architecture.messages).toBe(1) // architect 无任务操作
    expect(r.categories.unattributed.messages).toBe(1) // worker-2 无窗口
  })
})

describe('costTimeline', () => {
  it('按天分桶（本地时区），series=total', () => {
    const t = costTimeline([project()], { range: {}, groupBy: 'day', series: 'total' })
    expect(t.series).toHaveLength(1)
    expect(t.series[0].key).toBe('total')
    expect(t.buckets).toEqual([...new Set(project().records.map((r) => bucketOf(r.t, 'day')))].sort())
    expect(t.series[0].points.reduce((a, p) => a + p.tokens, 0)).toBe(6_000_000)
  })

  it('series=module：triage / architect / reviewer / worker（合计）；expandWorkers 展开', () => {
    const q = { range: {}, groupBy: 'day' as const, series: 'module' as const }
    expect(costTimeline([project()], q).series.map((s) => s.key)).toEqual(['architect', 'reviewer', 'triage', 'worker'])
    expect(costTimeline([project()], { ...q, expandWorkers: true }).series.map((s) => s.key)).toEqual(['architect', 'reviewer', 'triage', 'worker-1', 'worker-2'])
  })

  it('series=project / agent；小时分桶', () => {
    const base = { range: {}, groupBy: 'hour' as const }
    expect(costTimeline([project()], { ...base, series: 'project' }).series.map((s) => s.key)).toEqual(['p'])
    expect(costTimeline([project()], { ...base, series: 'agent' }).series.map((s) => s.key)).toContain('p/worker-1')
    expect(bucketOf(T0, 'hour')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:00$/)
  })

  it('moduleOf', () => {
    expect(moduleOf('worker-1', 'worker', false)).toBe('worker')
    expect(moduleOf('ui', 'worker', true)).toBe('ui')
    expect(moduleOf('triage', 'infra', false)).toBe('triage')
  })
})
