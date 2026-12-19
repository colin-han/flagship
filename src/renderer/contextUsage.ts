import type { SessionRuntime } from '@shared/types'

/** 占用超过此百分比显示橙色 / 红色（严格大于）。 */
export const CONTEXT_WARN_PERCENT = 70
export const CONTEXT_DANGER_PERCENT = 90

export type ContextLevel = 'ok' | 'warn' | 'danger'

/** token 数的紧凑写法：823 → `823`，62345 → `62k`，1234567 → `1.2M`。 */
export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  const m = n / 1_000_000
  return `${(Math.round(m * 10) / 10).toString()}M`
}

/** 占用百分比（原始值，可能超过 100）。 */
export const contextPercent = (tokens: number, limit: number): number => (tokens / limit) * 100

export function contextLevel(percent: number): ContextLevel {
  if (percent > CONTEXT_DANGER_PERCENT) return 'danger'
  if (percent > CONTEXT_WARN_PERCENT) return 'warn'
  return 'ok'
}

export interface ContextView {
  /** 行内小字：`62k · 31%` */
  text: string
  /** 进度条宽度（0-100，超过 100 按 100） */
  barPercent: number
  level: ContextLevel
  /** 悬停提示：精确 token 数、上限、更新时间 */
  title: string
}

const LIMIT_SOURCE_TEXT: Record<NonNullable<SessionRuntime['contextLimitSource']>, string> = {
  override: '设置覆盖',
  official: '官方模型默认 1M',
  'extended-suffix': '第三方模型，配置带 [1m]',
  default: '默认值',
  config: '会话配置',
  slot: '槽位'
}

/** 会话的 context 展示；没有读到占用（或上限不合法）返回 undefined。 */
export function contextView(s: Pick<SessionRuntime, 'contextTokens' | 'contextLimit' | 'contextLimitSource' | 'contextModelWindow' | 'contextAt'>): ContextView | undefined {
  const { contextTokens: tokens, contextLimit: limit } = s
  if (tokens === undefined || limit === undefined || limit <= 0) return undefined
  const pct = contextPercent(tokens, limit)
  // 会话 / 槽位配置了上限（TK-59）：显示「上限 X（来源）/ 模型窗口 Y」
  const configured = s.contextLimitSource === 'config' || s.contextLimitSource === 'slot'
  const sourceLabel = s.contextLimitSource === 'slot' ? '槽位' : '配置'
  const over = configured && tokens > limit
  const source = configured
    ? `\n上限 ${formatTokens(limit)}（${sourceLabel}）/ 模型窗口 ${s.contextModelWindow ? formatTokens(s.contextModelWindow) : '未知'}`
    : s.contextLimitSource
      ? `\n上限来源：${LIMIT_SOURCE_TEXT[s.contextLimitSource]}`
      : ''
  const at = s.contextAt ? new Date(s.contextAt) : undefined
  const when = at && !Number.isNaN(at.getTime()) ? `\n更新于 ${at.toLocaleTimeString('zh-CN', { hour12: false })}` : ''
  return {
    text: `${formatTokens(tokens)} · ${Math.round(pct)}%`,
    barPercent: Math.max(0, Math.min(100, pct)),
    // 配置了会话上限且已超过：橙色提示，不打断当前执行；Claude Code 在下一轮开始时自动压缩
    level: over ? 'warn' : contextLevel(pct),
    title: `context 占用 ${tokens.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')} token（${pct.toFixed(1)}%）${source}${over ? '\n已超上限，空闲后压缩' : ''}${when}`
  }
}
