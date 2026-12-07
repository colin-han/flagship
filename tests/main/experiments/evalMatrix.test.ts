import { describe, expect, it } from 'vitest'
import { computeMatrix, summarizeModel, type ModelRuns } from '../../../src/main/experiments/evalMatrix'
import { runMatrix } from '../../../src/main/experiments/jevEval'
import { createHaikuRouter, haikuPrompt, haikuSchema, parseHaikuOutput, type HaikuExec } from '../../../src/main/experiments/haikuRouter'
import { JevError, type RouteContext, type Router } from '../../../src/main/experiments/jevRouter'
import { capSamples, type EvalSample } from '../../../src/main/experiments/jevSamples'
import { matrixSummaryText, renderMatrixReport, type MatrixReportMeta } from '../../../src/main/experiments/jevMatrixReport'
import { computeStats, type EvalResult } from '../../../src/main/experiments/jevStats'

const sample = (seq: number, over: Partial<EvalSample> = {}): EvalSample => ({ seq, ts: 't', text: `输入 ${seq}`, labels: ['a'], triageTargets: ['a'], handoffTargets: [], recent: [], ...over })
const res = (s: EvalSample, recipient: string, latencyMs = 100, costUsd = 0.001): EvalResult => ({ sample: s, answer: { recipient, inputTokens: 10, costUsd }, latencyMs })
const err = (s: EvalSample): EvalResult => ({ sample: s, error: 'boom' })

const s1 = sample(1)
const s2 = sample(2, { labels: ['b'], triageTargets: ['a'], handoffTargets: ['b'] }) // triage 选 a，handoff 更正为 b
const s3 = sample(3)

describe('summarizeModel：与历史的一致性', () => {
  const run: ModelRuns = {
    id: 'm',
    label: 'M',
    rounds: [
      [res(s1, 'a'), res(s2, 'b'), res(s3, 'a')], // 与 triage：a,a ok / s2 b≠a → 2/3；与最终：3/3
      [res(s1, 'a'), res(s2, 'a'), res(s3, 'b')] // 与 triage：s1 ok,s2 ok,s3 no → 2/3；与最终：s1 ok,s2 no,s3 no → 1/3
    ]
  }
  const m = summarizeModel(run)
  it('各轮、均值与波动范围', () => {
    expect(m.vsTriage.perRound).toEqual([2 / 3, 2 / 3])
    expect(m.vsFinal.perRound).toEqual([1, 1 / 3])
    expect(m.vsFinal.mean).toBeCloseTo(2 / 3)
    expect([m.vsFinal.min, m.vsFinal.max]).toEqual([1 / 3, 1])
  })
  it('handoff 子集单独统计', () => {
    expect(m.vsHandoff.samples).toBe(1)
    expect(m.vsHandoff.perRound).toEqual([1, 0])
  })
  it('稳定性：完全相同比例、众数占比、翻转率', () => {
    // s1 两轮都 a；s2 b/a；s3 a/b
    expect(m.stability.samples).toBe(3)
    expect(m.stability.identicalRate).toBeCloseTo(1 / 3)
    expect(m.stability.meanModalShare).toBeCloseTo((1 + 0.5 + 0.5) / 3)
    expect(m.stability.flipRate).toBeCloseTo(2 / 3)
    expect(m.stability.unstable.map((u) => u.seq)).toEqual([2, 3])
    expect(m.stability.unstable[0].answers).toEqual([['a', 1], ['b', 1]])
  })
})

describe('summarizeModel：性能与错误', () => {
  it('延迟分位数、费用、错误率；带标记的样本不计入', () => {
    const ex = sample(9, { explicit: 'mention' })
    const m = summarizeModel({
      id: 'm',
      label: 'M',
      rounds: [[res(s1, 'a', 100, 0.002), res(s3, 'a', 300, 0.004), err(s2), { sample: ex }]]
    })
    expect(m.calls).toBe(3)
    expect(m.errors).toBe(1)
    expect(m.errorRate).toBeCloseTo(1 / 3)
    expect(m.latency).toEqual({ p50: 100, p90: 300, max: 300 })
    expect(m.totalCostUsd).toBeCloseTo(0.006)
    expect(m.avgCostUsd).toBeCloseTo(0.003)
  })
  it('只有 1 轮时稳定性统计为空而不是 NaN', () => {
    const m = summarizeModel({ id: 'm', label: 'M', rounds: [[res(s1, 'a')]] })
    expect(m.stability).toMatchObject({ samples: 0, identicalRate: 0, flipRate: 0 })
  })
  it('取消后某轮只跑了一部分：翻转率按 seq 对齐', () => {
    const m = summarizeModel({ id: 'm', label: 'M', rounds: [[res(s1, 'a'), res(s2, 'a')], [res(s2, 'b')]] })
    expect(m.stability.flipRate).toBe(1)
  })
})

