import type { BoardTask as Task, TaskComment, TaskStatus } from './types'

export const USER_AUTHOR = 'user'

/** 留言开放的状态：提交合并（review）起关闭，merged / released / done / cancelled 同样关闭；被打回（rejected）重新开放。 */
const OPEN_STATUSES: ReadonlySet<TaskStatus> = new Set(['todo', 'blocked', 'in_progress', 'rejected'])

export const canComment = (status: TaskStatus): boolean => OPEN_STATUSES.has(status)

const isUser = (c: Pick<TaskComment, 'author'>): boolean => c.author === USER_AUTHOR

/** 尚未处理的用户留言：没有任何回复（replyTo 指向它）的用户留言。 */
export function unhandledUserComments(comments: readonly TaskComment[] | undefined): TaskComment[] {
  const list = comments ?? []
  const replied = new Set(list.filter((c) => !isUser(c) && !c.ack && c.replyTo !== undefined).map((c) => c.replyTo))
  return list.filter((c) => isUser(c) && !replied.has(c.n))
}

/** task_get 的"留言"部分；没有留言返回空串。 */
export function commentsText(comments: readonly TaskComment[] | undefined): string {
  const list = comments ?? []
  if (list.length === 0) return ''
  const pending = new Set(unhandledUserComments(list).map((c) => c.n))
  const lines = list.map((c) => {
    const tag = isUser(c) ? `用户${pending.has(c.n) ? '（未处理）' : ''}` : c.author
    return `#${c.n} ${c.at} · ${tag}${c.replyTo !== undefined ? `（回复 #${c.replyTo}）` : ''}：\n${c.body}`
  })
  return `## 留言\n\n${lines.join('\n\n')}`
}

/** 未读的 agent 回复：序号大于已读水位的非用户留言。 */
export function unreadReplies(task: Pick<Task, 'comments'>, seen: number): number {
  return (task.comments ?? []).filter((c) => !isUser(c) && c.n > seen).length
}

/** 最新留言序号（已读水位的取值）。 */
export const latestCommentN = (task: Pick<Task, 'comments'>): number => Math.max(0, ...(task.comments ?? []).map((c) => c.n))
