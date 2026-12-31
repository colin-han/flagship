import { describe, expect, it } from 'vitest'
import { attentionCount, backgroundSummary, buildOverviewProject, buildRoadmap, formatWait, phaseFill, roadmapSummary, NOT_RUNNING_REASON, sortOverview, splitOverview, monitorProblem, type OverviewInput } from '../../src/shared/overview'
import { sessionProblem } from '../../src/shared/sessionState'
import type { Discussion, Phase, SessionRuntime, Task } from '../../src/shared/types'
import type { MonitorView } from '../../src/shared/monitor'

const disc = (id: string, status: Discussion['status'], updatedAt = '2026-11-20T10:00:00.000Z'): Discussion => ({ id, title: `讨论 ${id}`, status, createdBy: 'a', subscribers: [], linkedDocs: [], createdAt: updatedAt, updatedAt, body: '' })
const task = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({ id, title: `任务 ${id}`, status, priority: 'P1', createdBy: 'a', createdAt: '2026-11-20T09:00:00.000Z', updatedAt: '2026-11-20T09:00:00.000Z', body: '', ...extra })
const sess = (name: string, status: SessionRuntime['status'], extra: Partial<SessionRuntime> = {}): SessionRuntime => ({ name, role: name.split('-').slice(1).join('-'), status, ...extra }) as SessionRuntime
const monitor = (name: string, cfg: Partial<MonitorView['config']>, state: MonitorView['status']['state'] = 'running', lastError?: string): MonitorView => ({
  name,
  label: name,
  sessionName: `p-${name}`,
  config: { enabled: true, approved: true, debounceSec: 1, minIntervalSec: 1, maxBatchLines: 10, createdBy: 'a', createdAt: '', updatedAt: '', ...cfg },
  status: { state, failures: 0, buffered: 0, batches: 0, ...(lastError ? { lastError } : {}) },
  summary: ''
})

const NOW = Date.parse('2026-11-20T12:00:00.000Z')
const input = (o: Partial<OverviewInput> = {}): OverviewInput => ({ slug: 'p', name: 'P', loaded: true, discussions: [], tasks: [], sessions: [sess('p-triage', 'idle')], expectedOffline: new Set(), monitors: [], waits: {}, resources: null, now: NOW, ...o })

