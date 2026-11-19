import { describe, expect, it } from 'vitest'
import { COOLDOWN_MS, IDLE_MIN_MS, OCCUPIED_IDLE_RELEASE_MS, StaleRestarter, USER_INPUT_QUIET_MS, type StaleCandidate } from '../../src/main/staleRestart'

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
    verifyResult: { ok: true } as { ok: true } | { ok: false; reason: string },
    errorEvents: [] as string[],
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
    verify: async () => h.verifyResult,
    logError: (t) => void h.errorEvents.push(t),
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

  it('triage 在符合条件的会话里排最后：同一轮有别的会话可重启，先重启它，下一轮才轮到 triage', async () => {
    const h = setup([c('triage'), c('reviewer')])
    await h.r.tick()
    h.clock.t += IDLE_MIN_MS
    expect(await h.r.tick()).toBe('reviewer')
    h.list = [c('triage')] // reviewer 重启后不再落后
    expect(await h.r.tick()).toBe('triage')
    expect(h.restarts).toEqual(['reviewer', 'triage'])
  })

  it('别的落后会话暂时不符合条件（忙、离线、休眠、卡住、需登录、合并中）：不阻塞 triage（TK-132）', async () => {
    const blockers: StaleCandidate[] = [
      c('worker-1', { status: 'busy' }),
      c('worker-2', { status: 'offline' }),
      c('worker-3', { status: 'dormant' }),
      c('worker-4', { stuckMinutes: 30 }),
      c('worker-5', { authRequired: true }),
      c('reviewer', { merging: true })
    ]
    const h = setup([c('triage'), ...blockers])
    expect(await h.idleFor(IDLE_MIN_MS)).toBe('triage')
    expect(h.restarts).toEqual(['triage'])
  })

  it('有任务在身的落后 worker 与空闲落后 triage 并存：triage 被重启，worker 仍等任务边界（TK-132）', async () => {
    const h = setup([c('worker-1', { isWorker: true, occupied: true }), c('worker-2', { isWorker: true, occupied: true }), c('triage')])
    expect(await h.idleFor(IDLE_MIN_MS)).toBe('triage')
    h.list = [c('worker-1', { isWorker: true, occupied: true }), c('worker-2', { isWorker: true, occupied: true })]
    expect(await h.r.tick()).toBeUndefined()
    expect(h.restarts).toEqual(['triage'])
  })

  it('triage 自己不符合条件（忙）时不重启，别的会话照常', async () => {
    const h = setup([c('triage', { status: 'busy' }), c('reviewer')])
    expect(await h.idleFor(IDLE_MIN_MS)).toBe('reviewer')
    expect(await h.r.tick()).toBeUndefined()
  })
})

describe('worker 在任务边界重启（TK-107）', () => {
  const worker = (extra: Partial<StaleCandidate> = {}): StaleCandidate => c('worker-1', { isWorker: true, occupied: false, ...extra })

  it('名下有进行中任务：空闲不足 2 小时不重启；任务离开 in_progress（merge_request / 释放 / 完成）后空闲即重启，写任务边界事件', async () => {
    const h = setup([worker({ occupied: true })])
    expect(await h.idleFor(OCCUPIED_IDLE_RELEASE_MS - 1)).toBeUndefined()
    expect(h.restarts).toEqual([])
    h.list = [worker({ occupied: false })] // 任务提交了合并请求（review 不占用）
    expect(await h.r.tick()).toBe('worker-1')
    expect(h.logs).toEqual(['已在任务完成后自动重启 p-worker-1：提示词 / 模型 / env / MCP 工具定义等配置已更新（名下没有进行中的任务）'])
  })

  it('TK-146：占用中的 worker 空闲满 2 小时后可重启（防僵尸任务永久挡住重启）；忙碌打断后重新计时', async () => {
    const h = setup([worker({ occupied: true })])
    expect(await h.idleFor(OCCUPIED_IDLE_RELEASE_MS)).toBe('worker-1')
    const h2 = setup([worker({ occupied: true })])
    await h2.r.tick()
    h2.clock.t += OCCUPIED_IDLE_RELEASE_MS - 1000
    h2.list = [worker({ occupied: true, status: 'busy' })]
    await h2.r.tick()
    h2.list = [worker({ occupied: true })]
    h2.clock.t += 1000
    await h2.r.tick() // 重新变 idle，起点重置
    h2.clock.t += OCCUPIED_IDLE_RELEASE_MS - 1
    expect(await h2.r.tick()).toBeUndefined()
  })

  it('architect 与其他 worker 同样处理；占用中的 worker 不阻塞其他空闲的落后会话', async () => {
    const h = setup([worker({ occupied: true }), c('worker-2', { isWorker: true, occupied: false }), c('reviewer')])
    await h.r.tick()
    h.clock.t += IDLE_MIN_MS
    expect(await h.r.tick()).toBe('worker-2')
    expect(await h.r.tick()).toBe('reviewer') // 一次一个：下一轮才轮到 infra
    expect(await h.r.tick()).toBeUndefined() // worker-1 仍占用，不重启
    expect(h.restarts).toEqual(['worker-2', 'reviewer'])
  })

  it('infra 会话仍是空闲即重启（不看任务）；reviewer 合并进行中不重启，合并结束后再重启', async () => {
    const h = setup([c('task-manager', { occupied: true }), c('reviewer', { merging: true })])
    expect(await h.idleFor(IDLE_MIN_MS)).toBe('task-manager') // occupied 对 infra 无效
    expect(h.logs[0]).toBe('已自动重启 p-task-manager（提示词或 MCP 工具定义已更新）')
    h.list = [c('reviewer', { merging: true })]
    h.clock.t += 5 * IDLE_MIN_MS
    expect(await h.r.tick()).toBeUndefined()
    h.list = [c('reviewer', { merging: false })]
    expect(await h.r.tick()).toBe('reviewer')
  })

  it('sessions 可以是异步的（读看板）', async () => {
    const r = new StaleRestarter({
      enabled: () => true,
      sessions: async () => [worker()],
      lastUserInputAt: () => undefined,
      hasPendingInjection: () => false,
      restart: async () => undefined,
      log: () => undefined,
      now: (() => {
        let t = T0
        return () => (t += IDLE_MIN_MS)
      })()
    })
    await r.tick()
    expect(await r.tick()).toBe('worker-1')
  })
})

describe('TK-193：重启后核实', () => {
  it('核实失败（会话没起来）：不记“已自动重启”，记 error 事件并触发 onError', async () => {
    const h = setup([c('worker-1')])
    h.verifyResult = { ok: false, reason: '没有出现 session_started' }
    expect(await h.idleFor(IDLE_MIN_MS)).toBeUndefined()
    expect(h.restarts).toEqual(['worker-1'])
    expect(h.logs).toEqual([])
    expect(h.errorEvents).toEqual(['自动重启 p-worker-1 后会话没有起来：没有出现 session_started'])
    expect(h.errors).toEqual(h.errorEvents)
  })
  it('核实通过：照常记“已自动重启”', async () => {
    const h = setup([c('worker-1')])
    expect(await h.idleFor(IDLE_MIN_MS)).toBe('worker-1')
    expect(h.logs).toHaveLength(1)
    expect(h.errorEvents).toEqual([])
  })
})
