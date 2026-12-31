import { describe, expect, it } from 'vitest'
import { InjectionService, type InjectionServiceHost } from '../../../src/main/controller/injection'
import type { ProjectContext } from '../../../src/main/controller/types'
import { DELIVERY_RULES, type MessageKind } from '../../../src/main/project/delivery'
import { SessionInjector } from '../../../src/main/project/taskReview'
import { wrapInput } from '../../../src/main/project/triageBridge'
import type { SessionStatus } from '../../../src/shared/types'

interface Saved {
  key: string
  text: string
  createdAt: number
  immediate?: boolean
}

function setup(initial: SessionStatus, store = new Map<string, Saved>()) {
  let status = initial
  const writes: string[] = []
  let wakes = 0
  const inj = new SessionInjector({
    write: (_n, text) => void writes.push(text),
    sessionName: 'demo-worker',
    getStatus: () => status,
    wake: () => void (wakes += 1),
    persist: { add: (e) => void store.set(e.key, e), remove: (key) => void store.delete(key) }
  })
  return {
    inj,
    writes,
    store,
    wakes: () => wakes,
    become: (next: SessionStatus) => {
      status = next
      inj.flush()
    }
  }
}

/** 每个类别在忙碌、空闲、休眠、app 重启后的行为 */
const EXPECTED: Record<MessageKind, { busyWrites: boolean; wakes: boolean; survivesRestart: boolean; wakesAfterRestart: boolean }> = {
  user: { busyWrites: true, wakes: true, survivesRestart: true, wakesAfterRestart: true },
  // 恢复时按保存的类别唤醒；哪些要唤醒、哪些过时丢弃由 restorePendingInjections（noticeReplay.ts）决定（TK-735）
  notice: { busyWrites: false, wakes: true, survivesRestart: true, wakesAfterRestart: true },
  reminder: { busyWrites: false, wakes: true, survivesRestart: false, wakesAfterRestart: false },
  passive: { busyWrites: false, wakes: false, survivesRestart: true, wakesAfterRestart: false },
  // 调研报告由调研记录落盘与补送，队列不存
  'report-urgent': { busyWrites: true, wakes: true, survivesRestart: false, wakesAfterRestart: false },
  report: { busyWrites: false, wakes: false, survivesRestart: false, wakesAfterRestart: false }
}

describe.each(Object.keys(EXPECTED) as MessageKind[])('消息类别 %s', (kind) => {
  const want = EXPECTED[kind]

  it('空闲：立即写出，不留落盘条目', () => {
    const h = setup('idle')
    h.inj.enqueueOnce('k', 'hi', kind)
    expect(h.writes).toEqual([wrapInput('hi')])
    expect(h.store.size).toBe(0)
  })

  it('忙碌', () => {
    const h = setup('busy')
    h.inj.enqueueOnce('k', 'hi', kind)
    expect(h.writes).toHaveLength(want.busyWrites ? 1 : 0)
    h.become('idle')
    expect(h.writes).toHaveLength(1)
  })

  it('休眠', () => {
    const h = setup('dormant')
    h.inj.enqueueOnce('k', 'hi', kind)
    expect(h.writes).toEqual([])
    expect(h.wakes() > 0).toBe(want.wakes)
    h.become('idle')
    expect(h.writes).toHaveLength(1)
  })

  it('app 重启后', () => {
    const before = setup('offline')
    before.inj.enqueueOnce('k', 'hi', kind)
    expect(before.store.has('k')).toBe(want.survivesRestart)
    const after = setup('dormant', before.store)
    for (const e of [...before.store.values()]) after.inj.restore(e)
    expect(after.inj.pending).toBe(want.survivesRestart ? 1 : 0)
    expect(after.wakes() > 0).toBe(want.wakesAfterRestart)
  })
})

describe('InjectionService.deliver', () => {
  it.each(Object.keys(EXPECTED) as MessageKind[])('%s：按类别决定要不要唤醒，再入队', (kind) => {
    const svc = new InjectionService({} as InjectionServiceHost)
    const calls: string[] = []
    svc.wakeSession = (_ctx, name) => (calls.push(`wake ${name}`), true)
    svc.injectorFor = () => ({ enqueueOnce: (key: string, _text: string, k: MessageKind) => (calls.push(`send ${key} ${k}`), true) }) as unknown as SessionInjector
    svc.deliver({} as ProjectContext, 'demo-worker', 'k', 'hi', kind)
    expect(calls).toEqual([...(DELIVERY_RULES[kind].wake ? ['wake demo-worker'] : []), `send k ${kind}`])
  })
})
