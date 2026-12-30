import type { SubRepoCandidate, SubRepoConfig } from '@shared/subRepos'

/** 设置表单里登记的一个子仓库；branch 为空 = 与主工作分支同名 */
export interface SubRepoForm {
  path: string
  branch: string
}

export const subReposFormOf = (list: readonly SubRepoConfig[] | undefined): SubRepoForm[] => (list ?? []).map((r) => ({ path: r.path, branch: r.branch ?? '' }))

export interface SubRepoRow extends SubRepoForm {
  registered: boolean
  foundIn: string[]
}

/** 已登记的和扫描到的合成一张表，按路径排序 */
export function subRepoRows(value: readonly SubRepoForm[], found: readonly SubRepoCandidate[] | undefined): SubRepoRow[] {
  const at = new Map((found ?? []).map((f) => [f.path, f.foundIn]))
  const rows = value.map((v): SubRepoRow => ({ ...v, registered: true, foundIn: at.get(v.path) ?? [] }))
  for (const f of found ?? []) if (!value.some((v) => v.path === f.path)) rows.push({ path: f.path, branch: '', registered: false, foundIn: f.foundIn })
  return rows.sort((a, b) => (a.path < b.path ? -1 : 1))
}

export const toggleSubRepo = (value: readonly SubRepoForm[], path: string, on: boolean): SubRepoForm[] =>
  on ? [...value.filter((v) => v.path !== path), { path, branch: '' }] : value.filter((v) => v.path !== path)
