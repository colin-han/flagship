/**
 * 可手动推进的时钟 + 定时器（TK-79）：让依赖"过一段时间"的用例不靠真实等待，
 * 机器再忙也不会因为耗时膨胀而误判。`advance(ms)` 推进时间并按顺序触发到期的定时器。
 */
export interface ManualClock {
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (t: unknown) => void
  advance: (ms: number) => void
  /** 尚未触发的定时器数 */
  pending: () => number
}

export function manualClock(start = Date.now()): ManualClock {
  let t = start
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => t,
    setTimer: (fn, ms) => {
      const id = nextId++
      timers.set(id, { at: t + ms, fn })
      return id
    },
    clearTimer: (id) => void timers.delete(id as number),
    advance: (ms) => {
      const target = t + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        t = Math.max(t, due[1].at)
        timers.delete(due[0])
        due[1].fn()
      }
      t = target
    },
    pending: () => timers.size
  }
}
