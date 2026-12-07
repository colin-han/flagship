import { percentile, type EvalResult } from './jevStats'

/** 一个模型的多轮结果：rounds[r][i] 是第 r 轮对第 i 个样本的结果（样本顺序在各轮一致）。 */
export interface ModelRuns {
  id: string
  label: string
  rounds: EvalResult[][]
}

export interface RoundRate {
  /** 各轮的值（没有可比样本的轮为 undefined） */
  perRound: Array<number | undefined>
  mean: number
  min: number
  max: number
}

export interface UnstableSample {
  seq: number
  /** 原文前 80 字 */
  summary: string
  /** 众数占比 */
  modalShare: number
  /** 各答案出现次数，按次数降序 */
  answers: Array<[string, number]>
}

export interface ModelSummary {
  id: string
  label: string
  rounds: number
  /** 发出请求的调用数（不含带明确标记的样本）与出错数 */
  calls: number
  errors: number
  errorRate: number
  latency: { p50: number; p90: number; max: number }
  totalCostUsd: number
  avgCostUsd: number
  /** 与 triage 当时的收件人一致 */
  vsTriage: RoundRate
  /** 与最终标注（handoff 更正后）一致 */
  vsFinal: RoundRate
  /** 只看被 handoff 更正过的样本：与最终收件人一致 */
  vsHandoff: RoundRate & { samples: number }
  stability: {
    /** 至少 2 轮有答案的样本数 */
    samples: number
    /** N 轮答案完全相同的比例 */
    identicalRate: number
    /** 每个样本众数占比的平均 */
    meanModalShare: number
    /** 相邻两轮答案不同的比例 */
    flipRate: number
    unstable: UnstableSample[]
  }
}

export interface MatrixStats {
  models: ModelSummary[]
  /** 两两模型：答案一致率（样本众数之间；轮次对齐的平均） */
  pairs: Array<{ a: string; b: string; samples: number; modalAgreement: number; roundAgreement: number }>
}

const UNSTABLE_LIMIT = 10
const ratio = (a: number, b: number): number => (b === 0 ? 0 : a / b)

function rate(perRound: Array<number | undefined>): RoundRate {
  const vals = perRound.filter((v): v is number => v !== undefined)
  if (vals.length === 0) return { perRound, mean: 0, min: 0, max: 0 }
  return { perRound, mean: vals.reduce((a, b) => a + b, 0) / vals.length, min: Math.min(...vals), max: Math.max(...vals) }
}

const excerpt = (s: string, n = 80): string => {
  const c = Array.from(s.replace(/\s+/g, ' ').trim())
  return c.length > n ? `${c.slice(0, n).join('')}…` : c.join('')
}

/** 众数（并列取字典序最小，保证可复现）。 */
function modal(answers: readonly string[]): { value: string; count: number } {
  const counts = new Map<string, number>()
  for (const a of answers) counts.set(a, (counts.get(a) ?? 0) + 1)
  const best = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]
  return { value: best[0], count: best[1] }
}

