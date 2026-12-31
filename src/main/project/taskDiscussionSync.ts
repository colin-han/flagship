import { eventAction, type ActionSource } from '../../shared/eventAction'
import { formatMinute, linkedDiscussionIds, parseDiscussionBody, type DiscussionEntry } from '@flagship/board-core'
import type { Discussion, Task } from '../../shared/types'

/**
 * 任务 → 讨论的反向同步（本机看板 D-10 / TK-62）。与「讨论 → 任务」方向（D-95，`discussionTaskSync.ts`）对称：
 *
 * | 关联讨论的状态 | 谁把结果写进讨论 | 何时 | Architect |
 * |---|---|---|---|
 * | 开着的（needs-user / answered / discussing） | 做任务的负责人 | 请求合并或标记完成**之前**，app 把关 | 不叫醒 |
 * | 已定论或已关闭（settled / closed） | Architect | 任务合并或标记完成**之后**，app 叫醒 | 叫醒 |
 *
 * - **把关**（`TaskDiscussionSync.assertAssigneeReplied`）：任务关联着开着的讨论、而负责人自接手以来没在其中任何一条里回复过，就拒绝；
 * - **不往讨论里写消息**（D-137）：合并 / 标记完成本来就有一条事件，讨论详情会显示关联任务的事件；
 * - **叫醒 Architect**：同一次完成里，任务关联着已定论 / 已关闭的讨论时给 Architect 发一条消息（列出全部这样的讨论号），同一个任务的同一个终态只发一次；
 *   负责人就是 Architect、或项目没有 Architect 会话时不发。被取消、被打回的任务什么都不做。
 */

/** 开着的讨论：还需要有人接着谈的。 */
export const OPEN_DISCUSSION_STATUSES: readonly Discussion['status'][] = ['needs-user', 'answered', 'discussing']
/** 已定论 / 已关闭的讨论：任务完成后由 Architect 回讨论里说一声执行结果。 */
export const FINISHED_DISCUSSION_STATUSES: readonly Discussion['status'][] = ['settled', 'closed']

const isOpenDiscussion = (status: Discussion['status']): boolean => OPEN_DISCUSSION_STATUSES.includes(status)
const isFinishedDiscussion = (status: Discussion['status']): boolean => FINISHED_DISCUSSION_STATUSES.includes(status)

/** 把关的入口：拒绝信息里据此写该做完哪一步再来。 */
export type FinishAction = 'merge_request' | 'task_update'

/** 终态：已合并（merge_result merged=true）/ 已标记完成（task_update status=done）。 */
export type FinishKind = 'merged' | 'done'

const FINISH_LABEL: Record<FinishKind, string> = { merged: '已合并', done: '已标记完成' }

/** 一句话说明任务到了哪个终态。 */
export const finishRecord = (t: Pick<Task, 'id' | 'title'> & Partial<Pick<Task, 'parentId'>>, kind: FinishKind): string => `${t.id}《${t.title}》${FINISH_LABEL[kind]}${kind === 'merged' && t.parentId ? `（合入父任务 ${t.parentId} 的分支，还没进主工作分支）` : ''}`

/** 讨论记录里的全部条目（正文格式异常、没有记录区时为空）。 */
export const entriesOf = (d: Pick<Discussion, 'body'>): DiscussionEntry[] => parseDiscussionBody(d.body)?.entries ?? []

/** 负责人自 since（ISO）以来有没有在这条讨论里回复过。记录条目的时间精确到分钟，同一分钟内的回复也算。 */
export function assigneeRepliedSince(d: Pick<Discussion, 'body'>, assignee: string | undefined, since: string): boolean {
  if (!assignee) return false
  const from = formatMinute(new Date(since))
  return entriesOf(d).some((e) => e.author === assignee && e.at >= from)
}

type DiscussionLite = Pick<Discussion, 'id' | 'status'>

/** 任务关联的讨论里开着的那些（保持任务的关联顺序；已不存在的讨论跳过）。 */
export function openLinkedDiscussions(t: Pick<Task, 'discussions' | 'blockedOn'>, discussions: readonly DiscussionLite[]): string[] {
  return linkedDiscussionIds(t).filter((id) => discussions.some((d) => d.id === id && isOpenDiscussion(d.status)))
}

/** 关联的已定论 / 已关闭的讨论号（保持任务的关联顺序）。 */
export function finishedLinkedDiscussions(t: Pick<Task, 'discussions' | 'blockedOn'>, discussions: readonly DiscussionLite[]): string[] {
  return linkedDiscussionIds(t).filter((id) => discussions.some((d) => d.id === id && isFinishedDiscussion(d.status)))
}

