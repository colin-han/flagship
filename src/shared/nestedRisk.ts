/**
 * 删除 worktree 会丢掉的子仓库内容（TK-665，docs/requirements/project-archive.md §11.x）——主进程与界面共用。
 */

export type NestedRiskKind = 'uncommitted' | 'commits' | 'stash' | 'detached' | 'error'

export interface NestedRisk {
  /** 按内容算出的标识：内容变了标识就变，原来的「不要了」确认随之失效 */
  id: string
  /** 要删除的 worktree 目录 */
  worktree: string
  /** 子仓库相对 worktree 的路径；扫描 worktree 本身失败时为空串 */
  repo: string
  kind: NestedRiskKind
  /** 文件数 / 提交数 / stash 条数；error 为 0 */
  count: number
  /** 几条示例：文件、提交说明或失败原因 */
  details: string[]
}

export const NESTED_RISK_LABEL: Record<NestedRiskKind, string> = {
  uncommitted: '未提交的改动',
  commits: '只存在于这一份里的提交',
  stash: '只存在于这一份里的 stash',
  detached: '不在任何分支或标签上的提交',
  error: '没能检查'
}

const UNIT: Record<NestedRiskKind, string> = { uncommitted: '个文件', commits: '个提交', stash: '条', detached: '个提交', error: '' }

/** 一条风险的标题：`目录 › 子仓库：未提交的改动 3 个文件` */
export function nestedRiskTitle(r: NestedRisk): string {
  const where = r.repo ? `${r.worktree} › ${r.repo}` : r.worktree
  return `${where}：${NESTED_RISK_LABEL[r.kind]}${r.kind === 'error' ? '' : ` ${r.count} ${UNIT[r.kind]}`}`
}

/** 还没有被用户确认「不要了」的项 */
export function unconfirmedRisks(risks: readonly NestedRisk[], confirmed: readonly string[] | undefined): NestedRisk[] {
  const ok = new Set(confirmed ?? [])
  return risks.filter((r) => !ok.has(r.id))
}

export function nestedRiskError(risks: readonly NestedRisk[]): string {
  return `子仓库里有删除 worktree 后会丢的内容，未删除。请先处理，或在界面上逐项确认「不要了」：\n${risks.map((r) => `- ${nestedRiskTitle(r)}${r.details.length > 0 ? `（${r.details.join('；')}）` : ''}`).join('\n')}`
}
