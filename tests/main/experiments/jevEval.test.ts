import { describe, expect, it } from 'vitest'
import { runEval } from '../../../src/main/experiments/jevEval'
import { renderReport, summaryText, type ReportMeta } from '../../../src/main/experiments/jevReport'
import { JevError, type JevAnswer, type JevClient } from '../../../src/main/experiments/jevRouter'
import { buildSamples, type EvalSample } from '../../../src/main/experiments/jevSamples'
import { computeStats, costOf, percentile, type EvalResult } from '../../../src/main/experiments/jevStats'
import type { FlagshipEvent } from '../../../src/shared/types'

let seq = 0
const ev = (p: Partial<FlagshipEvent> & Pick<FlagshipEvent, 'kind' | 'text'>): FlagshipEvent => ({ seq: ++seq, ts: '2026-01-01T00:00:00Z', actor: 'user', ...p })
const input = (text: string, extra: Partial<FlagshipEvent> = {}): FlagshipEvent => ev({ kind: 'user_input', text, ...extra })
const routed = (inputSeq: number, target: string, summary = '摘要'): FlagshipEvent => ev({ kind: 'routed', actor: 'demo-triage', text: `→ ${target}: ${summary}`, inputSeq })

describe('buildSamples', () => {
  it('配对 user_input 与 routed；未路由 / 被移走的只计数；handoff 后的最终收件人当作标注', () => {
    seq = 0
    const a = input('改一下按钮颜色')
    const events = [a, routed(a.seq, 'demo-task-manager')]
    const b = input('为什么会这样')
    events.push(b, routed(b.seq, 'demo-worker'), routed(b.seq, 'demo-architect', '由 demo-worker 转交，原因：需要调查'))
    const c = input('没人处理')
    const d = input('移走的')
    events.push(c, d, ev({ kind: 'input_moved', text: 'moved', inputSeq: d.seq, movedTo: 'other' }))
    const e = input('@某人 你好', { mentions: ['demo-reviewer'] })
    events.push(e, routed(e.seq, 'demo-reviewer'))
    const set = buildSamples(events)
    expect(set.unrouted).toBe(1)
    expect(set.moved).toBe(1)
    expect(set.samples.map((s) => s.text)).toEqual(['改一下按钮颜色', '为什么会这样', '@某人 你好'])
    expect(set.samples[0].labels).toEqual(['demo-task-manager'])
    expect(set.samples[1]).toMatchObject({ labels: ['demo-architect'], triageTargets: ['demo-worker'], handoffTargets: ['demo-architect'] })
    expect(set.samples[2].explicit).toBe('mention')
    expect(set.samples[1].recent.map((r) => r.text)).toEqual(['改一下按钮颜色'])
  })
})

const sample = (over: Partial<EvalSample> & { seq: number }): EvalSample => ({ ts: 't', text: `s${over.seq}`, labels: ['a'], triageTargets: ['a'], handoffTargets: [], recent: [], ...over })
const ans = (recipient: string, confidence: number, inputTokens = 100): JevAnswer => ({ recipient, confidence, probabilities: {}, boardProbability: 0, inputTokens })

