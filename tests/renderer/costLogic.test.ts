import { describe, expect, it } from 'vitest'
import type { CostAgentRow, CostByTask, CostSummary, CostTaskRow, CostTimeline, CostTotals } from '../../src/shared/cost'
import {
  bucketLabel,
  chartModel,
  customRangeProblem,
  filterSummary,
  formatCny,
  formatCost,
  formatPercent,
  formatTokens,
  formatUsd,
  groupByOf,
  mergeByTask,
  mergeTimelines,
  niceMax,
  rangeOf,
  shareOf,
  splitAgents,
  summaryCsv,
  sumTotals,
  taskRows,
  tasksCsv,
  toCsv
} from '../../src/renderer/costLogic'

const tot = (costUsd: number, input = 0, output = 0, messages = 1, unpriced = 0): CostTotals => ({ messages, costUsd, costCny: 0, providers: {}, unpricedMessages: unpriced, tokens: { input, output, cacheWrite: 0, cacheRead: 0 } })

describe('时间范围', () => {
  const now = new Date(2026, 1, 11, 15, 30) // 本地 2026-02-11 15:30
  it('预设：今天 / 近 7 天 / 近 30 天从本地 0 点起；全部不限', () => {
    expect(rangeOf('all', now)).toEqual({})
    expect(rangeOf('today', now)).toEqual({ from: new Date(2026, 1, 11).toISOString() })
    expect(rangeOf('7d', now)).toEqual({ from: new Date(2026, 1, 5).toISOString() })
    expect(rangeOf('30d', now)).toEqual({ from: new Date(2026, 0, 13).toISOString() })
    expect(groupByOf('today')).toBe('hour')
    expect(groupByOf('7d')).toBe('day')
  })
  it('自定义：结束日包含当天；空 / 非法的一端不限', () => {
    expect(rangeOf('custom', now, { from: '2026-02-01', to: '2026-02-03' })).toEqual({ from: new Date(2026, 1, 1).toISOString(), to: new Date(2026, 1, 4).toISOString() })
    expect(rangeOf('custom', now, { from: '2026-02-01' })).toEqual({ from: new Date(2026, 1, 1).toISOString() })
    expect(rangeOf('custom', now, { from: 'nope' })).toEqual({})
    expect(customRangeProblem({ from: '2026-02-05', to: '2026-02-01' })).toBe('开始日期不能晚于结束日期')
    expect(customRangeProblem({ from: 'x' })).toBe('开始日期不合法')
    expect(customRangeProblem({ from: '2026-02-01', to: '2026-02-01' })).toBeNull()
  })
})

describe('汇总与过滤', () => {
  const agent = (role: string, group: 'infra' | 'worker', cost: number): CostAgentRow => ({ role, session: `p-${role}`, group, totals: tot(cost) })
  const summary: CostSummary = {
    totals: tot(30, 300, 30, 3),
    projects: [
      { slug: 'a', name: 'A', totals: tot(10, 100, 10), agents: [agent('triage', 'infra', 1), agent('w1', 'worker', 2), agent('w2', 'worker', 5), agent('reviewer', 'infra', 3)] },
      { slug: 'b', name: 'B', totals: tot(20, 200, 20, 2), agents: [] }
    ]
  }
  it('sumTotals 求和（含 tokens、未定价消息数）', () => {
    expect(sumTotals([tot(1, 10, 1, 1, 1), tot(2, 20, 2, 2, 0)])).toEqual({ messages: 3, costUsd: 3, costCny: 0, providers: {}, unpricedMessages: 1, tokens: { input: 30, output: 3, cacheWrite: 0, cacheRead: 0 } })
    expect(sumTotals([]).costUsd).toBe(0)
  })
  it('filterSummary：null = 全部；子集重算总计', () => {
    expect(filterSummary(summary, null)).toBe(summary)
    const f = filterSummary(summary, new Set(['b']))
    expect(f.projects.map((p) => p.slug)).toEqual(['b'])
    expect(f.totals.costUsd).toBe(20)
    expect(filterSummary(summary, new Set()).totals.costUsd).toBe(0)
  })
  it('splitAgents：infra 与 worker 分组，组内按金额倒序', () => {
    const r = splitAgents(summary.projects[0].agents)
    expect(r.infra.map((a) => a.role)).toEqual(['reviewer', 'triage'])
    expect(r.worker.map((a) => a.role)).toEqual(['w2', 'w1'])
  })
})

