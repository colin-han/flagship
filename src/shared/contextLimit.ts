/**
 * 会话的 context 上限配置（TK-95）：触达时由 Claude Code 自动压缩。
 *
 * 原生机制（Claude Code 2.1.325 实测）：环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW=<tokens>` 经会话 `--settings` 的 env 注入，
 * 合法范围 100k–1M（`claude --autocompact` 帮助：auto, or 100k–1M tokens），压缩在下一轮开始时触发（实际触发点略低于该值，要留摘要余量）。
 */
export const CONTEXT_LIMIT_MIN = 100_000
export const CONTEXT_LIMIT_MAX = 1_000_000
export const CONTEXT_LIMIT_ENV = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'

/** 常用档位（tokens）；0 / 空表示不限制。 */
export const CONTEXT_LIMIT_PRESETS: readonly number[] = [200_000, 400_000, 600_000]

/** Profile 槽位没写 contextLimit 时的缺省上限（TK-59 / D-9：槽位缺省 400k）。 */
export const DEFAULT_SLOT_CONTEXT_LIMIT = 400_000

/** 槽位的有效上限（缺省已应用）：省略 = 缺省 400k，0 = 不限，其余为配置的 token 数。 */
export function slotContextLimitOf(spec: { contextLimit?: number } | undefined): number {
  return spec?.contextLimit ?? DEFAULT_SLOT_CONTEXT_LIMIT
}

/** 校验 contextLimit：正整数，不低于 100k，不超过模型窗口；合法返回 undefined。 */
export function contextLimitProblem(limit: number, modelWindow: number): string | undefined {
  if (!Number.isInteger(limit) || limit <= 0) return '上限必须是正整数（token 数）'
  if (limit < CONTEXT_LIMIT_MIN) return `上限不能低于 ${CONTEXT_LIMIT_MIN / 1000}k（Claude Code 自动压缩窗口的最小值）`
  if (limit > Math.min(CONTEXT_LIMIT_MAX, modelWindow)) return `上限不能超过该会话的模型窗口（${Math.min(CONTEXT_LIMIT_MAX, modelWindow) / 1000}k）`
  return undefined
}

/** 紧凑写法：200000 → 200k，1000000 → 1M。 */
export function formatLimit(n: number): string {
  return n >= 1_000_000 && n % 1_000_000 === 0 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}k`
}

/** 有效上限的来源（左栏悬停与 MCP 工具显示用，TK-59）。 */
export type EffectiveContextLimitSource = 'session' | 'slot' | 'none'

export interface EffectiveContextLimit {
  /** 实际生效的上限（tokens，已与模型窗口取小）；undefined = 不限 */
  limit: number | undefined
  /** 上限的来源：session = 会话自己的设置；slot = Profile 槽位；none = 不限 */
  source: EffectiveContextLimitSource
  /** 未被模型窗口截断前的值（槽位 / 会话设置的原始上限）；只有被截断时才有（> limit） */
  beforeWindow?: number
}

export interface EffectiveContextLimitInput {
  /** 会话是否绑定 Profile 槽位 */
  slotBound: boolean
  /** 会话自己的 contextLimit（正整数才生效） */
  sessionLimit?: number
  /** 槽位解析出的上限（缺省 400k 已应用，0 = 不限）；槽位解析失败 / 回退时不传 */
  slotLimit?: number
  /** 该会话模型的窗口（按 resolveContextLimit 推断） */
  modelWindow: number
}

/**
 * 会话的有效 context 上限（TK-59 / D-9）：
 * - 绑定槽位的会话：会话自己设了 contextLimit（正数）→ 用会话的；否则用槽位的（缺省 400k，0 = 不限）；
 * - 写死模型的会话：会话没设 = 不限（同现状）；
 * - 结果再与模型窗口取小，被截断时带 beforeWindow（显示「截断前的值」用）。
 */
export function effectiveContextLimit(input: EffectiveContextLimitInput): EffectiveContextLimit {
  if (typeof input.sessionLimit === 'number' && Number.isInteger(input.sessionLimit) && input.sessionLimit > 0) {
    return clampToWindow(input.sessionLimit, 'session', input.modelWindow)
  }
  if (input.slotBound && input.slotLimit !== undefined) {
    if (input.slotLimit <= 0) return { limit: undefined, source: 'slot' } // 槽位写 0 = 不限
    return clampToWindow(input.slotLimit, 'slot', input.modelWindow)
  }
  return { limit: undefined, source: 'none' }
}

function clampToWindow(raw: number, source: EffectiveContextLimitSource, modelWindow: number): EffectiveContextLimit {
  if (modelWindow < raw) return { limit: modelWindow, source, beforeWindow: raw }
  return { limit: raw, source }
}
