import { AWAKE_BEAT_MS, SleepLedger } from '../../src/main/proc/awakeClock'
import { describe, expect, it } from 'vitest'
import type { LongRunningCmd, MergingInfo, SessionRuntime, SessionStatus, SystemLoadInfo, Task } from '../../src/shared/types'
import { INTEGRATION_DIRTY_LABEL } from '../../src/shared/integrationDirty'
import type { AppMergeView } from '../../src/shared/appMerge'
import {
  DEFAULT_WATCHDOG,
  Watchdog,
  WATCHDOG_ACTOR,
  WATCHDOG_PREFIX,
  type WatchdogDeps,
  type WatchdogProject,
  type WatchdogReport
} from '../../src/main/watchdog'
import { reviewBranchName } from '../../src/main/git/reviewLanding'
import type { ProcInfo } from '../../src/main/procScan'
import { classifyEvent } from '../../src/main/notifier'
import type { Discussion } from '../../src/shared/types'

const MIN = 60_000
const T0 = 1_000_000_000

const session = (role: string, status: SessionStatus, extra: Partial<SessionRuntime> = {}): SessionRuntime => ({
  name: `p-${role}`,
  role,
  model: 'm',
  cwd: '',
  status,
  ...extra
})

interface Harness {
  wd: Watchdog
  clock: { t: number }
  sessions: SessionRuntime[]
  stopped: Set<string>
  reports: WatchdogReport[]
  alerts: Map<string, string | undefined>
  lastOutput: Map<string, number>
  state: { mcp: boolean; dirty: boolean }
}

function harness(initial: SessionRuntime[], over: Partial<WatchdogDeps> = {}): Harness {
  const clock = { t: T0 }
  const sessions = [...initial]
  const stopped = new Set<string>()
  const reports: WatchdogReport[] = []
  const alerts = new Map<string, string | undefined>()
  const lastOutput = new Map<string, number>()
  const state = { mcp: true, dirty: false }
  const project = (): WatchdogProject => ({ slug: 'p', sessions, manuallyStopped: stopped, anchor: 'p-triage' })
  const wd = new Watchdog({
    thresholds: DEFAULT_WATCHDOG,
    now: () => clock.t,
    projects: () => [project()],
    lastOutputAt: (n) => lastOutput.get(n),
    probeMcp: () => Promise.resolve(state.mcp),
    gitDirty: () => Promise.resolve(state.dirty),
    report: (r) => void reports.push(r),
    setAlert: (_slug, name, text) => void alerts.set(name, text),
    ...over
  })
  return { wd, clock, sessions, stopped, reports, alerts, lastOutput, state }
}

const set = (h: Harness, role: string, status: SessionStatus, extra: Partial<SessionRuntime> = {}): void => {
  const i = h.sessions.findIndex((s) => s.role === role)
  h.sessions[i] = { ...h.sessions[i], status, ...extra }
}

describe('longBusy：忙碌达到门槛的会话（需要保持终端挂载，TK-116）', () => {
  it('busy ≥ stuckBusyMin 才算；变回 idle 后不再算', async () => {
    const h = harness([session('worker-1', 'busy')])
    await h.wd.tick() // busy 起点
    expect(h.wd.longBusy(T0 + 19 * MIN).size).toBe(0)
    expect([...h.wd.longBusy(T0 + 20 * MIN)]).toEqual(['p-worker-1'])
    set(h, 'worker-1', 'idle')
    h.clock.t += MIN
    await h.wd.tick()
    expect(h.wd.longBusy(T0 + 60 * MIN).size).toBe(0)
  })
})

describe('卡住：busy 超过 20 分钟且 PTY 10 分钟无输出', () => {
  it('三个条件同时满足才告警', async () => {
    const h = harness([session('worker-1', 'busy')])
    h.lastOutput.set('p-worker-1', T0)
    await h.wd.tick() // 起点
    h.clock.t = T0 + 19 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([]) // 忙碌不足 20 分钟
    h.clock.t = T0 + 21 * MIN
    h.lastOutput.set('p-worker-1', T0 + 20 * MIN)
    await h.wd.tick()
    expect(h.reports).toEqual([]) // 1 分钟前还有输出
    h.clock.t = T0 + 31 * MIN
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
    expect(h.reports[0]).toMatchObject({ key: 'stuck:p-worker-1', session: 'p-worker-1', label: '可能卡住' })
    expect(h.reports[0].detail).toContain('已忙碌 31 分钟')
    expect(h.reports[0].detail).toContain('11 分钟没有任何输出')
    expect(h.alerts.get('p-worker-1')).toContain('可能卡住')
  })

  it('PTY 未挂载（没有输出时间）时不判定；变回 idle 后清除异常原因并重新计时', async () => {
    const h = harness([session('worker-1', 'busy')])
    await h.wd.tick()
    h.clock.t = T0 + 60 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([]) // lastOutputAt 未知：跳过
    h.lastOutput.set('p-worker-1', T0)
    await h.wd.tick()
    expect(h.alerts.get('p-worker-1')).toContain('可能卡住')
    set(h, 'worker-1', 'idle')
    h.clock.t += MIN
    await h.wd.tick()
    expect(h.alerts.get('p-worker-1')).toBeUndefined()
    set(h, 'worker-1', 'busy') // 重新忙碌：busy 起点重置
    h.clock.t += MIN
    await h.wd.tick()
    expect(h.alerts.get('p-worker-1')).toBeUndefined()
  })
})

describe('意外离线 / 失败', () => {
  it('离线超过阈值且不是手动停止：告警；手动停止不告警', async () => {
    const h = harness([session('worker-1', 'offline'), session('reviewer', 'offline')])
    h.stopped.add('p-reviewer')
    await h.wd.tick()
    h.clock.t = T0 + 1 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([]) // 不足 2 分钟（启动 / 重启的瞬时状态）
    h.clock.t = T0 + 3 * MIN
    await h.wd.tick()
    expect(h.reports.map((r) => [r.key, r.label])).toEqual([['offline:p-worker-1', '意外离线']])
    expect(h.alerts.get('p-reviewer')).toBeUndefined()
  })

  it('休眠（空闲被守护进程回收）不是异常：不告警、不标异常原因（TK-125）', async () => {
    const h = harness([session('worker-1', 'dormant'), session('reviewer', 'dormant')])
    await h.wd.tick()
    h.clock.t = T0 + 120 * MIN
    await h.wd.tick()
    h.clock.t = T0 + 240 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([])
    expect(h.alerts.get('p-worker-1')).toBeUndefined()
  })

  it('同一会话的离线告警状态不变只报一次，不按 30 分钟重复；恢复后再离线才重新报告（TK-125）', async () => {
    const h = harness([session('worker-1', 'offline')])
    await h.wd.tick()
    h.clock.t = T0 + 3 * MIN
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
    for (const m of [40, 80, 200]) {
      h.clock.t = T0 + m * MIN
      await h.wd.tick()
    }
    expect(h.reports).toHaveLength(1)
    set(h, 'worker-1', 'idle')
    h.clock.t += MIN
    await h.wd.tick()
    set(h, 'worker-1', 'offline')
    h.clock.t += MIN
    await h.wd.tick()
    h.clock.t += 3 * MIN
    await h.wd.tick()
    expect(h.reports).toHaveLength(2)
  })

  it('failed 也告警（带错误原因）；恢复后清除异常原因', async () => {
    const h = harness([session('worker-1', 'failed', { error: 'boom' })])
    await h.wd.tick()
    h.clock.t = T0 + 3 * MIN
    await h.wd.tick()
    expect(h.reports[0]).toMatchObject({ label: '会话失败' })
    expect(h.reports[0].detail).toContain('boom')
    set(h, 'worker-1', 'idle', { error: undefined })
    h.clock.t += MIN
    await h.wd.tick()
    expect(h.alerts.get('p-worker-1')).toBeUndefined()
  })

  it('手动停止后又启动：再离线就算意外', async () => {
    const h = harness([session('worker-1', 'offline')])
    h.stopped.add('p-worker-1')
    await h.wd.tick()
    h.clock.t = T0 + 10 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([])
    h.stopped.delete('p-worker-1') // 用户启动后（controller 清除标记）
    set(h, 'worker-1', 'idle')
    h.clock.t += MIN
    await h.wd.tick()
    set(h, 'worker-1', 'offline') // 随后意外离线
    h.clock.t += MIN
    await h.wd.tick()
    h.clock.t += 3 * MIN
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
  })
})

describe('MCP 服务自检', () => {
  it('连续失败 2 次才告警（挂在 triage 名下）；恢复后清零', async () => {
    const h = harness([session('triage', 'idle')])
    h.state.mcp = false
    await h.wd.tick()
    expect(h.reports).toEqual([])
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
    expect(h.reports[0]).toMatchObject({ key: 'mcp', session: 'p-triage', label: 'MCP 服务异常' })
    h.state.mcp = true
    await h.wd.tick()
    expect(h.alerts.get('p-triage')).toBeUndefined()
    h.state.mcp = false
    await h.wd.tick() // 重新计数
    expect(h.alerts.get('p-triage')).toBeUndefined()
  })

  it('探测函数抛错按失败处理', async () => {
    const h = harness([session('triage', 'idle')], { probeMcp: () => Promise.reject(new Error('x')) })
    await h.wd.tick()
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
  })
})