describe('格式化', () => {
  it('金额', () => {
    expect(formatUsd(0)).toBe('$0.00')
    expect(formatUsd(0.004)).toBe('<$0.01')
    expect(formatUsd(1234.5)).toBe('$1,234.50')
    expect(formatUsd(Number.NaN)).toBe('$0.00')
  })
  it('tokens 与占比', () => {
    expect(formatTokens(0)).toBe('0')
    expect(formatTokens(999)).toBe('999')
    expect(formatTokens(1500)).toBe('1.5K')
    expect(formatTokens(25_000)).toBe('25K')
    expect(formatTokens(3_400_000)).toBe('3.40M')
    expect(formatTokens(2_000_000_000)).toBe('2.00B')
    expect(shareOf(1, 4)).toBe(0.25)
    expect(shareOf(1, 0)).toBe(0)
    expect(shareOf(9, 4)).toBe(1)
    expect(formatPercent(0.254)).toBe('25%')
    expect(formatPercent(0.004)).toBe('0.4%')
  })
})

describe('曲线数据', () => {
  const tl: CostTimeline = {
    buckets: ['2026-02-01', '2026-02-02', '2026-02-03'],
    series: [
      { key: 'a', label: 'A', points: [{ bucket: '2026-02-01', costUsd: 1, costCny: 0, tokens: 10 }, { bucket: '2026-02-03', costUsd: 3, costCny: 0, tokens: 30 }] },
      { key: 'total', label: '总计', points: [{ bucket: '2026-02-01', costUsd: 5, costCny: 0, tokens: 50 }, { bucket: '2026-02-02', costUsd: 2, costCny: 0, tokens: 20 }, { bucket: '2026-02-03', costUsd: 6, costCny: 0, tokens: 60 }] },
      { key: 'b', label: 'B', points: [{ bucket: '2026-02-01', costUsd: 4, costCny: 0, tokens: 40 }, { bucket: '2026-02-02', costUsd: 2, costCny: 0, tokens: 20 }, { bucket: '2026-02-03', costUsd: 3, costCny: 0, tokens: 30 }] }
    ]
  }
  it('补零对齐桶；"总计"第一，其余按总量倒序；按指标取值', () => {
    const m = chartModel(tl, 'cost')
    expect(m.lines.map((l) => l.key)).toEqual(['total', 'b', 'a'])
    expect(m.lines.find((l) => l.key === 'a')?.values).toEqual([1, 0, 3])
    expect(m.max).toBe(6)
    expect(chartModel(tl, 'tokens').lines[0].values).toEqual([50, 20, 60])
    expect(new Set(m.lines.map((l) => l.color)).size).toBe(3)
  })
  it('隐藏的线不计入坐标上限；堆叠上限不含总计线', () => {
    expect(chartModel(tl, 'cost', new Set(['total'])).max).toBe(4)
    expect(chartModel(tl, 'cost').stackMax).toBe(6) // a+b：1+4=5, 0+2=2, 3+3=6
    expect(chartModel(tl, 'cost', new Set(['a'])).stackMax).toBe(4)
  })
  it('合并多个项目的时间线：同 key 按桶求和', () => {
    const t2: CostTimeline = { buckets: ['2026-02-02', '2026-02-04'], series: [{ key: 'a', label: 'A', points: [{ bucket: '2026-02-02', costUsd: 10, costCny: 0, tokens: 100 }, { bucket: '2026-02-04', costUsd: 1, costCny: 0, tokens: 1 }] }] }
    expect(mergeTimelines([tl])).toBe(tl)
    const m = mergeTimelines([tl, t2])
    expect(m.buckets).toEqual(['2026-02-01', '2026-02-02', '2026-02-03', '2026-02-04'])
    const a = m.series.find((s) => s.key === 'a')
    expect(a?.points).toEqual([
      { bucket: '2026-02-01', costUsd: 1, costCny: 0, tokens: 10 },
      { bucket: '2026-02-02', costUsd: 10, costCny: 0, tokens: 100 },
      { bucket: '2026-02-03', costUsd: 3, costCny: 0, tokens: 30 },
      { bucket: '2026-02-04', costUsd: 1, costCny: 0, tokens: 1 }
    ])
  })
  it('niceMax 与桶标签', () => {
    expect(niceMax(0)).toBe(1)
    expect(niceMax(0.7)).toBe(1)
    expect(niceMax(1.3)).toBe(2)
    expect(niceMax(3.2)).toBe(5)
    expect(niceMax(7)).toBe(10)
    expect(niceMax(130)).toBe(200)
    expect(bucketLabel('2026-02-03')).toBe('02-03')
    expect(bucketLabel('2026-02-03 14:00')).toBe('14:00')
    // TK-317：10 分钟桶显示 HH:MM，0 点的桶带日期（3 天范围跨天）
    expect(bucketLabel('2026-02-03 14:30')).toBe('14:30')
    expect(bucketLabel('2026-02-03 00:00')).toBe('02-03 00:00')
    expect(bucketLabel('weird')).toBe('weird')
  })
})

