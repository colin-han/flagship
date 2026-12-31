import { describe, expect, it } from 'vitest'
import type { EventKind, FlagshipEvent, SessionStatus, Task } from '../../../src/shared/types'
import {
  countTaskChanges,
  countUnfinished,
  reviewMessage,
  SessionInjector,
  shouldReview,
  type ReviewInput
} from '../../../src/main/project/taskReview'
import { wrapInput } from '../../../src/main/project/triageBridge'

const MIN = 60_000
const base: ReviewInput = { now: 31 * MIN, lastAt: 0, intervalMin: 30, changes: 2, unfinished: 3, hasTaskManager: true }

describe('shouldReview', () => {
  it('到了间隔、有变化、有未完成任务、有 task-manager：发', () => {
    expect(shouldReview(base)).toBe(true)
    expect(shouldReview({ ...base, now: 30 * MIN })).toBe(true) // 恰好到间隔
  })

  it('没到间隔不发', () => {
    expect(shouldReview({ ...base, now: 29 * MIN + 59_000 })).toBe(false)
  })

  it('自上次走查以来没有变化：不发（避免空转）', () => {
    expect(shouldReview({ ...base, changes: 0 })).toBe(false)
  })

  it('没有未完成任务：不发', () => {
    expect(shouldReview({ ...base, unfinished: 0 })).toBe(false)
  })

  it('间隔为 0 = 关闭；项目没有 task-manager 不触发', () => {
    expect(shouldReview({ ...base, intervalMin: 0 })).toBe(false)
    expect(shouldReview({ ...base, hasTaskManager: false })).toBe(false)
  })
})

const ev = (seq: number, kind: EventKind): FlagshipEvent => ({ seq, ts: '', actor: 'a', kind, text: kind })
const task = (status: Task['status']): Task => ({ id: 'TK-1', title: 't', status, priority: 'P1', createdBy: 'x', createdAt: '', updatedAt: '', body: '' })

describe('countTaskChanges / countUnfinished', () => {
  it('只统计 afterSeq 之后的 task_created / task_updated / merge_*', () => {
    const events = [
      ev(1, 'task_created'),
      ev(2, 'task_updated'),
      ev(3, 'discussion_replied'),
      ev(4, 'merge_requested'),
      ev(5, 'merge_result'),
      ev(6, 'task_review'),
      ev(7, 'user_input')
    ]
    expect(countTaskChanges(events, 0)).toBe(4)
    expect(countTaskChanges(events, 4)).toBe(1)
    expect(countTaskChanges(events, 7)).toBe(0)
  })

  it('未完成 = todo / in_progress / review / rejected', () => {
    const all: Task['status'][] = ['todo', 'in_progress', 'review', 'rejected', 'merged', 'cancelled']
    expect(countUnfinished(all.map(task))).toBe(4)
  })

  it('属于 planned 阶段的任务不算未完成（P0 除外，TK-182）', () => {
    const phases = [{ id: 'P-2', status: 'planned' as const }]
    const tasks = [task('todo'), { ...task('todo'), phase: 'P-2' }, { ...task('todo'), phase: 'P-2', priority: 'P0' as const }]
    expect(countUnfinished(tasks, phases)).toBe(2)
  })
})

describe('reviewMessage', () => {
  it('没有上次走查时间（重启后的第一次）：不带时间，只带变化数', () => {
    expect(reviewMessage(3)).toBe('[flagship-event] 例行走查：请检查未完成任务是否存在冲突（上次走查后看板有 3 处变化）。')
  })

  it('带上次走查时间（ISO）与变化数', () => {
    const since = Date.UTC(2026, 11, 23, 9, 0)
    expect(reviewMessage(3, since)).toBe('[flagship-event] 例行走查：请检查未完成任务是否存在冲突（上次走查时间 2026-12-23T09:00:00.000Z，之后看板有 3 处变化）。')
  })
})

function setup(initial: SessionStatus | undefined): { inj: SessionInjector; writes: { name: string; text: string }[]; setStatus(s: SessionStatus | undefined): void } {
  let status: SessionStatus | undefined = initial
  const writes: { name: string; text: string }[] = []
  const inj = new SessionInjector({ write: (name, text) => void writes.push({ name, text }), sessionName: 'p-task-manager', getStatus: () => status })
  return { inj, writes, setStatus: (s) => void (status = s) }
}