describe('reviewer 主工作目录不干净', () => {
  const reviewer = (extra: Partial<SessionRuntime> = {}): SessionRuntime => session('reviewer', 'idle', { cwd: '/integration', ...extra })

  it('reviewer 在自己的 worktree 合并（TK-514）：主工作目录不干净按 integrationDir 判定，reviewer 目录的改动不报', async () => {
    const dirty = { integ: false, rv: true }
    const sessions = [session('reviewer', 'idle', { cwd: '/wts/reviewer' })]
    const h = harness(sessions, {
      projects: () => [{ slug: 'p', sessions, manuallyStopped: new Set(), anchor: 'p-triage', integrationDir: '/repo' }],
      gitDirty: (cwd) => Promise.resolve(cwd === '/repo' ? dirty.integ : dirty.rv)
    })
    await h.wd.tick()
    h.clock.t = T0 + 11 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([]) // 只是 reviewer 目录有改动
    dirty.integ = true
    await h.wd.tick()
    h.clock.t = T0 + 22 * MIN
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
    expect(h.reports[0]).toMatchObject({ key: 'dirty:p', session: 'p-reviewer', label: INTEGRATION_DIRTY_LABEL })
    expect(h.reports[0].detail).toContain('/repo')
    expect(h.reports[0].detail).toContain('快进会被暂缓')
  })

  it('app 自动合并（TK-557）：没有 reviewer 会话；进度看 app 的状态，主工作目录不干净照样报', async () => {
    const state: { dirty: boolean; view: AppMergeView } = { dirty: false, view: { enabled: true, queue: [], held: [], current: { kind: 'merge', taskId: 'TK-1', step: '检查 2/4', command: 'yarn test', startedAt: T0 } } }
    const review = { id: 'TK-1', title: 't', status: 'review', assignee: 'p-worker-1', updatedAt: new Date(T0 - 600 * MIN).toISOString() } as unknown as Task
    const h = harness([session('worker-1', 'idle')], {
      projects: () => [{ slug: 'p', sessions: [session('worker-1', 'idle')], manuallyStopped: new Set(), anchor: 'p-architect', integrationDir: '/repo', appMerge: state.view }],
      gitDirty: () => Promise.resolve(state.dirty),
      tasks: () => Promise.resolve([review])
    })
    await h.wd.tick()
    expect(h.reports).toEqual([]) // 正在合并，不报久未合并
    h.clock.t = T0 + 24 * 60 * MIN
    await h.wd.tick()
    expect(h.reports.map((r) => r.label)).toEqual(['合并长时间未完成'])
    expect(h.reports[0].detail).toContain('检查 2/4（yarn test）')
    state.view = { enabled: true, queue: [], held: [{ taskId: 'TK-1', reason: '核对用户决定没能完成' }] }
    state.dirty = true
    await h.wd.tick()
    h.clock.t += 60 * MIN
    await h.wd.tick()
    const texts = h.reports.map((r) => r.detail).join('\n')
    expect(texts).toContain('合并停下：核对用户决定没能完成')
    expect(h.reports.find((r) => r.label === INTEGRATION_DIRTY_LABEL)).toMatchObject({ session: 'p-architect' })
    expect(texts).not.toContain('reviewer')
  })

  it('合并前验证：久未合并时说明在验证；超过 90 分钟提醒', async () => {
    const review = { id: 'TK-1', title: 't', status: 'review', assignee: 'p-worker-1', updatedAt: new Date(T0 - 600 * MIN).toISOString() } as unknown as Task
    const verify = { current: { taskId: 'TK-1', step: '选择测试', startedAt: T0 }, queue: [] }
    const h = harness([session('worker-1', 'idle')], {
      projects: () => [{ slug: 'p', sessions: [session('worker-1', 'idle')], manuallyStopped: new Set(), anchor: 'p-architect', integrationDir: '/repo', appMerge: { enabled: true, queue: [], held: [], verify } }],
      tasks: () => Promise.resolve([review])
    })
    await h.wd.tick()
    expect(h.reports.map((r) => r.detail).join()).toContain('正在做合并前验证：选择测试')
    h.clock.t = T0 + 91 * MIN
    await h.wd.tick()
    expect(h.reports.map((r) => r.label)).toContain('合并前验证长时间未完成')
  })

  it('app 合并、同步主工作分支超时：说明是哪个', async () => {
    const report = async (current: NonNullable<AppMergeView['current']>): Promise<string[]> => {
      const h = harness([session('worker-1', 'idle')], { projects: () => [{ slug: 'p', sessions: [session('worker-1', 'idle')], manuallyStopped: new Set(), anchor: 'p-architect', integrationDir: '/repo', appMerge: { enabled: true, queue: [], held: [], current } }] })
      await h.wd.tick()
      return h.reports.map((r) => `${r.label}：${r.detail}`)
    }
    const day = 24 * 60 * MIN
    expect(await report({ kind: 'sync', taskId: 'TK-5', step: '检查 1/1', startedAt: T0 })).toEqual([])
    expect((await report({ kind: 'sync', taskId: 'TK-5', step: '检查 1/1', startedAt: T0 - day })).join()).toContain('同步主工作分支长时间未完成：把主工作分支同步到父任务 TK-5')
    expect((await report({ kind: 'merge', taskId: 'TK-6', step: '检查 1/1', startedAt: T0 - day })).join()).toContain('合并长时间未完成：TK-6 的合并')
  })

  it('持续 10 分钟以上才告警，挂在 reviewer 名下', async () => {
    const h = harness([reviewer()])
    h.state.dirty = true
    await h.wd.tick()
    h.clock.t = T0 + 9 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([])
    h.clock.t = T0 + 11 * MIN
    await h.wd.tick()
    expect(h.reports[0]).toMatchObject({ key: 'dirty:p', session: 'p-reviewer', label: '主工作目录不干净' })
    expect(h.reports[0].detail).toContain('/integration')
  })

  it('告警详情带文件明细（TK-487）；明细收集失败时只退回原文案；告警标签供界面识别', async () => {
    const h = harness([reviewer()], { dirtyDetail: (slug, cwd) => Promise.resolve(`- ${slug}:${cwd}/stray.tmp（未跟踪，3B）`) })
    h.state.dirty = true
    await h.wd.tick()
    h.clock.t = T0 + 11 * MIN
    await h.wd.tick()
    expect(h.reports[0].label).toBe(INTEGRATION_DIRTY_LABEL)
    expect(h.reports[0].detail).toContain('- p:/integration/stray.tmp（未跟踪，3B）')
    expect(h.alerts.get('p-reviewer')).toContain(INTEGRATION_DIRTY_LABEL)
    const h2 = harness([reviewer()], { dirtyDetail: () => Promise.reject(new Error('git 失败')) })
    h2.state.dirty = true
    await h2.wd.tick()
    h2.clock.t = T0 + 11 * MIN
    await h2.wd.tick()
    expect(h2.reports[0].detail).toContain('有未提交的改动')
  })

  it('中途变干净则重新计时；reviewer 离线 / 没有工作目录时不检查', async () => {
    const h = harness([reviewer()])
    h.state.dirty = true
    await h.wd.tick()
    h.clock.t = T0 + 8 * MIN
    h.state.dirty = false
    await h.wd.tick()
    h.state.dirty = true
    h.clock.t = T0 + 12 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([]) // 从 12 分钟处重新计时
    const off = harness([reviewer({ status: 'offline' })], { gitDirty: () => Promise.reject(new Error('不应被调用')) })
    await off.wd.tick()
    const nocwd = harness([reviewer({ cwd: '' })], { gitDirty: () => Promise.reject(new Error('不应被调用')) })
    await nocwd.wd.tick()
    expect([off.reports, nocwd.reports]).toEqual([[], []])
  })

  it('git 检查失败只记日志，不影响其他巡检', async () => {
    const errors: string[] = []
    const h = harness([reviewer(), session('worker-1', 'offline')], { gitDirty: () => Promise.reject(new Error('git 坏了')), onError: (m) => void errors.push(m) })
    await h.wd.tick()
    h.clock.t = T0 + 3 * MIN
    await h.wd.tick()
    expect(errors[0]).toContain('git 坏了')
    expect(h.reports.map((r) => r.key)).toEqual(['offline:p-worker-1'])
  })
})

describe('去重与开关', () => {
  it('同一问题 30 分钟内不重复告警，过后再告警；异常原因持续显示（会随时间变化的告警，如卡住）', async () => {
    const h = harness([session('worker-1', 'busy')])
    h.lastOutput.set('p-worker-1', T0)
    await h.wd.tick()
    h.clock.t = T0 + 60 * MIN
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
    h.clock.t = T0 + 80 * MIN
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
    expect(h.alerts.get('p-worker-1')).toContain('可能卡住')
    h.clock.t = T0 + 92 * MIN // 距首次告警 32 分钟
    await h.wd.tick()
    expect(h.reports).toHaveLength(2)
  })

  it('enabled=false 完全不巡检', async () => {
    const h = harness([session('worker-1', 'offline')], { thresholds: { ...DEFAULT_WATCHDOG, enabled: false } })
    await h.wd.tick()
    h.clock.t = T0 + 60 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([])
  })

  it('阈值可由设置覆盖', async () => {
    const h = harness([session('worker-1', 'offline')], { thresholds: { ...DEFAULT_WATCHDOG, offlineMin: 10 } })
    await h.wd.tick()
    h.clock.t = T0 + 5 * MIN
    await h.wd.tick()
    expect(h.reports).toEqual([])
    h.clock.t = T0 + 11 * MIN
    await h.wd.tick()
    expect(h.reports).toHaveLength(1)
  })
})

describe('告警事件 → 系统通知', () => {
  it('巡检 error 事件被 notifier 识别，按会话 + 标签去重，点击打开该会话', () => {
    const e = { seq: 1, ts: '', actor: 'flagship', kind: 'error' as const, ref: 'p-worker-1', text: `${WATCHDOG_PREFIX}可能卡住：已忙碌 31 分钟，且 11 分钟没有任何输出` }
    expect(classifyEvent(e, 'Proj', new Set(['p-worker-1']))).toEqual({
      key: 'watchdog:p-worker-1:可能卡住',
      title: 'Proj：可能卡住（p-worker-1）',
      body: '已忙碌 31 分钟，且 11 分钟没有任何输出',
      ref: 'session:p-worker-1'
    })
  })
})