describe('computeMatrix：模型之间', () => {
  it('众数一致率与逐轮一致率', () => {
    const x: ModelRuns = { id: 'x', label: 'X', rounds: [[res(s1, 'a'), res(s2, 'a')], [res(s1, 'a'), res(s2, 'a')]] }
    const y: ModelRuns = { id: 'y', label: 'Y', rounds: [[res(s1, 'a'), res(s2, 'b')], [res(s1, 'b'), res(s2, 'b')]] }
    const mx = computeMatrix([x, y])
    expect(mx.pairs).toHaveLength(1)
    expect(mx.pairs[0]).toMatchObject({ a: 'X', b: 'Y', samples: 2 })
    // 众数：x: s1=a s2=a；y: s1 并列 a/b → 字典序 a，s2=b → 一致 1/2
    expect(mx.pairs[0].modalAgreement).toBeCloseTo(0.5)
    // 逐轮：r1 s1 同、s2 异；r2 s1 异、s2 异 → 1/4
    expect(mx.pairs[0].roundAgreement).toBeCloseTo(0.25)
  })
})

describe('runMatrix：多模型 × 多轮调度', () => {
  const ctx = { roster: [], board: [] }
  const stub = (id: string, pick: (n: number) => string, counter: { calls: number }): Router => ({
    id,
    async route() {
      counter.calls += 1
      return { recipient: pick(counter.calls), inputTokens: 1 }
    }
  })
  it('每个模型对同一批样本各跑 N 轮；轮数夹在 1–10；进度累计到总数', async () => {
    const ca = { calls: 0 }
    const cb = { calls: 0 }
    const prog: Array<[number, number]> = []
    const out = await runMatrix({
      routers: [{ router: stub('a', () => 'x', ca), label: 'A' }, { router: stub('b', () => 'y', cb), label: 'B' }],
      samples: [s1, s2, s3],
      context: ctx,
      rounds: 99,
      now: () => 0,
      onProgress: (d, t) => prog.push([d, t])
    })
    expect(ca.calls).toBe(30)
    expect(cb.calls).toBe(30)
    expect(out.runs.map((r) => r.rounds.length)).toEqual([10, 10])
    expect(prog[prog.length - 1]).toEqual([60, 60])
    expect(prog.every(([, t]) => t === 60)).toBe(true)
  })
  it('取消后停止；401 只跳过出错的那个模型', async () => {
    const ac = new AbortController()
    let n = 0
    const out = await runMatrix({
      routers: [{ router: { id: 'a', route: async () => (++n === 4 ? (ac.abort(), { recipient: 'x', inputTokens: 1 }) : { recipient: 'x', inputTokens: 1 }) }, label: 'A' }],
      samples: [s1, s2],
      context: ctx,
      rounds: 5,
      now: () => 0,
      signal: ac.signal,
      concurrency: 1
    })
    expect(out.cancelled).toBe(true)
    expect(out.runs[0].rounds.length).toBeLessThan(5)
    const bad: Router = { id: 'jev', route: async () => Promise.reject(new JevError('401', 401)) }
    const ok = { calls: 0 }
    const out2 = await runMatrix({ routers: [{ router: bad, label: 'Jev' }, { router: stub('h', () => 'x', ok), label: 'H' }], samples: [s1, s2], context: ctx, rounds: 3, now: () => 0 })
    expect(out2.authFailed).toEqual(['jev'])
    expect(out2.runs[0].rounds.length).toBe(1)
    expect(out2.runs[1].rounds.length).toBe(3)
    expect(ok.calls).toBe(6)
  })
})

describe('capSamples', () => {
  it('去掉带标记的，只留最近 N 条', () => {
    const list = [sample(1), sample(2, { explicit: 'skill' }), sample(3), sample(4), sample(5)]
    const r = capSamples(list, 2)
    expect(r.samples.map((s) => s.seq)).toEqual([4, 5])
    expect(r).toMatchObject({ explicit: 1, trimmed: 2 })
  })
})

