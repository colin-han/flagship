import { describe, expect, it } from 'vitest'
import type { SessionRuntime, SessionStatus, Task } from '../../../src/shared/types'
import { DISPATCH_BACKOFF_MS, DISPATCH_FALLBACK_MS, fallbackIntervalMs, dispatchMessage, dispatchSignature, idleWorkers, pendingTasks, scheduleEndMessage, shouldDispatch, workerListText } from '../../../src/main/project/dispatch'

const task = (id: string, o: Partial<Task> = {}): Task =>
  ({ id, title: `任务${id}`, status: 'todo', priority: 'P1', createdBy: 'a', createdAt: '', updatedAt: '', body: '', ...o }) as Task
const sess = (name: string, status: SessionStatus): SessionRuntime => ({ name, role: name, status }) as SessionRuntime
const workers = [{ name: 'w1' }, { name: 'ui', taskFilter: '专注于前端界面\n其他' }]

describe('idleWorkers', () => {
  it('会话 idle 且无占用任务才闲置', () => {
    const sessions = [sess('w1', 'idle'), sess('ui', 'idle')]
    expect(idleWorkers(workers, sessions, []).map((w) => w.name)).toEqual(['w1', 'ui'])
    expect(idleWorkers(workers, [sess('w1', 'busy'), sess('ui', 'offline')], []).length).toBe(0)
  })
  it('休眠的 worker 算闲置（派单时自动唤醒）；有占用任务的休眠 worker 不算', () => {
    const sessions = [sess('w1', 'dormant'), sess('ui', 'dormant')]
    expect(idleWorkers(workers, sessions, []).map((w) => w.name)).toEqual(['w1', 'ui'])
    expect(idleWorkers(workers, sessions, [task('TK-9', { status: 'in_progress', assignee: 'w1' })]).map((w) => w.name)).toEqual(['ui'])
  })
  it('in_progress / claimed / rejected 占用，review 不占用', () => {
    const sessions = [sess('w1', 'idle'), sess('ui', 'idle')]
    for (const status of ['in_progress', 'claimed', 'rejected'] as const) {
      expect(idleWorkers(workers, sessions, [task('TK-1', { status, assignee: 'w1' })]).map((w) => w.name)).toEqual(['ui'])
    }
    expect(idleWorkers(workers, sessions, [task('TK-1', { status: 'review', assignee: 'w1' })]).length).toBe(2)
  })
})

describe('pendingTasks：路线图阶段（TK-182）', () => {
  const phases = [
    { id: 'P-1', status: 'active' as const },
    { id: 'P-2', status: 'planned' as const }
  ] as Parameters<typeof pendingTasks>[2]
  it('planned 阶段的任务不派（P0 例外）；active 阶段与无阶段任务照常派', () => {
    const tasks = [task('TK-1', { phase: 'P-2' }), task('TK-2', { phase: 'P-2', priority: 'P0' }), task('TK-3', { phase: 'P-1' }), task('TK-4')]
    expect(pendingTasks(tasks, Date.now(), phases).map((t) => t.id).sort()).toEqual(['TK-2', 'TK-3', 'TK-4'])
  })
  it('不传阶段列表时行为与之前一致', () => {
    expect(pendingTasks([task('TK-1', { phase: 'P-2' })]).map((t) => t.id)).toEqual(['TK-1'])
  })
})

describe('pendingTasks：挂起的任务不派（TK-159）', () => {
  it('blocked 任务不进入待认领，也不让调度信号触发', () => {
    expect(pendingTasks([task('TK-1', { status: 'blocked' }), task('TK-2')]).map((t) => t.id)).toEqual(['TK-2'])
    expect(pendingTasks([task('TK-1', { status: 'blocked' })])).toEqual([])
  })
})