describe('任务状态一致性巡检 (TK-49)', () => {
  const task = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({
    id,
    title: `任务 ${id}`,
    status,
    priority: 'P1',
    createdBy: 'p-architect',
    assignee: 'p-worker-1',
    branch: `task/${id}`,
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    body: '',
    ...extra
  })

  interface TH {
    wd: Watchdog
    clock: { t: number }
    tasks: Task[]
    sessions: SessionRuntime[]
    reports: WatchdogReport[]
    notes: Array<{ id: string; note: string; actor: string }>
    merged: Map<string, boolean | undefined>
    mergedCalls: string[]
  }

  function th(tasks: Task[], sessions: SessionRuntime[], over: Partial<WatchdogDeps> = {}): TH {
    const clock = { t: T0 }
    const h: TH = { wd: undefined as unknown as Watchdog, clock, tasks, sessions, reports: [], notes: [], merged: new Map(), mergedCalls: [] }
    h.wd = new Watchdog({
      thresholds: DEFAULT_WATCHDOG,
      now: () => clock.t,
      projects: () => [{ slug: 'p', sessions: h.sessions, manuallyStopped: new Set(), anchor: 'p-triage' }],
      lastOutputAt: () => undefined,
      probeMcp: () => Promise.resolve(true),
      gitDirty: () => Promise.resolve(false),
      tasks: () => Promise.resolve(h.tasks),
      noteTask: async (_slug, id, note, actor) => void h.notes.push({ id, note, actor }),
      branchMerged: async (_slug, branch) => {
        h.mergedCalls.push(branch)
        return h.merged.get(branch)
      },
      report: (r) => void h.reports.push(r),
      setAlert: () => undefined,
      ...over
    })
    return h
  }
  // 会话离线本身也会触发既有的“意外离线”告警；这里只看任务一致性相关的告警。
  const labels = (h: TH): string[] => h.reports.map((r) => r.label).filter((l) => l !== '意外离线')
  const tick = async (h: TH, advanceMin: number): Promise<void> => {
    h.clock.t += advanceMin * MIN
    await h.wd.tick()
  }

  function set1(h: TH, role: string, status: SessionStatus): void {
    const i = h.sessions.findIndex((s) => s.role === role)
    h.sessions[i] = { ...h.sessions[i], status }
  }

  describe('只告警（不改状态）', () => {
    it('in_progress / rejected 任务的负责人离线超过 10 分钟', async () => {
      const h = th([task('TK-1', 'in_progress'), task('TK-2', 'rejected'), task('TK-3', 'todo', { assignee: undefined })], [session('worker-1', 'offline')])
      await tick(h, 0)
      await tick(h, 9)
      expect(labels(h)).toEqual([])
      await tick(h, 2)
      expect(labels(h)).toEqual(['任务负责人离线'])
      expect(h.reports.find((r) => r.label === '任务负责人离线')?.detail).toContain('TK-1、TK-2')
      expect(h.tasks.map((t) => t.status)).toEqual(['in_progress', 'rejected', 'todo'])
    })

    it('负责人回来后计时清零；手动停止的会话离线同样算（任务仍无人处理）', async () => {
      const h = th([task('TK-1', 'in_progress')], [session('worker-1', 'offline')])
      await tick(h, 0)
      await tick(h, 8)
      set1(h, 'worker-1', 'idle')
      await tick(h, 1)
      set1(h, 'worker-1', 'offline')
      await tick(h, 5) // 重新计时，只离线了 5 分钟
      expect(labels(h)).toEqual([])
    })

    it('同一负责人同时有 2 个以上 in_progress', async () => {
      const h = th([task('TK-1', 'in_progress'), task('TK-2', 'in_progress'), task('TK-3', 'in_progress', { assignee: 'p-worker-2' })], [session('worker-1', 'busy'), session('worker-2', 'busy')])
      await tick(h, 1)
      expect(labels(h)).toEqual(['同时进行多个任务'])
      expect(h.reports[0].session).toBe('p-worker-1')
      expect(h.reports[0].detail).toContain('TK-1、TK-2')
    })

    it('TK-146：同一组"同时多个"error 6 小时内只记一次；任务组变化算新问题', async () => {
      const h = th([task('TK-1', 'in_progress'), task('TK-2', 'in_progress')], [session('worker-1', 'busy')])
      await tick(h, 1)
      for (let i = 0; i < 10; i++) await tick(h, 30) // 5 小时
      expect(labels(h).filter((l) => l === '同时进行多个任务')).toHaveLength(1)
      await tick(h, 61) // 超过 6 小时
      expect(labels(h).filter((l) => l === '同时进行多个任务')).toHaveLength(2)
      h.tasks.push(task('TK-9', 'in_progress'))
      await tick(h, 1)
      expect(labels(h).filter((l) => l === '同时进行多个任务')).toHaveLength(3)
    })

    it('TK-146：疑似僵尸任务只通知 task-manager 一次（6 小时内不重复），不改状态', async () => {
      const sent: Array<{ slug: string; text: string }> = []
      const quiet = task('TK-2', 'in_progress', { body: '' })
      const active = task('TK-1', 'in_progress')
      const h = th([active, quiet], [session('worker-1', 'busy')], {
        branchCommitAt: async (_slug, branch) => (branch === 'task/TK-1' ? h.clock.t - 60_000 : undefined),
        notifyTaskManager: (slug, _key, text) => void sent.push({ slug, text })
      })
      await tick(h, 1)
      expect(sent).toHaveLength(1) // TK-1 分支有新提交；只有 TK-2 静默
      expect(sent[0].text).toContain('疑似僵尸任务 TK-2')
      await tick(h, 30)
      await tick(h, 30)
      expect(sent).toHaveLength(1)
      await tick(h, 6 * 60)
      expect(sent).toHaveLength(2) // 超过 6 小时再提示一次
      expect(h.tasks.map((t) => t.status)).toEqual(['in_progress', 'in_progress'])
    })

    it('TK-689：分支提交时间查不出来的任务不提示疑似僵尸', async () => {
      const sent: string[] = []
      const h = th([task('TK-1', 'in_progress', { body: '' }), task('TK-2', 'in_progress', { body: '' })], [session('worker-1', 'busy')], {
        branchCommitAt: async (_slug, branch) => {
          if (branch === 'task/TK-1') throw new Error('子仓库查不了')
          return undefined
        },
        notifyTaskManager: (_slug, _key, text) => void sent.push(text)
      })
      await tick(h, 1)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toContain('疑似僵尸任务 TK-2')
    })

    describe('TK-308：执行中任务的负责人闲置 / 休眠', () => {
      interface Idle {
        nudges: Array<{ name: string; text: string }>
        escalations: string[]
        events: Array<{ kind: string; ref: string }>
        wakes: string[]
      }
      function idleHarness(tasks: Task[], sessions: SessionRuntime[], over: Partial<WatchdogDeps> = {}): TH & Idle {
        const rec: Idle = { nudges: [], escalations: [], events: [], wakes: [] }
        const h = th(tasks, sessions, {
          nudgeSession: (_slug, name, _key, text) => void rec.nudges.push({ name, text }),
          notifyArchitect: (_slug, _key, text) => void rec.escalations.push(text),
          recordEvent: (_slug, e) => void rec.events.push({ kind: e.kind, ref: e.ref }),
          ...over
        })
        return Object.assign(h, rec)
      }

      it('闲置满 15 分钟催办一次（含 dormant）；再过 30 分钟无变化通知 Architect 并写事件，只升级一次', async () => {
        const h = idleHarness([task('TK-1', 'in_progress', { body: '- 2026-11-26 11:14 · p-worker-1：等 architect 通知恢复后再压测' })], [session('worker-1', 'dormant')])
        await tick(h, 1)
        await tick(h, 10)
        expect(h.nudges).toHaveLength(0) // 才 10 分钟
        await tick(h, 5)
        expect(h.nudges).toHaveLength(1)
        expect(h.nudges[0].name).toBe('p-worker-1')
        expect(h.nudges[0].text).toContain('TK-1（执行中）已闲置')
        expect(h.nudges[0].text).toContain('blocked')
        expect(h.events.map((e) => e.kind)).toEqual(['task_nudged'])
        await tick(h, 20)
        expect(h.escalations).toHaveLength(0)
        await tick(h, 10)
        expect(h.escalations).toHaveLength(1)
        expect(h.escalations[0]).toContain('TK-1')
        expect(h.escalations[0]).toContain('等 architect 通知恢复后再压测')
        expect(h.events.map((e) => e.kind)).toEqual(['task_nudged', 'task_stall_escalated'])
        await tick(h, 120)
        expect(h.nudges).toHaveLength(1)
        expect(h.escalations).toHaveLength(1)
      })

      it('任务有更新（updatedAt 变了）后计数清零，重新计时', async () => {
        const h = idleHarness([task('TK-1', 'in_progress')], [session('worker-1', 'idle')])
        await tick(h, 1)
        await tick(h, 16)
        expect(h.nudges).toHaveLength(1)
        h.tasks[0] = { ...h.tasks[0], updatedAt: new Date(h.clock.t).toISOString() } // 负责人写了进展
        await tick(h, 1)
        await tick(h, 29)
        expect(h.escalations).toHaveLength(0) // 清零了：不升级
        await tick(h, 5)
        expect(h.nudges).toHaveLength(2) // 重新闲置满 15 分钟再催办
      })

      it('负责人忙碌时清零；催办后它去干活又闲置，不会直接升级', async () => {
        const h = idleHarness([task('TK-1', 'in_progress')], [session('worker-1', 'idle')])
        await tick(h, 1)
        await tick(h, 16)
        expect(h.nudges).toHaveLength(1)
        set1(h, 'worker-1', 'busy')
        await tick(h, 5)
        set1(h, 'worker-1', 'idle')
        await tick(h, 40)
        expect(h.escalations).toHaveLength(0)
      })

      it('额度限制期间、有待投递注入、blocked / todo / review 的任务都不触发', async () => {
        const quota = idleHarness([task('TK-1', 'in_progress')], [session('worker-1', 'dormant')], { quotaWait: () => '限额中，15:30 重置' })
        await tick(quota, 1)
        await tick(quota, 60)
        expect(quota.nudges).toHaveLength(0)
        const pending = idleHarness([task('TK-1', 'in_progress')], [session('worker-1', 'idle')], { pendingInjections: () => 1 })
        await tick(pending, 1)
        await tick(pending, 60)
        expect(pending.nudges).toHaveLength(0)
        for (const status of ['blocked', 'todo', 'review'] as const) {
          const h = idleHarness([task('TK-1', status)], [session('worker-1', 'idle')])
          await tick(h, 1)
          await tick(h, 60)
          expect(h.nudges).toHaveLength(0)
        }
      })

      it('负责人因智能 Profile 等待网络确认而暂停（TK-333）：不算闲置、不催办', async () => {
        const h = idleHarness([task('TK-1', 'in_progress')], [{ ...session('worker-1', 'dormant'), networkHold: '自动' }])
        await tick(h, 1)
        await tick(h, 60)
        expect(h.nudges).toHaveLength(0)
        expect(h.escalations).toHaveLength(0)
      })

      it('被打回（rejected）的任务同样催办', async () => {
        const h = idleHarness([task('TK-1', 'rejected')], [session('worker-1', 'idle')])
        await tick(h, 1)
        await tick(h, 16)
        expect(h.nudges).toHaveLength(1)
      })
    })

    it('已暂停（释放为 todo）的任务不计入"同时多个进行中"，也不占负责人（TK-88）', async () => {
      const paused = task('TK-2', 'todo', { assignee: undefined, branch: 'task/TK-2-x', pausedReason: '用户要求 18:00 后再做' })
      const h = th([task('TK-1', 'in_progress'), paused], [session('worker-1', 'busy')])
      await tick(h, 1)
      expect(labels(h)).toEqual([])
    })

    it('review 任务分支已合入主工作分支：持续满 15 分钟才告警，任务状态不变（TK-153）', async () => {
      const h = th([task('TK-1', 'review')], [session('worker-1', 'idle')])
      h.merged.set('task/TK-1', true)
      await tick(h, 1)
      expect(h.reports).toEqual([]) // 宽限期内：reviewer 可能正要记录 merge_result
      await tick(h, 13)
      expect(h.reports).toEqual([])
      await tick(h, 2)
      expect(labels(h)).toEqual(['任务已合入但仍在 review'])
      expect(h.tasks[0].status).toBe('review')
    })

    it('TK-153：宽限期内任务变为 merged，起点被清除、不告警；之后再次进入"已合入但仍 review"重新计时', async () => {
      const h = th([task('TK-1', 'review')], [session('worker-1', 'idle')])
      h.merged.set('task/TK-1', true)
      await tick(h, 1)
      await tick(h, 10)
      h.tasks[0].status = 'merged' // reviewer 记录了 merge_result
      await tick(h, 10)
      expect(h.reports).toEqual([])
      h.tasks[0].status = 'review' // 被重新提交
      await tick(h, 1) // 重新计时（若起点没清除，这里已超 15 分钟）
      await tick(h, 10)
      expect(h.reports.filter((r) => r.label === '任务已合入但仍在 review')).toEqual([])
    })

    it('review 超过 30 分钟没有合并结果：告警；未到 30 分钟或分支没合入则不告警', async () => {
      const h = th([task('TK-1', 'review')], [session('worker-1', 'idle')])
      h.merged.set('task/TK-1', false)
      await tick(h, 29)
      expect(h.reports).toEqual([])
      await tick(h, 2)
      expect(labels(h)).toEqual(['任务久未合并'])
    })

    it('merged 任务但分支不在主工作分支：告警；已合入或分支不存在（无法判断）不告警；已确认的不再重复检查', async () => {
      const h = th(
        [task('TK-1', 'merged'), task('TK-2', 'merged'), task('TK-3', 'merged'), task('TK-4', 'merged', { branch: undefined })],
        [session('worker-1', 'idle')]
      )
      h.merged.set('task/TK-1', false)
      h.merged.set('task/TK-2', true)
      h.merged.set('task/TK-3', undefined)
      await tick(h, 1)
      expect(labels(h)).toEqual(['已合并的任务不在主工作分支'])
      expect(h.reports[0].detail).toContain('TK-1')
      h.mergedCalls.length = 0
      await tick(h, 1)
      expect(h.mergedCalls).not.toContain('task/TK-2') // 已确认合入，不再检查
      expect(h.mergedCalls).toContain('task/TK-1')
      expect(h.reports.filter((r) => r.label === '已合并的任务不在主工作分支')).toHaveLength(1) // 已报告过：每个任务只报一次（本机看板 TK-27）
      await tick(h, 1)
      expect(h.reports.filter((r) => r.label === '已合并的任务不在主工作分支')).toHaveLength(1)
    })
  })

  describe('父任务与子任务', () => {
    it('子任务只合入了父任务分支：不报「不在主工作分支」；尝试性父任务等用户确认：不报久未合并', async () => {
      const h = th([task('TK-1', 'review', { main: { tentative: true } }), task('TK-2', 'merged', { parentId: 'TK-1' })], [session('worker-1', 'idle')])
      h.merged.set('task/TK-2', false)
      for (let i = 0; i < 5; i++) await tick(h, 30)
      expect(labels(h)).toEqual([])
    })
  })

  describe('merged 任务按 mergeCommit 判定（TK-202）', () => {
    it('分支 ref 被移走 / 覆盖，但 mergeCommit 已在主工作分支里：不告警；mergeCommit 不在主工作分支则仍按分支判定', async () => {
      const h = th([task('TK-1', 'merged', { mergeCommit: 'abc1234' }), task('TK-2', 'merged', { mergeCommit: 'def5678' })], [session('worker-1', 'idle')], {
        commitMerged: async (_slug, c) => (c === 'abc1234' ? true : undefined)
      })
      h.merged.set('task/TK-1', false) // 分支被另一个项目的同名分支覆盖，已不是主工作分支的祖先
      h.merged.set('task/TK-2', false)
      await tick(h, 1)
      expect(labels(h)).toEqual(['已合并的任务不在主工作分支'])
      expect(h.reports[0].detail).toContain('TK-2')
      expect(h.reports.some((r) => r.detail.includes('TK-1'))).toBe(false)
    })
  })

  describe('留痕与去重', () => {
    it('首次告警在相关任务上追加备注（actor 为 flagship-watchdog），持续存在不重复追加', async () => {
      const h = th([task('TK-1', 'review')], [session('worker-1', 'idle')])
      h.merged.set('task/TK-1', true)
      await tick(h, 1)
      await tick(h, 15)
      expect(h.notes).toEqual([{ id: 'TK-1', note: expect.stringContaining('watchdog：任务已合入但仍在 review'), actor: WATCHDOG_ACTOR }])
      await tick(h, 1)
      await tick(h, 1)
      expect(h.notes).toHaveLength(1)
    })

    it('同类告警 30 分钟内只报一次；问题消失后再出现会重新追加备注', async () => {
      const h = th([task('TK-1', 'review')], [session('worker-1', 'idle')])
      h.merged.set('task/TK-1', true)
      await tick(h, 1)
      await tick(h, 15) // 宽限期（15 分钟）过后首次告警
      await tick(h, 10)
      expect(h.reports).toHaveLength(1)
      await tick(h, 25) // 超过去重窗口
      expect(h.reports).toHaveLength(2)
      expect(h.notes).toHaveLength(1)
      h.merged.set('task/TK-1', false)
      h.tasks[0].updatedAt = new Date(h.clock.t).toISOString()
      await tick(h, 1) // 问题消失
      h.merged.set('task/TK-1', true)
      await tick(h, 1) // 再次出现（重新计宽限期）
      await tick(h, 15)
      expect(h.notes).toHaveLength(2)
    })

    it('告警事件文本带"巡检："前缀，通知按会话归属', async () => {
      const h = th([task('TK-1', 'review')], [session('worker-1', 'idle')])
      h.merged.set('task/TK-1', true)
      await tick(h, 1)
      await tick(h, 15)
      const r = h.reports[0]
      const ev = { seq: 1, ts: 'x', actor: 'flagship', kind: 'error' as const, ref: r.session, text: `${WATCHDOG_PREFIX}${r.label}：${r.detail}` }
      expect(classifyEvent(ev, 'P', new Set(['p-worker-1']))).toMatchObject({ ref: 'session:p-worker-1' })
    })
  })
})

