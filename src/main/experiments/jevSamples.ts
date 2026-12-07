import { buildRouting } from '../../shared/routing'
import type { FlagshipEvent } from '../../shared/types'
import { explicitKind, type ExplicitKind, type RecentInput } from './jevRouter'

/** 评测样本（D-88 / TK-432）：一条历史用户输入 + 它当时被送到的收件人（标注）。只在内存与本机报告里，不进仓库。 */
export interface EvalSample {
  seq: number
  ts: string
  text: string
  /** 带明确标记时的类型：不调用 Jev，评测里单独统计 */
  explicit?: ExplicitKind
  /** 标注：收件人会话名（可能多个）；handoff 后的最终收件人优先 */
  labels: string[]
  /** triage 当时的收件人 */
  triageTargets: string[]
  /** 被收件人用 input_handoff 转交后的最终收件人（比 triage 的更正确） */
  handoffTargets: string[]
  /** 这条之前最近的输入及其最终收件人 */
  recent: RecentInput[]
}

export interface SampleSet {
  samples: EvalSample[]
  /** 没有被路由（没有转发记录）的输入数 */
  unrouted: number
  /** 被用户移到别的项目的输入数 */
  moved: number
}

/** routed 事件摘要里的转交标记：`由 <角色> 转交，原因：…`（input_handoff 写入）。 */
const HANDOFF_SUMMARY = /^由 \S+ 转交，原因：/

const RECENT_COUNT = 3

/**
 * 从事件流配对样本：`user_input` + 随后带 `inputSeq` 的 `routed`。
 * 标注 = triage 当时的收件人；被 handoff 改过收件人的，最终收件人当作「更正确」的标注并单独标出（handoffTargets）。
 * 被移走（input_moved）与没有转发记录的输入不进样本，只计数。入参需按 seq 升序。
 */
export function buildSamples(events: readonly FlagshipEvent[]): SampleSet {
  const sorted = [...events]
  const { routes } = buildRouting(sorted)
  const moved = new Set(sorted.filter((e) => e.kind === 'input_moved' && e.inputSeq !== undefined).map((e) => e.inputSeq as number))
  const samples: EvalSample[] = []
  let unrouted = 0
  let movedCount = 0
  for (const e of sorted) {
    if (e.kind !== 'user_input') continue
    if (moved.has(e.seq)) {
      movedCount += 1
      continue
    }
    const rs = (routes.get(e.seq) ?? []).filter((r) => r.target !== '')
    if (rs.length === 0) {
      unrouted += 1
      continue
    }
    const handoff = [...new Set(rs.filter((r) => HANDOFF_SUMMARY.test(r.summary)).map((r) => r.target))]
    const triage = [...new Set(rs.filter((r) => !HANDOFF_SUMMARY.test(r.summary)).map((r) => r.target))]
    const labels = handoff.length > 0 ? handoff : triage
    const recent: RecentInput[] = []
    for (let i = samples.length - 1; i >= 0 && recent.length < RECENT_COUNT; i--) recent.unshift({ text: samples[i].text, recipients: samples[i].labels })
    const explicit = explicitKind({ text: e.text, mentions: e.mentions, configTargets: e.configTargets, targetRef: e.targetRef, replyTo: e.replyTo })
    samples.push({ seq: e.seq, ts: e.ts, text: e.text, ...(explicit ? { explicit } : {}), labels, triageTargets: triage, handoffTargets: handoff, recent })
  }
  return { samples, unrouted, moved: movedCount }
}

/**
 * 多轮评测用的样本：去掉带明确标记的（它们不调用模型，只计数），按时间只保留最近的 maxSamples 条，控制费用。
 * 入参需按 seq 升序（buildSamples 的输出）。
 */
export function capSamples(samples: readonly EvalSample[], maxSamples: number): { samples: EvalSample[]; explicit: number; trimmed: number } {
  const routable = samples.filter((s) => !s.explicit)
  const kept = routable.slice(Math.max(0, routable.length - Math.max(1, Math.floor(maxSamples))))
  return { samples: kept, explicit: samples.length - routable.length, trimmed: routable.length - kept.length }
}