/** 把关没过时的提示：负责人不看提示词也知道该怎么做。 */
export function discussionGateError(taskId: string, open: readonly string[], action: FinishAction, assignee?: string): string {
  const next = action === 'merge_request' ? '再 merge_request' : '再 task_update(status="done")'
  return (
    `${taskId} 关联着开着的讨论 ${open.join('、')}，但${assignee === undefined ? '任务还没有负责人，也没有人在里面' : `任务负责人 ${assignee} `}回复过。` +
    `请先用 discussion_reply(${open[0] ?? ''}, …) 写明结果（调研类：结论摘要、调研文档路径、需要用户决定的事项；其他：一句话说明做了什么；不要改讨论状态、不改主题），${next}。` +
    `在任意一条开着的关联讨论里回复过即可`
  )
}

/** 给 Architect 的那条消息（每个任务只发一条，列出全部已定论 / 已关闭的关联讨论）。 */
export const architectFinishMessage = (t: Pick<Task, 'id' | 'title'> & Partial<Pick<Task, 'parentId'>>, kind: FinishKind, finished: readonly string[]): string =>
  `[flagship-event] ${finishRecord(t, kind)}：它关联的讨论 ${finished.join('、')} 已定论或已关闭。请在每条讨论里用 discussion_reply 回一句执行结果（不改变讨论状态、不改主题）。`

/** 这条看板事件对应哪个终态：merge_result → merged（打回的由任务状态排除）；task_updated 只认状态迁入 done 的那一次（给已完成任务追加进展不算）。 */
export function finishKindOfEvent(e: ActionSource): FinishKind | undefined {
  if (e.kind === 'merge_result') return 'merged'
  if (e.kind !== 'task_updated') return undefined
  const a = eventAction(e)
  return a?.type === 'task_status' && a.to === 'done' ? 'done' : undefined
}

export interface TaskDiscussionSyncDeps {
  board: {
    listDiscussions(): Promise<Discussion[]>
  }
  /** Architect 的会话名（没有返回 undefined） */
  architect: () => string | undefined
  /** 唤醒休眠会话（醒着时无事发生） */
  wake: (session: string) => void
  /** 投递一条 app 事件：忙碌时排队到空闲再写，同 key 排队中不重复 */
  enqueue: (session: string, key: string, text: string) => void
  log: (msg: string) => void
}

export class TaskDiscussionSync {
  /** 已处理过的「任务:终态」：同一个终态的事件重复到来时不再叫醒 */
  private readonly handled = new Set<string>()

  constructor(private readonly deps: TaskDiscussionSyncDeps) {}

  /**
   * 把关（开着的讨论）：任务负责人自接手（dispatchedAt，没有用 createdAt）以来，没在任何一条开着的关联讨论里回复过就抛错。
   * 没有关联的开着的讨论时通过（Architect 自己执行的任务同样适用）。调用方在 merge_request 与 task_update(status="done") 里、改状态之前调用。
   */
  async assertAssigneeReplied(
    task: Pick<Task, 'id' | 'discussions' | 'blockedOn' | 'assignee' | 'dispatchedAt' | 'createdAt'>,
    action: FinishAction
  ): Promise<void> {
    const discussions = await this.deps.board.listDiscussions()
    const open = openLinkedDiscussions(task, discussions)
    if (open.length === 0) return
    const since = task.dispatchedAt ?? task.createdAt
    const replied = discussions.some((d) => open.includes(d.id) && assigneeRepliedSince(d, task.assignee, since))
    if (!replied) throw new Error(discussionGateError(task.id, open, action, task.assignee))
  }

  /**
   * 任务合并 / 标记完成之后：关联着已定论 / 已关闭的讨论时叫醒 Architect。
   * 任务当前不在 kind 对应的终态（被打回、被取消……）时什么都不做。返回收到通知的会话。
   */
  async onFinished(task: Pick<Task, 'id' | 'title' | 'status' | 'assignee' | 'discussions' | 'blockedOn'> & Partial<Pick<Task, 'parentId'>>, kind: FinishKind): Promise<string[]> {
    const key = `${task.id}:${kind}`
    if (task.status !== kind || this.handled.has(key)) return []
    this.handled.add(key)
    const finished = finishedLinkedDiscussions(task, await this.deps.board.listDiscussions())
    const architect = this.deps.architect()
    if (finished.length === 0 || architect === undefined || architect === task.assignee) return []
    this.deps.wake(architect)
    this.deps.enqueue(architect, `task-discussion-finish:${key}`, architectFinishMessage(task, kind, finished))
    this.deps.log(`[任务同步] ${task.id}（${FINISH_LABEL[kind]}）→ 通知 ${architect}：${finished.join('、')}`)
    return [architect]
  }
}