describe('疑似卡住的会话状态 (TK-65)', () => {
  const mk = (): { wd: Watchdog; clock: { t: number }; out: Map<string, number | undefined>; last: Map<string, number> } => {
    const clock = { t: T0 }
    const out = new Map<string, number | undefined>()
    const last = new Map<string, number>()
    const sessions = [session('worker-1', 'busy')]
    const wd = new Watchdog({
      thresholds: DEFAULT_WATCHDOG,
      now: () => clock.t,
      projects: () => [{ slug: 'p', sessions, manuallyStopped: new Set(), anchor: 'p-triage' }],
      lastOutputAt: (n) => last.get(n),
      probeMcp: () => Promise.resolve(true),
      gitDirty: () => Promise.resolve(false),
      report: () => undefined,
      setAlert: () => undefined,
      setStuck: (_slug, name, minutes) => void out.set(name, minutes)
    })
    return { wd, clock, out, last }
  }

  it('busy ≥ 20 分钟且终端 ≥ 10 分钟无输出：标为卡住并带无输出分钟数；有新输出后清除', async () => {
    const { wd, clock, out, last } = mk()
    last.set('p-worker-1', T0)
    await wd.tick()
    expect(out.get('p-worker-1')).toBeUndefined()
    clock.t = T0 + 25 * MIN
    await wd.tick()
    expect(out.get('p-worker-1')).toBe(25)
    last.set('p-worker-1', clock.t)
    await wd.tick()
    expect(out.get('p-worker-1')).toBeUndefined()
  })

  it('忙碌时间不够、或终端最近有输出：不算卡住', async () => {
    const { wd, clock, out, last } = mk()
    last.set('p-worker-1', T0)
    await wd.tick()
    clock.t = T0 + 15 * MIN // busy 才 15 分钟
    await wd.tick()
    expect(out.get('p-worker-1')).toBeUndefined()
  })
})