describe('Haiku 路由器（stub，不发真实请求）', () => {
  const ctx: RouteContext = { roster: [{ name: 'demo-architect', duty: '设计' }, { name: 'demo-reviewer', duty: '合并' }], recent: [], board: [{ id: 'TK-1', title: '示例' }] }
  const out = (recipient: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ is_error: false, structured_output: { recipient }, total_cost_usd: 0.0003, usage: { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5 }, ...extra })
  it('解析 structured_output、费用与用量', () => {
    expect(parseHaikuOutput(out('demo-reviewer'), ctx.roster)).toEqual({ recipient: 'demo-reviewer', inputTokens: 1007, costUsd: 0.0003 })
  })
  it('答案不在名单 / 非 JSON / is_error 都抛错', () => {
    expect(() => parseHaikuOutput(out('nobody'), ctx.roster)).toThrow(JevError)
    expect(() => parseHaikuOutput('oops', ctx.roster)).toThrow(JevError)
    expect(() => parseHaikuOutput(out('demo-architect', { is_error: true }), ctx.roster)).toThrow(JevError)
  })
  it('structured_output 缺失时回退解析 result', () => {
    expect(parseHaikuOutput(JSON.stringify({ result: '{"recipient":"demo-architect"}', usage: {} }), ctx.roster).recipient).toBe('demo-architect')
  })
  it('调用参数：haiku、json、无工具、空设置源、schema 限定会话名；提示词含上下文', async () => {
    const calls: string[][] = []
    const exec: HaikuExec = async (_c, args) => {
      calls.push(args)
      return { stdout: out('demo-architect'), stderr: '', code: 0 }
    }
    const r = createHaikuRouter({ exec, binary: '/bin/claude', cwd: '/scratch', env: {} })
    const a = await r.route({ text: '示例输入' }, ctx)
    expect(a.recipient).toBe('demo-architect')
    const args = calls[0]
    expect(args.slice(0, 5)).toEqual(['-p', '--model', 'haiku', '--output-format', 'json'])
    expect(args).toContain('--no-session-persistence')
    expect(args[args.indexOf('--tools') + 1]).toBe('')
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1])).toEqual(JSON.parse(haikuSchema(ctx.roster)))
    expect(args[args.length - 1]).toBe(haikuPrompt({ text: '示例输入' }, ctx))
    expect(args[args.length - 1]).toContain('TK-1 示例')
  })
  it('非零退出码报错且错误不带提示词；已取消不发请求', async () => {
    const exec: HaikuExec = async () => ({ stdout: '', stderr: 'bad login\nmore', code: 1 })
    const r = createHaikuRouter({ exec, binary: 'claude', cwd: '/s', env: {} })
    const e = await r.route({ text: '机密原文' }, ctx).catch((x: Error) => x)
    expect((e as Error).message).toContain('退出码 1')
    expect((e as Error).message).not.toContain('机密原文')
    const ac = new AbortController()
    ac.abort()
    let called = 0
    const r2 = createHaikuRouter({ exec: async () => (called++, { stdout: '', stderr: '', code: 0 }), binary: 'claude', cwd: '/s', env: {} })
    await expect(r2.route({ text: 'x' }, ctx, ac.signal)).rejects.toThrow()
    expect(called).toBe(0)
  })
})

describe('没有置信度的模型（Haiku）', () => {
  it('computeStats 不产生阈值表，费用取 costUsd', () => {
    const st = computeStats([res(s1, 'a', 10, 0.5)])
    expect(st.thresholds).toEqual([])
    expect(st.costUsd).toBeCloseTo(0.5)
  })
})

describe('并排报告', () => {
  it('含三类指标与模型对比', () => {
    const x: ModelRuns = { id: 'x', label: 'Jev', rounds: [[res(s1, 'a'), res(s2, 'b')], [res(s1, 'a'), res(s2, 'a')]] }
    const y: ModelRuns = { id: 'y', label: 'Haiku', rounds: [[res(s1, 'a'), res(s2, 'b')], [res(s1, 'a'), res(s2, 'b')]] }
    const mx = computeMatrix([x, y])
    const meta: MatrixReportMeta = { project: 'demo', generatedAt: 'now', totalInputs: 10, unrouted: 1, moved: 1, sampleCount: 2, explicitCount: 3, trimmed: 0, rounds: 2, rosterNames: ['a'], boardCount: 0, cancelled: false, authFailed: [] }
    const md = renderMatrixReport(mx, [{ label: 'Jev', stats: computeStats(x.rounds[0]) }, { label: 'Haiku', stats: computeStats(y.rounds[0]) }], meta)
    for (const h of ['## 性能', '## 与历史的一致性', '## 稳定性', '## 模型之间的答案一致率', '## 最不稳定的样本', '延迟 p90', '相邻两轮翻转率']) expect(md).toContain(h)
    expect(md).toContain('| 指标 | Jev | Haiku |')
    expect(matrixSummaryText(mx, meta)).toContain('Jev vs Haiku')
  })
})
