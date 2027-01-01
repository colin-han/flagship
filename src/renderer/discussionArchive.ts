import { eventAction } from '@shared/eventAction'
import type { Discussion, FlagshipEvent } from '@shared/types'
import { ARCHIVE_KIND_FILTERS, discussionKindOf, kindsShownBy, type ArchiveKindFilter } from '@flagship/board-core'
import { sortDiscussions } from './attention'

/** 已定论满这么久后，话题折叠进"已归档"组（仅影响显示，不改存储）。TK-439：由 5 分钟延长为 20 分钟，避免还没聊完的话题过快找不到。 */
export const ARCHIVE_AFTER_MS = 20 * 60_000

/** 每个话题最后一次变为 settled 的时间（毫秒），取自 discussion_status 事件。 */
export function settledTimes(events: readonly FlagshipEvent[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const e of events) {
    if (e.kind !== 'discussion_status' || !e.ref) continue
    const at = Date.parse(e.ts)
    if (!Number.isFinite(at)) continue
    const a = eventAction(e)
    if (a?.type === 'discussion_status' && a.to === 'settled') out.set(e.ref, at)
    else out.delete(e.ref) // 之后又变回非 settled：之前的定论时间作废
  }
  return out
}

/** 进入已定论的时间：优先用状态事件；没有事件（旧数据 / 事件未加载）时退回 updatedAt。无法解析返回 NaN。 */
export function settledAtOf(d: Pick<Discussion, 'id' | 'updatedAt'>, times: ReadonlyMap<string, number>): number {
  return times.get(d.id) ?? Date.parse(d.updatedAt)
}

/** 该话题此刻是否应归档：未被 Pin，且已关闭（closed，立即）或已定论且定论满 ARCHIVE_AFTER_MS（20 分钟）（Pin 优先于一切；D-1 与其他话题一视同仁）。时间无法解析时不归档。 */
export function isArchived(d: Pick<Discussion, 'id' | 'status' | 'updatedAt' | 'pinned' | 'quick' | 'repoPath' | 'review'>, times: ReadonlyMap<string, number>, now: number): boolean {
  if (d.pinned) return false
  // 已关闭（作废，TK-469）：不再讨论，立即归入同一组，不等 20 分钟
  if (d.status === 'closed') return true
  if (d.status !== 'settled') return false
  // 「确认」类（D-98）：定论即归档，不等 20 分钟
  if (discussionKindOf(d) === 'quick') return true
  const at = settledAtOf(d, times)
  return Number.isFinite(at) && now - at >= ARCHIVE_AFTER_MS
}

/** 归档区按类别筛选（D-98）：filter 缺省 = 文档 + 讨论 + 审查（确认收起）。 */
export function filterArchived(archived: readonly Discussion[], filter: ArchiveKindFilter | undefined): Discussion[] {
  const shown = kindsShownBy(filter)
  return archived.filter((d) => shown.includes(discussionKindOf(d)))
}

const archiveFilterKey = (slug: string): string => `flagship.rightPanel.archiveKind:${slug}`

/** 读某项目记住的归档筛选；没有 / 无效 / 存储抛错返回 undefined（= 默认「文档 + 讨论 + 审查」）。 */
export function loadArchiveFilterFor(storage: Pick<Storage, 'getItem'>, slug: string): ArchiveKindFilter | undefined {
  try {
    const v = storage.getItem(archiveFilterKey(slug))
    return ARCHIVE_KIND_FILTERS.find((f) => f === v)
  } catch {
    return undefined
  }
}

export function saveArchiveFilterFor(storage: Pick<Storage, 'setItem'>, slug: string, filter: ArchiveKindFilter): void {
  try {
    storage.setItem(archiveFilterKey(slug), filter)
  } catch {
    // 存储不可用时筛选仅在本次运行内有效。
  }
}
/** 被 Pin 的话题最后活动满这么久后折入「收藏」（TK-474）。 */
export const FAVORITE_AFTER_MS = 24 * 60 * 60_000

/**
 * 该 Pin 的话题此刻是否折入「收藏」（TK-474）：被 Pin、不是等待回答，且最后活动（updatedAt：agent / 用户回复、表单作答、状态与主题更新都会刷新；Pin 本身不刷新）距今满 FAVORITE_AFTER_MS。
 * 等待回答（needs-user）立即留在置顶区，不等 24 小时；时间无法解析时不折入。
 */