describe('已回答的话题超时提醒', () => {
  const disc = (id: string, status: Discussion['status'], updatedAt: number): Discussion => ({
    id,
    title: id,
    status,
    createdBy: 'a',
    subscribers: ['p-architect'],
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(updatedAt).toISOString(),
    body: '',
    linkedDocs: []
  })

  function setup(list: Discussion[]): { wd: Watchdog; clock: { t: number }; reminded: string[]; list: Discussion[] } {
    const clock = { t: T0 }
    const reminded: string[] = []
    const wd = new Watchdog({
      thresholds: DEFAULT_WATCHDOG,
      now: () => clock.t,
      projects: () => [{ slug: 'p', sessions: [], manuallyStopped: new Set(), anchor: 'p-triage' }],
      lastOutputAt: () => undefined,
      probeMcp: () => Promise.resolve(true),
      gitDirty: () => Promise.resolve(false),
      discussions: () => Promise.resolve(list),
      remindAnswered: (_slug, d) => void reminded.push(d.id),
      report: () => undefined,
      setAlert: () => undefined
    })
    return { wd, clock, reminded, list }
  }

  it('answered 超过 30 分钟提醒一次；之后不重复；其他状态不提醒', async () => {
    const h = setup([disc('D-1', 'answered', T0), disc('D-2', 'needs-user', T0), disc('D-3', 'settled', T0)])
    h.clock.t = T0 + 29 * MIN
    await h.wd.tick()
    expect(h.reminded).toEqual([])
    h.clock.t = T0 + 31 * MIN
    await h.wd.tick()
    expect(h.reminded).toEqual(['D-1'])
    h.clock.t = T0 + 90 * MIN
    await h.wd.tick()
    expect(h.reminded).toEqual(['D-1']) // 同一话题只提醒一次
  })

  it('订阅者有后续动作（updatedAt 刷新）则重新计时；离开 answered 后再次进入可再提醒', async () => {
    const h = setup([disc('D-1', 'answered', T0)])
    h.clock.t = T0 + 20 * MIN
    h.list[0] = disc('D-1', 'answered', T0 + 20 * MIN) // 有人回复过
    h.clock.t = T0 + 40 * MIN
    await h.wd.tick()
    expect(h.reminded).toEqual([]) // 距最近动作仅 20 分钟
    h.list[0] = disc('D-1', 'settled', T0 + 41 * MIN)
    h.clock.t = T0 + 42 * MIN
    await h.wd.tick() // 离开 answered：清除提醒记录
    h.list[0] = disc('D-1', 'answered', T0 + 50 * MIN)
    h.clock.t = T0 + 90 * MIN
    await h.wd.tick()
    expect(h.reminded).toEqual(['D-1'])
  })
})

describe('needs-user 超 7 天提醒 Architect（TK-469）', () => {
  const DAY = 24 * 60 * MIN
  const disc = (id: string, status: Discussion['status'], updatedAt: number): Discussion => ({
    id,
    title: id,
    status,
    createdBy: 'a',
    subscribers: [],
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(updatedAt).toISOString(),
    body: '',
    linkedDocs: []
  })

  function setup(list: Discussion[]): { wd: Watchdog; clock: { t: number }; reminded: Array<[string, number]>; list: Discussion[] } {
    const clock = { t: T0 }
    const reminded: Array<[string, number]> = []
    const wd = new Watchdog({
      thresholds: DEFAULT_WATCHDOG,
      now: () => clock.t,
      projects: () => [{ slug: 'p', sessions: [], manuallyStopped: new Set(), anchor: 'p-triage' }],
      lastOutputAt: () => undefined,
      probeMcp: () => Promise.resolve(true),
      gitDirty: () => Promise.resolve(false),
      discussions: () => Promise.resolve(list),
      remindNeedsUser: (_slug, d, days) => void reminded.push([d.id, days]),
      report: () => undefined,
      setAlert: () => undefined
    })
    return { wd, clock, reminded, list }
  }

  it('needs-user 满 7 天只提醒一次；其他状态不提醒', async () => {
    const h = setup([disc('D-1', 'needs-user', T0), disc('D-2', 'answered', T0), disc('D-3', 'closed', T0)])
    h.clock.t = T0 + 6 * DAY
    await h.wd.tick()
    expect(h.reminded).toEqual([])
    h.clock.t = T0 + 7 * DAY + MIN
    await h.wd.tick()
    expect(h.reminded).toEqual([['D-1', 7]])
    h.clock.t = T0 + 20 * DAY
    await h.wd.tick()
    expect(h.reminded).toHaveLength(1)
  })

  it('用户回复（updatedAt 刷新）后重新计时；再次进入 needs-user 超 7 天可再提醒', async () => {
    const h = setup([disc('D-1', 'needs-user', T0)])
    h.clock.t = T0 + 8 * DAY
    await h.wd.tick()
    expect(h.reminded).toHaveLength(1)
    h.list[0] = disc('D-1', 'needs-user', T0 + 8 * DAY) // 回复后又追问
    h.clock.t = T0 + 10 * DAY
    await h.wd.tick()
    expect(h.reminded).toHaveLength(1) // 距最近动作仅 2 天
    h.clock.t = T0 + 16 * DAY
    await h.wd.tick()
    expect(h.reminded).toHaveLength(2)
  })
})

