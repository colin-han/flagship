import { describe, expect, it } from 'vitest'
import { agentListText, buildAgentEntries } from '../../../src/main/project/agents'
import type { ProjectConfig, SessionRuntime, Task } from '../../../src/shared/types'

const cfg: Pick<ProjectConfig, 'sessions'> = {
  sessions: [
    { role: 'triage', model: 'haiku', cwd: 'repo', envProfile: 'e' },
    { role: 'architect', model: 'opus', cwd: 'worktree', envProfile: 'e' },
    { role: 'reviewer', model: 'sonnet', cwd: 'integration', envProfile: 'e' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', envProfile: 'e', kind: 'worker' },
    { role: 'ui', model: 'sonnet', cwd: 'worktree', envProfile: 'e', kind: 'worker', taskFilter: '\n专注于前端界面的修改。\n细则……' }
  ]
}
const names = { triage: 'p-triage', architect: 'p-architect', reviewer: 'p-reviewer', 'worker-1': 'p-worker-1', ui: 'p-ui' }
const rt = (name: string, over: Partial<SessionRuntime>): SessionRuntime => ({ name, role: name, model: 'm', cwd: '', status: 'idle', ...over })

describe('buildAgentEntries / agentListText', () => {
  it('自定义 worker 用 taskFilter 首行，通用 worker 写"通用"；分组 infra / worker', () => {
    const e = buildAgentEntries(cfg, names, [], [])
    expect(e.find((x) => x.role === 'ui')).toMatchObject({ name: 'p-ui', group: 'worker', duty: '专注于前端界面的修改。' })
    expect(e.find((x) => x.role === 'worker-1')).toMatchObject({ duty: '通用', group: 'worker' })
    expect(e.find((x) => x.role === 'reviewer')).toMatchObject({ group: 'infra' })
    expect(e.find((x) => x.role === 'architect')).toMatchObject({ group: 'worker' })
  })

  it('没有运行态的会话视为 offline、不闲置', () => {
    const e = buildAgentEntries(cfg, names, [], [])
    expect(e.every((x) => x.status === 'offline' && !x.idle)).toBe(true)
  })

  it('闲置 = idle 且名下没有占用中的任务；需要登录与异常单独标出', () => {
    const tasks = [{ id: 'TK-1', status: 'in_progress', assignee: 'p-worker-1' }] as Task[]
    const rts = [
      rt('p-worker-1', { status: 'idle' }),
      rt('p-ui', { status: 'idle' }),
      rt('p-reviewer', { status: 'busy', alert: '疑似卡住：10 分钟无输出' }),
      rt('p-architect', { status: 'failed', authRequired: true })
    ]
    const e = buildAgentEntries(cfg, names, rts, tasks)
    expect(e.find((x) => x.role === 'worker-1')?.idle).toBe(false)
    expect(e.find((x) => x.role === 'ui')?.idle).toBe(true)
    const text = agentListText(e)
    expect(text).toContain('状态：busy（异常：疑似卡住：10 分钟无输出）')
    expect(text).toContain('状态：failed（需要登录）')
    expect(text).toContain('- ui：`p-ui`｜职责：专注于前端界面的修改。｜状态：idle｜闲置：是')
  })

  it('没有会话时给出提示', () => {
    expect(agentListText([])).toBe('（项目中没有会话）')
  })
})
