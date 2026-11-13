import type { CreateProjectResult } from '@shared/ipc'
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

/** 去掉 Electron 给 invoke 错误加的 "Error invoking remote method '…': XxxError: " 前缀，只留后端原文（多行保留）。 */
export function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
}

/** 创建按钮不可用的原因；表单可提交时为 null。 */
export function missingReason(form: NewProjectFormValues): string | null {
  if (form.name.trim() === '') return '请填写名称'
  if (!SLUG_RE.test(form.slug)) return '请填写合法的标识（slug）'
  if (form.repoPath.trim() === '') return '请填写仓库路径'
  if (form.mainBranch.trim() === '') return '请填写主工作分支'
  if (form.worktreeRoot.trim() === '') return '请填写 worktree 根目录'
  return null
}

export type FormOutcome =
  | { kind: 'done' }
  | { kind: 'confirmBranch'; branch: string }
  | { kind: 'error'; message: string }

/** 把 createProject 的结构化结果映射为表单状态：主分支缺失时进入确认区，其余失败显示错误。 */
export function nextFormState(result: CreateProjectResult): FormOutcome {
  if (result.ok) return { kind: 'done' }
  if (result.code === 'BRANCH_MISSING' && result.branch) return { kind: 'confirmBranch', branch: result.branch }
  return { kind: 'error', message: result.message }
}
