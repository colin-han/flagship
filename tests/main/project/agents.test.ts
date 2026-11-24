import { describe, expect, it } from 'vitest'
import { agentListText, buildAgentEntries } from '../../../src/main/project/agents'
import { groupOf, isMonitor, isWorker } from '../../../src/shared/roles'
import type { ProjectConfig, SessionRuntime, Task } from '../../../src/shared/types'

const cfg: Pick<ProjectConfig, 'sessions'> = {
  sessions: [
    { role: 'triage', model: 'haiku', cwd: 'repo', modelProvider: 'e' },
    { role: 'architect', model: 'opus', cwd: 'worktree', modelProvider: 'e' },
    { role: 'reviewer', model: 'sonnet', cwd: 'integration', modelProvider: 'e' },
    { role: 'worker-1', model: 'sonnet', cwd: 'worktree', modelProvider: 'e', kind: 'worker' },
    { role: 'ui', model: 'sonnet', cwd: 'worktree', modelProvider: 'e', kind: 'worker' }
  ]
}
const names = { triage: 'p-triage', architect: 'p-architect', reviewer: 'p-reviewer', 'worker-1': 'p-worker-1', ui: 'p-ui' }
const rt = (name: string, over: Partial<SessionRuntime>): SessionRuntime => ({ name, role: name, model: 'm', cwd: '', status: 'idle', ...over })

describe('buildAgentEntries / agentListText', () => {
  it('worker 职责写通用 + 档位；分组 infra / worker', () => {
    const e = buildAgentEntries(cfg, names, [], [])
    expect(e.find((x) => x.role === 'ui')).toMatchObject({ name: 'p-ui', group: 'worker', duty: expect.stringContaining('通用') })
    expect(e.find((x) => x.role === 'worker-1')).toMatchObject({ duty: expect.stringContaining('通用'), group: 'worker' })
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
    expect(text).toContain('- ui：`p-ui`｜职责：通用（M 档）｜状态：idle｜闲置：是')
  })

  it('没有会话时给出提示', () => {
    expect(agentListText([])).toBe('（项目中没有会话）')
  })

  it('任务类提示（taskAlert）只标注"提示："，不影响状态与闲置判定；会话异常仍标"异常："(TK-100)', () => {
    const tasks = [{ id: 'TK-98', status: 'review', assignee: 'p-worker-1' }] as Task[] // review 不占用；被释放的 todo 也不计入
    const rts = [rt('p-worker-1', { status: 'idle', taskAlert: '同时进行多个任务：TK-79、TK-95' }), rt('p-ui', { status: 'idle', alert: '会话失败' })]
    const e = buildAgentEntries(cfg, names, rts, tasks)
    const w1 = e.find((x) => x.role === 'worker-1')
    expect(w1).toMatchObject({ status: 'idle', idle: true, taskAlert: '同时进行多个任务：TK-79、TK-95' })
    const text = agentListText(e)
    expect(text).toContain('状态：idle（提示：同时进行多个任务：TK-79、TK-95）｜闲置：是')
    expect(text).toContain('状态：idle（异常：会话失败）')
  })

  it('待重启的 worker：agent_list 标注"待重启"且不算闲置；自动重启关闭时仍算闲置；infra 只标"待重启"(TK-107)', () => {
    const rts = [rt('p-worker-1', { status: 'idle', promptStale: true }), rt('p-reviewer', { status: 'idle', promptStale: true })]
    const e = buildAgentEntries(cfg, names, rts, [])
    expect(e.find((x) => x.role === 'worker-1')).toMatchObject({ pendingRestart: true, idle: false })
    const text = agentListText(e)
    expect(text).toContain('状态：idle（待重启：任务完成后自动重启，期间不派新任务）｜闲置：否')
    expect(text).toMatch(/reviewer：.*状态：idle（待重启）/)
    expect(buildAgentEntries(cfg, names, rts, [], false).find((x) => x.role === 'worker-1')).toMatchObject({ pendingRestart: true, idle: true })
  })

  it('monitor（监视型会话，TK-120）：分组 Monitor、职责说明；不算 worker，不进入派单名单', () => {
    const withMonitor: Pick<ProjectConfig, 'sessions'> = { sessions: [...cfg.sessions, { role: 'mon', model: 'sonnet', cwd: 'worktree', modelProvider: 'e', kind: 'monitor' }] }
    const n = { ...names, mon: 'p-mon' }
    const e = buildAgentEntries(withMonitor, n, [rt('p-mon', { status: 'idle' })], [])
    expect(e.find((x) => x.role === 'mon')).toMatchObject({ group: 'monitor', name: 'p-mon', status: 'idle' })
    expect(e.find((x) => x.role === 'mon')?.duty).toContain('监视')
    const text = agentListText(e)
    expect(text).toContain('## monitor')
    expect(text.indexOf('## monitor')).toBeGreaterThan(text.indexOf('## worker'))
    // 派单只看 isWorker：Monitor 不在其中
    expect(withMonitor.sessions.filter(isWorker).map((s) => s.role)).toEqual(['worker-1', 'ui'])
    expect(groupOf({ role: 'mon', kind: 'monitor' })).toBe('monitor')
    expect(groupOf({ role: 'worker-3' })).toBe('worker')
    expect(isMonitor({ kind: 'monitor' })).toBe(true)
  })
})
