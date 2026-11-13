import { describe, expect, it } from 'vitest'
import type { SessionConfig } from '@shared/types'
import { buildProjectConfig, slugify, SLUG_RE } from '../../src/renderer/newProjectLogic'

const defaults: SessionConfig[] = [
  { role: 'triage', model: 'haiku', cwd: 'repo', envProfile: 'claude-official' },
  { role: 'architect', model: 'opus', cwd: 'worktree', envProfile: 'claude-official' },
  { role: 'worker-1', model: 'sonnet', cwd: 'worktree', envProfile: 'claude-official' },
  { role: 'reviewer', model: 'sonnet', cwd: 'integration', envProfile: 'claude-official' }
]

const form = {
  name: 'Flagship',
  slug: 'flagship',
  repoPath: '/repo/flagship',
  mainBranch: 'develop',
  goal: '# 目标',
  worktreeRoot: '/repo/flagship-worktrees',
  models: { triage: 'haiku', architect: 'opus', 'worker-1': 'opus', reviewer: 'sonnet' }
}

describe('buildProjectConfig', () => {
  it('maps models onto default sessions', () => {
    const cfg = buildProjectConfig(form, defaults)
    expect(cfg.sessions.map((s) => [s.role, s.model])).toEqual([
      ['triage', 'haiku'],
      ['architect', 'opus'],
      ['worker-1', 'opus'],
      ['reviewer', 'sonnet']
    ])
    expect(cfg.sessions.every((s) => s.envProfile === 'claude-official')).toBe(true)
    expect(cfg.sessions.map((s) => s.cwd)).toEqual(['repo', 'worktree', 'worktree', 'integration'])
    expect(cfg).toMatchObject({ slug: 'flagship', name: 'Flagship', repoPath: '/repo/flagship', mainBranch: 'develop' })
  })

  it('keeps default model when none chosen and trims text fields', () => {
    const cfg = buildProjectConfig({ ...form, name: ' X ', mainBranch: ' main ', models: {} }, defaults)
    expect(cfg.name).toBe('X')
    expect(cfg.mainBranch).toBe('main')
    expect(cfg.sessions[1].model).toBe('opus')
  })
})

describe('slugify', () => {
  it.each([
    ['Flagship', 'flagship'],
    ['My  Cool_Project!', 'my-cool-project'],
    ['123 app', 'p-123-app'],
    ['项目', ''],
    ['--9--', 'p-9']
  ])('%s -> %s', (name, slug) => {
    expect(slugify(name)).toBe(slug)
  })

  it('caps at 31 chars and stays valid', () => {
    const s = slugify('a'.repeat(50))
    expect(s).toHaveLength(31)
    expect(SLUG_RE.test(s)).toBe(true)
  })
})