describe('pendingTasks', () => {
  it('只取 todo，按优先级再按编号', () => {
    const r = pendingTasks([task('TK-10', { priority: 'P2' }), task('TK-3'), task('TK-2', { status: 'merged' }), task('TK-9', { priority: 'P0' }), task('TK-4')])
    expect(r.map((t) => t.id)).toEqual(['TK-9', 'TK-3', 'TK-4', 'TK-10'])
  })
})

describe('shouldDispatch', () => {
  const base = { now: 1000, signature: 's', idleCount: 1, todoCount: 1 }
  it('缺闲置 worker 或待认领任务时不发', () => {
    expect(shouldDispatch({ ...base, idleCount: 0 })).toBe(false)
    expect(shouldDispatch({ ...base, todoCount: 0 })).toBe(false)
  })
  it('首次与状态变化立即发；相同状态到兜底间隔才再发', () => {
    expect(shouldDispatch(base)).toBe(true)
    expect(shouldDispatch({ ...base, last: { signature: 'x', at: 999 } })).toBe(true)
    expect(shouldDispatch({ ...base, last: { signature: 's', at: 999 } })).toBe(false)
    expect(shouldDispatch({ ...base, now: 999 + DISPATCH_FALLBACK_MS, last: { signature: 's', at: 999 } })).toBe(true)
  })
  it('兜底按次数退避：10 → 20 → 40 → 60 分钟封顶（TK-164）', () => {
    const MIN = 60_000
    expect(DISPATCH_BACKOFF_MS.map((x) => x / MIN)).toEqual([10, 20, 40, 60])
    expect([0, 1, 2, 3, 4, 99].map((n) => fallbackIntervalMs(n) / MIN)).toEqual([10, 20, 40, 60, 60, 60])
    const last = { signature: 's', at: 0, repeats: 2 }
    expect(shouldDispatch({ ...base, now: 39 * MIN, last })).toBe(false)
    expect(shouldDispatch({ ...base, now: 40 * MIN, last })).toBe(true)
  })
  it('模拟 6 小时签名不变：注入时刻按退避递减，封顶后每小时 1 次；签名一变立即注入并重置退避（TK-164）', () => {
    const MIN = 60_000
    let last: { signature: string; at: number; repeats: number } | undefined
    const fired: number[] = []
    const tick = (minute: number, signature: string): void => {
      const now = minute * MIN
      if (!shouldDispatch({ now, signature, last, idleCount: 1, todoCount: 1 })) return
      last = { signature, at: now, repeats: last && last.signature === signature ? last.repeats + 1 : 0 }
      fired.push(minute)
    }
    for (let m = 0; m <= 360; m++) tick(m, 's')
    expect(fired).toEqual([0, 10, 30, 70, 130, 190, 250, 310])
    tick(361, 'changed') // 状态变化：立即注入，退避重置
    expect(fired.at(-1)).toBe(361)
    expect(last?.repeats).toBe(0)
    for (let m = 362; m <= 400; m++) tick(m, 'changed')
    expect(fired.slice(-3)).toEqual([361, 371, 391]) // 重置后从 10 分钟重新退避：+10、+20
  })
})

