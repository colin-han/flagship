import { eventAction, type ActionSource, type EventAction } from '../../shared/eventAction'
import type { Task } from '../../shared/types'
import type { BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'

/** 时间线显示文字；识别合并结果看事件的 action（见 {@link mergedAction}）。 */
export const mergedAction = (t: Pick<Task, 'parentId'>): EventAction => ({ type: 'merge', result: 'merged', ...(t.parentId ? { intoParent: true } : {}) })

export const mergedText = (t: Pick<Task, 'id' | 'parentId'>): string => `已合并 ${t.id}${t.parentId ? `（合入父任务 ${t.parentId} 的分支）` : ''}`

/**
 * 任务刚变为 merged 的事件（记录合并结果和直接改状态都会发，且只发这一次）。
 * 事件见 BoardStore.updateTask。
 */
export const isMergedTransition = (e: ActionSource): boolean => {
  if (e.kind !== 'task_updated') return false
  const a = eventAction(e)
  return a?.type === 'task_status' && a.to === 'merged'
}

/**
 * 记录「已合并」（merge_result merged=true；TK-514 起也用于 app 在快进暂缓解除后自动完成的合并）：
 * 任务转 merged、记合并提交与审查意见，追加 merge_result 事件（app 据此通知负责人、派单）。
 */
export async function recordMerged(
  deps: { board: Pick<BoardStore, 'updateTask'>; events: Pick<EventLog, 'append'> },
  actor: string,
  input: { taskId: string; mergeCommit?: string; note?: string }
): Promise<string> {
  const { taskId, mergeCommit, note } = input
  const t = await deps.board.updateTask(taskId, actor, {
    status: 'merged',
    ...(mergeCommit ? { mergeCommit } : {}),
    conflicts: [],
    note,
    ...(note?.trim() ? { reviewNote: note.trim() } : {})
  })
  const detail = mergedText(t)
  await deps.events.append({ actor, kind: 'merge_result', ref: taskId, text: detail, action: mergedAction(t) })
  return detail
}
