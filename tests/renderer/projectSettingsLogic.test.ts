import { describe, expect, it } from 'vitest'
import type { ProjectConfig, SessionConfig } from '@shared/types'
import { buildProjectConfig, settingsFormOf } from '../../src/renderer/newProjectLogic'
import { PROJECT_SETTINGS_SECTIONS, extraTabsWithContent, projectSettingsDirty } from '../../src/renderer/projectSettingsLogic'

const sessions: SessionConfig[] = [{ role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'claude-official' }]
const cfg: ProjectConfig = buildProjectConfig(
  { name: 'Flagship', slug: 'flagship', repoPath: '/repo', mainBranch: 'develop', goal: 'g', worktreeRoot: '/repo-wt', modelProfile: 'A' },
  sessions
)

describe('projectSettingsDirty', () => {
  it('没有修改：0 项、无分区', () => {
    const d = projectSettingsDirty(cfg, settingsFormOf(cfg))
    expect(d.count).toBe(0)
    expect(d.sections.size).toBe(0)
  })

  it('按字段计数并归入分区；同一字段改回原值不计', () => {
    const f = settingsFormOf(cfg)
    const d = projectSettingsDirty(cfg, { ...f, name: '新名字', goal: '新目标', modelProfile: 'B', worktreeSetup: './b.sh', extra: { common: 'x' }, hibernateEnabled: false })
    expect(d.count).toBe(6)
    expect([...d.sections].sort()).toEqual(['basic', 'model', 'prompts', 'sleep', 'worktree'])
    expect(projectSettingsDirty(cfg, { ...f, name: '新名字' }).count).toBe(1)
    expect(projectSettingsDirty(cfg, { ...f, name: '新名字' }).sections.has('model')).toBe(false)
  })

  it('危险操作分区不参与未保存统计', () => {
    expect(PROJECT_SETTINGS_SECTIONS.map((s) => s.id)).toContain('danger')
    const d = projectSettingsDirty(cfg, { ...settingsFormOf(cfg), name: 'x', goal: 'y' })
    expect(d.sections.has('danger')).toBe(false)
  })
})

describe('extraTabsWithContent', () => {
  it('只列出非空白内容的页签', () => {
    expect(extraTabsWithContent({ common: 'a', worker: '  ', architect: 'b\n' })).toEqual(['common', 'architect'])
  })
})
