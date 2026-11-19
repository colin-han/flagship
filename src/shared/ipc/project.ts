import type { PhaseStatus, TaskSchedule } from '../types'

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
}

export interface CreateProjectOptions {
  /** 主工作分支不存在且用户已确认时，从该分支创建。 */
  createMainBranchFrom?: string
}
export type CreateProjectResult = { ok: true } | { ok: false; code?: string; branch?: string; message: string }

/** restart-fresh：以新会话重启（丢弃对话历史，不带 --resume；TK-129） */
export type SessionAction = 'start' | 'stop' | 'restart' | 'restart-fresh' | 'wake'
export type Unsubscribe = () => void
