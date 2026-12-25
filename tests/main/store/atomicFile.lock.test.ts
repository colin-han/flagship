import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LockHoldTimeoutError, setLockWarn, whenLocksIdle, withLock } from '../../../src/main/store/atomicFile'
import { waitFor } from '../../helpers/waitFor'

let dir: string
let warns: string[]
let restoreWarn: () => void
const uncaught: Error[] = []
const onUncaught = (e: Error): void => void uncaught.push(e)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fs-lock-'))
  warns = []
  uncaught.length = 0
  restoreWarn = setLockWarn((m) => void warns.push(m))
  process.on('uncaughtException', onUncaught)
})
afterEach(async () => {
  process.off('uncaughtException', onUncaught)
  restoreWarn()
  await whenLocksIdle()
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('withLock：锁在持有期间丢失（TK-142）', () => {
  it('持锁期间锁目录被删、锁刷新发现后：不产生未处理异常，fn 的结果照常返回，只记日志', async () => {
    const lockTarget = join(dir, 'x.lock')
    let compromisedSeen = false
    const result = await withLock(
      lockTarget,
      async () => {
        await rm(`${lockTarget}.lock`, { recursive: true, force: true }) // proper-lockfile 的锁目录被删（等同临时目录被删）
        // 等刷新定时器（update=1s 是库允许的最小值）发现锁丢失；条件一满足立即继续
        await waitFor(() => expect(warns.some((w) => w.includes('持有期间丢失'))).toBe(true), { timeout: 10_000 })
        compromisedSeen = true
        return 'done'
      },
      { stale: 2000, update: 1000 }
    )
    expect(result).toBe('done')
    expect(compromisedSeen).toBe(true)
    expect(uncaught).toEqual([])
    expect(warns.some((w) => w.includes('持有期间丢失'))).toBe(true)
  })

  it('锁目录在 fn 里被删：release 不抛出，fn 的结果照常返回；fn 抛错时原样抛出', async () => {
    const lockTarget = join(dir, 'y.lock')
    await expect(
      withLock(lockTarget, async () => {
        await rm(`${lockTarget}.lock`, { recursive: true, force: true })
        return 1
      })
    ).resolves.toBe(1)
    expect(uncaught).toEqual([])
    await expect(withLock(join(dir, 'z.lock'), () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
  })

  it('whenLocksIdle：等进行中的 withLock 结束后才返回', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let finished = false
    const p = withLock(join(dir, 'w.lock'), async () => {
      await gate
      finished = true
    })
    await waitFor(() => stat(join(dir, 'w.lock.lock'))) // 已持有锁
    let idle = false
    const idleP = whenLocksIdle().then(() => void (idle = true))
    await Promise.resolve()
    expect(idle).toBe(false)
    release()
    await p
    await idleP
    expect(finished).toBe(true)
    expect(idle).toBe(true)
  })

  it('正常互斥不受影响：两个 withLock 串行执行', async () => {
    const order: string[] = []
    const lockTarget = join(dir, 'm.lock')
    await Promise.all([
      withLock(lockTarget, async () => {
        order.push('a1')
        await new Promise((r) => setTimeout(r, 30))
        order.push('a2')
      }),
      withLock(lockTarget, async () => {
        order.push('b1')
        order.push('b2')
      })
    ])
    expect(order.join(',')).toMatch(/^(a1,a2,b1,b2|b1,b2,a1,a2)$/)
  })
})

describe('withLock：操作一直不返回（TK-564）', () => {
  it('到上限后放开锁并报错；排在后面的操作照常完成，期间主进程能响应', async () => {
    const lockTarget = join(dir, 'h.lock')
    let ticks = 0
    const iv = setInterval(() => ticks++, 10)
    const stuck = withLock(lockTarget, () => new Promise<never>(() => undefined), { maxHoldMs: 300 })
    const rejected = expect(stuck).rejects.toBeInstanceOf(LockHoldTimeoutError)
    await waitFor(() => expect(ticks).toBeGreaterThan(2))
    await expect(withLock(lockTarget, async () => 'next')).resolves.toBe('next')
    clearInterval(iv)
    await rejected
    expect(ticks).toBeGreaterThan(5)
    expect(warns.some((w) => w.includes('已放开锁'))).toBe(true)
    expect(uncaught).toEqual([])
  })

  it('没超过上限：不受影响', async () => {
    await expect(withLock(join(dir, 'i.lock'), async () => 1, { maxHoldMs: 5000 })).resolves.toBe(1)
    expect(warns).toEqual([])
  })
})
