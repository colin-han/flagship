import { describe, expect, it } from 'vitest'
import { attentionCount, buildOverviewProject, formatWait, NOT_RUNNING_REASON, sessionProblem, sortOverview, watcherProblem, type OverviewInput } from '../../src/shared/overview'
import type { Discussion, SessionRuntime, Task } from '../../src/shared/types'
import type { WatcherView } from '../../src/shared/watcher'

const disc = (id: string, status: Discussion['status'], updatedAt = '2026-11-20T10:00:00.000Z'): Discussion => ({ id, title: `讨论 ${id}`, status, createdBy: 'a', subscribers: [], linkedDocs: [], createdAt: updatedAt, updatedAt, body: '' })
const task = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({ id, title: `任务 ${id}`, status, priority: 'P1', createdBy: 'a', createdAt: '2026-11-20T09:00:00.000Z', updatedAt: '2026-11-20T09:00:00.000Z', body: '', ...extra })
const sess = (name: string, status: SessionRuntime['status'], extra: Partial<SessionRuntime> = {}): SessionRuntime => ({ name, role: name.split('-').slice(1).join('-'), status, ...extra }) as SessionRuntime
const watcher = (name: string, cfg: Partial<WatcherView['config']>, state: WatcherView['status']['state'] = 'running', lastError?: string): WatcherView => ({
  name,
  sessionName: `p-${name}`,
  config: { enabled: true, approved: true, debounceSec: 1, minIntervalSec: 1, maxBatchLines: 10, createdBy: 'a', createdAt: '', updatedAt: '', ...cfg },
  status: { state, failures: 0, buffered: 0, batches: 0, ...(lastError ? { lastError } : {}) },
  summary: ''
})

const input = (o: Partial<OverviewInput> = {}): OverviewInput => ({ slug: 'p', name: 'P', loaded: true, discussions: [], tasks: [], sessions: [sess('p-triage', 'idle')], expectedOffline: new Set(), watchers: [], waits: {}, ...o })

describe('buildOverviewProject', () => {
  it('等你回答只含 needs-user（最久的在前）；执行中含 in_progress / review / rejected', () => {
    const p = buildOverviewProject(
      input({
        discussions: [disc('D-1', 'needs-user', '2026-11-20T11:00:00.000Z'), disc('D-2', 'settled'), disc('D-3', 'needs-user', '2026-11-20T08:00:00.000Z')],
        tasks: [task('TK-1', 'in_progress', { assignee: 'p-worker-1' }), task('TK-2', 'review'), task('TK-3', 'merged'), task('TK-4', 'rejected'), task('TK-5', 'blocked')]
      })
    )
    expect(p.needsUser.map((d) => d.id)).toEqual(['D-3', 'D-1'])
    expect(p.active.map((t) => t.id)).toEqual(['TK-1', 'TK-2', 'TK-4'])
    expect(p.active[0].assignee).toBe('p-worker-1')
  })

  it('待派单：todo 任务按开始等待时间排序，带派单引擎的等待原因', () => {
    const p = buildOverviewProject(input({ tasks: [task('TK-1', 'todo', { createdAt: '2026-11-20T10:00:00.000Z' }), task('TK-2', 'todo', { createdAt: '2026-11-20T08:00:00.000Z' })], waits: { 'TK-2': '没有空闲的强档 worker' } }))
    expect(p.pending.map((t) => [t.id, t.reason])).toEqual([
      ['TK-2', '没有空闲的强档 worker'],
      ['TK-1', undefined]
    ])
  })

  it('项目状态：未加载 = 已关闭（待派单原因为未运行，不报会话异常）；全部休眠 = 休眠；否则运行中', () => {
    const closed = buildOverviewProject(input({ loaded: false, sessions: [], tasks: [task('TK-1', 'todo')] }))
    expect(closed.state).toBe('closed')
    expect(closed.pending[0].reason).toBe(NOT_RUNNING_REASON)
    expect(closed.sessions).toEqual([])
    expect(buildOverviewProject(input({ sessions: [sess('p-triage', 'dormant'), sess('p-worker-1', 'offline')] })).state).toBe('hibernated')
    expect(buildOverviewProject(input()).state).toBe('running')
  })

  it('异常会话：离线 / 失败 / 环境不一致 / 巡检告警；手动停止或禁用的离线不算', () => {
    const p = buildOverviewProject(
      input({
        sessions: [sess('p-triage', 'idle'), sess('p-worker-1', 'offline'), sess('p-worker-2', 'offline'), sess('p-reviewer', 'failed'), sess('p-architect', 'idle', { alert: '卡住 30 分钟' }), sess('p-task-manager', 'idle', { envOk: false })],
        expectedOffline: new Set(['p-worker-2'])
      })
    )
    expect(p.sessions.map((s) => [s.name, s.problem])).toEqual([
      ['p-worker-1', '离线'],
      ['p-reviewer', '启动失败'],
      ['p-architect', '卡住 30 分钟'],
      ['p-task-manager', '环境自检不一致']
    ])
  })

  it('watcher：未批准 / 出错列出；已停用、已归档、正常运行的不列', () => {
    const p = buildOverviewProject(input({ watchers: [watcher('a', { approved: false }), watcher('b', {}, 'failed', 'exit 1'), watcher('c', {}), watcher('d', { enabled: false }, 'failed'), watcher('e', { archived: true, approved: false })] }))
    expect(p.watchers).toEqual([
      { name: 'a', problem: '未批准，脚本未启动' },
      { name: 'b', problem: '出错：exit 1' }
    ])
  })
})

describe('辅助函数', () => {
  it('sessionProblem / watcherProblem 正常时为 undefined', () => {
    expect(sessionProblem({ status: 'idle' }, false)).toBeUndefined()
    expect(sessionProblem({ status: 'offline' }, true)).toBeUndefined()
    expect(watcherProblem(watcher('x', {}))).toBeUndefined()
  })
  it('sortOverview：需要关注的在前，其次按状态与名称', () => {
    const a = buildOverviewProject(input({ slug: 'a', name: 'A' }))
    const b = buildOverviewProject(input({ slug: 'b', name: 'B', discussions: [disc('D-1', 'needs-user')] }))
    const c = buildOverviewProject(input({ slug: 'c', name: 'C', loaded: false, sessions: [] }))
    expect(attentionCount(b)).toBe(1)
    expect(sortOverview([c, a, b]).map((p) => p.slug)).toEqual(['b', 'a', 'c'])
  })
  it('formatWait：分钟 / 小时 / 天', () => {
    expect(formatWait(5 * 60_000)).toBe('5 分钟')
    expect(formatWait(3 * 3_600_000)).toBe('3 小时')
    expect(formatWait(50 * 3_600_000)).toBe('2 天')
    expect(formatWait(-1)).toBe('0 分钟')
  })
})
