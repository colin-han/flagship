import type { Discussion, FlagshipEvent, ProjectConfig } from '@shared/types'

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

/** 项目列表中按 slug 替换（配置变化，如增删 worker）或追加该项目。 */
export function upsertProject(projects: ProjectConfig[], project: ProjectConfig): ProjectConfig[] {
  return projects.some((p) => p.slug === project.slug)
    ? projects.map((p) => (p.slug === project.slug ? project : p))
    : [...projects, project]
}

export function countNeedsUser(discussions: Discussion[]): number {
  return discussions.filter((d) => d.status === 'needs-user').length
}