describe('合并进行中 / 长时间运行命令 / 系统过载 (TK-75)', () => {
  const reviewer = (extra: Partial<SessionRuntime> = {}): SessionRuntime => session('reviewer', 'busy', { cwd: '/integration', pid: 1, ...extra })
  const reviewTask = { id: 'TK-9', status: 'review' } as Task
  const proc = (pid: number, ppid: number, command: string, elapsedMs = 0, cpu = 0): ProcInfo => ({ pid, ppid, pgid: ppid, elapsedMs, cpu, command })

  function mh(over: Partial<WatchdogDeps> = {}) {
    const merging: Array<{ session: string; info: { taskId?: string; taskIds?: string[]; minutes: number } | undefined }> = []
    const longs: Array<LongRunningCmd[] | undefined> = []
    const overload: Array<SystemLoadInfo | undefined> = []
    const mergeAt = { v: undefined as number | undefined }
    const procs = { v: [] as ProcInfo[] }
    const load = { v: 0 }
    const h = harness([reviewer()], {
      tasks: () => Promise.resolve([reviewTask]),
      mergeStartedAt: () => Promise.resolve(mergeAt.v),
      processes: () => Promise.resolve(procs.v),
      loadAvg: () => ({ load1: load.v, cores: 4 }),
      setMerging: (_s, session, info) => void merging.push({ session, info }),
      setLongRunning: (_s, _n, cmds) => void longs.push(cmds),
      setOverload: (i) => void overload.push(i),
      ...over
    })
    h.state.dirty = true
    return { h, merging, longs, overload, mergeAt, procs, load }
  }

  /** 按巡检周期连续巡检 n 次 */
  async function ticks(x: ReturnType<typeof mh>, n: number): Promise<void> {
    for (let i = 0; i < n; i++) {
      x.h.clock.t += MIN
      await x.h.wd.tick()
    }
  }

  it('有 MERGE_HEAD 且有 review 任务：显示合并进行中，不报"主工作目录不干净"', async () => {
    const x = mh()
    x.mergeAt.v = T0
    await x.h.wd.tick()
    x.h.clock.t = T0 + 15 * MIN
    await x.h.wd.tick()
    expect(x.h.reports).toEqual([])
    expect(x.merging.at(-1)?.info).toEqual({ taskId: 'TK-9', minutes: 15 })
  })

  it('多个 review 任务：按 MERGE_HEAD 精确匹配分支确定正在合并的任务；匹配不上则不标任务号（不猜）', async () => {
    const a = { id: 'TK-9', status: 'review', branch: 'task/TK-9' } as Task
    const b = { id: 'TK-10', status: 'review', branch: 'task/TK-10' } as Task
    const matched = mh({ tasks: () => Promise.resolve([a, b]), mergeHeadBranch: (_cwd, branches) => Promise.resolve(branches.includes('task/TK-10') ? 'task/TK-10' : undefined) })
    matched.mergeAt.v = T0
    await matched.h.wd.tick()
    expect(matched.merging.at(-1)?.info).toEqual({ taskId: 'TK-10', minutes: 0 })

    const unmatched = mh({ tasks: () => Promise.resolve([a, b]), mergeHeadBranch: () => Promise.resolve(undefined) })
    unmatched.mergeAt.v = T0
    await unmatched.h.wd.tick()
    expect(unmatched.merging.at(-1)?.info).toEqual({ minutes: 0 })
  })

  it('合并超过 30 分钟：提示合并长时间未完成，并带上它下面运行的命令', async () => {
    const x = mh()
    x.mergeAt.v = T0
    x.procs.v = [proc(1, 0, 'claude'), proc(2, 1, 'yarn test', 25 * MIN, 80)]
    x.h.clock.t = T0 + 31 * MIN
    await x.h.wd.tick()
    expect(x.h.reports.find((r) => r.key === 'merge-stale:p')?.detail).toMatch(/TK-9.*31 分钟.*yarn test/)
  })

  describe('reviewer 合并中与“任务久未合并”不再双重告警（TK-273）', () => {
    const staleReview = { id: 'TK-9', status: 'review', assignee: 'p-worker-1', updatedAt: new Date(T0).toISOString() } as Task
    const staleReports = (x: ReturnType<typeof mh>): string[] => x.h.reports.filter((r) => r.key.startsWith('task-review-stale:') || r.key.startsWith('merge-stale:')).map((r) => r.key)

    it('有 MERGE_HEAD：review 任务超过 30 分钟也不报 task-review-stale，超过 mergeStaleMin 只报 merge-stale', async () => {
      const x = mh({ tasks: () => Promise.resolve([staleReview]) })
      x.mergeAt.v = T0
      x.h.clock.t = T0 + 29 * MIN
      await x.h.wd.tick()
      expect(staleReports(x)).toEqual([])
      x.h.clock.t = T0 + 31 * MIN
      await x.h.wd.tick()
      expect(staleReports(x)).toEqual(['merge-stale:p'])
    })

    it('没有 MERGE_HEAD（reviewer 没在合并）：review 任务超过 30 分钟照常报 task-review-stale；合并结束后同样恢复', async () => {
      const x = mh({ tasks: () => Promise.resolve([staleReview]) })
      x.h.state.dirty = false
      x.h.clock.t = T0 + 31 * MIN
      await x.h.wd.tick()
      expect(staleReports(x)).toEqual(['task-review-stale:TK-9'])
      // 合并进行中（压掉），随后 MERGE_HEAD 消失：再次判定
      const y = mh({ tasks: () => Promise.resolve([staleReview]) })
      y.mergeAt.v = T0
      y.h.clock.t = T0 + 31 * MIN
      await y.h.wd.tick()
      expect(y.h.reports.some((r) => r.key.startsWith('task-review-stale:'))).toBe(false)
      y.mergeAt.v = undefined
      y.h.state.dirty = false
      y.h.clock.t = T0 + 32 * MIN
      await y.h.wd.tick()
      expect(y.h.reports.some((r) => r.key === 'task-review-stale:TK-9')).toBe(true)
    })

    it('reviewer 离线：行为与原来一致（照常报 task-review-stale）', async () => {
      const x = mh({ tasks: () => Promise.resolve([staleReview]) })
      x.h.sessions[0].status = 'offline'
      x.mergeAt.v = T0
      x.h.clock.t = T0 + 31 * MIN
      await x.h.wd.tick()
      expect(x.h.reports.some((r) => r.key === 'task-review-stale:TK-9')).toBe(true)
    })

    describe('reviewer 休眠时的兜底唤醒（TK-275）', () => {
      const wakeDeps = (over: { quotaWait?: string } = {}) => {
        const woken: string[] = []
        const notes: Array<{ key: string; text: string }> = []
        return {
          woken,
          notes,
          deps: {
            tasks: () => Promise.resolve([staleReview]),
            wakeSession: (_slug: string, name: string) => (woken.push(name), true),
            quotaWait: () => over.quotaWait,
            notifyReviewer: (_slug: string, key: string, text: string) => void notes.push({ key, text })
          } satisfies Partial<WatchdogDeps>
        }
      }

      it('不在额度期间：reviewer dormant 且有 review 任务，巡检一轮就唤醒并补送合并请求；久未合并的告警写「休眠，已唤醒」', async () => {
        const w = wakeDeps()
        const x = mh(w.deps)
        x.h.state.dirty = false
        x.h.sessions[0].status = 'dormant'
        x.h.clock.t = T0 + 31 * MIN
        await x.h.wd.tick()
        expect(w.woken).toEqual(['p-reviewer'])
        expect(w.notes).toHaveLength(1)
        expect(w.notes[0].text).toMatch(/TK-9.*请合并/)
        expect(x.h.reports.find((r) => r.key === 'task-review-stale:TK-9')?.detail).toContain('reviewer 休眠，已唤醒')
        expect(x.h.reports.find((r) => r.key === 'task-review-stale:TK-9')?.detail).not.toContain('可能没收到')
      })

      it('review 刚进入（还没到告警时间）也立即唤醒，但不报警', async () => {
        const w = wakeDeps()
        const x = mh(w.deps)
        x.h.state.dirty = false
        x.h.sessions[0].status = 'dormant'
        x.h.clock.t = T0 + MIN
        await x.h.wd.tick()
        expect(w.woken).toEqual(['p-reviewer'])
        expect(x.h.reports).toEqual([])
      })

      it('所属账号额度用完：告警文案注明额度原因与恢复时间（唤醒由统一入口登记为重置后唤醒）', async () => {
        const w = wakeDeps({ quotaWait: '限额中，04:18 重置' })
        const x = mh(w.deps)
        x.h.state.dirty = false
        x.h.sessions[0].status = 'dormant'
        x.h.clock.t = T0 + 31 * MIN
        await x.h.wd.tick()
        const detail = x.h.reports.find((r) => r.key === 'task-review-stale:TK-9')?.detail ?? ''
        expect(detail).toContain('额度用完')
        expect(detail).toContain('04:18 重置')
        expect(detail).not.toContain('可能没收到')
        expect(w.woken).toEqual(['p-reviewer']) // 走 wakeSession：限额中它返回 false 并登记 deferWake
      })

      it('reviewer 不是 dormant（idle）：不唤醒、不补送，文案不变', async () => {
        const w = wakeDeps()
        const x = mh(w.deps)
        x.h.state.dirty = false
        x.h.clock.t = T0 + 31 * MIN
        await x.h.wd.tick()
        expect(w.woken).toEqual([])
        expect(w.notes).toEqual([])
        expect(x.h.reports.find((r) => r.key === 'task-review-stale:TK-9')?.detail).toContain('可能没收到合并请求')
      })
    })
  })

  it('没有 MERGE_HEAD（真的不干净）：仍走原来的 dirty 逻辑', async () => {
    const x = mh()
    await x.h.wd.tick()
    x.h.clock.t = T0 + 11 * MIN
    await x.h.wd.tick()
    expect(x.h.reports[0]).toMatchObject({ key: 'dirty:p', label: '主工作目录不干净' })
    expect(x.merging.at(-1)?.info).toBeUndefined()
  })

  it('长时间运行命令：超过 15 分钟才报，排除常驻进程，同一命令去重，不自动终止', async () => {
    const x = mh()
    x.procs.v = [proc(1, 0, 'claude'), proc(2, 1, 'yarn test', 20 * MIN, 50), proc(3, 1, 'node mcp-server', 99 * MIN, 50), proc(4, 1, 'sleep 1', MIN, 50)]
    await ticks(x, 3)
    const reps = x.h.reports.filter((r) => r.label === '命令长时间运行')
    expect(reps).toHaveLength(1)
    expect(reps[0].key).toBe('longcmd:p-reviewer:2')
    expect(x.longs.at(-1)?.map((c) => c.pid)).toEqual([2])
    x.h.clock.t = T0 + 4 * MIN
    await x.h.wd.tick()
    expect(x.h.reports.filter((r) => r.label === '命令长时间运行')).toHaveLength(1)
  })

  it('同一 pid 持续运行超过 1 小时只报 1 次；进程结束后清除记录，新 pid 重新报（TK-195）', async () => {
    const x = mh()
    const long = (pid: number, cmd: string): ProcInfo => proc(pid, 1, cmd, 20 * MIN, 50)
    x.procs.v = [proc(1, 0, 'claude'), long(2, 'yarn test')]
    await ticks(x, 3)
    for (let i = 1; i <= 8; i++) {
      x.h.clock.t = T0 + i * 10 * MIN // 80 分钟，远超 30 分钟的 dedupeMin
      await x.h.wd.tick()
    }
    const reps = (): Array<{ key: string }> => x.h.reports.filter((r) => r.label === '命令长时间运行')
    expect(reps()).toHaveLength(1)
    // 进程结束 → 清除记录；之后又出现的新 pid 重新报
    x.procs.v = [proc(1, 0, 'claude')]
    x.h.clock.t = T0 + 90 * MIN
    await x.h.wd.tick()
    x.procs.v = [proc(1, 0, 'claude'), long(7, 'yarn lint')]
    x.h.clock.t = T0 + 100 * MIN
    await ticks(x, 3)
    expect(reps().map((r) => r.key)).toEqual(['longcmd:p-reviewer:2', 'longcmd:p-reviewer:7'])
  })

  describe('按整棵进程树的 CPU 判断（TK-635）', () => {
    const reps = (x: ReturnType<typeof mh>): Array<{ detail: string }> => x.h.reports.filter((r) => r.label === '命令长时间运行') as Array<{ detail: string }>
    const tree = (parent: number, child: number): ProcInfo[] => [proc(1, 0, 'claude'), proc(2, 1, 'yarn test', 20 * MIN, parent), proc(3, 2, 'node worker.js', 20 * MIN, child)]

    it('父进程 0%、子进程持续占用 CPU：连续三次巡检后提醒，左栏显示合计值', async () => {
      const x = mh()
      x.procs.v = tree(0, 60)
      await ticks(x, 2)
      expect(reps(x)).toEqual([])
      await ticks(x, 1)
      expect(reps(x)).toHaveLength(1)
      expect(reps(x)[0].detail).toContain('含子进程 60%')
      expect(x.longs.at(-1)?.map((c) => [c.pid, c.cpu])).toEqual([[2, 60]])
    })

    it('整棵树一直接近 0%：不提醒，左栏照旧显示', async () => {
      const x = mh()
      x.procs.v = tree(0.5, 1)
      await ticks(x, 10)
      expect(reps(x)).toEqual([])
      expect(x.longs.at(-1)?.map((c) => c.pid)).toEqual([2])
    })

    it('偶尔冒一下不算持续占用', async () => {
      const x = mh()
      for (let i = 0; i < 4; i++) {
        x.procs.v = tree(0, 60)
        await ticks(x, 2)
        x.procs.v = tree(0, 0)
        await ticks(x, 1)
      }
      expect(reps(x)).toEqual([])
    })

    it('先安静、后来持续占用仍会提醒，同一进程只提醒一次', async () => {
      const x = mh()
      x.procs.v = tree(0, 0)
      await ticks(x, 10)
      x.procs.v = tree(0, 90)
      await ticks(x, 3)
      expect(reps(x)).toHaveLength(1)
      x.procs.v = tree(0, 0)
      await ticks(x, 3)
      x.procs.v = tree(0, 90)
      await ticks(x, 5)
      expect(reps(x)).toHaveLength(1)
    })
  })

  it('语言服务器类常驻进程（demo lsp / jdtls）不算长时间运行；普通长命令照报（TK-195）', async () => {
    const x = mh()
    x.procs.v = [
      proc(1, 0, 'claude'),
      proc(2, 1, 'node demo.js lsp --class lsp-jdtls -- jdtls', 50 * MIN),
      proc(3, 1, 'vitest run', 20 * MIN),
      proc(4, 1, 'until curl -s localhost; do sleep 10; done', 20 * MIN),
      proc(5, 1, 'vitest run tests/lsp/foo.test.ts', 20 * MIN)
    ]
    await x.h.wd.tick()
    expect(x.longs.at(-1)?.map((c) => c.pid).sort()).toEqual([3, 4, 5])
  })

  it('离线会话没有长时间运行命令', async () => {
    const x = mh()
    x.procs.v = [proc(1, 0, 'claude'), proc(2, 1, 'yarn test', 20 * MIN)]
    set(x.h, 'reviewer', 'offline')
    await x.h.wd.tick()
    expect(x.longs.at(-1)).toBeUndefined()
  })

  it('系统过载：load 持续超过 核数×2 满 10 分钟才提示（附 top5），恢复后清除', async () => {
    const x = mh()
    x.load.v = 20
    x.procs.v = Array.from({ length: 7 }, (_, i) => proc(100 + i, 0, `yes${i}`, 0, 100 - i))
    await x.h.wd.tick()
    x.h.clock.t = T0 + 5 * MIN
    await x.h.wd.tick()
    expect(x.overload.filter(Boolean)).toEqual([])
    x.h.clock.t = T0 + 11 * MIN
    await x.h.wd.tick()
    const info = x.overload.at(-1)
    expect(info).toMatchObject({ load: 20, cores: 4, minutes: 11 })
    expect(info?.top).toHaveLength(5)
    x.load.v = 1
    await x.h.wd.tick()
    expect(x.overload.at(-1)).toBeUndefined()
  })

  describe('系统休眠不算时长（TK-256）', () => {
    const longReps = (x: ReturnType<typeof mh>): Array<{ key: string }> => x.h.reports.filter((r) => r.label === '命令长时间运行')
    const staleReps = (x: ReturnType<typeof mh>): Array<{ key: string }> => x.h.reports.filter((r) => r.key === 'merge-stale:p')
    /** 账本的心跳在清醒时一直跑；休眠期间没有心跳，醒来时墙钟已跳过去。 */
    let ledger: SleepLedger
    const sleepMh = (): ReturnType<typeof mh> => {
      const clock = { now: (): number => x.h.clock.t }
      ledger = new SleepLedger(clock.now)
      const x: ReturnType<typeof mh> = mh({ sleeps: ledger })
      ledger.observe()
      return x
    }
    /** 从当前时刻起清醒 ms 毫秒 */
    const awakeFor = (x: ReturnType<typeof mh>, ms: number): void => {
      for (let left = ms; left > 0; left -= AWAKE_BEAT_MS) {
        x.h.clock.t += Math.min(AWAKE_BEAT_MS, left)
        ledger.observe()
      }
    }

    it('两次巡检间隔远大于周期（休眠）：ps etime 与合并起点里的休眠不算，不报命令长时间运行 / 合并超时', async () => {
      const x = sleepMh()
      x.mergeAt.v = T0
      x.procs.v = [proc(1, 0, 'claude')]
      await x.h.wd.tick()
      // 休眠 90 分钟后醒来：墙钟 etime 90 分钟，其实只跑了几秒（巡检间隔 60 秒，跳变远超 2 个周期）
      x.h.clock.t = T0 + 90 * MIN
      x.procs.v = [proc(1, 0, 'claude'), proc(2, 1, 'sh ps', 90 * MIN)]
      await x.h.wd.tick()
      expect(longReps(x)).toEqual([])
      expect(staleReps(x)).toEqual([])
      expect(x.merging.at(-1)?.info).toEqual({ taskId: 'TK-9', minutes: 0 })
    })

    it('时间跳变后再过一个正常周期：真正超时的命令和合并仍然能报出来', async () => {
      const x = sleepMh()
      x.mergeAt.v = T0
      x.procs.v = [proc(1, 0, 'claude')]
      await x.h.wd.tick()
      x.h.clock.t = T0 + 90 * MIN // 醒来
      await x.h.wd.tick()
      // 醒来后新开始的合并与命令：清醒时长够了就报
      x.mergeAt.v = T0 + 90 * MIN
      awakeFor(x, 35 * MIN) // 醒来后这 35 分钟都是清醒的
      x.procs.v = [proc(1, 0, 'claude'), proc(2, 1, 'yarn test', 20 * MIN, 50)]
      await x.h.wd.tick()
      expect(staleReps(x)).toHaveLength(1)
      awakeFor(x, MIN)
      await x.h.wd.tick()
      awakeFor(x, MIN)
      await x.h.wd.tick()
      expect(longReps(x).map((r) => r.key)).toEqual(['longcmd:p-reviewer:2'])
    })

    it('休眠前就开始的命令：只算清醒的时长（etime 90 分钟里休眠 85 分钟，不报）', async () => {
      const x = sleepMh()
      x.procs.v = [proc(1, 0, 'claude')]
      await x.h.wd.tick() // T0
      x.h.clock.t = T0 + 90 * MIN // 休眠区间 [T0, T0+90]
      x.procs.v = [proc(1, 0, 'claude'), proc(2, 1, 'yarn test', 95 * MIN)] // 休眠前 5 分钟起的命令
      await x.h.wd.tick()
      expect(longReps(x)).toEqual([]) // 清醒时长 5 分钟 < 15 分钟
    })

    it('noteSystemSleep 触发的巡检：先 noteSleep 再 tick，不报“合并已进行 N 分钟”', async () => {
      const x = mh()
      x.mergeAt.v = T0
      x.h.clock.t = T0 + 85 * MIN // 之前没有巡检，只靠 noteSleep 记下的 83 分钟休眠
      x.h.wd.noteSleep(83 * MIN)
      await x.h.wd.tick()
      expect(staleReps(x)).toEqual([])
      expect(x.merging.at(-1)?.info).toEqual({ taskId: 'TK-9', minutes: 2 })
    })

    it('没有休眠（正常周期）：行为不变，合并超过 30 分钟照报', async () => {
      const x = sleepMh()
      x.mergeAt.v = T0
      for (let i = 0; i <= 31; i++) {
        if (i > 0) awakeFor(x, MIN)
        await x.h.wd.tick()
      }
      expect(staleReps(x)).toHaveLength(1)
    })
  })

  it('进程快照失败只记日志，不影响其他巡检', async () => {
    const errors: string[] = []
    const x = mh({ processes: () => Promise.reject(new Error('ps 坏了')), onError: (m) => void errors.push(m) })
    await x.h.wd.tick()
    expect(errors[0]).toContain('ps 坏了')
  })
})

