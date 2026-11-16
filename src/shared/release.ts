import type { ProjectConfig, Task } from './types'

/** 生效的发布分支：项目配置了且不同于主工作分支才算；否则 merged 直接视为已完成（不产生 released）。 */
export function effectiveReleaseBranch(cfg: Pick<ProjectConfig, 'releaseBranch' | 'mainBranch'> | undefined): string | undefined {
  const rb = cfg?.releaseBranch?.trim()
  return rb && rb !== cfg?.mainBranch ? rb : undefined
}

/** 任务在右栏任务面板中的分组。 */
export type TaskStage = 'open' | 'pending' | 'done'

/**
 * 显示规则（TK-67）：
 * - 设置了发布分支：merged = 待发布（pending），released = 已完成；
 * - 没设置：merged 直接已完成，不产生 released；
 * - done / cancelled 始终已完成，不参与发布判定。
 */
export function taskStage(t: Pick<Task, 'status'>, hasRelease: boolean): TaskStage {
  if (t.status === 'merged') return hasRelease ? 'pending' : 'done'
  if (t.status === 'released' || t.status === 'done' || t.status === 'cancelled') return 'done'
  return 'open'
}
