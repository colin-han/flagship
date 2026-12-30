/**
 * 项目的关闭、归档与删除（TK-209 / E1）：主进程与界面共用的类型与纯函数。
 */

/** 删除项目时清理的一项：数据目录 / worktree / 分支。ok=false 表示跳过（附原因）。 */
export interface ProjectDeleteItem {
  kind: 'data' | 'worktree' | 'branch'
  target: string
  ok: boolean
  reason?: string
}

export interface ProjectDeleteReport {
  slug: string
  name: string
  items: ProjectDeleteItem[]
}

/** 删除选项：两项都默认不勾。 */
export interface ProjectDeleteOptions {
  /** 删除各 agent 的 worktree（不干净的跳过） */
  worktrees: boolean
  /** 删除已合入主工作分支的 task/* 分支（未合入的跳过） */
  branches: boolean
  /** 用户逐项确认「不要了」的子仓库风险标识（TK-665） */
  discard?: string[]
}

/** 关闭 / 归档 / 删除的结果：cancelled = 有忙碌会话时用户取消；failed = 未能停止的会话。 */
export type ProjectCloseResult = { ok: true; failed: string[] } | { ok: false; cancelled: true }

export type ProjectDeleteResult = { ok: true; report: ProjectDeleteReport; failed: string[] } | { ok: false; cancelled: true }

/** 删除前的二次确认：输入的名称与项目名一致（忽略首尾空白）才能删除。 */
export function deleteConfirmed(input: string, projectName: string): boolean {
  return input.trim() !== '' && input.trim() === projectName.trim()
}

const KIND_LABEL: Record<ProjectDeleteItem['kind'], string> = { data: '数据目录', worktree: 'worktree', branch: '分支' }

/** 结果汇总文案：已删除 / 已跳过（附原因）分组。 */
export function summarizeDelete(report: ProjectDeleteReport): { removed: string[]; skipped: string[] } {
  const removed: string[] = []
  const skipped: string[] = []
  for (const it of report.items) {
    const head = `${KIND_LABEL[it.kind]} ${it.target}`
    if (it.ok) removed.push(head)
    else skipped.push(`${head}：${it.reason ?? '未知原因'}`)
  }
  return { removed, skipped }
}

/** 项目是否已归档。 */
export function isArchived(p: { archived?: boolean }): boolean {
  return p.archived === true
}

/** 项目列表的可见项：默认隐藏已归档，showArchived 时全部显示。 */
export function visibleProjects<T extends { archived?: boolean }>(projects: readonly T[], showArchived: boolean): T[] {
  return showArchived ? [...projects] : projects.filter((p) => !isArchived(p))
}
