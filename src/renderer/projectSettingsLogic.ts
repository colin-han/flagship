import type { ProjectConfig } from '@shared/types'
import { settingsPatchOf, type ProjectSettingsForm } from './newProjectLogic'

/** 项目设置页的分区（左侧导航）。 */
export type ProjectSettingsSection = 'basic' | 'model' | 'sleep' | 'prompts' | 'worktree' | 'merge' | 'danger'

export const PROJECT_SETTINGS_SECTIONS: ReadonlyArray<{ id: ProjectSettingsSection; title: string }> = [
  { id: 'basic', title: '基本信息' },
  { id: 'model', title: '模型' },
  { id: 'sleep', title: '会话与休眠' },
  { id: 'prompts', title: '附加提示词' },
  { id: 'worktree', title: 'worktree 初始化' },
  { id: 'merge', title: '合并检查' },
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