describe('按任务', () => {
  const task = (id: string, status: string, cost: number, byAgent: Array<[string, number]> = [], project = 'a'): CostTaskRow => ({ project, id, title: `任务${id}`, status, totals: tot(cost), byAgent: byAgent.map(([role, c]) => ({ role, totals: tot(c) })) })
  const tasks = [task('TK-2', 'merged', 5, [['worker-1', 4], ['reviewer', 1]]), task('TK-10', 'in_progress', 9, [['worker-2', 9]]), task('TK-3', 'merged', 1, [['worker-1', 1]], 'b')]
  it('排序：金额 / 最新 / 最早', () => {
    expect(taskRows(tasks, { status: null, agent: null }, 'cost').map((v) => v.row.id)).toEqual(['TK-10', 'TK-2', 'TK-3'])
    expect(taskRows(tasks, { status: null, agent: null }, 'id-desc').map((v) => v.row.id)).toEqual(['TK-10', 'TK-3', 'TK-2'])
    expect(taskRows(tasks, { status: null, agent: null }, 'id-asc').map((v) => v.row.id)).toEqual(['TK-2', 'TK-3', 'TK-10'])
  })
  it('按状态过滤；按 agent 过滤时只列其参与的任务并显示其金额', () => {
    expect(taskRows(tasks, { status: 'merged', agent: null }, 'cost').map((v) => v.row.id)).toEqual(['TK-2', 'TK-3'])
    const v = taskRows(tasks, { status: null, agent: 'worker-1' }, 'cost')
    expect(v.map((x) => [x.row.id, x.shownCostUsd])).toEqual([['TK-2', 4], ['TK-3', 1]])
    expect(taskRows(tasks, { status: null, agent: 'nobody' }, 'cost')).toEqual([])
  })
  it('不修改入参', () => {
    const copy = [...tasks]
    taskRows(tasks, { status: null, agent: null }, 'cost')
    expect(tasks).toEqual(copy)
  })
  it('合并多个项目的按任务结果：类别金额求和', () => {
    const cat = (a: number, s: number, u: number): CostByTask['categories'] => ({ architecture: tot(a), scheduling: tot(s), unattributed: tot(u) })
    const m = mergeByTask([{ tasks: [tasks[0]], categories: cat(1, 2, 3) }, { tasks: [tasks[2]], categories: cat(10, 20, 30) }])
    expect(m.tasks.map((t) => t.id)).toEqual(['TK-2', 'TK-3'])
    expect([m.categories.architecture.costUsd, m.categories.scheduling.costUsd, m.categories.unattributed.costUsd]).toEqual([11, 22, 33])
  })
})

