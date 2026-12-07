import { EXPLICIT_LABEL, JEV_MODEL, JEV_PRICE_PER_MTOK, type ExplicitKind } from './jevRouter'
import type { EvalStats } from './jevStats'

export interface ReportMeta {
  project: string
  generatedAt: string
  /** 历史用户输入总数 */
  totalInputs: number
  unrouted: number
  moved: number
  rosterNames: string[]
  boardCount: number
  cancelled: boolean
  authFailed: boolean
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ')

/** 界面用的短摘要（几行）。 */
export function summaryText(stats: EvalStats, meta: ReportMeta): string {
  const head = meta.cancelled ? '已取消（部分结果）' : meta.authFailed ? 'Jev 鉴权失败，已中止（部分结果）' : '评测完成'
  return [
    `${head}：${stats.scored} 条评测，${stats.errors} 条出错`,
    `一致率 ${pct(stats.agreement)}（${stats.agreed}/${stats.scored}）`,
    ...stats.thresholds.map((t) => `置信度 ≥ ${t.threshold}：覆盖 ${pct(t.coverage)}，一致率 ${pct(t.agreement)}`),
    `延迟 p50 ${stats.latency.p50}ms / p95 ${stats.latency.p95}ms`,
    `输入 ${stats.inputTokens} tokens，约 $${stats.costUsd.toFixed(4)}`
  ].join('\n')
}


/** 置信度阈值 / 混淆表 / 不一致样本三节；level 为标题层级（## 或 ###）。 */
export function detailSections(stats: EvalStats, level: string): string[] {
  const out: string[] = []
  out.push('', level + ' 置信度阈值', '')
  if (stats.thresholds.length === 0) out.push('（该模型不给置信度）')
  else out.push('| 阈值 | 覆盖数 | 覆盖率 | 一致数 | 一致率 |', '|---|---|---|---|---|')
  for (const t of stats.thresholds) out.push(`| ≥ ${t.threshold} | ${t.covered} | ${pct(t.coverage)} | ${t.agreed} | ${pct(t.agreement)} |`)
  const cols = [...new Set(Object.values(stats.confusion).flatMap((r) => Object.keys(r)))].sort()
  const rows = Object.keys(stats.confusion).sort()
  out.push('', level + ' 混淆表（行 = 标注收件人，列 = 模型选择）', '')
  if (rows.length === 0) out.push('（无）')
  else {
    out.push(`| 标注＼模型 | ${cols.map(cell).join(' | ')} |`, `|---|${cols.map(() => '---').join('|')}|`)
    for (const r of rows) out.push(`| ${cell(r)} | ${cols.map((c) => stats.confusion[r][c] ?? 0).join(' | ')} |`)
  }
  out.push('', `${level} 不一致样本（${stats.disagreements.length} 条）`, '')
  if (stats.disagreements.length === 0) out.push('（无）')
  else {
    out.push('| # | 原文（截断 200 字） | 模型选择 | 置信度 | triage 选择 | handoff 后 |', '|---|---|---|---|---|---|')
    for (const d of stats.disagreements) out.push(`| ${d.seq} | ${cell(d.text)} | ${cell(d.jev)} | ${d.confidence === undefined ? '—' : d.confidence.toFixed(2)} | ${cell(d.triage.join(', ') || '—')} | ${cell(d.handoff.join(', ') || '—')} |`)
  }
  return out
}

/** 完整 markdown 报告。只写本机数据目录，原文已截断；不进仓库。 */
export function renderReport(stats: EvalStats, meta: ReportMeta): string {
  const out: string[] = []
  out.push(`# Jev 路由离线评测（${meta.project}）`, '', `- 生成时间：${meta.generatedAt}`, `- 模型：${JEV_MODEL}；输入单价 $${JEV_PRICE_PER_MTOK}/百万 token，输出免费`)
  out.push(`- 历史用户输入 ${meta.totalInputs} 条：未被路由 ${meta.unrouted}、被移到别的项目 ${meta.moved}（这两类不评测）`)
  if (meta.cancelled) out.push('- ⚠ 评测被取消，以下是部分结果')
  if (meta.authFailed) out.push('- ⚠ Jev 返回 401/403（key 无效），评测已中止，以下是部分结果')
  out.push(`- 注意：会话名单与看板用**当前**快照（${meta.rosterNames.length} 个会话、${meta.boardCount} 条未完成任务），历史当时的名单无法还原，个别样本可能与当时的真实情况有偏差`, '')
  out.push('## 总览', '', `- 参与评测 ${stats.scored} 条，出错 ${stats.errors} 条`, `- 总体一致率：**${pct(stats.agreement)}**（${stats.agreed}/${stats.scored}）；其中标注被 handoff 更正过的 ${stats.handoffCorrected} 条（以最终收件人为准）`)
  out.push(`- 延迟：p50 ${stats.latency.p50}ms，p95 ${stats.latency.p95}ms`, `- 输入 token：${stats.inputTokens}，折合 $${stats.costUsd.toFixed(4)}`, '')
  const kinds = Object.entries(stats.explicit) as Array<[ExplicitKind, number]>
  out.push('## 带明确标记的输入（不调用 Jev，按标记决定）', '')
  if (kinds.length === 0) out.push('（无）')
  else for (const [k, n] of kinds) out.push(`- ${EXPLICIT_LABEL[k]}：${n} 条`)
  out.push(...detailSections(stats, '##'))
  out.push('')
  return out.join('\n')
}