describe('runEval', () => {
  it('带明确标记的样本不调用 Jev；并发 ≤4；进度回调', async () => {
    let active = 0
    let peak = 0
    const called: string[] = []
    const client: JevClient = {
      id: 'stub',
      async route(i) {
        called.push(i.text)
        active += 1
        peak = Math.max(peak, active)
        await Promise.resolve()
        await Promise.resolve()
        active -= 1
        return ans('a', 0.9)
      }
    }
    const samples = [...Array.from({ length: 10 }, (_, i) => sample({ seq: i })), sample({ seq: 99, explicit: 'mention' })]
    const prog: number[] = []
    const out = await runEval({ client, samples, context: { roster: [], board: [] }, now: () => 0, concurrency: 99, onProgress: (d) => prog.push(d) })
    expect(called).not.toContain('s99')
    expect(called).toHaveLength(10)
    expect(peak).toBeLessThanOrEqual(4)
    expect(out.results).toHaveLength(11)
    expect(prog[prog.length - 1]).toBe(11)
  })
  it('401 中止全部；取消后停止', async () => {
    const client: JevClient = { id: 'stub', route: async () => Promise.reject(new JevError('Jev 返回 401', 401)) }
    const out = await runEval({ client, samples: Array.from({ length: 20 }, (_, i) => sample({ seq: i })), context: { roster: [], board: [] }, now: () => 0 })
    expect(out.authFailed).toBe(true)
    expect(out.results.length).toBeLessThan(20)
    const ac = new AbortController()
    let n = 0
    const c2: JevClient = { id: 'stub', route: async () => { if (++n === 2) ac.abort(); return ans('a', 1) } }
    const out2 = await runEval({ client: c2, samples: Array.from({ length: 20 }, (_, i) => sample({ seq: i })), context: { roster: [], board: [] }, now: () => 0, signal: ac.signal, concurrency: 1 })
    expect(out2.cancelled).toBe(true)
    expect(out2.results.length).toBeLessThan(20)
  })
})

describe('computeStats / report', () => {
  const results: EvalResult[] = [
    { sample: sample({ seq: 1, labels: ['a'] }), answer: ans('a', 0.95, 1_000_000), latencyMs: 100 },
    { sample: sample({ seq: 2, labels: ['a'] }), answer: ans('a', 0.6, 1_000_000), latencyMs: 200 },
    { sample: sample({ seq: 3, labels: ['b'], text: 'x'.repeat(300) }), answer: ans('a', 0.85), latencyMs: 300 },
    { sample: sample({ seq: 4, labels: ['b'] }), answer: ans('b', 0.4), latencyMs: 400 },
    { sample: sample({ seq: 5, explicit: 'skill' }) },
    { sample: sample({ seq: 6 }), error: 'boom' }
  ]
  const stats = computeStats(results)
  it('一致率、阈值覆盖、混淆表、延迟、花费', () => {
    expect(stats).toMatchObject({ scored: 4, errors: 1, agreed: 3, agreement: 0.75, explicit: { skill: 1 } })
    const t = Object.fromEntries(stats.thresholds.map((r) => [r.threshold, r]))
    expect(t[0.5]).toMatchObject({ covered: 3, agreed: 2 })
    expect(t[0.9]).toMatchObject({ covered: 1, agreed: 1, coverage: 0.25 })
    expect(stats.confusion).toEqual({ a: { a: 2 }, b: { a: 1, b: 1 } })
    expect(stats.latency).toEqual({ p50: 200, p95: 400 })
    expect(stats.inputTokens).toBe(2_000_200)
    expect(stats.costUsd).toBeCloseTo(0.084 + 0.0000084, 6)
    expect(costOf(1_000_000)).toBeCloseTo(0.042)
    expect(percentile([], 0.5)).toBe(0)
  })
  it('不一致样本原文截断到 200 字', () => {
    expect(stats.disagreements).toHaveLength(1)
    expect(Array.from(stats.disagreements[0].text).length).toBe(201)
    expect(stats.disagreements[0]).toMatchObject({ jev: 'a', triage: ['a'] })
  })
  it('多标注：Jev 选择在标注集合里就算一致', () => {
    expect(computeStats([{ sample: sample({ seq: 1, labels: ['a', 'b'] }), answer: ans('b', 0.9), latencyMs: 1 }]).agreement).toBe(1)
  })
  it('报告含各章节', () => {
    const meta: ReportMeta = { project: 'demo', generatedAt: 'now', totalInputs: 9, unrouted: 1, moved: 1, rosterNames: ['a'], boardCount: 2, cancelled: false, authFailed: false }
    const md = renderReport(stats, meta)
    for (const h of ['总览', '置信度阈值', '混淆表', '不一致样本', '不调用 Jev']) expect(md).toContain(h)
    expect(summaryText(stats, meta)).toContain('一致率 75.0%')
  })
})
