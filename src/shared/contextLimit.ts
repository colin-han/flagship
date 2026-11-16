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
