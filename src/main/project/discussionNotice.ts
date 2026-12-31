import type { Discussion } from '../../shared/types'
import { isAppActor } from '../../shared/actors'
import { inputKey } from './directInput'
import type { MessageKind } from './delivery'
import { FLAGSHIP_EVENT, inputPrefix } from '../../shared/messagePrefix'

/**
 * 用户回复讨论 / 讨论停在 answered 的提醒由 app 直接投递给订阅者（D-84 q1，TK-426），triage 不再中转。
 * 收件人 = 订阅者里真实存在的会话（用户、app 事件 actor、已不存在的会话名跳过；triage 不处理讨论，也跳过）；
 * 一个也没有（没人订阅 / 订阅者都不是会话）就回退为 architect。
 */
export function discussionRecipients(d: Pick<Discussion, 'subscribers'>, sessionNames: Readonly<Record<string, string>>): string[] {
  const live = new Set(Object.entries(sessionNames).filter(([role]) => role !== 'triage').map(([, name]) => name))
  const subs = [...new Set(d.subscribers)].filter((s) => s !== 'user' && !isAppActor(s) && live.has(s))
  if (subs.length > 0) return subs
  const architect = sessionNames['architect']
  return architect ? [architect] : []
}

/** 用户回复讨论（含提问表单作答，body 是组装好的逐题答案）。 */
export const discussionRepliedMessage = (d: Pick<Discussion, 'id' | 'title'>, replyBody: string): string => `${FLAGSHIP_EVENT} 用户回复了 ${d.id}《${d.title}》。回复内容：\n${replyBody}`

/** 兜底提醒：讨论停在"已回答"太久、订阅者没有后续动作（不改状态，只提醒）。 */
export const discussionAnsweredReminderMessage = (d: Pick<Discussion, 'id' | 'title'>, minutes: number): string =>
  `${FLAGSHIP_EVENT} 提醒：${d.id}《${d.title}》用户已回答超过 ${minutes} 分钟，仍停在"已回答"。请处理并更新状态——没有后续问题改 settled，还需用户回答用 needs-user，需会话间继续讨论用 discussing。`

/** needs-user 等用户回答超过阈值：只提醒 architect（每个讨论一次，TK-469）。 */
export const discussionNeedsUserStaleMessage = (d: Pick<Discussion, 'id' | 'title'>, days: number): string =>
  `${FLAGSHIP_EVENT} 提醒：${d.id}《${d.title}》已停在"等待回答"超过 ${days} 天，用户还没有回复。请二选一：到用户那里再催一次（message_to_user / 在讨论里 @ 用户），或该议题已过时 → discussion_reply(id, body=原因, status="closed") 关闭（作废，不要硬标 settled）。`

/** 讨论被关闭：通知 architect（带原因与受影响的挂起任务，TK-469）。 */
export const discussionClosedMessage = (id: string, reason: string, taskIds: readonly string[]): string =>
  `${FLAGSHIP_EVENT} ${id} 已被关闭（作废）：${reason}${taskIds.length > 0 ? `\n正在等它的挂起任务：${taskIds.join('、')}——它们不会自动解除（已追加备注），请决定改等待条件、解除挂起或取消。` : ''}`

export interface DiscussionNoticeDeps {
  sessionNames: Readonly<Record<string, string>>
  /** 按消息类别投递（delivery.ts） */
  deliver: (sessionName: string, key: string, text: string, kind: MessageKind) => void
}

/** 用户回复了讨论（seq = 这条回复的编号）：首行带 `[input #n]`，投递给每个订阅者会话（没有可用订阅者回退 architect），返回收件会话名。triage 不再收到这类事件。
 * 按用户消息处理：忙碌时也立即写出并落盘（D-132，TK-582）。 */
export function dispatchDiscussionReplied(deps: DiscussionNoticeDeps, d: Pick<Discussion, 'id' | 'title' | 'subscribers'>, body: string, seq: number): string[] {
  const to = discussionRecipients(d, deps.sessionNames)
  for (const name of to) deps.deliver(name, inputKey(seq), `${inputPrefix(seq)}\n${discussionRepliedMessage(d, body)}`, 'user')
  return to
}

/** 讨论停在 answered 超时的提醒：同样直接发给订阅者（回退 architect）。 */
export function dispatchAnsweredReminder(deps: DiscussionNoticeDeps, d: Pick<Discussion, 'id' | 'title' | 'subscribers'>, minutes: number): string[] {
  const to = discussionRecipients(d, deps.sessionNames)
  for (const name of to) deps.deliver(name, `discussion-answered:${d.id}`, discussionAnsweredReminderMessage(d, minutes), 'reminder')
  return to
}
