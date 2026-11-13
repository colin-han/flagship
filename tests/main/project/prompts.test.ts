import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  initialPromptFor,
  promptFilePath,
  renderPrompt,
  writePromptFiles
} from '../../../src/main/project/prompts'

const sessionNames = {
  triage: 'flagship-triage',
  architect: 'flagship-architect',
  'worker-1': 'flagship-worker-1',
  'worker-2': 'flagship-worker-2',
  reviewer: 'flagship-reviewer'
}
const vars = { slug: 'flagship', sessionNames, mainBranch: 'develop', goal: '做一个**桌面应用**' }

let dir: string | undefined
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

describe('renderPrompt', () => {
  it('renderPrompt replaces all placeholders', () => {
    for (const role of Object.keys(sessionNames)) {
      const out = renderPrompt(role, vars)
      expect(out).not.toContain('{{')
      expect(out).toContain('flagship-reviewer')
      expect(out).toContain('develop')
      expect(out).toContain(sessionNames[role as keyof typeof sessionNames])
      expect(out).toContain('session_hello')
    }
  })

  it('worker-2 uses worker template', () => {
    const out = renderPrompt('worker-2', vars)
    expect(out).toContain('# 角色：worker')
    expect(out).toContain('flagship-worker-2')
    expect(out).not.toContain('# 角色：reviewer')
    expect(renderPrompt('worker-1', vars)).toContain('# 角色：worker')
  })

  it('prepends common part and lists the roster', () => {
    const out = renderPrompt('reviewer', vars)
    expect(out.indexOf('# Flagship 公共规则')).toBe(0)
    expect(out).toContain('# 角色：reviewer')
    for (const name of Object.values(sessionNames)) expect(out).toContain(name)
    expect(out).toContain('做一个**桌面应用**')
  })

  it('unknown role throws', () => {
    expect(() => renderPrompt('janitor', vars)).toThrow(/janitor/)
  })

  it('throws when a referenced role is missing from sessionNames', () => {
    const { reviewer: _drop, ...rest } = sessionNames
    void _drop
    expect(() => renderPrompt('worker-1', { ...vars, sessionNames: rest })).toThrow(/sessionNames\.reviewer/)
  })

  it('braces inside user goal do not break rendering', () => {
    const out = renderPrompt('architect', { ...vars, goal: '模板语法 {{name}} 也要支持' })
    expect(out).not.toContain('{{')
    expect(out).toContain('name')
  })

  it('mentions the exact MCP tool names', () => {
    const out = renderPrompt('triage', vars)
    for (const tool of [
      'session_hello',
      'project_info',
      'discussion_create',
      'discussion_reply',
      'discussion_get',
      'discussion_list',
      'discussion_subscribe',
      'task_create',
      'task_list',
      'task_get',
      'task_claim',
      'task_update',
      'merge_request',
      'merge_result',
      'post_to_user',
      'route_note'
    ]) {
      expect(out).toContain(tool)
    }
  })
})

describe('initialPromptFor', () => {
  it('architect drafts requirements, others wait', () => {
    expect(initialPromptFor('architect')).toContain('session_hello')
    expect(initialPromptFor('architect')).toContain('docs/requirements/')
    expect(initialPromptFor('architect')).toContain('D-1')
    for (const role of ['triage', 'worker-1', 'reviewer']) {
      expect(initialPromptFor(role)).toContain('session_hello')
      expect(initialPromptFor(role)).toContain('待命')
    }
  })

  it('never starts with a slash or bang', () => {
    for (const role of ['triage', 'architect', 'worker-3', 'reviewer']) {
      expect(initialPromptFor(role).trimStart()).not.toMatch(/^[/!]/)
    }
  })
})

describe('writePromptFiles', () => {
  it('writes <projectDir>/prompts/<role>.md', async () => {
    dir = await mkdtemp(join(tmpdir(), 'prompts-'))
    await writePromptFiles(dir, ['triage', 'worker-2'], vars)
    expect(promptFilePath(dir, 'worker-2')).toBe(join(dir, 'prompts', 'worker-2.md'))
    const text = await readFile(promptFilePath(dir, 'worker-2'), 'utf8')
    expect(text).toBe(renderPrompt('worker-2', vars))
  })
})
