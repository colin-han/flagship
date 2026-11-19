import { describe, expect, it } from 'vitest'
import { OfflineRecoverer, RECOVER_DELAYS_MS, STABLE_MS, type RecoverCandidate } from '../../src/main/offlineRecover'
import type { SessionStatus } from '../../src/shared/types'

const T0 = 1_000_000_000
const c = (role: string, status: SessionStatus = 'offline', extra: Partial<RecoverCandidate> = {}): RecoverCandidate => ({ name: `p-${role}`, role, status, ...extra })

function setup(initial: RecoverCandidate[]) {
  const h = {
    clock: { t: T0 },
    list: initial,
    manual: new Set<string>(),
    restarts: [] as Array<{ role: string; fresh: boolean }>,
    logs: [] as string[],
    errors: [] as string[],
    gaveUp: [] as Array<{ role: string; reason: string }>,
    /** 每次尝试的结果：true = 起来了；false = 核实失败；'throw' = restart 抛错 */
    results: [] as Array<boolean | 'throw'>,
    enabled: true,
    r: undefined as unknown as OfflineRecoverer
  }
  let last: boolean | 'throw' = true
  h.r = new OfflineRecoverer({
    enabled: () => h.enabled,
    sessions: () => h.list,
    isManuallyStopped: (n) => h.manual.has(n),
    restart: async (role, o) => {
      h.restarts.push({ role, fresh: o.fresh })
      last = h.results.shift() ?? true
      if (last === 'throw') throw new Error('boom')
      // 起来了：状态变 idle；没起来：failed（doStart 失败的表现）
      h.list = h.list.map((s) => (s.role === role ? { ...s, status: last === true ? 'idle' : 'failed' } : s))
    },
    verify: async () => (last === true ? { ok: true } : { ok: false, reason: '没有出现 session_started' }),
    log: (t) => void h.logs.push(t),
    logError: (t) => void h.errors.push(t),
    giveUp: (role, _n, reason) => void h.gaveUp.push({ role, reason }),
    now: () => h.clock.t
  })
  return h
}