describe('CSV', () => {
  it('转义逗号 / 引号 / 换行，防公式注入', () => {
    expect(toCsv([['a', 'b,c', 'say "hi"', 'x\ny']])).toBe('a,"b,c","say ""hi""","x\ny"\r\n'.replace('x\ny', 'x\ny'))
    expect(toCsv([['=SUM(A1)', '+1', '-1', '@x', 5, '-']])).toBe("'=SUM(A1),'+1,'-1,'@x,5,'-\r\n")
  })
  it('汇总与任务视图导出', () => {
    const s: CostSummary = { totals: tot(3), projects: [{ slug: 'a', name: 'A', totals: tot(3), agents: [{ role: 'w', session: 'a-w', group: 'worker', totals: tot(3, 10, 5) }] }] }
    const lines = summaryCsv(s).trim().split('\r\n')
    expect(lines).toHaveLength(3)
    expect(lines[2]).toBe('A,a-w,worker,3.0000,0.0000,10,5,0,0,1')
    const tv = taskRows([{ project: 'a', id: 'TK-1', title: 'T,1', status: 'merged', totals: tot(2, 4, 4), byAgent: [{ role: 'w', totals: tot(2) }] }], { status: null, agent: null }, 'cost')
    const csv = tasksCsv(tv, { architecture: tot(1), scheduling: tot(0), unattributed: tot(0) }).trim().split('\r\n')
    expect(csv[1]).toBe('a,TK-1,"T,1",merged,2.0000,0.0000,8,w:$2.00')
    expect(csv).toHaveLength(5)
  })
})

describe('GLM 分币种显示（TK-191）', () => {
  it('formatCny / formatCost：美元与人民币分开，不折算', () => {
    expect(formatCny(0)).toBe('¥0.00')
    expect(formatCny(0.004)).toBe('<¥0.01')
    expect(formatCny(1234.5)).toBe('¥1,234.50')
    expect(formatCost({ costUsd: 1.5, costCny: 0 })).toBe('$1.50')
    expect(formatCost({ costUsd: 0, costCny: 36.8 })).toBe('¥36.80')
    expect(formatCost({ costUsd: 1.5, costCny: 36.8 })).toBe('$1.50 + ¥36.80')
    expect(formatCost({ costUsd: 0, costCny: 0 })).toBe('$0.00')
  })

  it('sumTotals 同时累加人民币与按提供方的拆分', () => {
    const a: CostTotals = { ...tot(1), costCny: 10, providers: { claude: { messages: 1, costUsd: 1, costCny: 0 }, glm: { messages: 2, costUsd: 0, costCny: 10 } } }
    const b: CostTotals = { ...tot(2), costCny: 5, providers: { glm: { messages: 1, costUsd: 0, costCny: 5 } } }
    const s = sumTotals([a, b])
    expect(s.costUsd).toBe(3)
    expect(s.costCny).toBe(15)
    expect(s.providers).toEqual({ claude: { messages: 1, costUsd: 1, costCny: 0 }, glm: { messages: 3, costUsd: 0, costCny: 15 } })
  })

  it('图表指标 costCny 取人民币值；mergeTimelines 同桶求和', () => {
    const t: CostTimeline = { buckets: ['2026-02-01'], series: [{ key: 'total', label: '总计', points: [{ bucket: '2026-02-01', costUsd: 1, costCny: 7, tokens: 10 }] }] }
    expect(chartModel(t, 'costCny').lines[0].values).toEqual([7])
    expect(chartModel(t, 'cost').lines[0].values).toEqual([1])
    const merged = mergeTimelines([t, t])
    expect(merged.series[0].points[0]).toMatchObject({ costUsd: 2, costCny: 14 })
  })
})
