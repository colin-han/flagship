import { normalizeIcon } from '@shared/projectIcon'
import type { PortableProjectSettings } from '@shared/projectSettingsFile'
import type { RepoSettingsReadView } from '@shared/ipc'
import { mergeChecksFormOf } from './mergeChecksLogic'
import { slugify, type NewProjectFormValues } from './newProjectLogic'

/**
 * 新建项目表单的预填（D-6 / TK-23）：仓库里已有该主工作分支的设置文件（`.flagship/settings-<主工作分支>.json`）时，
 * 用它填表单里对应的字段，用户仍可修改；创建时用的是表单最终的值。纯函数，组件只负责读取与状态。
 *
 * 只预填表单里有的字段。会话 / 附加提示词 / 自动休眠 / Artifact 目录 / 主题色在表单里没有，不预填（创建后仍是默认值）；
 * slug、worktree 根目录是本机的，永远按表单 / 默认规则来。
 */

export const REPO_PREFILL_KEYS = ['name', 'goal', 'releaseBranch', 'icon', 'worktreeSetup', 'mergeChecks', 'modelProfile'] as const
export type RepoPrefillKey = (typeof REPO_PREFILL_KEYS)[number]

export const REPO_PREFILL_LABELS: Record<RepoPrefillKey, string> = {
  name: '名称',
  goal: '项目目标',
  releaseBranch: '发布分支',
  icon: '项目图标',
  worktreeSetup: 'worktree 初始化命令',
  mergeChecks: '合并前检查',
  modelProfile: '模型 Profile'
}

type PrefillValues = Pick<NewProjectFormValues, RepoPrefillKey>

export interface RepoPrefillPlan {
  /** 写进表单的字段：整份覆盖，文件里没有的即恢复成未填 */
  values: PrefillValues
  /** 实际填了内容的项 */
  fields: RepoPrefillKey[]
  /** 没有采用的项及原因 */
  skipped: string[]
}

/**
 * 设置文件 → 表单字段。以下情况不采用该项（保持原值）并写进 skipped：
 * 文件引用的模型 Profile 本机没有（采用会让创建失败）、图标不合法、发布分支不合法。
 */
export function repoPrefillOf(settings: PortableProjectSettings, view: { unknownProfile?: string } = {}): RepoPrefillPlan {
  const values: PrefillValues = { name: settings.name, goal: settings.goal, releaseBranch: '', icon: undefined, worktreeSetup: '', mergeChecks: mergeChecksFormOf(settings.mergeChecks), modelProfile: undefined }
  const skipped: string[] = []
  if (settings.releaseBranch !== undefined) {
    if (/\s/.test(settings.releaseBranch) || settings.releaseBranch.startsWith('-')) skipped.push(`发布分支「${settings.releaseBranch}」不合法，未采用`)
    else values.releaseBranch = settings.releaseBranch
  }
  if (settings.icon !== undefined) {
    const n = normalizeIcon(settings.icon)
    if (n.warn || !n.icon) skipped.push('项目图标不合法，未采用')
    else values.icon = n.icon
  }
  // 表单里只有命令；文件里的超时等其余设置表单没有对应字段，不带过来
  if (settings.worktreeSetup !== undefined) values.worktreeSetup = settings.worktreeSetup.command
  if (settings.modelProfile !== undefined && !view.unknownProfile) values.modelProfile = settings.modelProfile
  if (view.unknownProfile) skipped.push(`模型 Profile「${view.unknownProfile}」本机没有，未采用`)
  const isEmpty = (k: RepoPrefillKey): boolean => {
    const v = values[k]
    return k === 'mergeChecks' ? JSON.stringify(v) === JSON.stringify(mergeChecksFormOf(undefined)) : v === undefined || v === ''
  }
  const fields = REPO_PREFILL_KEYS.filter((k) => !isEmpty(k))
  return { values, fields, skipped }
}

/** 「清除预填」或换了仓库 / 主工作分支后没有文件：把预填的字段恢复成预填前的值。 */
export function restoreRepoPrefill(form: NewProjectFormValues, base: NewProjectFormValues): NewProjectFormValues {
  const out: NewProjectFormValues = { ...form }
  if (base.name !== undefined) out.name = base.name
  if (base.goal !== undefined) out.goal = base.goal
  if (base.releaseBranch !== undefined) out.releaseBranch = base.releaseBranch
  if (base.icon !== undefined) out.icon = base.icon
  if (base.worktreeSetup !== undefined) out.worktreeSetup = base.worktreeSetup
  if (base.mergeChecks !== undefined) out.mergeChecks = base.mergeChecks
  if (base.modelProfile !== undefined) out.modelProfile = base.modelProfile
  return out
}

/** 标识没被手动改过时跟着名称走（与用户输入名称时相同）：预填、恢复后都要重算。 */
export function withDerivedSlug(form: NewProjectFormValues, slugTouched: boolean): NewProjectFormValues {
  return slugTouched ? form : { ...form, slug: slugify(form.name) }
}

/** 要读取设置文件的「仓库 + 主工作分支」：路径是绝对路径且填了分支才有；否则返回空串（不读）。 */
export function repoPrefillKey(form: Pick<NewProjectFormValues, 'repoPath' | 'mainBranch'>): { key: string; repoPath: string; mainBranch: string } {
  const repoPath = form.repoPath.trim()
  const mainBranch = form.mainBranch.trim()
  if (repoPath === '' || !repoPath.startsWith('/') || mainBranch === '') return { key: '', repoPath, mainBranch }
  return { key: `${repoPath}\n${mainBranch}`, repoPath, mainBranch }
}

/** 读取结果里需要给用户的警告（文件不合法 / 读取失败）；没有文件或读取成功返回 null。 */
export function repoPrefillWarning(view: RepoSettingsReadView): string | null {
  if (view.status === 'missing' || view.status === 'found') return null
  const reason = view.error.replace(/^设置文件不合法：/, '')
  return `仓库的 ${view.path} 没有用来预填（不影响创建）：${reason}`
}
