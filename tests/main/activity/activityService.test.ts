import { beforeEach, describe, expect, it } from 'vitest'
import { ActivityService, FAILURE_BACKOFF_MS, FIRST_DELAY_MS, MIN_INTERVAL_MS, type ActivityMember } from '../../../src/main/activity/activityService'
import type { Summarize, SummaryResult } from '../../../src/main/activity/summarizer'
import type { SessionActivity } from '../../../src/shared/types'

/** 调度规则（TK-540）：注入时钟与假调用。 */

let now: number
let enabled: boolean
let online: boolean
let limited: boolean
let members: ActivityMember[]
let markers: Map<string, string>
let shown: Map<string, SessionActivity>
let calls: string[]
let records: number
let summarize: Summarize
let svc: ActivityService

const member = (name: string, over: Partial<ActivityMember> = {}): ActivityMember => ({ slug: 'p', name, busy: true, windowOpen: true, cwd: `/repo/${name}`, sessionId: name, ...over })
const ok = (text = '写测试'): Promise<SummaryResult> => Promise.resolve({ text, usage: { model: 'claude-haiku-4-5', inputTokens: 1, outputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 } })
const advance = async (ms: number): Promise<void> => {
  now += ms
  await svc.tick()
}

beforeEach(() => {
  now = 1_000_000
  enabled = true
  online = true
  limited = false
  members = [member('a')]
  markers = new Map([['a', 'm1']])
  shown = new Map()
  calls = []
  records = 0
  summarize = () => ok()
  svc = new ActivityService({
    now: () => now,
    enabled: () => enabled,
    online: () => online,
    limited: () => limited,
    members: () => members,
    read: async (_cwd, sid) => ({ lines: [sid], marker: markers.get(sid) ?? 'm1' }),
    summarize: (lines, signal) => {
      calls.push(lines[0])
      return summarize(lines, signal)
    },
    publish: (_slug, name, a) => (a ? shown.set(name, a) : shown.delete(name)),
    record: () => records++
  })
})

/** 变忙 → 过首次延迟 → 第一次总结 */
const first = async (): Promise<void> => {
  await svc.tick()
  await advance(FIRST_DELAY_MS)
}

describe('频率', () => {
  it('刚变忙约 15 秒后第一次；有新活动时最多每分钟一次；没有新活动不调用', async () => {
    await svc.tick()
    await advance(FIRST_DELAY_MS - 1)
    expect(calls).toHaveLength(0)
    await advance(1)
    expect(calls).toHaveLength(1)
    expect(shown.get('a')).toEqual({ text: '写测试', at: now })
    expect(records).toBe(1)
    await advance(MIN_INTERVAL_MS * 3)
    expect(calls).toHaveLength(1)
    markers.set('a', 'm2')
    await advance(1)
    expect(calls).toHaveLength(2)
    markers.set('a', 'm3')
    await advance(MIN_INTERVAL_MS - 1)
    expect(calls).toHaveLength(2)
    await advance(1)
    expect(calls).toHaveLength(3)
  })

  it('空闲 / 休眠 / 离线的成员不调用，并清掉显示', async () => {
    await first()
    members = [member('a', { busy: false })]
    await advance(MIN_INTERVAL_MS)
    expect(shown.has('a')).toBe(false)
    expect(calls).toHaveLength(1)
  })

  it('返回时已经不忙：丢弃结果（费用照记）', async () => {
    summarize = () => {
      members = [member('a', { busy: false })]
      return ok()
    }
    await first()
    expect(calls).toHaveLength(1)
    expect(shown.has('a')).toBe(false)
    expect(records).toBe(1)
  })

  it('全 app 同时最多 2 个', async () => {
    members = ['a', 'b', 'c'].map((n) => member(n))
    const release: Array<() => void> = []
    summarize = () => new Promise((resolve) => release.push(() => resolve({ text: '忙' })))
    await svc.tick()
    now += FIRST_DELAY_MS
    const running = svc.tick()
    const again = svc.tick()
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual(['a', 'b'])
    release.forEach((f) => f())
    await Promise.all([running, again])
    const third = svc.tick()
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual(['a', 'b', 'c'])
    release.at(-1)?.()
    await third
  })

  it('失败后至少等 5 分钟再试', async () => {
    summarize = () => Promise.reject(new Error('boom'))
    await first()
    markers.set('a', 'm2')
    await advance(FAILURE_BACKOFF_MS - 1)
    expect(calls).toHaveLength(1)
    summarize = () => ok()
    await advance(1)
    expect(calls).toHaveLength(2)
  })

  it('账号限额、断网、开关关闭时不调用；关掉开关后隐藏', async () => {
    limited = true
    await first()
    limited = false
    online = false
    await advance(MIN_INTERVAL_MS)
    expect(calls).toHaveLength(0)
    online = true
    await advance(1)
    expect(calls).toHaveLength(1)
    enabled = false
    markers.set('a', 'm2')
    await advance(MIN_INTERVAL_MS)
    expect(calls).toHaveLength(1)
    expect(shown.has('a')).toBe(false)
  })
})

describe('主窗口关闭与重新打开（D-118 补充）', () => {
  const close = (): void => void (members = members.map((m) => ({ ...m, windowOpen: false })))
  const open = (): void => void (members = members.map((m) => ({ ...m, windowOpen: true })))

  it('窗口关闭后不调用；重开且有新活动时立即调用一次（不受一分钟限制）', async () => {
    await first()
    close()
    markers.set('a', 'm2')
    await advance(MIN_INTERVAL_MS * 2)
    expect(calls).toHaveLength(1)
    open()
    await advance(1)
    expect(calls).toHaveLength(2)
  })

  it('没有新活动时不调用、沿用旧总结；反复开关不重复调用', async () => {
    await first()
    for (let i = 0; i < 3; i++) {
      close()
      await advance(1000)
      open()
      await advance(1000)
    }
    expect(calls).toHaveLength(1)
    expect(shown.get('a')?.text).toBe('写测试')
  })

  it('从没总结过：重开立即调用，不等 15 秒', async () => {
    close()
    await svc.tick()
    open()
    await advance(1)
    expect(calls).toHaveLength(1)
  })

  it('重开时成员已空闲：清掉旧总结，不调用', async () => {
    await first()
    close()
    await advance(1000)
    members = [member('a', { busy: false })]
    markers.set('a', 'm2')
    await advance(1000)
    expect(calls).toHaveLength(1)
    expect(shown.has('a')).toBe(false)
  })

  it('等新结果期间不显示过时的旧总结（含限额时）；限额解除后照常总结', async () => {
    await first()
    close()
    await advance(1000)
    markers.set('a', 'm2')
    limited = true
    open()
    await advance(1000)
    expect(shown.has('a')).toBe(false)
    expect(calls).toHaveLength(1)
    limited = false
    await advance(1)
    expect(calls).toHaveLength(2)
    expect(shown.has('a')).toBe(true)
  })

  it('在途调用返回时窗口已关：丢弃结果', async () => {
    summarize = () => {
      close()
      return ok()
    }
    await first()
    expect(shown.has('a')).toBe(false)
  })
})
