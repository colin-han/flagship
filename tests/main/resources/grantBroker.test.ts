import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GrantBroker } from '../../../src/main/resources/grantBroker'
import { whenLocksIdle } from '../../../src/main/store/atomicFile'
import { GRANT_ANSWER_MS, GRANT_BATCH_MS, type GrantInquiry, type GrantItem } from '../../../src/shared/resourceGrants'
import { manualClock, type ManualClock } from '../../helpers/clock'

/** 持有独占的任务的总时限什么时候重新计（TK-669，resources.md §6.6.1） */

const KEY = 'demo:TK-1'
const item = (...resources: string[]): GrantItem => ({ key: KEY, kind: 'mutex', project: 'demo', task: 'TK-1', resources, holding: true })

let dir: string
let clock: ManualClock
let asked: GrantInquiry[]
let broker: GrantBroker

/** 走时间：定时器触发后等它写完盘 */
async function pass(ms: number): Promise<void> {
  clock.advance(ms)
  for (let i = 0; i < 4; i++) {
    await whenLocksIdle()
    await new Promise((r) => setImmediate(r))
  }
}
const sync = async (ready: GrantItem[]): Promise<void> => {
  broker.sync('mutex', { alive: new Set([KEY]), ready })
  await pass(0)
}
const phase = (): string | undefined => broker.entry(KEY)?.phase

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'grant-broker-'))
  clock = manualClock(Date.UTC(2026, 11, 10))
  asked = []
  broker = new GrantBroker({
    dataDir: dir,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    enabled: () => true,
    taskState: async () => 'open',
    resourceFree: () => true,
    kick: () => undefined,
    onUnanswered: () => undefined,
    onChange: () => undefined
  })
  broker.setArbiter({ ask: (q) => void asked.push(structuredClone(q)) })
  await broker.start()
  await sync([item('MX-1')])
  await pass(GRANT_BATCH_MS)
})
afterEach(async () => {
  broker.dispose()
  await whenLocksIdle()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
})

/** 一直没有答复，到总时限放行 */
async function timeOut(): Promise<void> {
  await pass(GRANT_ANSWER_MS)
  await pass(GRANT_ANSWER_MS)
  expect(phase()).toBe('allowed')
}

describe('超时放行之后', () => {
  it('放行后又加了资源：重新询问、重新计时', async () => {
    await timeOut()
    const n = asked.length
    await sync([item('MX-1', 'MX-2')])
    await pass(GRANT_BATCH_MS)
    expect(asked).toHaveLength(n + 1)
    expect(asked.at(-1)?.items[0]?.resources).toEqual(['MX-1', 'MX-2'])
    await pass(GRANT_ANSWER_MS)
    expect(phase()).toBe('asking')
    await pass(GRANT_ANSWER_MS)
    expect(phase()).toBe('allowed')
  })

  it('撤回后资源没有增加：沿用原来的时限，重问一次没答复就放行', async () => {
    await timeOut()
    await sync([])
    expect(phase()).toBe('idle')
    await sync([item('MX-1')])
    await pass(GRANT_BATCH_MS)
    await pass(0)
    expect(phase()).toBe('allowed')
  })

  it('撤回后又加了资源：算新的等待', async () => {
    await timeOut()
    await sync([])
    await sync([item('MX-1', 'MX-2')])
    await pass(GRANT_BATCH_MS)
    await pass(GRANT_ANSWER_MS)
    expect(phase()).toBe('asking')
  })
})

describe('放行、撤回后重新询问', () => {
  it.each(['arbiter', 'user'] as const)('重问还没答复时又加了资源：总时限不重新计（%s 放行）', async (by) => {
    if (by === 'user') broker.allowByUser(item('MX-1'))
    else expect(await broker.answer([{ key: KEY, version: broker.entry(KEY)?.version ?? 0, give: true, reason: '可以' }])).toEqual([{ key: KEY, ok: true }])
    expect(phase()).toBe('allowed')
    await sync([])
    expect(phase()).toBe('idle')
    await sync([item('MX-1')])
    await pass(GRANT_BATCH_MS)
    expect(phase()).toBe('asking')
    await pass(GRANT_ANSWER_MS)
    await sync([item('MX-1', 'MX-2')])
    await pass(GRANT_BATCH_MS)
    expect(asked.at(-1)?.items[0]?.resources).toEqual(['MX-1', 'MX-2'])
    expect(phase()).toBe('asking')
    await pass(GRANT_ANSWER_MS - GRANT_BATCH_MS)
    expect(phase()).toBe('allowed')
  })
})
