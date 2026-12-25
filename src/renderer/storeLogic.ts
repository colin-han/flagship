import type { Discussion, FlagshipEvent, ProjectConfig } from '@shared/types'

/**
 * 合并新事件：按 seq 去重（已有的优先，除非新的一份多了送达记录），结果始终按 seq 升序。
 * 事件可能乱序到达（推送与 listEvents 重叠），所以不能只做追加。
 * 没有任何新事件时原样返回同一个 state（避免无谓重渲染）。
 */
export function applyEvents<S extends { events: FlagshipEvent[] }>(state: S, incoming: FlagshipEvent[]): S {
  const seen = new Set(state.events.map((e) => e.seq))
  const fresh: FlagshipEvent[] = []
  const updated = new Map<number, FlagshipEvent>()
  for (const e of incoming) {
    if (seen.has(e.seq)) {
      if (e.deliveredTo) updated.set(e.seq, e)
      continue
    }
    seen.add(e.seq)
    fresh.push(e)
  }
  let changed = fresh.length > 0
  const known = updated.size === 0 ? state.events : state.events.map((e) => {
    const u = updated.get(e.seq)
    if ((u?.deliveredTo?.length ?? 0) <= (e.deliveredTo?.length ?? 0)) return e
    changed = true
    return u as FlagshipEvent
  })
  if (!changed) return state
  const events = [...known, ...fresh].sort((a, b) => a.seq - b.seq)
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

/** 面板收起后仍保留的未发送回复草稿，登记在 restartBlockers 里时使用的键前缀。 */
export const DRAFT_BLOCKER_PREFIX = 'discussion-draft:'

/** 按 drafts 重算 restartBlockers 中的草稿登记（非空白草稿各占一项），其余登记保持不变。无变化时返回原 Set。 */
export function withDraftBlockers(blockers: ReadonlySet<string>, drafts: Record<string, string>): ReadonlySet<string> {
  const next = new Set([...blockers].filter((k) => !k.startsWith(DRAFT_BLOCKER_PREFIX)))
  for (const [id, text] of Object.entries(drafts)) {
    if (text.trim() !== '') next.add(DRAFT_BLOCKER_PREFIX + id)
  }
  const same = next.size === blockers.size && [...next].every((k) => blockers.has(k))
  return same ? blockers : next
}