describe('SessionInjector', () => {
  it('空闲时立即写出（bracketed paste + 回车）', () => {
    const { inj, writes } = setup('idle')
    expect(inj.enqueueOnce('k', 'hello', 'reminder')).toBe(true)
    expect(writes).toEqual([{ name: 'p-task-manager', text: wrapInput('hello') }])
    expect(inj.pending).toBe(0)
  })

  it('忙碌 / 离线 / 等待时排队，空闲后才发（不打断它手上的活）', () => {
    for (const s of ['busy', 'offline', 'waiting', 'starting', undefined] as const) {
      const { inj, writes, setStatus } = setup(s)
      inj.enqueueOnce('k', 'review', 'reminder')
      expect(writes).toEqual([])
      expect(inj.pending).toBe(1)
      setStatus('idle')
      inj.flush()
      expect(writes).toHaveLength(1)
      expect(inj.pending).toBe(0)
    }
  })

  it('终端未就绪（attach 尚未进入 bracketed paste）时空闲也不写出，就绪后 flush 才发 (I1)', () => {
    const writes: string[] = []
    let ready = false
    const inj = new SessionInjector({
      write: (_n, text) => void writes.push(text),
      sessionName: 'p-task-manager',
      getStatus: () => 'idle',
      isReady: () => ready
    })
    inj.enqueueOnce('k', 'review', 'reminder')
    expect(writes).toEqual([])
    expect(inj.pending).toBe(1)
    ready = true
    inj.flush()
    expect(writes).toEqual([wrapInput('review')])
    expect(inj.pending).toBe(0)
  })

  it('同一 key 排队中不重复入队；写出后可再次入队', () => {
    const { inj, writes, setStatus } = setup('busy')
    expect(inj.enqueueOnce('task-review', 'a', 'reminder')).toBe(true)
    expect(inj.enqueueOnce('task-review', 'b', 'reminder')).toBe(false)
    expect(inj.pending).toBe(1)
    setStatus('idle')
    inj.flush()
    expect(writes).toHaveLength(1)
    expect(inj.enqueueOnce('task-review', 'c', 'reminder')).toBe(true)
    expect(writes).toHaveLength(2)
  })

  it('写出失败：保留在队首，通过 onError 上报，下次 flush 重试', () => {
    let fail = true
    const errors: unknown[] = []
    const writes: string[] = []
    const inj = new SessionInjector({
      write: (_n, t) => {
        if (fail) throw new Error('not attached')
        writes.push(t)
      },
      sessionName: 'x',
      getStatus: () => 'idle',
      onError: (e) => void errors.push(e)
    })
    expect(() => inj.enqueueOnce('k', 'hi', 'reminder')).not.toThrow()
    expect(errors).toHaveLength(1)
    expect(inj.pending).toBe(1)
    fail = false
    inj.flush()
    expect(writes).toHaveLength(1)
    expect(inj.pending).toBe(0)
  })

  it('注入前清洗：以 / 开头的内容加前缀', () => {
    const { inj, writes } = setup('idle')
    inj.enqueueOnce('k', '/clear', 'reminder')
    expect(writes[0].text).toBe(wrapInput('› /clear'))
  })
})

describe('SessionInjector：休眠会话先唤醒（TK-125）', () => {
  it('dormant 时入队 → 触发 wake、保留在队列；唤醒后变 idle 再 flush 才写出', () => {
    let status: SessionStatus = 'dormant'
    const writes: string[] = []
    let wakes = 0
    const inj = new SessionInjector({ write: (_n, t) => void writes.push(t), sessionName: 'p-reviewer', getStatus: () => status, wake: () => void (wakes += 1) })
    inj.enqueueOnce('k', 'hi', 'reminder')
    expect(wakes).toBe(1)
    expect(writes).toEqual([])
    expect(inj.pending).toBe(1)
    status = 'starting'
    inj.flush()
    expect(writes).toEqual([])
    status = 'idle'
    inj.flush()
    expect(writes).toEqual([wrapInput('hi')])
    expect(wakes).toBe(1)
  })

  it('非休眠状态不会触发 wake', () => {
    let wakes = 0
    const inj = new SessionInjector({ write: () => undefined, sessionName: 'p-x', getStatus: () => 'busy', wake: () => void (wakes += 1) })
    inj.enqueueOnce('k', 'hi', 'reminder')
    expect(wakes).toBe(0)
  })
})
