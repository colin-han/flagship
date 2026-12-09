import type { TaskLevel } from '../dispatchRules'
import type { PhaseStatus, TaskSchedule } from '../types'
import type { PreflightFixId } from '../projectPreflight'

/** 任务详情里对难度级别（D-40）与「需要压力段」（D-89 / TK-438）的修改：不传不变 */
export interface TaskDispatchPatch {
  level?: TaskLevel
  stressCheck?: boolean
}

/** 派单引擎对 todo 任务的等待原因（任务号 → 原因），按项目 slug 推送 */
export interface DispatchWaitsPush {
  slug: string
  waits: Record<string, string>
}

/** 任务详情里对执行时段 / notBefore 的修改：不传不变；null 清除 */
export interface TaskTimingPatch {
  schedule?: TaskSchedule | null
  /** ISO 时间 */
  notBefore?: string | null
}

/** 创建路线图阶段（TK-182）：order 缺省排最后；targetDate 为 YYYY-MM-DD */
export interface PhaseCreateInput {
  title: string
  goal?: string
  order?: number
  targetDate?: string
}

/** 修改路线图阶段：不传不变；targetDate 传空字符串清除 */
export interface PhaseUpdatePatch {
  title?: string
  goal?: string
  order?: number
  status?: PhaseStatus
  targetDate?: string
  summary?: string
  /** 完成后自动进入下一阶段（TK-233） */
  autoAdvance?: boolean
}

export interface PreflightRequest {
  repoPath: string
  mainBranch: string
  releaseBranch?: string
  worktreeRoot: string
  /** 项目名（CLAUDE.md 模板标题；预检本身不用） */
  name?: string
  /** 项目引用的模型 Profile：预检据此探测该 Profile 各槽位用到的 modelProvider（缺省 = 未引用） */
  modelProfile?: string
}
export interface ApplyFixesRequest extends PreflightRequest {
  fixes: PreflightFixId[]
  /** 创建分支的基线 */
  base?: string
}

export interface CreateProjectOptions {
  /** 主工作分支不存在且用户已确认时，从该分支创建。 */
  createMainBranchFrom?: string
  /** 由建项目助手创建（D-96 / TK-472）：用该助手的预览草案写 D-1 与首批讨论 / 任务，成功后结束助手会话 */
  setupAssistantId?: string
}
export type CreateProjectResult = { ok: true } | { ok: false; code?: string; branch?: string; message: string }

/** restart-fresh：以新会话重启（丢弃对话历史，不带 --resume；TK-129） */
export type SessionAction = 'start' | 'stop' | 'restart' | 'restart-fresh' | 'wake'
export type Unsubscribe = () => void
