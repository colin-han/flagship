/**
 * 删除 worktree 会丢掉的子仓库内容（TK-665，docs/requirements/project-archive.md §12）——主进程与界面共用。
 */

export type SubRepoRiskKind = 'uncommitted' | 'commits' | 'stash' | 'detached' | 'error' | 'link' | 'special'

export interface SubRepoRisk {
  /** 按内容算出的标识：内容变了标识就变，原来的「不要了」确认随之失效 */
  id: string
  /** 要删除的 worktree 目录 */
  worktree: string
  /** 子仓库相对 worktree 的路径；扫描 worktree 本身失败时为空串 */
  repo: string
  kind: SubRepoRiskKind
  /** 文件数 / 提交数 / stash 条数；error 为 0 */
  count: number
  /** 几条示例：文件、提交说明或失败原因 */
  details: string[]
  /** 未提交的改动只打包了一部分时，已打包的文件数（count / details 只算没打包的） */
  packed?: number
  /** 内容已完整包含在打包清单里：不算会丢，只用来核对打包期间有没有再变 */
  covered?: boolean
}

export const SUB_REPO_RISK_LABEL: Record<SubRepoRiskKind, string> = {
  uncommitted: '未提交的改动',
  commits: '只存在于这一份里的提交',
  stash: '只存在于这一份里的 stash',
  detached: '不在任何分支或标签上的提交',
  error: '没能检查',
  link: '指向会删除内容的符号链接（打包的只是链接本身）',
  special: '套接字或管道（无法打包）'
}

const UNIT: Record<SubRepoRiskKind, string> = { uncommitted: '个文件', commits: '个提交', stash: '条', detached: '个提交', error: '', link: '个链接', special: '个' }

/** 一条风险的标题：`目录 › 子仓库：未提交的改动 3 个文件` */
export function subRepoRiskTitle(r: SubRepoRisk): string {
  const where = r.repo ? `${r.worktree} › ${r.repo}` : r.worktree
  const title = `${where}：${SUB_REPO_RISK_LABEL[r.kind]}${r.kind === 'error' ? '' : ` ${r.count} ${UNIT[r.kind]}`}`
  return r.packed ? `${title}没有打包（另有 ${r.packed} 个已打包）` : title
}

/** 会丢的项（去掉已完整打包的） */
export function lostRisks(risks: readonly SubRepoRisk[]): SubRepoRisk[] {
  return risks.filter((r) => !r.covered)
}

/** 会丢、且还没有被用户确认「不要了」的项 */
export function unconfirmedRisks(risks: readonly SubRepoRisk[], confirmed: readonly string[] | undefined): SubRepoRisk[] {
  const ok = new Set(confirmed ?? [])
  return lostRisks(risks).filter((r) => !ok.has(r.id))
}

export function subRepoRiskError(risks: readonly SubRepoRisk[]): string {
  return `子仓库里有删除 worktree 后会丢的内容，未删除。请先处理，或在界面上逐项确认「不要了」：\n${risks.map((r) => `- ${subRepoRiskTitle(r)}${r.details.length > 0 ? `（${r.details.join('；')}）` : ''}`).join('\n')}`
}