describe('buildOverviewProject', () => {
  it('等你回答只含 needs-user（最久的在前）；执行中含 in_progress / review / rejected', () => {
    const p = buildOverviewProject(
      input({
        discussions: [disc('D-1', 'needs-user', '2026-11-20T11:00:00.000Z'), disc('D-2', 'settled'), disc('D-3', 'needs-user', '2026-11-20T08:00:00.000Z')],
        tasks: [task('TK-1', 'in_progress', { assignee: 'p-worker-1' }), task('TK-2', 'review'), task('TK-3', 'merged'), task('TK-4', 'rejected'), task('TK-5', 'blocked')]
      })
    )
    expect(p.needsUser.map((d) => d.id)).toEqual(['D-3', 'D-1'])
    expect(p.needsUser.every((d) => d.unread === true)).toBe(true) // 没有已读记录：都未读
    const read = buildOverviewProject(input({ discussions: [disc('D-1', 'needs-user')], discussionReads: { 'D-1': 0 } }))
    expect(read.needsUser[0].unread).toBe(false) // 已读到最新 agent 消息：不算未读，但仍在等你回答列表里
    expect(p.active.map((t) => t.id)).toEqual(['TK-1', 'TK-2', 'TK-4'])
    expect(p.active[0].assignee).toBe('p-worker-1')
  })

  it('待派单：todo 任务按开始等待时间排序，带派单引擎的等待原因', () => {
    const p = buildOverviewProject(input({ tasks: [task('TK-1', 'todo', { createdAt: '2026-11-20T10:00:00.000Z' }), task('TK-2', 'todo', { createdAt: '2026-11-20T08:00:00.000Z' })], waits: { 'TK-2': { text: '没有空闲的强档 worker', kind: 'queue' } } }))
    expect(p.pending.map((t) => [t.id, t.reason])).toEqual([
      ['TK-2', '没有空闲的强档 worker'],
      ['TK-1', undefined]
    ])
  })

  it('还有条件没满足的任务进「等待中」，不算待派单；要用户处理的在前', () => {
    const tasks = [task('TK-1', 'todo', { notBefore: '2026-11-21T12:00:00.000Z' }), task('TK-2', 'blocked', { blockedOn: { discussions: ['D-1'] } }), task('TK-3', 'todo'), task('TK-4', 'todo')]
    const p = buildOverviewProject(input({ tasks, discussions: [disc('D-1', 'needs-user')], waits: { 'TK-4': { text: '限额中，18:30 重置', kind: 'quota' } } }))
    expect(p.pending.map((t) => t.id)).toEqual(['TK-3'])
    expect(p.waiting.map((t) => [t.id, t.needsUser])).toEqual([['TK-2', true], ['TK-1', false], ['TK-4', false]])
    expect(p.waiting.map((t) => t.text)).toEqual(['等你回答 D-1', expect.stringMatching(/^到明天 /), '额度用完，18:30 重置'])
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

  it('monitor：未批准 / 出错列出；已停用、已归档、正常运行的不列', () => {
    const p = buildOverviewProject(input({ monitors: [monitor('a', { approved: false }), monitor('b', {}, 'failed', 'exit 1'), monitor('c', {}), monitor('d', { enabled: false }, 'failed'), monitor('e', { archived: true, approved: false })] }))
    expect(p.monitors).toEqual([
      { name: 'a', problem: '未批准，脚本未启动' },
      { name: 'b', problem: '出错：exit 1' }
    ])
  })
})

describe('辅助函数', () => {
  it('sessionProblem / monitorProblem 正常时为 undefined', () => {
    expect(sessionProblem({ status: 'idle' })).toBeUndefined()
    expect(sessionProblem({ status: 'offline', expectedOffline: true })).toBeUndefined()
    expect(monitorProblem(monitor('x', {}))).toBeUndefined()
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

describe('Roadmap 进度（TK-258）', () => {
  const phase = (id: string, status: Phase['status'], order: number, title = `阶段 ${id}`): Phase => ({ id, title, status, order, goal: '' }) as Phase
  const phases = [phase('P-3', 'planned', 3), phase('P-1', 'done', 1), phase('P-2', 'active', 2), phase('P-9', 'archived', 0)]
  const tasks = [
    task('TK-1', 'merged', { phase: 'P-1' }),
    task('TK-2', 'merged', { phase: 'P-2' }),
    task('TK-3', 'cancelled', { phase: 'P-2' }),
    task('TK-4', 'in_progress', { phase: 'P-2' }),
    task('TK-5', 'todo', { phase: 'P-2' }),
    task('TK-6', 'merged') // 随时通道：不计入任何阶段
  ]

  it('按 order 排序，不含 archived；进度 = 已收尾 / 总数（含 cancelled 收尾）', () => {
    expect(buildRoadmap(phases, tasks)).toEqual([
      { id: 'P-1', title: '阶段 P-1', status: 'done', finished: 1, total: 1 },
      { id: 'P-2', title: '阶段 P-2', status: 'active', finished: 2, total: 4 },
      { id: 'P-3', title: '阶段 P-3', status: 'planned', finished: 0, total: 0 }
    ])
  })

  it('order 相同按编号数字排序（P-2 在 P-10 前）', () => {
    expect(buildRoadmap([phase('P-10', 'planned', 5), phase('P-2', 'planned', 5)], []).map((p) => p.id)).toEqual(['P-2', 'P-10'])
  })

  it('buildOverviewProject 带上 roadmap；已关闭的项目同样有；没有阶段为空数组', () => {
    expect(buildOverviewProject(input({ phases, tasks })).roadmap.map((p) => p.id)).toEqual(['P-1', 'P-2', 'P-3'])
    expect(buildOverviewProject(input({ loaded: false, phases, tasks })).roadmap).toHaveLength(3)
    expect(buildOverviewProject(input()).roadmap).toEqual([])
    expect(buildOverviewProject(input({ phases: [phase('P-1', 'archived', 1)] })).roadmap).toEqual([])
  })

  it('摘要：有进行中阶段写当前进度与已完成数；没有则只写总数', () => {
    expect(roadmapSummary(buildRoadmap(phases, tasks))).toBe('P-2 进行中 · 2/4 · 共 3 阶段，已完成 1')
    expect(roadmapSummary(buildRoadmap([phase('P-1', 'done', 1), phase('P-2', 'planned', 2)], []))).toBe('共 2 阶段，已完成 1')
  })

  it('分段填充：done 满格；active 按比例（无任务为 0）；planned 为空', () => {
    expect(phaseFill({ status: 'done', finished: 0, total: 0 })).toBe(1)
    expect(phaseFill({ status: 'active', finished: 1, total: 4 })).toBe(0.25)
    expect(phaseFill({ status: 'active', finished: 0, total: 0 })).toBe(0)
    expect(phaseFill({ status: 'active', finished: 5, total: 4 })).toBe(1)
    expect(phaseFill({ status: 'planned', finished: 0, total: 3 })).toBe(0)
  })
})

describe('后台运行的项目（D-57）', () => {
  const sched = (id: string, enabled: boolean, extra: Record<string, unknown> = {}) =>
    ({ id, name: `s-${id}`, title: `计划 ${id}`, enabled, createdBy: 'a', createdAt: '', updatedAt: '', cron: '0 9 * * *', task: { title: 't', body: 'b', priority: 'P2' }, skipIfOpen: true, body: '', ...extra }) as unknown as NonNullable<OverviewInput['schedulers']>[number]

  it('已启动但没有窗口 = 后台运行（优先于休眠判定），列出运行中的会话（不含休眠 / 离线）、运行中的 Monitor、启用的 scheduler 与执行中任务数', () => {
    const p = buildOverviewProject(
      input({
        background: true,
        sessions: [sess('p-triage', 'idle'), sess('p-worker-1', 'busy'), sess('p-worker-2', 'offline'), sess('p-reviewer', 'dormant')],
        labels: { 'p-worker-1': 'W-1（Alice）' },
        monitors: [monitor('m1', {}, 'running'), monitor('m2', { enabled: false }), monitor('m3', {}, 'stopped')],
        schedulers: [sched('S-1', true, { nextRunAt: '2026-11-21T09:00:00.000Z' }), sched('S-2', false), sched('S-3', true, { archived: true })],
        tasks: [task('TK-1', 'in_progress'), task('TK-2', 'review'), task('TK-3', 'todo')]
      })
    )
    expect(p.state).toBe('background')
    expect(p.backgroundRun?.sessions.map((s) => [s.label, s.status])).toEqual([
      ['triage', 'idle'],
      ['W-1（Alice）', 'busy']
    ]) // 休眠 / 离线的会话不列出（TK-331）
    expect(p.backgroundRun?.monitors.map((m) => m.name)).toEqual(['m1'])
    expect(p.backgroundRun?.schedulers).toEqual([{ id: 'S-1', name: 's-S-1', title: '计划 S-1', nextRunAt: '2026-11-21T09:00:00.000Z' }])
    expect(p.backgroundRun?.activeTasks).toBe(2)
    expect(p.pending[0].reason).toBeUndefined() // 后台项目照常派单
  })

  it('有窗口的项目不是后台运行，也没有 backgroundRun；排序与运行中同级', () => {
    const running = buildOverviewProject(input({ name: 'B' }))
    expect(running.state).toBe('running')
    expect(running.backgroundRun).toBeUndefined()
    const bg = buildOverviewProject(input({ slug: 'a', name: 'A', background: true }))
    const closed = buildOverviewProject(input({ slug: 'c', name: '0', loaded: false, sessions: [] }))
    expect(sortOverview([closed, running, bg]).map((p) => p.state)).toEqual(['background', 'running', 'closed'])
  })
})

describe('总览分组：已关闭的项目（TK-437）', () => {
  it('未关闭的项目保持原排序在前；已关闭的按名称排到末尾', () => {
    const running = buildOverviewProject(input({ slug: 'r', name: 'Run' }))
    const bg = buildOverviewProject(input({ slug: 'b', name: 'Bg', background: true }))
    const closedZ = buildOverviewProject(input({ slug: 'z', name: 'Zed', loaded: false, sessions: [] }))
    const closedA = buildOverviewProject(input({ slug: 'a', name: 'Alpha', loaded: false, sessions: [] }))
    const { open, closed } = splitOverview([closedZ, running, closedA, bg])
    expect(open.map((p) => p.slug)).toEqual(['b', 'r'])
    expect(closed.map((p) => p.slug)).toEqual(['a', 'z'])
  })
  it('没有已关闭项目时 closed 为空；已关闭项目不带详情（只保留一行所需的名称与状态）', () => {
    const running = buildOverviewProject(input({ slug: 'r', name: 'Run' }))
    expect(splitOverview([running]).closed).toEqual([])
    const closed = buildOverviewProject(input({ slug: 'c', name: 'C', loaded: false, sessions: [], tasks: [task('TK-1', 'todo')] }))
    expect(closed.state).toBe('closed')
    expect(splitOverview([closed]).open).toEqual([])
  })
})

describe('后台运行摘要（TK-395）', () => {
  const bgProject = (o: Partial<OverviewInput> = {}) => buildOverviewProject(input({ slug: 'd', name: 'My Demo', background: true, ...o }))

  it('按 TK / W / M / S / D 顺序显示非零计数，W 只计带编号的 worker（含 architect）', () => {
    const p = bgProject({
      sessions: [sess('d-architect', 'idle'), sess('d-worker-1', 'busy'), sess('d-triage', 'idle'), sess('d-worker-2', 'dormant')],
      labels: { 'd-architect': 'W-0（Architect）', 'd-worker-1': 'W-1' },
      monitors: [monitor('m1', {}, 'running')],
      schedulers: [{ id: 'S-1', name: 's', title: 't', enabled: true, archived: false } as unknown as NonNullable<OverviewInput['schedulers']>[number]],
      tasks: [task('TK-1', 'in_progress'), task('TK-2', 'review'), task('TK-3', 'todo')],
      discussions: [disc('D-1', 'needs-user')]
    })
    const s = backgroundSummary(p)
    expect(s.text).toBe('My Demo: 2 TK, 2 W, 1 M, 1 S, 1 D')
    expect(s.full).toBe('2 tasks, 2 workers, 1 monitor, 1 scheduler, 1 unread question')
    expect(s.counts.map((c) => c.abbr)).toEqual(['TK', 'W', 'M', 'S', 'D'])
  })

  it('计数为 0 的项省略，单复数正确', () => {
    const p = bgProject({ tasks: [task('TK-1', 'in_progress')], labels: {}, sessions: [sess('d-triage', 'idle')], discussions: [disc('D-1', 'needs-user'), disc('D-2', 'needs-user')] })
    const s = backgroundSummary(p)
    expect(s.text).toBe('My Demo: 1 TK, 2 D')
    expect(s.full).toBe('1 task, 2 unread questions')
  })

  it('全部为 0 时只显示项目名，全称为空', () => {
    const s = backgroundSummary(bgProject({ sessions: [sess('d-triage', 'idle')] }))
    expect(s).toEqual({ text: 'My Demo', full: '', counts: [] })
  })

  it('D 只计等你回答且未读的讨论：已读的不计；没有 backgroundRun 时不显示计数', () => {
    const read = bgProject({ discussions: [disc('D-1', 'needs-user'), disc('D-2', 'needs-user')], discussionReads: { 'D-1': 0 } })
    expect(backgroundSummary(read).text).toBe('My Demo: 1 D')
    expect(backgroundSummary(read).full).toBe('1 unread question')
    expect(backgroundSummary({ name: 'X', backgroundRun: undefined }).text).toBe('X')
  })
})
