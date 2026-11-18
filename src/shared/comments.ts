import type { Task, TaskComment, TaskStatus } from './types'

export const USER_AUTHOR = 'user'

/** 留言开放的状态：提交合并（review）起关闭，merged / released / done / cancelled 同样关闭；被打回（rejected）重新开放。 */
const OPEN_STATUSES: ReadonlySet<TaskStatus> = new Set(['todo', 'blocked', 'claimed', 'in_progress', 'rejected'])

export const canComment = (status: TaskStatus): boolean => OPEN_STATUSES.has(status)

export const COMMENTS_CLOSED_TEXT = '已提交合并，留言已关闭'

/** 状态不允许留言时的错误文案。 */
export function commentClosedReason(id: string, status: TaskStatus): string {
  return status === 'review' ? `任务 ${id} ${COMMENTS_CLOSED_TEXT}（被打回后会重新开放）` : `任务 ${id} 已是 ${status}，留言已关闭`
}

const isUser = (c: Pick<TaskComment, 'author'>): boolean => c.author === USER_AUTHOR

/** 尚未处理的用户留言：没有任何回复（replyTo 指向它）的用户留言。 */
export function unhandledUserComments(comments: readonly TaskComment[] | undefined): TaskComment[] {
  const list = comments ?? []
  const replied = new Set(list.filter((c) => !isUser(c) && c.replyTo !== undefined).map((c) => c.replyTo))
  return list.filter((c) => isUser(c) && !replied.has(c.n))
}

const preview = (text: string, max = 60): string => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max)}…` : one
}

/** merge_request 被拒时的说明：列出未处理留言。 */
export function unhandledCommentsError(id: string, pending: readonly TaskComment[]): string {
  return `任务 ${id} 还有 ${pending.length} 条用户留言未处理，不能提交合并。请逐条用 task_comment(id, body, replyTo=序号) 回复后再 merge_request：\n${pending.map((c) => `- #${c.n}（${c.at}）：${preview(c.body)}`).join('\n')}`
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

/** 注入给负责人的用户留言通知。 */
export function userCommentMessage(id: string, c: Pick<TaskComment, 'n' | 'body'>): string {
  return `[flagship-event] 用户在 ${id} 留言（#${c.n}）：${c.body}\n（请处理并用 task_comment(id="${id}", body="…", replyTo=${c.n}) 回复，说明做了什么或为什么不做；提交 merge_request 前必须逐条回复）`
}

/** 认领时的提示：有几条未处理留言。 */
export function claimCommentHint(id: string, comments: readonly TaskComment[] | undefined): string {
  const n = unhandledUserComments(comments).length
  return n === 0 ? '' : `\n注意：${id} 有 ${n} 条未处理的用户留言，请先 task_get 阅读，开工时按留言调整，并用 task_comment(replyTo=序号) 逐条回复（提交合并前必须全部回复）。`
}

/** 用户留言的投递状态文案。 */
export const deliveredTo = (session: string): string => `已送达 ${session}`
export const DELIVERY_PENDING = '待认领后送达'

/** 未读的 agent 回复：序号大于已读水位的非用户留言。 */
export function unreadReplies(task: Pick<Task, 'comments'>, seen: number): number {
  return (task.comments ?? []).filter((c) => !isUser(c) && c.n > seen).length
}

/** 最新留言序号（已读水位的取值）。 */
export const latestCommentN = (task: Pick<Task, 'comments'>): number => Math.max(0, ...(task.comments ?? []).map((c) => c.n))