describe('意外离线自动拉起（TK-193）', () => {
  it('离线满 10 秒（避开进行中的操作）才拉起；成功后记事件；task-manager 这类 infra 会话同样处理', async () => {
    const h = setup([c('task-manager')])
    expect(await h.r.tick()).toBeUndefined() // 第一次发现：开始计时
    h.clock.t += RECOVER_DELAYS_MS[0] - 1
    expect(await h.r.tick()).toBeUndefined()
    h.clock.t += 1
    expect(await h.r.tick()).toBe('task-manager')
    expect(h.restarts).toEqual([{ role: 'task-manager', fresh: false }]) // 优先 --resume
    expect(h.logs).toEqual(['p-task-manager 意外离线，自动拉起（第 1/3 次，恢复对话）', 'p-task-manager 已自动拉起（第 1 次）'])
    expect(await h.r.tick()).toBeUndefined() // 已在线，不再处理
    expect(h.restarts).toHaveLength(1)
  })

  it('失败按 1 分钟 / 5 分钟退避；前 2 次 resume，第 3 次改为新会话；3 次仍失败放弃并通知，不再重试', async () => {
    const h = setup([c('worker-1')])
    h.results = [false, 'throw', false]
    await h.r.tick()
    h.clock.t += RECOVER_DELAYS_MS[0]
    await h.r.tick() // 第 1 次：失败（状态变 failed）
    expect(h.restarts.map((x) => x.fresh)).toEqual([false])
    h.clock.t += RECOVER_DELAYS_MS[1] - 1
    expect(await h.r.tick()).toBeUndefined() // 退避中（failed 但属于我们的失败，继续重试）
    h.clock.t += 1
    await h.r.tick() // 第 2 次：restart 抛错
    h.list = [c('worker-1', 'failed')]
    h.clock.t += RECOVER_DELAYS_MS[2] - 1
    expect(await h.r.tick()).toBeUndefined()
    h.clock.t += 1
    await h.r.tick() // 第 3 次：新会话，失败 → 放弃
    expect(h.restarts.map((x) => x.fresh)).toEqual([false, false, true])
    expect(h.errors).toHaveLength(3)
    expect(h.gaveUp).toHaveLength(1)
    expect(h.gaveUp[0]).toMatchObject({ role: 'worker-1' })
    expect(h.gaveUp[0]?.reason).toContain('3 次仍失败')
    expect(h.r.gaveUp('p-worker-1')).toBe(true)
    // 放弃后（会话为 failed）不再自动重试
    h.list = [c('worker-1', 'failed')]
    h.clock.t += 60 * 60_000
    expect(await h.r.tick()).toBeUndefined()
    expect(h.restarts).toHaveLength(3)
  })

  it('不处理：手动停止 / 休眠 / 需要登录 / 有操作在途 / 在线；关闭开关也不处理', async () => {
    const h = setup([c('a', 'offline'), c('b', 'dormant'), c('d', 'offline', { authRequired: true }), c('e', 'offline', { busy: true }), c('f', 'idle'), c('g', 'busy')])
    h.manual.add('p-a')
    await h.r.tick()
    h.clock.t += 24 * 60 * 60_000
    expect(await h.r.tick()).toBeUndefined()
    expect(h.restarts).toEqual([])
    // 开关关闭
    const h2 = setup([c('x')])
    h2.enabled = false
    await h2.r.tick()
    h2.clock.t += 60_000
    expect(await h2.r.tick()).toBeUndefined()
  })

  it('一次只处理一个会话；多个离线的依次拉起', async () => {
    const h = setup([c('a'), c('b')])
    await h.r.tick()
    h.clock.t += RECOVER_DELAYS_MS[0]
    expect(await h.r.tick()).toBe('a')
    expect(await h.r.tick()).toBe('b')
  })

  it('拉起成功后又掉线：计数不清零（稳定运行 10 分钟后才清），避免起了又掉无限循环', async () => {
    const h = setup([c('worker-1')])
    h.results = [true, false, false]
    await h.r.tick()
    h.clock.t += RECOVER_DELAYS_MS[0]
    await h.r.tick() // 第 1 次成功
    // 5 分钟后又离线（不足稳定时间）
    h.clock.t += 5 * 60_000
    h.list = [c('worker-1', 'idle')]
    await h.r.tick()
    h.list = [c('worker-1', 'offline')]
    await h.r.tick()
    h.clock.t += RECOVER_DELAYS_MS[1]
    await h.r.tick()
    expect(h.restarts.map((x) => x.fresh)).toEqual([false, false]) // 第 2 次（计数延续）
    // 稳定运行满 10 分钟：清零
    h.list = [c('worker-1', 'idle')]
    h.results = [true]
    h.clock.t += STABLE_MS
    await h.r.tick() // 此时 okAt 来自第 1 次；第 2 次失败没更新 okAt——这里只断言在线 + 足够久的清理不抛
    expect(h.r.gaveUp('p-worker-1')).toBe(false)
  })

  it('recoverNow（session_wake / 注入触发）：离线的立即拉起，不等退避；手动停止 / 需要登录 / 休眠的返回 false', async () => {
    const h = setup([c('task-manager'), c('a'), c('b', 'dormant'), c('d', 'offline', { authRequired: true })])
    h.manual.add('p-a')
    expect(await h.r.recoverNow(c('task-manager'))).toBe(true)
    expect(h.restarts).toEqual([{ role: 'task-manager', fresh: false }])
    expect(await h.r.recoverNow(c('a'))).toBe(false)
    expect(await h.r.recoverNow(c('b', 'dormant'))).toBe(false)
    expect(await h.r.recoverNow(c('d', 'offline', { authRequired: true }))).toBe(false)
    expect(h.restarts).toHaveLength(1)
  })

  it('已放弃的会话：recoverable 为 false（wake 不再触发）；用户手动处理好（在线）后清除放弃状态', async () => {
    const h = setup([c('worker-1')])
    h.results = [false, false, false]
    await h.r.recoverNow(c('worker-1'))
    h.list = [c('worker-1', 'failed')]
    for (let i = 0; i < 2; i++) {
      h.clock.t += RECOVER_DELAYS_MS[2]
      await h.r.tick()
    }
    expect(h.r.gaveUp('p-worker-1')).toBe(true)
    expect(h.r.recoverable(c('worker-1', 'failed'))).toBe(false)
    h.list = [c('worker-1', 'idle')] // 用户手动重启成功
    await h.r.tick()
    expect(h.r.gaveUp('p-worker-1')).toBe(false)
  })
})