export function isFavorite(d: Pick<Discussion, 'status' | 'updatedAt' | 'pinned'>, now: number): boolean {
  if (!d.pinned || d.status === 'needs-user') return false
  const at = Date.parse(d.updatedAt)
  return Number.isFinite(at) && now - at >= FAVORITE_AFTER_MS
}

/**
 * 话题拆成活跃、已归档与收藏（不修改入参）：
 * - 活跃：被 Pin 的置顶（Pin 之间按更新时间倒序），其后是等待回答 / 已回答 / 讨论中，以及定论不足 ARCHIVE_AFTER_MS（20 分钟）的；
 * - 已归档：按定论时间倒序。状态变回非 settled 的话题自然回到活跃区；
 * - 收藏：Pin 的话题久未更新（{@link isFavorite}），按最后活动时间倒序，显示在话题组头的「收藏」入口里，不进活跃区也不进已归档。
 */
export function splitDiscussions(ds: readonly Discussion[], events: readonly FlagshipEvent[], now: number): { active: Discussion[]; archived: Discussion[]; favorites: Discussion[] } {
  const times = settledTimes(events)
  const archived = ds.filter((d) => isArchived(d, times, now)).sort((a, b) => settledAtOf(b, times) - settledAtOf(a, times) || b.id.localeCompare(a.id))
  const favorites = ds.filter((d) => isFavorite(d, now)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  const live = ds.filter((d) => !isArchived(d, times, now) && !isFavorite(d, now))
  const pinned = live.filter((d) => d.pinned).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))
  const active = [...pinned, ...sortDiscussions(live.filter((d) => !d.pinned))]
  return { active, archived, favorites }
}

/**
 * "下一个问题"（TK-112）：在右栏显示顺序（active：Pin 置顶 + 现有排序）的 needs-user 话题里，
 * 取当前话题之后的第一个，到末尾回到第一个；当前不是 needs-user 时取第一个；没有其他则 undefined。
 */
export function nextQuestionId(active: readonly Pick<Discussion, 'id' | 'status'>[], currentId: string): string | undefined {
  const asks = active.filter((d) => d.status === 'needs-user')
  const others = asks.filter((d) => d.id !== currentId)
  if (others.length === 0) return undefined
  const cur = active.findIndex((d) => d.id === currentId)
  if (cur < 0) return others[0]?.id
  const after = active.slice(cur + 1).find((d) => d.status === 'needs-user')
  return (after ?? others[0])?.id
}

/** 快捷键 Cmd+Shift+↓（Mac 用 ⌘，其他平台兼容 Ctrl）。 */
export function isNextQuestionKey(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>): boolean {
  return e.key === 'ArrowDown' && e.shiftKey && !e.altKey && (e.metaKey || e.ctrlKey)
}

/**
 * "上一个问题"（TK-287，与 {@link nextQuestionId} 对称）：在右栏显示顺序里，取当前话题之前的第一个 needs-user（向前找），
 * 到开头时回到最后一个；当前话题不是 needs-user 时直接取最后一个；除当前外没有 needs-user 时 undefined。
 */
export function prevQuestionId(active: readonly Pick<Discussion, 'id' | 'status'>[], currentId: string): string | undefined {
  const others = active.filter((d) => d.status === 'needs-user' && d.id !== currentId)
  const last = others[others.length - 1]?.id
  if (others.length === 0) return undefined
  const cur = active.findIndex((d) => d.id === currentId)
  if (cur < 0 || active[cur]?.status !== 'needs-user') return last
  const before = active.slice(0, cur).filter((d) => d.status === 'needs-user').pop()
  return (before ?? others[others.length - 1])?.id
}

/** 快捷键 Cmd+Shift+↑（Mac 用 ⌘，其他平台兼容 Ctrl），与 {@link isNextQuestionKey} 对称。 */
export function isPrevQuestionKey(e: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>): boolean {
  return e.key === 'ArrowUp' && e.shiftKey && !e.altKey && (e.metaKey || e.ctrlKey)
}
