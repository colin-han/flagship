import type { ProjectConfig } from '@shared/types'
import { settingsPatchOf, type ProjectSettingsForm } from './newProjectLogic'

/** 项目设置页的分区（左侧导航）。 */
export type ProjectSettingsSection = 'basic' | 'model' | 'sleep' | 'prompts' | 'worktree' | 'merge' | 'repo' | 'danger'

export const PROJECT_SETTINGS_SECTIONS: ReadonlyArray<{ id: ProjectSettingsSection; title: string }> = [
  { id: 'basic', title: '基本信息' },
  { id: 'model', title: '模型' },
  { id: 'sleep', title: '会话与休眠' },
  { id: 'prompts', title: '附加提示词' },
  { id: 'worktree', title: 'worktree 初始化' },
  { id: 'merge', title: '合并检查' },
  { id: 'repo', title: '仓库中的设置' },
  { id: 'danger', title: '危险操作' }
]

/** 补丁字段 → 所属分区。 */
const FIELD_SECTION: Record<string, ProjectSettingsSection> = {
  name: 'basic',
  goal: 'basic',
  icon: 'basic',
  themeColor: 'basic',
  releaseBranch: 'basic',
  modelProfile: 'model',
  autoHibernate: 'sleep',
  directToArchitect: 'sleep',
  research: 'sleep',
  researchSlot: 'sleep',
  appMerge: 'merge',
  extraPrompts: 'prompts',
  worktreeSetup: 'worktree',
  mergeChecks: 'merge'
}

export interface ProjectSettingsDirty {
  /** 有未保存修改的字段总数（保存栏显示） */
  count: number
  /** 有未保存修改的分区（导航小圆点） */
  sections: ReadonlySet<ProjectSettingsSection>
}

/** 表单相对已保存配置的未保存修改：按提交时的补丁字段统计（与实际保存内容一致）。 */
export function projectSettingsDirty(cfg: ProjectConfig, form: ProjectSettingsForm): ProjectSettingsDirty {
  const patch = settingsPatchOf(cfg, form) ?? {}
  const keys = Object.keys(patch)
  const sections = new Set<ProjectSettingsSection>()
  for (const k of keys) {
    const s = FIELD_SECTION[k]
    if (s) sections.add(s)
  }
  return { count: keys.length, sections }
}

/** 哪些角色页签有内容（含通用 / worker）。 */
export function extraTabsWithContent(extra: Readonly<Record<string, string>>): string[] {
  return Object.entries(extra)
    .filter(([, v]) => v.trim() !== '')
    .map(([k]) => k)
}

// ---- 仓库中的设置（D-6 / TK-22）：差异字段路径的中文标签 ----

/** 可移植项目字段的中文标签（与设置页各字段的文案一致）。 */
const PROJECT_FIELD_LABELS: Record<string, string> = {
  name: '名称',
  goal: '项目目标',
  releaseBranch: '发布分支',
  icon: '项目图标',
  themeColor: '主题色',
  artifactDir: 'Artifact 目录',
  worktreeSetup: 'worktree 初始化命令',
  mergeChecks: '合并前检查',
  extraPrompts: '附加提示词',
  autoHibernate: '自动休眠',
  modelProfile: '模型 Profile',
  sessions: '会话配置'
}

/** 会话配置里可移植字段的中文标签。 */
const SESSION_FIELD_LABELS: Record<string, string> = {
  role: '角色',
  model: '模型',
  modelProvider: 'Model Provider',
  cwd: '运行目录',
  kind: '会话类型',
  tier: '档位',
  profileSlot: 'Profile 槽位',
  contextLimit: 'context 上限',
  displayName: '显示名'
}

/** 差异条目（字段路径层面的中文描述 + 本地 / 仓库两边的值摘要）。 */
export interface SettingsDiffRow {
  label: string
  local?: string
  repo?: string
}

/** 把 TK-21 的差异列表（字段路径）转成界面文案：项目字段用中文标签，会话字段标出角色。 */
export function settingsDiffRows(diff: ReadonlyArray<{ path: string; local?: string; repo?: string }>): SettingsDiffRow[] {
  return diff.map((d) => {
    const session = /^sessions\[([^[\]]+)\](?:\.(.+))?$/.exec(d.path)
    if (session) {
      const role = session[1]
      const field = session[2]
      const fieldLabel = field ? (SESSION_FIELD_LABELS[field] ?? field) : '配置'
      return { label: `会话 ${role} · ${fieldLabel}`, local: d.local, repo: d.repo }
    }
    return { label: PROJECT_FIELD_LABELS[d.path] ?? d.path, local: d.local, repo: d.repo }
  })
}
