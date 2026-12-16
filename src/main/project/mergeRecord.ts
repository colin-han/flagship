import type { BoardStore } from '../store/boardStore'
import type { EventLog } from '../store/eventLog'

/**
 * 记录「已合并」（merge_result merged=true；TK-514 起也用于 app 在快进暂缓解除后自动完成的合并）：
 * 任务转 merged、记合并提交与审查意见，追加 merge_result 事件（app 据此通知负责人、处理压力段与派单）。
 */
export async function recordMerged(
  deps: { board: Pick<BoardStore, 'updateTask'>; events: Pick<EventLog, 'append'> },
  actor: string,
  input: { taskId: string; mergeCommit?: string; note?: string }
): Promise<string> {
  const { taskId, mergeCommit, note } = input
  await deps.board.updateTask(taskId, actor, {
    status: 'merged',
    ...(mergeCommit ? { mergeCommit } : {}),
    conflicts: [],
    note,
    ...(note?.trim() ? { reviewNote: note.trim() } : {})
  })
  const detail = `已合并 ${taskId}`
  await deps.events.append({ actor, kind: 'merge_result', ref: taskId, text: detail })
  return detail
}
