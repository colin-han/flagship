import { JEV_PRICE_PER_MTOK, type ExplicitKind, type RouteAnswer } from './jevRouter'
import type { EvalSample } from './jevSamples'

/** 一条样本的评测结果。 */
export interface EvalResult {
  sample: EvalSample
  /** Jev 的回答；带明确标记（不调用）或出错时为空 */
  answer?: RouteAnswer
  error?: string
  latencyMs?: number
}

export const THRESHOLDS = [0.5, 0.7, 0.8, 0.9] as const

export interface ThresholdRow {
  threshold: number
  /** confidence ≥ 阈值的样本数 */
  covered: number
  /** 覆盖率（占参与评测的样本） */
  coverage: number
  /** 该部分的一致数 / 一致率 */
  agreed: number
  agreement: number
}

export interface Disagreement {
  seq: number
  /** 原文截断到 200 字 */
  text: string
  jev: string
  confidence?: number
  triage: string[]
  handoff: string[]
}

export interface EvalStats {
  /** 参与评测的样本数（Jev 返回了结果） */
  scored: number
  errors: number
  /** 带明确标记、没调用 Jev 的样本数，按类型 */
  explicit: Partial<Record<ExplicitKind, number>>
  agreed: number
  agreement: number
  /** 其中 triage 的标注被 handoff 更正过的样本数 */
  handoffCorrected: number
  thresholds: ThresholdRow[]
  /** 行 = 标注收件人，列 = Jev 选的收件人 */
  confusion: Record<string, Record<string, number>>
  latency: { p50: number; p95: number }
  inputTokens: number
  costUsd: number
  disagreements: Disagreement[]
}

const ratio = (a: number, b: number): number => (b === 0 ? 0 : a / b)

/** 最近秩法分位数（升序数组）；空数组为 0。 */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))
  return sorted[idx]
}

export const costOf = (inputTokens: number): number => (inputTokens / 1_000_000) * JEV_PRICE_PER_MTOK

const excerpt = (s: string, n = 200): string => {
  const c = Array.from(s.replace(/\s+/g, ' ').trim())
  return c.length > n ? `${c.slice(0, n).join('')}…` : c.join('')
}

/** 汇总：Jev 的选择在标注集合里就算一致（标注可能有多个收件人）；带明确标记的不参与一致率，只分类计数。 */
export function computeStats(results: readonly EvalResult[]): EvalStats {
  const explicit: Partial<Record<ExplicitKind, number>> = {}
  const scoredRows: Array<{ r: EvalResult & { answer: RouteAnswer }; ok: boolean }> = []
  let errors = 0
  for (const r of results) {
    if (r.sample.explicit) {
      explicit[r.sample.explicit] = (explicit[r.sample.explicit] ?? 0) + 1
    } else if (r.answer) {
      scoredRows.push({ r: r as EvalResult & { answer: RouteAnswer }, ok: r.sample.labels.includes(r.answer.recipient) })
    } else {
      errors += 1
    }
  }
  const agreed = scoredRows.filter((x) => x.ok).length
  // 没有置信度的路由器（Haiku）不做阈值分析
  const withConf = scoredRows.filter((x) => x.r.answer.confidence !== undefined)
  const thresholds =
    withConf.length === 0
      ? []
      : THRESHOLDS.map((t) => {
          const covered = withConf.filter((x) => (x.r.answer.confidence ?? 0) >= t)
          const ok = covered.filter((x) => x.ok).length
          return { threshold: t, covered: covered.length, coverage: ratio(covered.length, withConf.length), agreed: ok, agreement: ratio(ok, covered.length) }
        })
  const confusion: Record<string, Record<string, number>> = {}
  for (const { r, ok } of scoredRows) {
    const truth = ok ? r.answer.recipient : (r.sample.labels[0] ?? '（无标注）')
    const row = (confusion[truth] ??= {})
    row[r.answer.recipient] = (row[r.answer.recipient] ?? 0) + 1
  }
  const lat = scoredRows.map((x) => x.r.latencyMs ?? 0).sort((a, b) => a - b)
  const tokens = scoredRows.reduce((n, x) => n + x.r.answer.inputTokens, 0)
  const cost = scoredRows.reduce((n, x) => n + (x.r.answer.costUsd ?? costOf(x.r.answer.inputTokens)), 0)
  return {
    scored: scoredRows.length,
    errors,
    explicit,
    agreed,
    agreement: ratio(agreed, scoredRows.length),
    handoffCorrected: scoredRows.filter((x) => x.r.sample.handoffTargets.length > 0).length,
    thresholds,
    confusion,
    latency: { p50: percentile(lat, 0.5), p95: percentile(lat, 0.95) },
    inputTokens: tokens,
    costUsd: cost,
    disagreements: scoredRows
      .filter((x) => !x.ok)
      .map(({ r }) => ({ seq: r.sample.seq, text: excerpt(r.sample.text), jev: r.answer.recipient, confidence: r.answer.confidence, triage: r.sample.triageTargets, handoff: r.sample.handoffTargets }))
  }
}
