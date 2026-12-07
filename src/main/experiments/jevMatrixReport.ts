import type { MatrixStats, ModelSummary, RoundRate } from './evalMatrix'
import { detailSections } from './jevReport'
import type { EvalStats } from './jevStats'

/** 多模型 × 多轮评测的并排对比报告（TK-443）。只写本机数据目录，原文已截断；不进仓库。 */

export interface MatrixReportMeta {
  project: string
  generatedAt: string
  totalInputs: number
  unrouted: number
  moved: number
  /** 参与评测的样本数（不含带明确标记的）、带明确标记的数量、被样本上限舍去的数量 */
  sampleCount: number
  explicitCount: number
  trimmed: number
  rounds: number
  rosterNames: string[]
  boardCount: number
  cancelled: boolean
  /** 鉴权失败的模型标签 */
  authFailed: string[]
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')
const ms = (n: number): string => `${Math.round(n)}ms`
const rr = (r: RoundRate): string => (r.perRound.every((v) => v === undefined) ? '—' : `${pct(r.mean)}（${pct(r.min)}–${pct(r.max)}）`)
const perRound = (r: RoundRate): string => r.perRound.map((v) => (v === undefined ? '—' : pct(v))).join(' / ')

/** 界面摘要：每个模型一行关键指标。 */
export function matrixSummaryText(mx: MatrixStats, meta: MatrixReportMeta): string {
  const head = meta.cancelled ? '已取消（部分结果）' : meta.authFailed.length > 0 ? `${meta.authFailed.join('、')} 鉴权失败，已跳过（部分结果）` : '评测完成'
  const lines = [`${head}：${meta.sampleCount} 个样本 × ${meta.rounds} 轮`]
  for (const m of mx.models) {
    lines.push(
      `${m.label}：与最终标注一致 ${rr(m.vsFinal)}；N 轮全相同 ${pct(m.stability.identicalRate)}，翻转率 ${pct(m.stability.flipRate)}；延迟 p50 ${ms(m.latency.p50)} / p90 ${ms(m.latency.p90)}；错误率 ${pct(m.errorRate)}；总费用 $${m.totalCostUsd.toFixed(4)}`
    )
  }
  for (const p of mx.pairs) lines.push(`${p.a} vs ${p.b}：答案一致 ${pct(p.modalAgreement)}（众数，${p.samples} 样本）/ ${pct(p.roundAgreement)}（逐轮）`)
  return lines.join('\n')
}

export function renderMatrixReport(mx: MatrixStats, firstRound: ReadonlyArray<{ label: string; stats: EvalStats }>, meta: MatrixReportMeta): string {
  const models = mx.models
  const out: string[] = []
  out.push(`# 路由离线评测：模型对照与多轮重跑（${meta.project}）`, '', `- 生成时间：${meta.generatedAt}`, `- 模型：${models.map((m) => m.label).join('、')}；每个模型对同一批 ${meta.sampleCount} 个样本各跑 ${meta.rounds} 轮`)
  out.push(
    `- 历史用户输入 ${meta.totalInputs} 条：未被路由 ${meta.unrouted}、被移到别的项目 ${meta.moved}（不评测）；带明确标记 ${meta.explicitCount} 条（不调用模型）${meta.trimmed > 0 ? `；超过样本上限，只取最近的 ${meta.sampleCount} 条（舍去更早的 ${meta.trimmed} 条）` : ''}`
  )
  if (meta.cancelled) out.push('- ⚠ 评测被取消，以下是部分结果')
  if (meta.authFailed.length > 0) out.push(`- ⚠ ${meta.authFailed.join('、')} 返回 401/403（key 无效），该模型已中止，以下是部分结果`)
  out.push(`- 注意：会话名单与看板用**当前**快照（${meta.rosterNames.length} 个会话、${meta.boardCount} 条未完成任务），历史当时的名单无法还原`, '')

  const table = (title: string, rows: Array<[string, (m: ModelSummary) => string]>): void => {
    out.push(`## ${title}`, '', `| 指标 | ${models.map((m) => cell(m.label)).join(' | ')} |`, `|---|${models.map(() => '---').join('|')}|`)
    for (const [name, f] of rows) out.push(`| ${name} | ${models.map((m) => f(m)).join(' | ')} |`)
    out.push('')
  }
  table('性能', [
    ['调用数 / 出错数', (m) => `${m.calls} / ${m.errors}`],
    ['错误率', (m) => pct(m.errorRate)],
    ['延迟 p50', (m) => ms(m.latency.p50)],
    ['延迟 p90', (m) => ms(m.latency.p90)],
    ['延迟 max', (m) => ms(m.latency.max)],
    ['总费用（美元）', (m) => `$${m.totalCostUsd.toFixed(4)}`],
    ['单条平均费用', (m) => `$${m.avgCostUsd.toFixed(5)}`]
  ])
  table('与历史的一致性（均值，括号内为各轮最小–最大）', [
    ['与 triage 当时的收件人一致', (m) => rr(m.vsTriage)],
    ['与最终标注一致（handoff 更正后）', (m) => rr(m.vsFinal)],
    ['被 handoff 更正过的样本上，与最终收件人一致', (m) => `${rr(m.vsHandoff)}，${m.vsHandoff.samples} 个样本`],
    ['各轮：与最终标注一致', (m) => perRound(m.vsFinal)]
  ])
  table('稳定性（同一样本多轮的答案）', [
    ['参与统计的样本数（≥2 轮有答案）', (m) => String(m.stability.samples)],
    ['N 轮答案完全相同的比例', (m) => pct(m.stability.identicalRate)],
    ['每个样本众数占比（平均）', (m) => pct(m.stability.meanModalShare)],
    ['相邻两轮翻转率', (m) => pct(m.stability.flipRate)]
  ])

  out.push('## 模型之间的答案一致率', '')
  if (mx.pairs.length === 0) out.push('（只选了一个模型）')
  else {
    out.push('| 模型对 | 共同样本 | 样本众数一致 | 逐轮一致（第 r 轮对第 r 轮） |', '|---|---|---|---|')
    for (const p of mx.pairs) out.push(`| ${cell(p.a)} vs ${cell(p.b)} | ${p.samples} | ${pct(p.modalAgreement)} | ${pct(p.roundAgreement)} |`)
  }
  out.push('', '## 最不稳定的样本', '')
  for (const m of models) {
    out.push(`### ${m.label}`, '')
    if (m.stability.unstable.length === 0) out.push('（没有答案在多轮之间变化的样本）')
    else {
      out.push('| # | 摘要 | 众数占比 | 各答案出现次数 |', '|---|---|---|---|')
      for (const u of m.stability.unstable) out.push(`| ${u.seq} | ${cell(u.summary)} | ${pct(u.modalShare)} | ${cell(u.answers.map(([a, n]) => `${a}×${n}`).join('，'))} |`)
    }
    out.push('')
  }
  out.push('## 各模型第 1 轮明细', '')
  for (const f of firstRound) out.push(`### ${f.label}`, ...detailSections(f.stats, '####'), '')
  return out.join('\n')
}