describe('任务类告警只是提示，条件解除后自动清除 (TK-100)', () => {
  const task = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({
    id,
    title: id,
    status,
    priority: 'P1',
    createdBy: 'p-architect',
    assignee: 'p-worker-1',
    branch: `task/${id}`,
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    body: '',
    ...extra
  })

  function build(tasks: Task[], sessions: SessionRuntime[]) {
    const clock = { t: T0 }
    const calls: Array<{ session: string; text: string | undefined; kind: 'session' | 'task' }> = []
    const h = { tasks, sessions, clock }
    const wd = new Watchdog({
      thresholds: DEFAULT_WATCHDOG,
      now: () => clock.t,
      projects: () => [{ slug: 'p', sessions: h.sessions, manuallyStopped: new Set(), anchor: 'p-triage' }],
      lastOutputAt: () => undefined,
      probeMcp: () => Promise.resolve(true),
      gitDirty: () => Promise.resolve(false),
      tasks: () => Promise.resolve(h.tasks),
      noteTask: async () => undefined,
      branchMerged: async () => undefined,
      report: () => undefined,
      setAlert: (_slug, session, text, kind) => void calls.push({ session, text, kind })
    })
    return { h, wd, calls }
  }

  it('同时进行多个任务：作为 task 类提示发出，不改变会话状态', async () => {
    const x = build([task('TK-1', 'in_progress'), task('TK-2', 'in_progress')], [session('worker-1', 'busy'), session('worker-2', 'idle')])
    await x.wd.tick()
    await x.wd.tick()
    expect(x.calls.filter((c) => c.text !== undefined).map((c) => [c.session, c.kind])).toEqual([
      ['p-worker-1', 'task'],
      ['p-worker-1', 'task']
    ])
    expect(x.calls[0].text).toContain('同时进行多个任务')
    expect(x.h.sessions.map((s) => s.status)).toEqual(['busy', 'idle']) // 巡检从不改会话状态
  })

  it('释放一个任务后，下一轮巡检立即清除提示（不必等 30 分钟去重窗口）', async () => {
    const x = build([task('TK-1', 'in_progress'), task('TK-2', 'in_progress')], [session('worker-1', 'idle')])
    await x.wd.tick()
    expect(x.calls.at(-1)).toMatchObject({ session: 'p-worker-1', kind: 'task' })
    expect(x.calls.at(-1)?.text).toBeDefined()
    x.h.tasks[1].status = 'todo' // 被 TK-88 释放
    x.h.clock.t += 1 * MIN // 远小于 30 分钟去重窗口
    await x.wd.tick()
    expect(x.calls.at(-1)).toEqual({ session: 'p-worker-1', text: undefined, kind: 'task' })
  })

  it('同一会话同时有任务提示与会话异常：分别设置、各自清除，互不覆盖', async () => {
    const x = build([task('TK-1', 'in_progress'), task('TK-2', 'in_progress')], [session('worker-1', 'offline')])
    x.h.clock.t = T0 + 20 * MIN
    await x.wd.tick()
    x.h.clock.t += 20 * MIN
    await x.wd.tick() // 离线超过阈值：会话异常
    const kinds = new Set(x.calls.filter((c) => c.text !== undefined && c.session === 'p-worker-1').map((c) => c.kind))
    expect(kinds).toEqual(new Set(['session', 'task']))
    x.h.tasks[0].status = 'todo'
    x.h.tasks[1].status = 'todo' // 名下任务都释放：不再有任何任务类提示
    await x.wd.tick()
    const last = (kind: 'session' | 'task'): string | undefined => x.calls.filter((c) => c.kind === kind && c.session === 'p-worker-1').at(-1)?.text
    expect(last('task')).toBeUndefined() // 提示清除
    expect(last('session')).toContain('离线') // 会话异常仍在
  })
})