describe('dispatchSignature / dispatchMessage', () => {
  const idle = [{ name: 'ui', taskFilter: '专注于前端界面\n其他' }, { name: 'w1' }]
  const todos = [task('TK-5', { priority: 'P0', worker: 'ui' }), task('TK-6')]
  it('签名与顺序无关，指定执行者变化会改变签名', () => {
    expect(dispatchSignature(idle, todos)).toBe(dispatchSignature([...idle].reverse(), [...todos].reverse()))
    expect(dispatchSignature(idle, todos)).not.toBe(dispatchSignature(idle, [task('TK-5', { priority: 'P0' }), task('TK-6')]))
  })
  it('休眠的闲置 worker 在调度文本里标注"派单后由 app 自动唤醒并通知"（TK-156）', () => {
    const idleNames = idleWorkers([{ name: 'w1' }, { name: 'ui' }], [sess('w1', 'dormant'), sess('ui', 'idle')], [])
    expect(dispatchMessage(idleNames, [task('TK-6')])).toContain('w1（通用；休眠中，派单后由 app 自动唤醒并通知）、ui（通用）')
  })
  it('兜底提醒（repeats>0）的文案标明状态与上次相同并要求静默；状态变化触发的文案不变（TK-164）', () => {
    const fallback = dispatchMessage(idle, todos, 2)
    expect(fallback).toContain('状态与上次相同（兜底提醒，第 2 次）')
    expect(fallback).toContain('不要发 message_to_user')
    expect(fallback).toContain('不要重复汇报待用户决定的事项')
    expect(dispatchMessage(idle, todos, 0)).toBe(dispatchMessage(idle, todos))
    expect(dispatchMessage(idle, todos)).not.toContain('兜底')
  })
  it('注入文本格式', () => {
    expect(dispatchMessage(idle, todos)).toBe('[flagship-event] 调度：请派单（先调 worker_list 与 task_list(status="todo") 取实时数据）。触发时闲置 worker：ui（专注于前端界面）、w1（通用）；待认领任务：TK-5 P0《任务TK-5》→ ui；TK-6 P1《任务TK-6》（未指定）')
  })
})

describe('pendingTasks 与暂停（TK-88）', () => {
  it('notBefore 之前不派，到点后可派；没有 notBefore 的暂停任务不受影响', () => {
    const now = Date.parse('2026-11-16T17:00:00Z')
    const tasks = [
      task('TK-1', { status: 'todo', notBefore: '2026-11-16T18:00:00Z', pausedReason: 'x' }),
      task('TK-2', { status: 'todo' }),
      task('TK-3', { status: 'todo', pausedReason: 'y' })
    ]
    expect(pendingTasks(tasks, now).map((t) => t.id)).toEqual(['TK-2', 'TK-3'])
    expect(pendingTasks(tasks, Date.parse('2026-11-16T18:00:00Z')).map((t) => t.id)).toEqual(['TK-1', 'TK-2', 'TK-3'])
  })
})

describe('依赖（TK-127）', () => {
  it('pendingTasks 跳过依赖未满足 / 被取消阻塞的任务；上游合并后进入待派；message 标注 ⛓', () => {
    const base = [task('TK-1', { status: 'in_progress' }), task('TK-2', { dependsOn: ['TK-1'] }), task('TK-3'), task('TK-4', { dependsOn: ['TK-5'] }), task('TK-5', { status: 'cancelled' })]
    expect(pendingTasks(base).map((t) => t.id)).toEqual(['TK-3'])
    const merged = base.map((t) => (t.id === 'TK-1' ? { ...t, status: 'merged' as const } : t))
    const ready = pendingTasks(merged)
    expect(ready.map((t) => t.id)).toEqual(['TK-2', 'TK-3'])
    expect(dispatchSignature([], ready)).not.toBe(dispatchSignature([], pendingTasks(base))) // 签名变化 → 触发派单
    expect(dispatchMessage([{ name: 'w1' }], ready)).toContain('⛓ 依赖 TK-1 已满足：须先 task_update 指定执行者')
  })
})

describe('workerListText', () => {
  const ws = [
    { name: 'w1', model: 'opus', status: 'busy' as const },
    { name: 'ui', model: 'sonnet', status: 'idle' as const, taskFilter: '只做前端' },
    { name: 'off', model: 'sonnet', status: 'offline' as const }
  ]
  const sessions = ws.map((w) => sess(w.name, w.status))
  it('含自定义 worker、离线 worker 与闲置判定', () => {
    const text = workerListText(ws, sessions, [task('TK-1', { status: 'in_progress', assignee: 'w1' })])
    expect(text).toContain('### ui\n- 模型：sonnet\n- 状态：idle\n- 闲置：是\n- 名下未完成任务：（无）\n- 取任务范围：\n只做前端')
    expect(text).toContain('### w1\n- 模型：opus\n- 状态：busy\n- 闲置：否\n- 名下未完成任务：TK-1[in_progress]')
    expect(text).toContain('### off\n- 模型：sonnet\n- 状态：offline\n- 闲置：否')
    expect(text).toContain('通用 worker（无限制）')
  })
  it('休眠的 worker：标注可派单、派单时自动唤醒，且算闲置', () => {
    const d = [{ name: 'sleepy', model: 'sonnet', status: 'dormant' as const }]
    const text = workerListText(d, [sess('sleepy', 'dormant')], [])
    expect(text).toContain('状态：dormant（休眠：空闲被回收，可派单，派单时自动唤醒）')
    expect(text).toContain('闲置：是')
  })
  it('review 中的任务列出但不占用闲置', () => {
    expect(workerListText(ws, sessions, [task('TK-2', { status: 'review', assignee: 'ui' })])).toContain('闲置：是\n- 名下未完成任务：TK-2[review]')
  })
})

