import type { Task } from '@shared/types'
import { unreadReplies } from '@flagship/board-core'

/** 留言草稿在 store.drafts 里的键（与讨论 id 不冲突）。 */
export const commentDraftKey = (taskId: string): string => `comment:${taskId}`

const SEEN_KEY = 'flagship.commentSeen'

/** 已读水位的键：任务编号按项目隔离。 */
export const seenKey = (slug: string | null | undefined, taskId: string): string => `${slug ?? ''}/${taskId}`

export function loadSeen(): Record<string, number> {
  try {
    const raw = localStorage.getItem(SEEN_KEY)
    if (!raw) return {}
    const v: unknown = JSON.parse(raw)
    if (typeof v !== 'object' || v === null) return {}
    const out: Record<string, number> = {}
    for (const [k, n] of Object.entries(v)) if (typeof n === 'number') out[k] = n
    return out
  } catch {
    return {}
  }
}

export function saveSeen(seen: Record<string, number>): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen))
  } catch {
    // 存储不可用：已读水位只保留在内存
  }
}

/** 右栏任务条目上的未读回复数（该任务详情未打开期间收到的非用户留言）。 */
export const unreadBadgeCount = (t: Pick<Task, 'comments'>, seen: Record<string, number>, key: string): number => unreadReplies(t, seen[key] ?? 0)