describe('长时间卡住升级（TK-537 / D-116）：60 分钟通知 task-manager，3 小时通知用户', () => {
  const setup = (over: Partial<WatchdogDeps> = {}) => {
    const nudges: Array<{ session: string; key: string; text: string }> = []
    const h = harness([session('worker-1', 'busy'), session('task-manager', 'dormant')], {
      nudgeSession: (_slug, name, key, text) => void nudges.push({ session: name, key, text }),
      sessionLabel: (_slug, name) => (name === 'p-worker-1' ? 'W-M-1' : name),
      userLabel: (_slug, name) => (name === 'p-worker-1' ? '显示名甲' : name),
      tasks: () => Promise.resolve([{ id: 'TK-7', status: 'in_progress', assignee: 'p-worker-1', updatedAt: new Date(T0).toISOString() } as Task]),
      ...over
    })
    h.lastOutput.set('p-worker-1', T0)
    const at = async (min: number): Promise<void> => {
      h.clock.t = T0 + min * MIN
      await h.wd.tick()
    }
    const userReports = () => h.reports.filter((r) => r.key.startsWith('stuck-user:'))
    return { h, nudges, at, userReports }
  }

  it('打开「消息直达 Architect」后通知 Architect；卡住的就是 Architect 时不发给它自己（TK-555）', async () => {
    const nudges: string[] = []
    const h = harness([session('worker-1', 'busy'), session('architect', 'busy')], {
      nudgeSession: (_slug, name, key) => void nudges.push(`${name} ${key.split(':')[1]}`),
      projects: () => [{ slug: 'p', sessions: [session('worker-1', 'busy'), session('architect', 'busy')], manuallyStopped: new Set<string>(), anchor: 'p-architect', stuckRole: 'architect' }]
    })
    for (const n of ['p-worker-1', 'p-architect']) h.lastOutput.set(n, T0)
    for (const min of [0, 61]) {
      h.clock.t = T0 + min * MIN
      await h.wd.tick()
    }
    expect(nudges).toEqual(['p-architect p-worker-1'])
  })

  it('59 分钟不通知；过 60 分钟通知 task-manager 一次；过 3 小时通知用户一次', async () => {
    const t = setup()
    await t.at(0)
    await t.at(59)
    expect(t.nudges).toEqual([])
    await t.at(61)
    await t.at(62)
    await t.at(179)
    expect(t.nudges).toHaveLength(1)
    expect(t.nudges[0].session).toBe('p-task-manager')
    expect(t.nudges[0].text).toContain('W-M-1（任务 TK-7）忙碌且已 61 分钟没有任何输出')
    expect(t.userReports()).toEqual([])
    await t.at(181)
    await t.at(300)
    expect(t.userReports()).toHaveLength(1)
    expect(t.userReports()[0]).toMatchObject({ label: '长时间卡住', level: 'error', trackedBy: [], session: 'p-worker-1' })
    // 用户告警正文只写显示名，不带 W-n（TK-538）
    expect(t.userReports()[0].detail).toBe('显示名甲（任务 TK-7）忙碌且已 181 分钟没有任何输出，请查看')
    expect(t.userReports()[0].detail).not.toMatch(/W-\d/)
    expect(t.nudges).toHaveLength(1)
    // 原有的“可能卡住”记录不变
    expect(t.h.reports.some((r) => r.label === '可能卡住')).toBe(true)
  })

  it('有新输出后清零，再次卡住重新计时、重新通知', async () => {
    const t = setup()
    await t.at(0)
    await t.at(61)
    t.h.lastOutput.set('p-worker-1', T0 + 70 * MIN)
    await t.at(71)
    await t.at(129)
    expect(t.nudges).toHaveLength(1)
    await t.at(131)
    expect(t.nudges).toHaveLength(2)
  })

  it('不再忙碌后清零：变回 idle 再忙碌，从新的忙碌起点计时', async () => {
    const t = setup()
    await t.at(0)
    await t.at(61)
    set(t.h, 'worker-1', 'idle')
    await t.at(62)
    set(t.h, 'worker-1', 'busy')
    await t.at(63)
    await t.at(122)
    expect(t.nudges).toHaveLength(1)
    await t.at(124)
    expect(t.nudges).toHaveLength(2)
  })

  it('系统休眠的时长不计入', async () => {
    const t = setup()
    await t.at(0)
    t.h.clock.t = T0 + 90 * MIN
    t.h.wd.noteSleep(60 * MIN)
    await t.h.wd.tick()
    expect(t.nudges).toEqual([])
    await t.at(121)
    expect(t.nudges).toHaveLength(1)
  })

  it('等待网络确认期间不触发，这段时间不计入', async () => {
    const t = setup()
    await t.at(0)
    set(t.h, 'worker-1', 'busy', { networkHold: 'demo' })
    await t.at(100)
    expect(t.nudges).toEqual([])
    set(t.h, 'worker-1', 'busy', { networkHold: undefined })
    await t.at(159)
    expect(t.nudges).toEqual([])
    await t.at(161)
    expect(t.nudges).toHaveLength(1)
  })

  it('账号限额期间不触发，解除后从头计时', async () => {
    let quota: string | undefined = '限额中'
    const t = setup({ quotaWait: () => quota })
    await t.at(0)
    await t.at(200)
    expect(t.nudges).toEqual([])
    expect(t.userReports()).toEqual([])
    quota = undefined
    await t.at(259)
    expect(t.nudges).toEqual([])
    await t.at(261)
    expect(t.nudges).toHaveLength(1)
  })

})

describe('reviewer 在合并临时分支上合并（TK-543）', () => {
  const reviewer = (): SessionRuntime => session('reviewer', 'busy', { cwd: '/reviewer', pid: 1 })
  const task = (id: string, status: Task['status'] = 'review'): Task => ({ id, status, updatedAt: new Date(T0).toISOString() }) as Task
  const branchAt = (id: string, at: number): string => reviewBranchName(id, new Date(at))

  function rh(over: Partial<WatchdogDeps> = {}) {
    const merging: Array<MergingInfo | undefined> = []
    const tasks = { v: [task('TK-9')] }
    const branch = { v: branchAt('TK-9', T0) as string | undefined }
    const h = harness([reviewer()], {
      tasks: () => Promise.resolve(tasks.v),
      currentBranch: () => Promise.resolve(branch.v),
      mergeStartedAt: () => Promise.resolve(undefined),
      setMerging: (_s, _n, info) => void merging.push(info),
      ...over
    })
    return { h, merging, tasks, branch }
  }

  it('合并提交已完成、工作目录干净、任务在 review：仍显示正在合并（开始时间取分支名）', async () => {
    const x = rh()
    x.h.clock.t = T0 + 7 * MIN
    await x.h.wd.tick()
    expect(x.merging.at(-1)).toEqual({ taskId: 'TK-9', minutes: 7 })
    expect(x.h.reports).toEqual([])
  })

  it.each(['merged', 'rejected'] as const)('任务变为 %s 后消失，即使仍停在合并临时分支上', async (status) => {
    const x = rh()
    await x.h.wd.tick()
    x.tasks.v = [task('TK-9', status)]
    await x.h.wd.tick()
    expect(x.merging.at(-1)).toBeUndefined()
  })

  it('多个任务在 review：以分支名为准', async () => {
    const x = rh()
    x.tasks.v = [task('TK-9'), task('TK-10'), task('TK-11')]
    x.branch.v = branchAt('TK-10', T0)
    await x.h.wd.tick()
    expect(x.merging.at(-1)?.taskId).toBe('TK-10')
  })

  it('不在合并临时分支（detached）不显示；快进暂缓的任务不算正在合并', async () => {
    const x = rh()
    x.branch.v = undefined
    await x.h.wd.tick()
    expect(x.merging.at(-1)).toBeUndefined()
    const y = rh({ mergeDeferred: (_slug, id) => id === 'TK-9' })
    await y.h.wd.tick()
    expect(y.merging.at(-1)).toBeUndefined()
  })

  it('检查阶段超过 30 分钟：提示合并长时间未完成，且不报"久未合并"', async () => {
    const x = rh()
    x.h.clock.t = T0 + DEFAULT_WATCHDOG.taskReviewStaleMin * MIN + 31 * MIN
    await x.h.wd.tick()
    expect(x.h.reports.map((r) => r.key)).toContain('merge-stale:p')
    expect(x.h.reports.map((r) => r.key)).not.toContain('task-review-stale:TK-9')
  })
})

describe('挂起等 Architect 的计时（TK-563）', () => {
  const run = (status: SessionStatus, over: Partial<WatchdogDeps> = {}) => {
    const counted: number[] = []
    const escalate: Array<{ task: string; title: string; reason: string }> = []
    const h = harness([session('architect', status)], {
      tasks: () => Promise.resolve([]),
      architectWaits: () => ({
        advance: async (_tasks, elapsed) => {
          counted.push(elapsed)
          return { escalate: escalate.splice(0) }
        }
      }),
      ...over
    })
    const tick = async (min: number): Promise<void> => {
      h.clock.t += min * MIN
      await h.wd.tick()
    }
    return { h, counted, escalate, tick }
  }

  it('Architect 空闲时计时；忙碌、等待应答时不计', async () => {
    const r = run('idle')
    await r.tick(0)
    await r.tick(5)
    set(r.h, 'architect', 'busy')
    await r.tick(5)
    set(r.h, 'architect', 'waiting')
    await r.tick(5)
    set(r.h, 'architect', 'dormant')
    await r.tick(5)
    expect(r.counted).toEqual([0, 5 * MIN, 0, 0, 5 * MIN])
  })

  it('额度用完不计时', async () => {
    const r = run('idle', { quotaWait: () => '限额中' })
    await r.tick(0)
    await r.tick(20)
    expect(r.counted).toEqual([0, 0])
  })

  it('扣除系统休眠', async () => {
    const r = run('idle')
    await r.tick(0)
    r.h.clock.t += 60 * MIN
    r.h.wd.noteSleep(60 * MIN)
    await r.tick(2)
    expect(r.counted).toEqual([0, 2 * MIN])
  })

  it('超时通知用户一次', async () => {
    const r = run('idle')
    r.escalate.push({ task: 'TK-9', title: '示例', reason: '等决定' })
    await r.tick(0)
    await r.tick(1)
    const hits = r.h.reports.filter((x) => x.detail.includes('TK-9'))
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ level: 'warn', label: '挂起任务没人处理' })
  })
})
