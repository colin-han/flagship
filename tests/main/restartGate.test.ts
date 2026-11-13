import { describe, expect, it, vi } from 'vitest'
import { RestartGate } from '../../src/main/restartGate'
import type { GateView } from '../../src/shared/restartGate'

function setup() {
  const s = { head: undefined as string | undefined, blocked: false, now: 1_000 }
  const views: GateView[] = []
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = []
  const ends = vi.fn()
  const gate = new RestartGate({
    pendingHead: () => s.head,
    blocked: () => s.blocked,
    onChange: (v) => void views.push(v),
    onCountdownEnd: ends,
    now: () => s.now,
    countdownMs: 10_000,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimer: (t) => void ((t as { cleared: boolean }).cleared = true)
  })
  return { s, views, timers, ends, gate }
}

describe('RestartGate（main 侧闸门）', () => {
  it('没有待重启更新：evaluate 为 false，不通知、不设定时器', () => {
    const { gate, views, timers } = setup()
    expect(gate.evaluate()).toBe(false)
    expect(views).toEqual([])
    expect(timers).toEqual([])
  })

  it('有阻塞：blocked 并通知（带新版本）；解除后 countdown 并安排到点复查；到点后可重启', () => {
    const { s, gate, views, timers, ends } = setup()
    s.head = 'abc1234'
    s.blocked = true
    expect(gate.evaluate()).toBe(false)
    expect(views.at(-1)).toEqual({ gate: { kind: 'blocked' }, head: 'abc1234' })
    s.blocked = false
    expect(gate.evaluate()).toBe(false)
    expect(views.at(-1)?.gate).toEqual({ kind: 'countdown', endsAt: 11_000 })
    expect(timers).toHaveLength(1)
    expect(timers[0].ms).toBe(10_020)
    // 到点复查：由 onCountdownEnd 触发上层再次 evaluate
    timers[0].fn()
    expect(ends).toHaveBeenCalledTimes(1)
    s.now = 11_000
    expect(gate.evaluate()).toBe(true)
    expect(views.at(-1)?.gate).toEqual({ kind: 'restart' })
  })

  it('倒计时中再出现阻塞：回到 blocked，并取消倒计时定时器', () => {
    const { s, gate, views, timers } = setup()
    s.head = 'abc'
    gate.evaluate() // 无阻塞 → 直接倒计时
    expect(views.at(-1)?.gate.kind).toBe('countdown')
    s.blocked = true
    s.now = 3_000
    expect(gate.evaluate()).toBe(false)
    expect(views.at(-1)?.gate).toEqual({ kind: 'blocked' })
    expect(timers[0].cleared).toBe(true)
  })

  it('状态没变不重复通知；更新状态离开 installed（失败 / 回滚）后回到 idle', () => {
    const { s, gate, views } = setup()
    s.head = 'abc'
    s.blocked = true
    gate.evaluate()
    gate.evaluate()
    expect(views).toHaveLength(1)
    s.head = undefined
    expect(gate.evaluate()).toBe(false)
    expect(views.at(-1)?.gate).toEqual({ kind: 'idle' })
  })

  it('dispose 清掉定时器', () => {
    const { s, gate, timers } = setup()
    s.head = 'abc'
    gate.evaluate()
    gate.dispose()
    expect(timers[0].cleared).toBe(true)
  })
})
