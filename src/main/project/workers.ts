import { DEFAULT_WORKER_RE } from '../../shared/roles'
import type { WorkerTier } from '../../shared/dispatchRules'
import type { ModelSlot } from '../../shared/modelProfiles'
import type { SessionConfig, Task, TaskStatus, WorkerDisabled } from '../../shared/types'

/** 默认命名 `worker-N` 的角色。 */
export const WORKER_ROLE_RE = DEFAULT_WORKER_RE

export interface SessionPatch {
  model?: string
  modelProvider?: string
  /** worker 模型档位；null = 清除（回到按模型自动推断） */
  tier?: WorkerTier | null
  /** context 上限（tokens）；null = 清除（不限制） */
  contextLimit?: number | null
  /** 临时禁用（TK-215）；null = 启用（清除） */
  disabled?: WorkerDisabled | null
  /** 绑定的模型 Profile 槽位（TK-278）；null = 写死模型（清除绑定） */
  profileSlot?: ModelSlot | null
  /** 显示名（D-56）：只有带编号的会话可改；调用方负责校验唯一 */
  displayName?: string
}

/** 把修改应用到会话配置（不修改入参）：tier 为 null 则移除该字段。 */
export function applySessionPatch(s: SessionConfig, patch: SessionPatch): SessionConfig {
  const next: SessionConfig = {
    ...s,
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.modelProvider !== undefined ? { modelProvider: patch.modelProvider } : {})
  }
  if (patch.tier === null) delete next.tier
  else if (patch.tier !== undefined) next.tier = patch.tier
  if (patch.contextLimit === null) delete next.contextLimit
  else if (patch.contextLimit !== undefined) next.contextLimit = patch.contextLimit
  if (patch.disabled === null) delete next.disabled
  else if (patch.disabled !== undefined) next.disabled = patch.disabled
  if (patch.profileSlot === null) delete next.profileSlot
  else if (patch.profileSlot !== undefined) next.profileSlot = patch.profileSlot
  if (patch.displayName !== undefined) next.displayName = patch.displayName
  return next
}

/** 有这些状态任务的 worker 不能删除。 */
export const UNFINISHED_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(['in_progress', 'review', 'rejected'])

/** 该会话名名下尚未完成的任务（执行中 / 待审查 / 被打回）。 */
export function unfinishedTasksOf(tasks: readonly Task[], sessionName: string): Task[] {
  return tasks.filter((t) => t.assignee === sessionName && UNFINISHED_TASK_STATUSES.has(t.status))
}
