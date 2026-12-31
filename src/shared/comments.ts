import { unhandledUserComments } from '@flagship/board-core'
import type { TaskComment, TaskStatus } from './types'
import { FLAGSHIP_EVENT } from './messagePrefix'

// 留言的通用规则（可留言的状态、未处理留言、留言文本、已读水位）在看板核心包（D-108 M0）；
// 这里只留与 Flagship 合并流程 / 会话投递相关的文案。

export const COMMENTS_CLOSED_TEXT = '已请求合并，留言已关闭'

/** 状态不允许留言时的错误文案。 */
export function commentClosedReason(id: string, status: TaskStatus): string {
  return status === 'review' ? `任务 ${id} ${COMMENTS_CLOSED_TEXT}（被打回后会重新开放）` : `任务 ${id} 已是 ${status}，留言已关闭`
}

const preview = (text: string, max = 60): string => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max)}…` : one
}

/** merge_request 被拒时的说明：列出未处理留言。 */
export function unhandledCommentsError(id: string, pending: readonly TaskComment[]): string {
  return `任务 ${id} 还有 ${pending.length} 条用户留言未处理，不能请求合并。请逐条用 task_comment(id, body, replyTo=序号) 回复后再 merge_request：\n${pending.map((c) => `- #${c.n}（${c.at}）：${preview(c.body)}`).join('\n')}`
}

/** 注入给负责人的用户留言通知。 */
export function userCommentMessage(id: string, c: Pick<TaskComment, 'n' | 'body'>): string {
  return `${FLAGSHIP_EVENT} 用户在 ${id} 留言（#${c.n}）：${c.body}\n（请处理并用 task_comment(id="${id}", body="…", replyTo=${c.n}) 回复，说明做了什么或为什么不做；提交 merge_request 前必须逐条回复）`
}

/** 注入给 Architect 的未分配任务留言通知（TK-508）：任务没有负责人，由 Architect 先处理。 */
export function unassignedCommentMessage(id: string, status: TaskStatus, c: Pick<TaskComment, 'n' | 'body'>): string {
  return `${FLAGSHIP_EVENT} 用户在未分配任务 ${id}（${status}）上留言（#${c.n}）：${c.body}\n（这个任务还没有负责人，请你处理：先 task_get 读全文，用 task_comment(id="${id}", body="…", replyTo=${c.n}) 回复用户；需要改范围就 task_update 改正文 / 优先级 / 级别，对 worker 有要求就写进 note。不回复的话，之后 worker merge_request 会因为有未回复的留言被拒）`
}

/** 接受任务时的提示：有几条未处理留言。 */
export function claimCommentHint(id: string, comments: readonly TaskComment[] | undefined, deliveredElsewhere: ReadonlySet<string> = new Set()): string {
  // 已经送达 Architect 的留言（TK-508）由 Architect 回复，接受任务时不再提示
  const n = unhandledUserComments(comments).filter((c) => !deliveredElsewhere.has(c.delivery ?? '')).length
  return n === 0 ? '' : `\n注意：${id} 有 ${n} 条未处理的用户留言，请先 task_get 阅读，开工时按留言调整，并用 task_comment(replyTo=序号) 逐条回复（请求合并前必须全部回复）。`
}

/** 用户留言的投递状态文案。 */
export const deliveredTo = (session: string): string => `已送达 ${session}`
export const DELIVERY_PENDING = '待接受任务后送达'
/** 改名前写进任务留言的同一状态：已有数据不改写，读取时两种都认。 */
const LEGACY_DELIVERY_PENDING = '待认领后送达'
export const isDeliveryPending = (delivery: string | undefined): boolean => delivery === DELIVERY_PENDING || delivery === LEGACY_DELIVERY_PENDING
