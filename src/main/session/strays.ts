import type { AgentListEntry, StrayInfo } from '../../shared/types'

/** 同名的存活会话里哪个是受管的、哪些是游离的。 */
export interface NameMatch {
  managed?: AgentListEntry
  strays: AgentListEntry[]
}

/**
 * 在存活会话里按名称找受管会话：id 等于 knownIds（内存里的 bgId、sessions.json 记录的 bgId）之一的就是受管的；
 * 都不匹配时（比如受管会话刚被外部重启）取第一个作为受管会话（沿用原来的"关联同名存活会话"行为）。
 * 同名的其余存活会话都是游离会话。只统计后台会话（交互会话 / 其他名称不算）。
 */
export function matchByName(alive: readonly AgentListEntry[], name: string, knownIds: ReadonlyArray<string | undefined>): NameMatch {
  const same = alive.filter((a) => a.name === name && a.kind === 'background')
  if (same.length === 0) return { strays: [] }
  const ids = knownIds.filter((x): x is string => x !== undefined)
  const managed = same.find((a) => ids.includes(a.id)) ?? same[0]
  return { managed, strays: same.filter((a) => a.id !== managed.id) }
}

export function toStrayInfo(a: AgentListEntry): StrayInfo {
  return { id: a.id, cwd: a.cwd, ...(a.status ? { status: a.status } : {}), ...(a.startedAt !== undefined ? { startedAt: a.startedAt } : {}) }
}
