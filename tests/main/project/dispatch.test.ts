import { describe, expect, it } from 'vitest'
import type { SessionRuntime, SessionStatus, Task } from '../../../src/shared/types'
import { assignedMessage, idleWorkers, pendingTasks, scheduleEndMessage, workerListText, type WorkerInfo } from '../../../src/main/project/dispatch'

const task = (id: string, o: Partial<Task> = {}): Task =>
  ({ id, title: `任务${id}`, status: 'todo', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', ...o }) as Task
const sess = (name: string, status: SessionStatus, o: Partial<SessionRuntime> = {}): SessionRuntime => ({ name, role: name, status, ...o }) as SessionRuntime
const workers = [{ name: 'w1' }, { name: 'ui' }]

describe('idleWorkers', () => {
  it('会话 idle 且无占用任务才闲置', () => {
    expect(idleWorkers(workers, [sess('w1', 'idle'), sess('ui', 'idle')], []).map((w) => w.name)).toEqual(['w1', 'ui'])
    expect(idleWorkers(workers, [sess('w1', 'busy'), sess('ui', 'offline')], []).length).toBe(0)
  })
  it('休眠的 worker 算闲置（派单时自动唤醒）；有占用任务的休眠 worker 不算', () => {
    const sessions = [sess('w1', 'dormant'), sess('ui', 'dormant')]
    expect(idleWorkers(workers, sessions, []).map((w) => w.name)).toEqual(['w1', 'ui'])
    expect(idleWorkers(workers, sessions, [task('TK-9', { status: 'in_progress', assignee: 'w1' })]).map((w) => w.name)).toEqual(['ui'])
  })
  it('in_progress / rejected 占用，review 不占用', () => {
    const sessions = [sess('w1', 'idle'), sess('ui', 'idle')]
    for (const status of ['in_progress', 'rejected'] as const) {
      expect(idleWorkers(workers, sessions, [task('TK-1', { status, assignee: 'w1' })]).map((w) => w.name)).toEqual(['ui'])
    }
    expect(idleWorkers(workers, sessions, [task('TK-1', { status: 'review', assignee: 'w1' })]).length).toBe(2)
  })
  it('版本落后待重启的 worker：skipStale 时不闲置', () => {
    const sessions = [sess('w1', 'idle', { promptStale: true }), sess('ui', 'idle')]
    expect(idleWorkers(workers, sessions, [], true).map((w) => w.name)).toEqual(['ui'])
    expect(idleWorkers(workers, sessions, [], false).map((w) => w.name)).toEqual(['w1', 'ui'])
  })
  it('等待网络确认（智能 Profile，TK-333）的休眠 worker 不派单', () => {
    const sessions = [sess('w1', 'dormant', { networkHold: '自动' }), sess('ui', 'dormant')]
    expect(idleWorkers(workers, sessions, []).map((w) => w.name)).toEqual(['ui'])
  })
})

describe('pendingTasks：可派任务与排序（D-40）', () => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  it('按优先级 → 任务号排序（谁挑哪个由 planDispatch 的档位偏好决定）', () => {
    const tasks = [task('TK-1', { priority: 'P2' }), task('TK-2'), task('TK-3', { level: 5 }), task('TK-4', { priority: 'P0' }), task('TK-5')]
    expect(pendingTasks(tasks, now).map((t) => t.id)).toEqual(['TK-4', 'TK-2', 'TK-3', 'TK-5', 'TK-1'])
  })
  it('不可派：依赖未满足、blocked、notBefore 未到、执行时段外', () => {
    const tasks = [
      task('TK-1', { status: 'in_progress', assignee: 'w1' }),
      task('TK-2', { dependsOn: ['TK-1'] }),
      task('TK-3', { status: 'blocked' }),
      task('TK-4', { notBefore: '2026-01-02T00:00:00Z' }),
      task('TK-5')
    ]
    expect(pendingTasks(tasks, now).map((t) => t.id)).toEqual(['TK-5'])
  })
  it('architect 自己执行的任务（selfAssigned，D-79）不进派单；标记被清除后按普通任务派', () => {
    expect(pendingTasks([task('TK-1', { selfAssigned: true }), task('TK-2')], now).map((t) => t.id)).toEqual(['TK-2'])
    expect(pendingTasks([task('TK-1')], now).map((t) => t.id)).toEqual(['TK-1'])
  })
  it('planned 阶段的任务不派（P0 例外）；active 阶段与无阶段任务照常派', () => {
    const phases = [
      { id: 'P-1', status: 'active' as const },
      { id: 'P-2', status: 'planned' as const }
    ]
    const tasks = [task('TK-1', { phase: 'P-2' }), task('TK-2', { phase: 'P-2', priority: 'P0' }), task('TK-3', { phase: 'P-1' }), task('TK-4')]
    expect(pendingTasks(tasks, now, phases).map((t) => t.id).sort()).toEqual(['TK-2', 'TK-3', 'TK-4'])
    expect(pendingTasks([task('TK-1', { phase: 'P-2' })], now).map((t) => t.id)).toEqual(['TK-1'])
  })
})

describe('workerListText', () => {
  const infos: WorkerInfo[] = [
    { name: 'w1', model: 'opus', status: 'busy', tier: 'H' },
    { name: 'ui', model: 'haiku', status: 'idle', tier: 'L' },
    { name: 'off', model: 'sonnet', status: 'offline', tier: 'M' }
  ]
  it('列出会话名、模型、档位、状态、名下未完成任务与闲置', () => {
    const sessions = [sess('w1', 'busy'), sess('ui', 'idle'), sess('off', 'offline')]
    const text = workerListText(infos, sessions, [task('TK-1', { status: 'in_progress', assignee: 'w1' })])
    expect(text).toMatch(/### w1\n- 模型：opus\n- 档位：H（可做 1、2 级）\n- 状态：busy\n- 闲置：否\n- 名下未完成任务：TK-1\[in_progress\]/)
    expect(text).toMatch(/### ui\n- 模型：haiku\n- 档位：L（可做 4、5 级）\n- 状态：idle\n- 闲置：是/)
    expect(text).toMatch(/### off[\s\S]*闲置：否/)
  })
  it('被禁用的 worker：显示禁用与恢复时间，且不算闲置', () => {
    const text = workerListText([{ name: 'w', model: 'sonnet', status: 'idle', tier: 'M', disabled: { since: 'x', until: '2026-11-21T01:00:00.000Z', reason: '调试' } }], [sess('w', 'idle')], [])
    expect(text).toContain('- 禁用：已禁用')
    expect(text).toContain('2026-11-21T01:00:00.000Z 自动恢复')
    expect(text).toContain('原因：调试')
    expect(text).toContain('- 闲置：否')
  })
  it('休眠与待重启有说明；没有 worker 时给空提示', () => {
    const text = workerListText([{ name: 'd', model: 'sonnet', status: 'dormant', tier: 'M' }], [sess('d', 'dormant', { promptStale: true })], [])
    expect(text).toContain('休眠')
    expect(text).toContain('待重启')
    expect(workerListText([], [], [])).toContain('还没有 worker')
    expect(workerListText([{ name: 'h', model: 'opus', status: 'idle', tier: 'H' }], [], [], true, 'poor')).toContain('运行模式：贫穷')
    expect(workerListText([{ name: 'h', model: 'opus', status: 'idle', tier: 'H' }], [], [], true, 'poor')).toContain('可做 1 级')
  })
})

describe('通知文案', () => {
  it('派单通知：要求 task_claim 确认，并说明 2 分钟收回', () => {
    const m = assignedMessage('TK-7')
    expect(m).toContain('[flagship-event] TK-7 已派给你')
    expect(m).toContain('task_claim')
    expect(m).toContain('2 分钟')
  })
  it('窗口结束的注入文案', () => {
    const m = scheduleEndMessage('TK-79', '18:00–09:00')
    expect(m).toContain('[flagship-event] TK-79 的执行时段已结束（18:00–09:00）')
    expect(m).toContain('5 分钟内')
    expect(m).toContain('task_update(status="todo")')
    expect(m).toContain('yes')
  })
})
