import { branchPlanText, isBranchProblem, type RepoBranchCheck } from '@shared/repoBranch'
import type { PreflightItem } from '@shared/projectPreflight'
import type { SubRepoConfig } from '@shared/subRepos'

/** 表单里的一个子仓库（创建页和项目设置共用） */
export interface SubRepoForm {
  path: string
  /** 手工添加的，可以移除 */
  manual: boolean
  /** 检查命令，每行一条 */
  checks: string
  /** 明确选了不需要检查 */
  noChecks: boolean
  landing: 'merge' | 'rebase'
  /** 用哪个远端；空 = origin */
  remote: string
}

export const newSubRepoForm = (path: string, manual: boolean): SubRepoForm => ({ path, manual, checks: '', noChecks: false, landing: 'merge', remote: '' })

export const subReposFormOf = (list: readonly SubRepoConfig[] | undefined): SubRepoForm[] =>
  (list ?? []).map((r) => ({ path: r.path, manual: r.manual === true, checks: Array.isArray(r.checks) ? r.checks.join('\n') : '', noChecks: r.checks === 'none', landing: r.landing ?? 'merge', remote: r.remote ?? '' }))

/** 表单 → 配置（还没规整；规则由 normalizeSubRepos 校验） */
export const subReposOfForm = (list: readonly SubRepoForm[]): SubRepoConfig[] =>
  list.map((f) => ({
    path: f.path,
    ...(f.manual ? { manual: true as const } : {}),
    ...(f.noChecks ? { checks: 'none' as const } : f.checks.trim() !== '' ? { checks: f.checks.split('\n') } : {}),
    ...(f.landing === 'rebase' ? { landing: 'rebase' as const } : {}),
    ...(f.remote !== '' ? { remote: f.remote } : {})
  }))

export const sortSubRepos = (list: readonly SubRepoForm[]): SubRepoForm[] => [...list].sort((a, b) => (a.path < b.path ? -1 : 1))

/** 折叠时显示的一句话 */
export function subRepoOptionsText(f: SubRepoForm): string {
  const n = f.checks.split('\n').filter((l) => l.trim() !== '').length
  return `${f.noChecks ? '不需要检查' : n > 0 ? `检查命令 ${n} 条` : '检查命令还没设置'} · ${f.landing === 'rebase' ? '变基合入' : '合并提交'}`
}

/** 重新扫描等操作马上改了配置：把没保存的修改接到新配置上。 */
export function rebaseSubRepos(form: readonly SubRepoForm[], prev: readonly SubRepoConfig[] | undefined, next: readonly SubRepoConfig[] | undefined): SubRepoForm[] {
  const before = subReposFormOf(prev)
  const after = subReposFormOf(next)
  const out: SubRepoForm[] = []
  for (const now of after) {
    const old = before.find((r) => r.path === now.path)
    const mine = form.find((r) => r.path === now.path)
    // 手工添加的已在表单里去掉、还没保存
    if (old && !mine) continue
    if (!mine) out.push(now)
    else {
      const checksEdited = old !== undefined && (mine.checks !== old.checks || mine.noChecks !== old.noChecks)
      out.push({ ...now, ...(checksEdited ? { checks: mine.checks, noChecks: mine.noChecks } : {}), ...(old !== undefined && mine.landing !== old.landing ? { landing: mine.landing } : {}) })
    }
  }
  // 刚添加、还没保存的
  for (const mine of form) if (mine.manual && !before.some((r) => r.path === mine.path) && !after.some((r) => r.path === mine.path)) out.push(mine)
  return sortSubRepos(out)
}

/**
 * 预检里「主工作分支」一项只看了本地，按远端检查的结果改写：远端已有的不用新建；还没查完、连不上时不能提议新建。
 * check 为空 = 正在查。
 */
export function withRemoteCheck(items: PreflightItem[], check: RepoBranchCheck | undefined): PreflightItem[] {
  return items.map((i) => {
    if (i.id !== 'mainBranch' || i.level === 'ok' || check?.state === 'none') return i
    const rest = { ...i }
    delete rest.fix
    delete rest.alternatives
    delete rest.detail
    if (check === undefined) return { ...rest, level: 'warn', title: `${i.title}（本地）`, detail: '正在查远端有没有它' }
    if (isBranchProblem(check, false)) return { ...rest, title: `${i.title}（本地）`, detail: branchPlanText(check, false) }
    return { ...rest, level: 'ok', title: check.state === 'use-remote' ? `主工作分支 ${check.branch} 在 ${check.remote ?? '远端'} 上，创建项目时拉取下来` : `主工作分支 ${check.branch} 存在` }
  })
}

/** 主仓库的工作分支有问题时挡住创建；子仓库的只列出 */
export const mainBranchBlock = (check: RepoBranchCheck | undefined): string | null => (check && isBranchProblem(check, false) ? '主仓库的工作分支要先处理，见「远端的工作分支」' : null)
