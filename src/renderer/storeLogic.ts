import type { Discussion, FlagshipEvent, ProjectConfig, SessionRuntime } from '@shared/types'

/**
 * 合并新事件：按 seq 去重（已有的优先），结果始终按 seq 升序。
 * 事件可能乱序到达（推送与 listEvents 重叠），所以不能只做追加。
 * 没有任何新事件时原样返回同一个 state（避免无谓重渲染）。
 */
export function applyEvents<S extends { events: FlagshipEvent[] }>(state: S, incoming: FlagshipEvent[]): S {
  const seen = new Set(state.events.map((e) => e.seq))
  const fresh: FlagshipEvent[] = []
  for (const e of incoming) {
    if (seen.has(e.seq)) continue
    seen.add(e.seq)
    fresh.push(e)
  }
  if (fresh.length === 0) return state
  const events = [...state.events, ...fresh].sort((a, b) => a.seq - b.seq)
  return { ...state, events }
}

export function countNeedsUser(discussions: Discussion[]): number {
  return discussions.filter((d) => d.status === 'needs-user').length
}

/**
 * 主进程没有“当前项目”查询接口：用会话名（`<slug>-<role>` / `<slug>-dev-<role>`）反推。
 * 多个项目 slug 互为前缀时取最长匹配。
 */
export function inferCurrentSlug(projects: ProjectConfig[], sessions: SessionRuntime[]): string | null {
  let best: string | null = null
  for (const p of projects) {
    const matched = sessions.some((s) => s.name.startsWith(`${p.slug}-`))
    if (matched && (best === null || p.slug.length > best.length)) best = p.slug
  }
  return best
}
