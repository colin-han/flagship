import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BUILTIN_PROFILES } from '../../../src/main/session/envProfile'
import {
  envKeysFor,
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
const envProfiles = Object.fromEntries(Object.keys(sessionNames).map((r) => [r, 'claude-official']))
const vars = { slug: 'flagship', sessionNames, mainBranch: 'develop', goal: '做一个**桌面应用**', envProfiles }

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

describe('env self-check keys (R19)', () => {
  it('rendered key set equals the profile clear ∪ set keys', () => {
    const profile = BUILTIN_PROFILES['claude-official']
    const expected = new Set([...profile.clear, ...Object.keys(profile.set)])
    const out = renderPrompt('worker-1', vars)
    const m = /for k in ([^;]+); do/.exec(out)
    expect(m).not.toBeNull()
    const rendered = (m as RegExpExecArray)[1].trim().split(/\s+/)
    expect(new Set(rendered)).toEqual(expected)
    expect(rendered).toHaveLength(expected.size)
    expect(rendered).toContain('AWS_BEARER_TOKEN_BEDROCK')
    expect(rendered).toContain('CLAUDE_CODE_OAUTH_TOKEN')
    expect(envKeysFor('worker-1', envProfiles)).toEqual(rendered)
    expect(out).not.toContain("grep -E '^(ANTHROPIC")
  })

  it('unknown or missing env profile throws', () => {
    expect(() => renderPrompt('triage', { ...vars, envProfiles: { ...envProfiles, triage: 'nope' } })).toThrow(/nope/)
    const { triage: _t, ...rest } = envProfiles
    void _t
    expect(() => renderPrompt('triage', { ...vars, envProfiles: rest })).toThrow(/env profile/)
  })
})

describe('collaboration rules in prompts (R20)', () => {
  it('everyone is told not to sleep/poll and not to re-relay events', () => {
    for (const role of ['triage', 'architect', 'worker-1', 'reviewer']) {
      const out = renderPrompt(role, vars)
      expect(out).toContain('结束本轮')
      expect(out).toMatch(/绝不用 `sleep`/)
      expect(out).toContain('绝不再转发')
    }
  })

  it('reviewer drains the review backlog and announces 合并暂缓', () => {
    const out = renderPrompt('reviewer', vars)
    expect(out).toContain('task_list(status="review")')
    expect(out).toContain('合并暂缓')
    expect(renderPrompt('worker-1', vars)).toContain('合并暂缓')
  })

  it('triage relays with a no-re-relay note', () => {
    expect(renderPrompt('triage', vars)).toContain('triage 已转发给全部订阅者，你无需再转发')
  })
})

describe('worker prompt task-branch hygiene', () => {
  it('says one task at a time, commit before switching, switch back for rejected tasks', () => {
    const text = renderPrompt('worker-1', vars)
    expect(text).toContain('一次只实现一个任务')
    expect(text).toContain('切换到另一个任务分支之前，先提交')
    expect(text).toContain('切回去')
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
      expect(initialPromptFor(role, { resumed: true }).trimStart()).not.toMatch(/^[/!]/)
    }
  })

  it('resumed sessions get the resume prompt, not the initial task again', () => {
    for (const role of ['triage', 'architect', 'worker-1', 'reviewer']) {
      expect(initialPromptFor(role, { resumed: true })).toContain('session_hello')
    }
    expect(initialPromptFor('architect', { resumed: false })).toContain('docs/requirements/')
  })
})

describe('smoke-test prompt fixes (P1, P2)', () => {
  it('triage calls route_note only after SendMessage succeeded and reports failures', () => {
    const out = renderPrompt('triage', vars)
    expect(out).toContain('SendMessage 成功之后')
    expect(out).toContain('同一批并行调用')
    expect(out).toContain('SendMessage 失败，不要调用 `route_note`')
    expect(out).toContain('转发失败')
  })

  it('common forbids ListAgents substitutes outside the roster', () => {
    for (const role of ['triage', 'architect', 'worker-1', 'reviewer']) {
      const out = renderPrompt(role, vars)
      expect(out).toContain('绝不用 ListAgents')
      expect(out).toContain('名单之外的替代收件人')
    }
  })

  it('triage resume does not retry forwards; others continue only via the roster', () => {
    const t = initialPromptFor('triage', { resumed: true })
    expect(t).toContain('不要重试之前的转发')
    expect(t).not.toContain('继续未完成的工作')
    for (const role of ['architect', 'worker-1', 'reviewer']) {
      const r = initialPromptFor(role, { resumed: true })
      expect(r).toContain('继续未完成的工作')
      expect(r).toContain('只通过团队名单中的会话')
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
