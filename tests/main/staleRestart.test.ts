import { describe, expect, it } from 'vitest'
import { COOLDOWN_MS, IDLE_MIN_MS, StaleRestarter, USER_INPUT_QUIET_MS, type StaleCandidate } from '../../src/main/staleRestart'

const T0 = 1_000_000_000
const c = (role: string, extra: Partial<StaleCandidate> = {}): StaleCandidate => ({ name: `p-${role}`, role, status: 'idle', promptStale: true, ...extra })

function setup(initial: StaleCandidate[], over: { enabled?: boolean } = {}) {
  const h = {
    clock: { t: T0 },
    list: initial,
    typed: new Map<string, number>(),
    pending: new Set<string>(),
    enabled: over.enabled ?? true,
    restarts: [] as string[],
    logs: [] as string[],
    errors: [] as string[],
    failRestart: false,
    r: undefined as unknown as StaleRestarter
  }
  h.r = new StaleRestarter({
    enabled: () => h.enabled,
    sessions: () => h.list,
    lastUserInputAt: (n) => h.typed.get(n),
    hasPendingInjection: (n) => h.pending.has(n),
    restart: async (role) => {
      h.restarts.push(role)
      if (h.failRestart) throw new Error('boom')
    },
    log: (t) => void h.logs.push(t),
    onError: (m) => void h.errors.push(m),
    now: () => h.clock.t
  })
  const idleFor = async (ms: number): Promise<string | undefined> => {
    await h.r.tick() // 记下 idle 起点
    h.clock.t += ms
    return h.r.tick()
  }
  return Object.assign(h, { idleFor })
}

describe('自动重启条件：全部满足才重启', () => {
  it('提示词落后 + idle 已持续 ≥ 60 秒 + 没有注入 + 用户没在键入 + 没有错误：重启，写中性事件', async () => {
    const h = setup([c('worker-1')])
    expect(await h.idleFor(IDLE_MIN_MS)).toBe('worker-1')
    expect(h.restarts).toEqual(['worker-1'])
    expect(h.logs).toEqual(['已自动重启 p-worker-1（提示词或 MCP 工具定义已更新）'])
  })

  it('idle 不足 60 秒不重启；再等够了就重启', async () => {
    const h = setup([c('worker-1')])
    expect(await h.idleFor(IDLE_MIN_MS - 1)).toBeUndefined()
    h.clock.t += 1
    expect(await h.r.tick()).toBe('worker-1')
  })

  it('不是 idle（busy / waiting / offline / starting）不重启；变回 idle 后重新计时', async () => {
    const h = setup([c('worker-1', { status: 'busy' })])
    expect(await h.idleFor(10 * IDLE_MIN_MS)).toBeUndefined()
    h.list = [c('worker-1', { status: 'idle' })]
    expect(await h.r.tick()).toBeUndefined() // 刚变 idle，开始计时
    h.clock.t += IDLE_MIN_MS
    expect(await h.r.tick()).toBe('worker-1')
    // 中途忙过一次，计时清零
    const g = setup([c('worker-1')])
    await g.r.tick()
    g.clock.t += 50_000
    g.list = [c('worker-1', { status: 'busy' })]
    await g.r.tick()
    g.list = [c('worker-1', { status: 'idle' })]
    g.clock.t += 5_000
    await g.r.tick()
    g.clock.t += 50_000
    expect(await g.r.tick()).toBeUndefined()
  })

  it('提示词不落后不重启', async () => {
    const h = setup([c('worker-1', { promptStale: false })])
    expect(await h.idleFor(IDLE_MIN_MS)).toBeUndefined()
    expect(h.restarts).toEqual([])
  })

  it('有进行中的注入（SessionBridge / 注入队列）不重启；注入完成后再重启', async () => {
    const h = setup([c('worker-1')])
    h.pending.add('p-worker-1')
    expect(await h.idleFor(IDLE_MIN_MS)).toBeUndefined()
    h.pending.clear()
    expect(await h.r.tick()).toBe('worker-1')
  })

  it('用户最近 2 分钟内在该会话终端键入过：不重启；安静满 2 分钟后重启', async () => {
    const h = setup([c('worker-1')])
    await h.r.tick()
    h.clock.t += 10 * 60_000
    h.typed.set('p-worker-1', h.clock.t - (USER_INPUT_QUIET_MS - 1))
    expect(await h.r.tick()).toBeUndefined()
    h.clock.t += 1
    expect(await h.r.tick()).toBe('worker-1')
  })

  it('需要登录或疑似卡住的会话不自动重启（卡住需用户确认）', async () => {
    const h = setup([c('worker-1', { authRequired: true }), c('worker-2', { stuckMinutes: 15 })])
    expect(await h.idleFor(10 * IDLE_MIN_MS)).toBeUndefined()
    expect(h.restarts).toEqual([])
  })

  it('设置关闭时不重启', async () => {
    const h = setup([c('worker-1')], { enabled: false })
    expect(await h.idleFor(10 * IDLE_MIN_MS)).toBeUndefined()
    expect(h.restarts).toEqual([])
  })
})

describe('串行、冷却与顺序', () => {
  it('一次只重启一个会话：每轮至多一个，下一轮再轮到下一个', async () => {
    const h = setup([c('worker-1'), c('worker-2'), c('architect')])
    expect(await h.idleFor(IDLE_MIN_MS)).toBe('worker-1')
    expect(await h.r.tick()).toBe('worker-2')
    expect(await h.r.tick()).toBe('architect')
    expect(h.restarts).toEqual(['worker-1', 'worker-2', 'architect'])
  })

  it('同一会话 10 分钟内最多自动重启一次（即使重启后提示词仍落后）；冷却过后可再次重启', async () => {
    const h = setup([c('worker-1')])
    expect(await h.idleFor(IDLE_MIN_MS)).toBe('worker-1')
    // 重启后仍标为落后：冷却期内不再重启
    h.list = [c('worker-1')]
    await h.r.tick() // 重新计 idle
    h.clock.t += IDLE_MIN_MS
    expect(await h.r.tick()).toBeUndefined()
    h.clock.t += COOLDOWN_MS
    expect(await h.r.tick()).toBe('worker-1')
    expect(h.restarts).toEqual(['worker-1', 'worker-1'])
  })

  it('重启失败：上报错误、不写"已自动重启"事件，冷却内不连环重试', async () => {
    const h = setup([c('worker-1')])
    h.failRestart = true
    expect(await h.idleFor(IDLE_MIN_MS)).toBeUndefined()
    expect(h.errors).toEqual(['自动重启 p-worker-1 失败：boom'])
    expect(h.logs).toEqual([])
    h.clock.t += IDLE_MIN_MS
    expect(await h.r.tick()).toBeUndefined()
    expect(h.restarts).toHaveLength(1)
  })

  it('triage 排在最后：还有别的落后会话时 triage 等着（即使别的暂时不满足条件）；其余都处理完才轮到 triage', async () => {
    const h = setup([c('triage'), c('worker-1', { status: 'busy' })])
    expect(await h.idleFor(10 * IDLE_MIN_MS)).toBeUndefined() // worker-1 忙，triage 不抢先
    expect(h.restarts).toEqual([])
    h.list = [c('triage'), c('worker-1', { status: 'idle' })]
    await h.r.tick()
    h.clock.t += IDLE_MIN_MS
    expect(await h.r.tick()).toBe('worker-1')
    h.list = [c('triage')] // worker-1 重启后不再落后
    expect(await h.r.tick()).toBe('triage')
    expect(h.restarts).toEqual(['worker-1', 'triage'])
  })
})
