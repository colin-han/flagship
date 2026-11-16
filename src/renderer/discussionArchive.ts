import type { Discussion, FlagshipEvent } from '@shared/types'
import { sortDiscussions } from './attention'

/** 已定论满这么久后，讨论折叠进"已归档"组（仅影响显示，不改存储）。 */
export const ARCHIVE_AFTER_MS = 5 * 60_000

/** 按最初设计"贯穿项目周期、永不归档"的 requirement 讨论。 */
export const NEVER_ARCHIVE_ID = 'D-1'

const SETTLED_TEXT = /状态变为 settled$/

/** 每个讨论最后一次变为 settled 的时间（毫秒），取自 discussion_status 事件。 */
export function settledTimes(events: readonly FlagshipEvent[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const e of events) {
    if (e.kind !== 'discussion_status' || !e.ref) continue
    const at = Date.parse(e.ts)
    if (!Number.isFinite(at)) continue
    if (SETTLED_TEXT.test(e.text)) out.set(e.ref, at)
    else out.delete(e.ref) // 之后又变回非 settled：之前的定论时间作废
  }
  return out
}

/** 进入已定论的时间：优先用状态事件；没有事件（旧数据 / 事件未加载）时退回 updatedAt。无法解析返回 NaN。 */
export function settledAtOf(d: Pick<Discussion, 'id' | 'updatedAt'>, times: ReadonlyMap<string, number>): number {
  return times.get(d.id) ?? Date.parse(d.updatedAt)
}

/** 该讨论此刻是否应归档：已定论、不是 D-1、且定论满 5 分钟。时间无法解析时不归档。 */
export function isArchived(d: Pick<Discussion, 'id' | 'status' | 'updatedAt'>, times: ReadonlyMap<string, number>, now: number): boolean {
  if (d.status !== 'settled' || d.id === NEVER_ARCHIVE_ID) return false
  const at = settledAtOf(d, times)
  return Number.isFinite(at) && now - at >= ARCHIVE_AFTER_MS
}

/**
 * 讨论拆成活跃与已归档（不修改入参）：
 * - 活跃：等待回答 / 已回答 / 讨论中，以及定论不足 5 分钟的；已定论的 D-1 始终在活跃区并置于底部；
 * - 已归档：按定论时间倒序。状态变回非 settled 的讨论自然回到活跃区。
 */
export function splitDiscussions(ds: readonly Discussion[], events: readonly FlagshipEvent[], now: number): { active: Discussion[]; archived: Discussion[] } {
  const times = settledTimes(events)
  const archived = ds.filter((d) => isArchived(d, times, now)).sort((a, b) => settledAtOf(b, times) - settledAtOf(a, times) || b.id.localeCompare(a.id))
  const rest = sortDiscussions(ds.filter((d) => !isArchived(d, times, now)))
  const pinned = rest.filter((d) => d.id === NEVER_ARCHIVE_ID && d.status === 'settled')
  return { active: [...rest.filter((d) => !pinned.includes(d)), ...pinned], archived }
}
