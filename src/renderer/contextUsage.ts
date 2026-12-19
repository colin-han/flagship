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
export function contextView(s: Pick<SessionRuntime, 'contextTokens' | 'contextLimit' | 'contextLimitSource' | 'contextModelWindow' | 'contextLimitSlot' | 'contextLimitBeforeWindow' | 'contextAt'>): ContextView | undefined {
  const { contextTokens: tokens, contextLimit: limit } = s
  if (tokens === undefined || limit === undefined || limit <= 0) return undefined
  const pct = contextPercent(tokens, limit)
  // 会话 / 槽位配置了上限（TK-59）：写明来源（TK-61）——
  // 「上限 400k（槽位 worker-high）」「上限 200k（槽位 worker-low 设 400k，模型窗口 200k）」「上限 400k（会话设置）」
  const configured = s.contextLimitSource === 'config' || s.contextLimitSource === 'slot'
  const over = configured && tokens > limit
  const source = configured
    ? s.contextLimitBeforeWindow !== undefined && s.contextModelWindow !== undefined
      ? `\n上限 ${formatTokens(limit)}（${s.contextLimitSource === 'slot' ? `槽位 ${s.contextLimitSlot ?? ''} 设` : '会话设置'} ${formatTokens(s.contextLimitBeforeWindow)}，模型窗口 ${formatTokens(s.contextModelWindow)}）`
      : `\n上限 ${formatTokens(limit)}（${s.contextLimitSource === 'slot' ? `槽位 ${s.contextLimitSlot ?? ''}` : '会话设置'}）`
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
