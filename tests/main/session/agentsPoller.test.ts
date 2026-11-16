import { describe, expect, it } from 'vitest'
import type { AgentListEntry } from '../../../src/shared/types'
import { AgentsPoller, DEFAULT_AGENTS_POLL, nextInterval, type AgentsPollIntervals, type AgentsResult } from '../../../src/main/session/agentsPoller'

const CFG: AgentsPollIntervals = DEFAULT_AGENTS_POLL
const base = { now: 100_000, transient: false, lastTransientAt: undefined, visible: true, openProjects: 1, cfg: CFG }

describe('nextInterval 状态机', () => {
  it('默认值：稳态 10 秒 / 过渡 2 秒 / 空闲 30 秒 / 过渡后保持 30 秒', () => {
    expect(CFG).toEqual({ steadyMs: 10_000, fastMs: 2000, idleMs: 30_000, fastHoldMs: 30_000 })
  })
  it('稳态 10 秒；过渡态 2 秒；过渡态结束 30 秒内仍是 2 秒，之后恢复', () => {
    expect(nextInterval(base)).toBe(10_000)
    expect(nextInterval({ ...base, transient: true })).toBe(2000)
    expect(nextInterval({ ...base, lastTransientAt: base.now - 29_999 })).toBe(2000)
    expect(nextInterval({ ...base, lastTransientAt: base.now - 30_000 })).toBe(10_000)
  })
  it('窗口不可见或没有已打开项目：30 秒；但过渡态优先', () => {
    expect(nextInterval({ ...base, visible: false })).toBe(30_000)
    expect(nextInterval({ ...base, openProjects: 0 })).toBe(30_000)
    expect(nextInterval({ ...base, visible: false, transient: true })).toBe(2000)
  })
})

interface Harness {
  poller: AgentsPoller
  clock: { t: number }
  timers: Array<{ id: number; fn: () => void; ms: number; at: number }>
  results: AgentsResult[]
  state: { transient: boolean; visible: boolean; projects: number }
  list: { calls: number; release: Array<(e: AgentListEntry[]) => void>; auto: boolean; fail?: Error }
  /** 触发最近一个未取消的定时器 */
  fire: () => Promise<void>
}

function harness(): Harness {
  const clock = { t: 1_000_000 }
  const timers: Harness['timers'] = []
  let seq = 0
  const state = { transient: false, visible: true, projects: 1 }
  const list: Harness['list'] = { calls: 0, release: [], auto: true }
  const results: AgentsResult[] = []
  const poller = new AgentsPoller({
    list: () => {
      list.calls++
      if (list.fail) return Promise.reject(list.fail)
      if (list.auto) return Promise.resolve([])
      return new Promise((resolve) => list.release.push(resolve))
    },
    intervals: () => CFG,
    transient: () => state.transient,
    visible: () => state.visible,
    openProjects: () => state.projects,
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const id = ++seq
      timers.push({ id, fn, ms, at: clock.t })
      return id
    },
    clearTimer: (id) => {
      const i = timers.findIndex((t) => t.id === id)
      if (i >= 0) timers.splice(i, 1)
    }
  })
  poller.subscribe((r) => void results.push(r))
  const fire = async (): Promise<void> => {
    const t = timers.shift()
    if (!t) throw new Error('没有待触发的定时器')
    clock.t += t.ms
    t.fn()
    await new Promise((r) => setTimeout(r, 0))
  }
  return { poller, clock, timers, results, state, list, fire }
}

describe('AgentsPoller', () => {
  it('订阅后立即轮询一次，并把结果分发给所有订阅者；之后按稳态 10 秒排期', async () => {
    const h = harness()
    const second: AgentsResult[] = []
    h.poller.subscribe((r) => void second.push(r))
    expect(h.timers.map((t) => t.ms)).toEqual([0])
    await h.fire()
    expect(h.list.calls).toBe(1) // 共享：一次 exec，多个订阅者
    expect(h.results).toHaveLength(1)
    expect(second).toHaveLength(1)
    expect(h.timers.map((t) => t.ms)).toEqual([10_000])
  })

  it('过渡态时 2 秒一次，结束后保持 30 秒再恢复稳态', async () => {
    const h = harness()
    await h.fire()
    h.state.transient = true
    await h.fire() // 10 秒后：此刻是过渡态
    expect(h.timers.map((t) => t.ms)).toEqual([2000])
    h.state.transient = false
    await h.fire()
    expect(h.timers.map((t) => t.ms)).toEqual([2000]) // 刚结束，仍在保持期
    for (let i = 0; i < 14; i++) await h.fire()
    expect(h.timers.map((t) => t.ms)).toEqual([10_000]) // 超过 30 秒后恢复
  })

  it('窗口不可见时放宽到 30 秒', async () => {
    const h = harness()
    h.state.visible = false
    await h.fire()
    expect(h.timers.map((t) => t.ms)).toEqual([30_000])
  })

  it('同一时刻最多一个在途请求：上一次未返回时到点的轮询被跳过', async () => {
    const h = harness()
    h.list.auto = false
    await h.fire() // 第一次请求在途
    expect(h.list.calls).toBe(1)
    h.poller.poke() // 有操作：排期 2 秒后再轮询
    await h.fire()
    expect(h.list.calls).toBe(1) // 跳过，没有新起请求
    h.list.release[0]([])
    await new Promise((r) => setTimeout(r, 0))
    expect(h.results).toHaveLength(1)
    await h.fire()
    expect(h.list.calls).toBe(2)
  })

  it('poke（启停等用户操作）：进入快速间隔并尽快再轮询，距上次不足 2 秒则补足', async () => {
    const h = harness()
    await h.fire() // 轮询完成，下次 10 秒后
    h.clock.t += 500
    h.poller.poke()
    expect(h.timers.map((t) => t.ms)).toEqual([1500])
    await h.fire()
    expect(h.timers.map((t) => t.ms)).toEqual([2000]) // 保持期内
  })

  it('失败结果也分发（ok=false），之后继续排期', async () => {
    const h = harness()
    h.list.fail = new Error('claude 坏了')
    await h.fire()
    expect(h.results[0]).toEqual({ ok: false, error: 'claude 坏了' })
    expect(h.timers).toHaveLength(1)
  })

  it('取消订阅到 0 后不再轮询', async () => {
    const h = harness()
    const un = h.poller.subscribe(() => undefined)
    await h.fire()
    // 原订阅者仍在：只取消新增的这个
    un()
    expect(h.timers).toHaveLength(1)
    const lone = new AgentsPoller({ list: () => Promise.resolve([]), intervals: () => CFG, transient: () => false, visible: () => true, openProjects: () => 1, setTimer: () => 1, clearTimer: () => undefined })
    const un2 = lone.subscribe(() => undefined)
    un2()
    lone.poke() // 无订阅者：不排期
    expect(lone.polls).toBe(0)
  })
})