describe('执行时段（TK-103）', () => {
  const night = { window: '18:00-09:00' }
  const at = (h: number): number => new Date(2026, 10, 17, h, 0, 0).getTime()
  it('窗口外不派，窗口开始后进入待派集合（签名随之变化，会触发一次调度）', () => {
    const tasks = [task('TK-1', { schedule: night }), task('TK-2')]
    expect(pendingTasks(tasks, at(12)).map((t) => t.id)).toEqual(['TK-2'])
    expect(pendingTasks(tasks, at(18)).map((t) => t.id)).toEqual(['TK-1', 'TK-2'])
    const idle = [{ name: 'w1' }]
    const before = dispatchSignature(idle, pendingTasks(tasks, at(12)))
    const after = dispatchSignature(idle, pendingTasks(tasks, at(18)))
    expect(after).not.toBe(before)
    expect(shouldDispatch({ now: at(18), signature: after, last: { signature: before, at: at(17) }, idleCount: 1, todoCount: 2 })).toBe(true)
  })
  it('窗口外且没有其他待派任务：待派集合为空，不会派单', () => {
    expect(pendingTasks([task('TK-1', { schedule: night })], at(10))).toEqual([])
  })
  it('窗口结束的注入文案', () => {
    const m = scheduleEndMessage('TK-79', '18:00–09:00')
    expect(m).toContain('[flagship-event] TK-79 的执行时段已结束（18:00–09:00）')
    expect(m).toContain('5 分钟内')
    expect(m).toContain('task_update(status="todo")')
    expect(m).toContain('yes')
  })
})

describe('版本落后的 worker 待重启期间不派新任务（TK-107）', () => {
  const staleSess = (name: string, status: SessionStatus, promptStale: boolean): SessionRuntime => ({ ...sess(name, status), promptStale }) as SessionRuntime
  it('skipStale：落后的 idle worker 不算闲置；自动重启关闭时不跳过（否则永远派不出去）', () => {
    const sessions = [staleSess('w1', 'idle', true), staleSess('ui', 'idle', false)]
    expect(idleWorkers(workers, sessions, [], true).map((w) => w.name)).toEqual(['ui'])
    expect(idleWorkers(workers, sessions, [], false).map((w) => w.name)).toEqual(['w1', 'ui'])
    expect(idleWorkers(workers, sessions, []).map((w) => w.name)).toEqual(['w1', 'ui']) // 缺省不跳过
  })
  it('worker_list 标出"待重启"且闲置为否；重启完成（不再落后）后恢复闲置', () => {
    const ws = [{ name: 'w1', model: 'm', status: 'idle' as SessionStatus }]
    const stale = workerListText(ws, [staleSess('w1', 'idle', true)], [])
    expect(stale).toContain('待重启')
    expect(stale).toContain('闲置：否')
    const fresh = workerListText(ws, [staleSess('w1', 'idle', false)], [])
    expect(fresh).not.toContain('待重启')
    expect(fresh).toContain('闲置：是')
    expect(workerListText(ws, [staleSess('w1', 'idle', true)], [], false)).toContain('闲置：是')
  })
})
