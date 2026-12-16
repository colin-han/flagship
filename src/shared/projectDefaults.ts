import { USE_DEFAULT } from './modelProfiles'
import { defaultSlotOfRole, MIGRATION_DEFAULT_PROFILE } from './workerIdentity'
import type { ProjectConfig, SessionConfig } from './types'
import type { SetupDraft } from './setupDraft'

/**
 * 新建项目的默认值规则：手动表单（界面）与建项目助手（主进程，TK-478）共用。
 */

/** 与主进程 projectStore 的 slug 规则一致。 */
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/

/** 新项目默认引用的 Profile：`Claude Official` 存在就用它，否则第一个；一个都没有返回 undefined。 */
export function defaultProfileName(names: readonly string[]): string | undefined {
  return names.includes(MIGRATION_DEFAULT_PROFILE) ? MIGRATION_DEFAULT_PROFILE : names[0]
}

/**
 * 新建项目表单当前应选的 Profile（TK-332）：用户选了默认（@default）且默认 Profile 存在 → @default；选了存在的 Profile → 它；
 * 否则有默认 Profile → @default，再否则按 {@link defaultProfileName}。
 */
export function profileChoiceOf(current: string, names: readonly string[], defaultProfile: string | undefined): string {
  const defaultOk = defaultProfile !== undefined && names.includes(defaultProfile)
  if (current === USE_DEFAULT && defaultOk) return USE_DEFAULT
  if (current !== '' && current !== USE_DEFAULT && names.includes(current)) return current
  return defaultOk ? USE_DEFAULT : (defaultProfileName(names) ?? '')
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

/** 路径的最后一段（界面里不引 node:path） */
export const baseName = (p: string): string => p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? ''

/** 建项目助手的项目标识：草案里填了合法标识就用它；否则按名称生成，不合法（如全中文）时按仓库目录名，再不行用 project */
export function setupSlugOf(name: string, repoPath: string, explicit = ''): string {
  if (explicit.trim() !== '') return explicit.trim()
  for (const s of [slugify(name), slugify(baseName(repoPath))]) if (SLUG_RE.test(s)) return s
  return 'project'
}

/**
 * 用助手草案拼出项目配置（TK-481：覆盖手动表单的全部字段）：名称 / 主工作分支 / 目标 / 发布分支 / 图标 / worktree 初始化 / 合并检查来自草案；
 * worktree 目录与模型 Profile 由调用方按「草案值，没填取默认」解析后传入；默认会话与手动表单一致（会话按角色绑定槽位）。
 * 主题色 / Artifact 目录 / 附加提示词 / 自动休眠 / 会话列表只在草案带了的才有（来自仓库的项目设置文件，或助手按用户要求改的，TK-23）：
 * 用的是草案最终的值；草案里有会话列表时就用它（含各自的槽位），不再按默认会话绑定槽位。
 */
export function setupProjectConfig(draft: SetupDraft, opts: { repoPath: string; slug: string; worktreeRoot: string; modelProfile: string }, defaults: readonly SessionConfig[]): ProjectConfig {
  const profile = opts.modelProfile.trim()
  const s = draft.settings
  return {
    slug: opts.slug,
    name: s.name.trim(),
    repoPath: opts.repoPath.trim(),
    mainBranch: s.mainBranch.trim(),
    goal: s.goal,
    ...(s.releaseBranch ? { releaseBranch: s.releaseBranch } : {}),
    ...(s.icon ? { icon: s.icon } : {}),
    ...(s.themeColor ? { themeColor: s.themeColor } : {}),
    ...(s.artifactDir ? { artifactDir: s.artifactDir } : {}),
    worktreeRoot: opts.worktreeRoot,
    ...(s.worktreeSetup ? { worktreeSetup: { command: s.worktreeSetup } } : {}),
    ...(s.mergeChecks ? { mergeChecks: s.mergeChecks } : {}),
    ...(s.extraPrompts ? { extraPrompts: s.extraPrompts } : {}),
    ...(s.autoHibernate ? { autoHibernate: s.autoHibernate } : {}),
    ...(profile ? { modelProfile: profile } : {}),
    sessions: s.sessions ? s.sessions.map((x) => ({ ...x })) : defaults.map((d) => {
      const slot = profile ? defaultSlotOfRole(d.role) : undefined
      return slot ? { ...d, profileSlot: slot } : { ...d }
    })
  }
}