/** 汇总一个模型：性能、与历史的一致性、稳定性。带明确标记的样本不参与（它们不调用模型）。 */
export function summarizeModel(run: ModelRuns): ModelSummary {
  const all = run.rounds.flat().filter((r) => !r.sample.explicit)
  const calls = all.length
  const errors = all.filter((r) => !r.answer).length
  const lat = all.filter((r) => r.answer).map((r) => r.latencyMs ?? 0).sort((a, b) => a - b)
  const cost = all.reduce((n, r) => n + (r.answer?.costUsd ?? 0), 0)

  const perRoundRate = (pick: (r: EvalResult & { answer: NonNullable<EvalResult['answer']> }) => boolean | undefined): Array<number | undefined> =>
    run.rounds.map((round) => {
      let ok = 0
      let n = 0
      for (const r of round) {
        if (r.sample.explicit || !r.answer) continue
        const v = pick(r as EvalResult & { answer: NonNullable<EvalResult['answer']> })
        if (v === undefined) continue
        n += 1
        if (v) ok += 1
      }
      return n === 0 ? undefined : ok / n
    })
  const vsTriage = rate(perRoundRate((r) => r.sample.triageTargets.includes(r.answer.recipient)))
  const vsFinal = rate(perRoundRate((r) => r.sample.labels.includes(r.answer.recipient)))
  const vsHandoffRounds = perRoundRate((r) => (r.sample.handoffTargets.length === 0 ? undefined : r.sample.handoffTargets.includes(r.answer.recipient)))
  const handoffSamples = new Set(all.filter((r) => r.sample.handoffTargets.length > 0).map((r) => r.sample.seq)).size

  // 稳定性：按样本聚合各轮答案
  const bySeq = new Map<number, { sample: EvalResult['sample']; answers: string[] }>()
  for (const round of run.rounds) {
    for (const r of round) {
      if (r.sample.explicit || !r.answer) continue
      const e = bySeq.get(r.sample.seq) ?? { sample: r.sample, answers: [] }
      e.answers.push(r.answer.recipient)
      bySeq.set(r.sample.seq, e)
    }
  }
  const multi = [...bySeq.values()].filter((e) => e.answers.length >= 2)
  // 相邻两轮按样本 seq 对齐（取消时某轮可能只跑了一部分）
  let flips = 0
  let pairs = 0
  for (let r = 1; r < run.rounds.length; r++) {
    const prev = new Map(run.rounds[r - 1].map((x) => [x.sample.seq, x]))
    for (const cur of run.rounds[r]) {
      const before = prev.get(cur.sample.seq)
      if (cur.sample.explicit || !before?.answer || !cur.answer) continue
      pairs += 1
      if (before.answer.recipient !== cur.answer.recipient) flips += 1
    }
  }
  const shares = multi.map((e) => ({ e, m: modal(e.answers) }))
  const unstable = shares
    .filter(({ e, m }) => m.count < e.answers.length)
    .sort((x, y) => x.m.count / x.e.answers.length - y.m.count / y.e.answers.length || x.e.sample.seq - y.e.sample.seq)
    .slice(0, UNSTABLE_LIMIT)
    .map(({ e, m }) => {
      const counts = new Map<string, number>()
      for (const a of e.answers) counts.set(a, (counts.get(a) ?? 0) + 1)
      return { seq: e.sample.seq, summary: excerpt(e.sample.text), modalShare: m.count / e.answers.length, answers: [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])) }
    })
  return {
    id: run.id,
    label: run.label,
    rounds: run.rounds.length,
    calls,
    errors,
    errorRate: ratio(errors, calls),
    latency: { p50: percentile(lat, 0.5), p90: percentile(lat, 0.9), max: lat.length === 0 ? 0 : lat[lat.length - 1] },
    totalCostUsd: cost,
    avgCostUsd: ratio(cost, calls - errors),
    vsTriage,
    vsFinal,
    vsHandoff: { ...rate(vsHandoffRounds), samples: handoffSamples },
    stability: {
      samples: multi.length,
      identicalRate: ratio(shares.filter(({ e, m }) => m.count === e.answers.length).length, multi.length),
      meanModalShare: ratio(shares.reduce((n, { e, m }) => n + m.count / e.answers.length, 0), multi.length),
      flipRate: ratio(flips, pairs),
      unstable
    }
  }
}

/** 两个模型答案的一致率：样本众数之间，以及第 r 轮对第 r 轮（轮数取较小者）的平均。 */
function pairAgreement(a: ModelRuns, b: ModelRuns): { samples: number; modalAgreement: number; roundAgreement: number } {
  const answersOf = (run: ModelRuns): Map<number, string[]> => {
    const m = new Map<number, string[]>()
    for (const round of run.rounds) for (const r of round) if (!r.sample.explicit && r.answer) m.set(r.sample.seq, [...(m.get(r.sample.seq) ?? []), r.answer.recipient])
    return m
  }
  const ma = answersOf(a)
  const mb = answersOf(b)
  let samples = 0
  let agree = 0
  for (const [seq, xs] of ma) {
    const ys = mb.get(seq)
    if (!ys) continue
    samples += 1
    if (modal(xs).value === modal(ys).value) agree += 1
  }
  let n = 0
  let same = 0
  for (let r = 0; r < Math.min(a.rounds.length, b.rounds.length); r++) {
    const rb = new Map(b.rounds[r].map((x) => [x.sample.seq, x]))
    for (const x of a.rounds[r]) {
      const y = rb.get(x.sample.seq)
      if (x.sample.explicit || !x.answer || !y?.answer) continue
      n += 1
      if (x.answer.recipient === y.answer.recipient) same += 1
    }
  }
  return { samples, modalAgreement: ratio(agree, samples), roundAgreement: ratio(same, n) }
}

export function computeMatrix(runs: readonly ModelRuns[]): MatrixStats {
  const models = runs.map(summarizeModel)
  const pairs: MatrixStats['pairs'] = []
  for (let i = 0; i < runs.length; i++) for (let j = i + 1; j < runs.length; j++) pairs.push({ a: runs[i].label, b: runs[j].label, ...pairAgreement(runs[i], runs[j]) })
  return { models, pairs }
}
