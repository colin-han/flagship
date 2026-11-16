import { describe, expect, it, vi } from 'vitest'
import { countUnfinishedForSleep, SLEEP_GUARD_DEBOUNCE_MS, SleepGuard, type SleepBlocker } from '../../src/main/sleepGuard'
import type { SleepGuardInfo, Task } from '../../src/shared/types'

const NOW = Date.parse('2026-11-16T10:00:00Z')
const H = 3_600_000
const task = (id: string, status: Task['status'], extra: Partial<Task> = {}): Task => ({ id, title: id, status, priority: 'P1', createdBy: 'x', createdAt: '', updatedAt: '', body: '', ...extra })

describe('countUnfinishedForSleep（TK-98）', () => {
  it('todo / in_progress / review / rejected（含历史 claimed）算未完成；merged / released / done / cancelled 不算', () => {
    const tasks = (['todo', 'claimed', 'in_progress', 'review', 'rejected', 'merged', 'released', 'done', 'cancelled'] as const).map((s, i) => task(`TK-${i}`, s))
    expect(countUnfinishedForSleep(tasks, NOW, 2 * H)).toBe(5)
  })

  it('暂停任务的 notBefore 超过阈值（默认 2 小时）不计入；阈值内、已到点、没有 notBefore 的计入', () => {
    const iso = (ms: number): string => new Date(NOW + ms).toISOString()
    const tasks = [
      task('TK-1', 'todo', { notBefore: iso(8 * H), pausedReason: 'x' }), // 今晚的任务：不计
      task('TK-2', 'todo', { notBefore: iso(1 * H), pausedReason: 'x' }), // 1 小时后：计
      task('TK-3', 'todo', { notBefore: iso(-1 * H), pausedReason: 'x' }), // 已到点：计
      task('TK-4', 'todo'),
      task('TK-5', 'in_progress', { notBefore: iso(8 * H) }) // 只对 todo 的暂停任务生效
    ]
    expect(countUnfinishedForSleep(tasks, NOW, 2 * H)).toBe(4)
    expect(countUnfinishedForSleep(tasks, NOW, 10 * H)).toBe(5) // 阈值可配置
    expect(countUnfinishedForSleep(tasks, NOW, 0)).toBe(3)
  })
})

function make(initial: { count: number; enabled?: boolean; onBattery?: boolean }) {
  const state = { count: initial.count, enabled: initial.enabled ?? true, onBattery: initial.onBattery ?? false }
  const calls: string[] = []
  let nextId = 100
  const blocker: SleepBlocker = {
    start: (type) => (calls.push(`start:${type}`), ++nextId),
    stop: (id) => void calls.push(`stop:${id}`)
  }
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let tid = 0
  const infos: SleepGuardInfo[] = []
  const guard = new SleepGuard({
    blocker,
    enabled: () => state.enabled,
    count: async () => state.count,
    onBattery: () => state.onBattery,
    onChange: (i) => void infos.push(i),
    setTimer: (fn, ms) => (timers.set(++tid, { fn, ms }), tid),
    clearTimer: (t) => void timers.delete(t as number)
  })
  const fire = async (): Promise<void> => {
    const [id, t] = [...timers.entries()][0]
    timers.delete(id)
    t.fn()
    await new Promise((r) => setTimeout(r, 0)) // 让 settle() 里的 async count 完成
  }
  return { guard, state, calls, timers, infos, fire }
}

describe('SleepGuard（TK-98）', () => {
  it('有未完成任务：去抖 10 秒后 start（prevent-app-suspension）；全部完成再去抖后 stop，start / stop 配对', async () => {
    const t = make({ count: 3 })
    await t.guard.refresh()
    expect(t.calls).toEqual([]) // 去抖期间不启动
    expect([...t.timers.values()][0].ms).toBe(SLEEP_GUARD_DEBOUNCE_MS)
    await t.fire()
    expect(t.calls).toEqual(['start:prevent-app-suspension'])
    expect(t.guard.info).toMatchObject({ active: true, count: 3 })

    t.state.count = 0
    await t.guard.refresh()
    expect(t.calls).toHaveLength(1) // 又在去抖
    await t.fire()
    expect(t.calls).toEqual(['start:prevent-app-suspension', 'stop:101'])
    expect(t.guard.info).toMatchObject({ active: false, count: 0 })
  })

  it('去抖期间恢复原状：不切换（避免抖动）', async () => {
    const t = make({ count: 2 })
    await t.guard.refresh()
    expect(t.timers.size).toBe(1)
    t.state.count = 0 // 10 秒内又全部完成
    await t.guard.refresh()
    expect(t.timers.size).toBe(0)
    expect(t.calls).toEqual([])
  })

  it('设置关闭：即使有未完成任务也不启动；开启后才启动；关闭后释放', async () => {
    const t = make({ count: 2, enabled: false })
    await t.guard.refresh()
    expect(t.timers.size).toBe(0)
    expect(t.calls).toEqual([])
    t.state.enabled = true
    await t.guard.refresh()
    await t.fire()
    expect(t.calls).toEqual(['start:prevent-app-suspension'])
    t.state.enabled = false
    await t.guard.refresh()
    await t.fire()
    expect(t.calls.at(-1)).toBe('stop:101')
  })

  it('dispose 释放 blocker 并取消定时器；不重复 stop', async () => {
    const t = make({ count: 1 })
    await t.guard.refresh()
    await t.fire()
    t.guard.dispose()
    t.guard.dispose()
    expect(t.calls).toEqual(['start:prevent-app-suspension', 'stop:101'])
    const t2 = make({ count: 1 })
    await t2.guard.refresh()
    t2.guard.dispose()
    expect(t2.timers.size).toBe(0)
  })

  it('变化时通知；数量 / 电池状态变化也通知，没有变化不重复通知', async () => {
    const t = make({ count: 2 })
    await t.guard.refresh()
    await t.fire()
    await t.guard.refresh()
    const n = t.infos.length
    await t.guard.refresh()
    expect(t.infos.length).toBe(n)
    t.state.count = 3
    t.state.onBattery = true
    await t.guard.refresh()
    expect(t.infos.at(-1)).toEqual({ active: true, count: 3, onBattery: true })
  })

  it('统计失败不抛出，保持原状态并上报', async () => {
    const onError = vi.fn()
    const g = new SleepGuard({ blocker: { start: () => 1, stop: () => undefined }, enabled: () => true, count: async () => { throw new Error('boom') }, onChange: () => undefined, onError })
    await expect(g.refresh()).resolves.toBeUndefined()
    expect(onError).toHaveBeenCalledWith(expect.stringContaining('boom'))
    expect(g.info.active).toBe(false)
  })
})
