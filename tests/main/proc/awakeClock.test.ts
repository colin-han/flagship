import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AWAKE_BEAT_MS, awakeTimeout, SleepLedger } from '../../../src/main/proc/awakeClock'
import { manualClock } from '../../helpers/clock'

/** 超时只计清醒时长（TK-579）：macOS 上定时器与单调时钟在休眠期间照样走，不能用它们区分休眠。 */
const HOUR = 3_600_000

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
})
afterEach(() => {
  vi.useRealTimers()
})

/** 休眠：墙钟（含定时器时钟）跳过一段，醒来后到期的定时器跑一次。 */
const sleepFor = async (ms: number): Promise<void> => {
  vi.setSystemTime(Date.now() + ms)
  await vi.advanceTimersToNextTimerAsync()
}

describe('awakeTimeout', () => {
  it('清醒时按时到期，只触发一次', async () => {
    const fired = vi.fn()
    awakeTimeout(180_000, fired)
    await vi.advanceTimersByTimeAsync(179_000)
    expect(fired).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(fired).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('不足一个心跳的超时照常', async () => {
    const fired = vi.fn()
    awakeTimeout(400, fired)
    await vi.advanceTimersByTimeAsync(400)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('期间长时间休眠（含多次短暂唤醒）：休眠不算，清醒时长够了才到期', async () => {
    const fired = vi.fn()
    awakeTimeout(180_000, fired)
    await vi.advanceTimersByTimeAsync(2_000)
    for (let i = 0; i < 5; i++) await sleepFor(17 * 60_000)
    expect(fired).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('取消后不触发', async () => {
    const fired = vi.fn()
    const cancel = awakeTimeout(5_000, fired)
    await vi.advanceTimersByTimeAsync(2_000)
    cancel()
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(fired).not.toHaveBeenCalled()
  })
})

describe('SleepLedger', () => {
  it('没启动心跳：只扣 noteSleep 记下的休眠', () => {
    const clock = manualClock(0)
    const ledger = new SleepLedger(clock.now)
    clock.advance(HOUR)
    expect(ledger.awake(0)).toBe(HOUR)
    ledger.noteSleep(HOUR - 1_000)
    expect(ledger.awake(0)).toBe(1_000)
  })

  it('心跳间隔突然变大 = 休眠；醒来后第一个查询就扣掉，不等下一次心跳', () => {
    const clock = manualClock(0)
    const ledger = new SleepLedger(clock.now)
    ledger.observe()
    clock.advance(HOUR)
    expect(ledger.awake(0)).toBe(AWAKE_BEAT_MS)
  })

  it('正常心跳：全部计入', async () => {
    const ledger = new SleepLedger()
    ledger.start()
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(ledger.awake(0)).toBe(HOUR)
    ledger.stop()
  })

  it('大量短暂唤醒：早先的休眠记录不丢', async () => {
    const ledger = new SleepLedger()
    ledger.start()
    for (let i = 0; i < 200; i++) await sleepFor(30_000)
    expect(ledger.awake(0)).toBeLessThanOrEqual(200 * AWAKE_BEAT_MS)
    ledger.stop()
  })
})
