import { describe, expect, it } from 'vitest'
import type { SessionRuntime, SessionStatus, Task } from '../../src/shared/types'
import { progressText, restartDialogInfo } from '../../src/renderer/restartDialogLogic'

const s = (role: string, status: SessionStatus, extra: Partial<SessionRuntime> = {}): SessionRuntime => ({ name: `p-${role}`, role, model: 'm', cwd: '', status, ...extra })
const task = (id: string, assignee: string, title: string): Task => ({
  id, title, status: 'in_progress', priority: 'P1', createdBy: 'x', assignee, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', body: ''
})
const sessions = [s('triage', 'idle'), s('architect', 'busy'), s('worker-1', 'busy'), s('worker-2', 'idle', { promptStale: true }), s('reviewer', 'offline')]
const tasks = [task('TK-7', 'p-worker-1', '做按钮')]

describe('restartDialogInfo（确认框数据）', () => {
  it('全部：列出忙碌会话及其当前任务；有忙碌时需要选择', () => {
    const i = restartDialogInfo(sessions, tasks, { kind: 'all' })
    expect(i.title).toBe('重启全部会话')
    expect(i.targets).toEqual(['triage', 'architect', 'worker-1', 'worker-2', 'reviewer'])
    expect(i.busy).toEqual([{ role: 'architect', name: 'p-architect' }, { role: 'worker-1', name: 'p-worker-1', task: 'TK-7 做按钮' }])
    expect(i.needsChoice).toBe(true)
    expect(i.hasIdle).toBe(true)
  })
  it('分组：只统计组内会话', () => {
    const i = restartDialogInfo(sessions, tasks, { kind: 'group', group: 'infra' })
    expect(i.title).toBe('重启本组会话')
    expect(i.targets).toEqual(['triage', 'reviewer'])
    expect(i.needsChoice).toBe(false)
  })
  it('提示词落后：只包含落后的会话', () => {
    const i = restartDialogInfo(sessions, tasks, { kind: 'stale' })
    expect(i.targets).toEqual(['worker-2'])
    expect(i.needsChoice).toBe(false)
    expect(i.title).toContain('提示词')
  })
  it('范围内全是忙碌会话：没有可"只重启空闲的"目标', () => {
    const i = restartDialogInfo([s('a', 'busy'), s('b', 'waiting')], [], { kind: 'all' })
    expect(i.needsChoice).toBe(true)
    expect(i.hasIdle).toBe(false)
  })
  it('没有会话时 targets 为空', () => {
    expect(restartDialogInfo([], [], { kind: 'all' }).targets).toEqual([])
  })
})

describe('progressText', () => {
  it('进行中显示 第几个/共几个：当前会话；未进行为 null', () => {
    expect(progressText({ active: true, total: 5, done: 2, current: 'worker-1' })).toBe('正在重启 3/5：worker-1')
    expect(progressText({ active: true, total: 5, done: 5 })).toBe('正在重启 5/5')
    expect(progressText({ active: false, total: 5, done: 5 })).toBeNull()
  })
})
