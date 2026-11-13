import type { ProjectConfig, SessionConfig } from '@shared/types'

/** 与主进程 projectStore 的 slug 规则一致，仅用于即时反馈。 */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/

export interface NewProjectFormValues {
  name: string
  slug: string
  repoPath: string
  mainBranch: string
  goal: string
  worktreeRoot: string
  /** 角色 → 模型；缺省沿用默认会话配置。 */
  models: Record<string, string>
}

/** 名称 → slug：小写 ASCII，非字母数字转 '-'，合并并去掉首尾 '-'，须以字母开头，最长 31。 */
export function slugify(name: string): string {
  let s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (s === '') return ''
  if (!/^[a-z]/.test(s)) s = `p-${s}`
  return s.slice(0, 31).replace(/-+$/, '')
}

export function buildProjectConfig(form: NewProjectFormValues, baseSessions: SessionConfig[]): ProjectConfig {
  return {
    slug: form.slug.trim(),
    name: form.name.trim(),
    repoPath: form.repoPath.trim(),
    mainBranch: form.mainBranch.trim(),
    goal: form.goal,
    worktreeRoot: form.worktreeRoot.trim(),
    sessions: baseSessions.map((s) => ({ ...s, model: form.models[s.role] ?? s.model }))
  }
}
