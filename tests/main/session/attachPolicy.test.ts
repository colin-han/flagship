import { describe, expect, it } from 'vitest'
import { AttachPolicy, DEFAULT_ATTACH_POLICY, type PolicyDemand, type PolicySession } from '../../../src/main/session/attachPolicy'

const MIN = 60_000
const cfg = { ...DEFAULT_ATTACH_POLICY, warmupMs: 0 }
const names = ['a', 'b', 'c', 'd', 'e']
const live = (status = 'idle'): PolicySession[] => names.map((name) => ({ name, alive: true, status }))
const none: PolicyDemand = { viewed: new Set(), injecting: new Set(), login: new Set(), probe: new Set() }
const demand = (p: Partial<PolicyDemand>): PolicyDemand => ({ ...none, ...p })
const obj = (m: Map<string, string>): Record<string, string> => Object.fromEntries(m)

describe('AttachPolicy（TK-116）', () => {
  it('没人看也没有需求：一个都不挂载', () => {
    const p = new AttachPolicy(() => cfg, 0)
    expect(p.decide(0, live(), none).size).toBe(0)
  })

  it('正在看的会话挂载（view）；离开后保留 idleMs（resident），到期断开', () => {
    const p = new AttachPolicy(() => cfg, 0)
    expect(obj(p.decide(0, live(), demand({ viewed: new Set(['a']) })))).toEqual({ a: 'view' })
    expect(obj(p.decide(1 * MIN, live(), none))).toEqual({ a: 'resident' })
    expect(obj(p.decide(4 * MIN, live(), none))).toEqual({ a: 'resident' })
    expect(p.decide(5 * MIN, live(), none).size).toBe(0)
  })

  it('保留数量上限 maxResident，按最近使用 LRU 淘汰；正在看的不占名额', () => {
    const p = new AttachPolicy(() => cfg, 0)
    for (const [i, n] of ['a', 'b', 'c', 'd'].entries()) p.decide(i * 1000, live(), demand({ viewed: new Set([n]) }))
    // 现在看 e；a b c d 都用过，最近的 d c b 保留，a 被淘汰
    const d = p.decide(5000, live(), demand({ viewed: new Set(['e']) }))
    expect(obj(d)).toEqual({ e: 'view', d: 'resident', c: 'resident', b: 'resident' })
    expect(d.has('a')).toBe(false)
  })

  it('maxResident=0：离开立即断开', () => {
    const p = new AttachPolicy(() => ({ ...cfg, maxResident: 0 }), 0)
    p.decide(0, live(), demand({ viewed: new Set(['a']) }))
    expect(p.decide(1000, live(), none).size).toBe(0)
  })

  it('配置动态生效（设置里调 idleMin）', () => {
    let idle = 5 * MIN
    const p = new AttachPolicy(() => ({ ...cfg, idleMs: idle }), 0)
    p.decide(0, live(), demand({ viewed: new Set(['a']) }))
    idle = 1 * MIN
    expect(p.decide(2 * MIN, live(), none).size).toBe(0)
  })

  it('待注入的会话必须挂载，并在注入需求消失后继续保持 injectHoldMs（看得到注入后的首个错误）', () => {
    const p = new AttachPolicy(() => cfg, 0)
    expect(obj(p.decide(0, live(), demand({ injecting: new Set(['b']) })))).toEqual({ b: 'inject' })
    expect(obj(p.decide(2 * MIN, live(), none))).toEqual({ b: 'inject' })
    // 保持期过后进入 resident，再到期断开
    expect(obj(p.decide(3 * MIN + 1, live(), none))).toEqual({ b: 'resident' })
    expect(p.decide(8 * MIN + 2, live(), none).size).toBe(0)
  })

  it('登录流程涉及的会话必须挂载（login 优先于 inject）', () => {
    const p = new AttachPolicy(() => cfg, 0)
    expect(obj(p.decide(0, live(), demand({ login: new Set(['c']), injecting: new Set(['c']) })))).toEqual({ c: 'login' })
  })

  it('忙很久的会话（probe）必须挂载，巡检才能看到输出', () => {
    const p = new AttachPolicy(() => cfg, 0)
    expect(obj(p.decide(0, live('busy'), demand({ probe: new Set(['d']) })))).toEqual({ d: 'probe' })
  })

  it('刚（重新）启动的会话保持 startupMs；app 启动初期观察到的 starting 不算', () => {
    const p = new AttachPolicy(() => ({ ...cfg, warmupMs: 30_000 }), 0)
    // 启动 10 秒内第一次看到 starting：warmup，不挂载
    expect(p.decide(10_000, [{ name: 'a', alive: false, status: 'starting' }], none).size).toBe(0)
    // 它先变 idle，之后被重启（idle → starting）：算
    p.decide(20_000, [{ name: 'a', alive: true, status: 'idle' }], none)
    p.decide(60_000, [{ name: 'a', alive: false, status: 'starting' }], none)
    expect(obj(p.decide(61_000, [{ name: 'a', alive: true, status: 'idle' }], none))).toEqual({ a: 'startup' })
    expect(obj(p.decide(60_000 + 90_000 + 1, [{ name: 'a', alive: true, status: 'idle' }], none))).toEqual({ a: 'resident' })
  })

  it('不存活的会话不挂载（即使被看）；会话消失后清理状态', () => {
    const p = new AttachPolicy(() => cfg, 0)
    const dead: PolicySession[] = [{ name: 'a', alive: false, status: 'offline' }]
    expect(p.decide(0, dead, demand({ viewed: new Set(['a']) })).size).toBe(0)
    p.decide(0, live(), demand({ viewed: new Set(['b']) }))
    expect(p.decide(1000, [], none).size).toBe(0)
    expect(p.nextExpiry(1000)).toBeUndefined()
  })

  it('nextExpiry：最近一次到期时间', () => {
    const p = new AttachPolicy(() => cfg, 0)
    expect(p.nextExpiry(0)).toBeUndefined()
    p.decide(1000, live(), demand({ viewed: new Set(['a']) }))
    expect(p.nextExpiry(1000)).toBe(1000 + 5 * MIN)
  })
})
