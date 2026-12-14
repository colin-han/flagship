import { describe, expect, it } from 'vitest'
import { BatchSessionGate } from '../../../src/main/monitor/batchSessionGate'

function harness(initial: string | null = 'idle') {
  const st = { status: (initial ?? undefined) as string | undefined, pending: 0 }
  const woken: string[] = []
  const restarts: string[] = []
  const errors: unknown[] = []
  let failRestart = false
  const gate = new BatchSessionGate({
    status: () => st.status,
    wake: (n) => void woken.push(n),
    restartFresh: async (n) => {
      restarts.push(n)
      if (failRestart) throw new Error('boom')
    },
    pending: () => st.pending,
    onError: (_n, e) => void errors.push(e)
  })
  return { st, gate, woken, restarts, errors, failNext: () => (failRestart = true) }
}

describe('BatchSessionGate：每批开新会话（D-82 q2）', () => {
  it('全新的空闲会话：直接可注入；注入后该会话再来批次要先换新会话，换好后才注入', () => {
    const h = harness()
    expect(h.gate.canInject('m-1')).toBe(true)
    h.gate.markInjected('m-1')
    expect(h.gate.canInject('m-1')).toBe(false) // 已收过一批：触发以新会话重启
    expect(h.restarts).toEqual(['m-1'])
    expect(h.gate.canInject('m-1')).toBe(true) // 重启完成（空闲）后的新会话：可注入
    expect(h.restarts).toHaveLength(1) // 不重复重启
  })

  it('处理中（busy）不重启也不注入；处理完（idle）后下一批才触发换新会话', () => {
    const h = harness()
    h.gate.markInjected('m-1')
    h.st.status = 'busy'
    expect(h.gate.canInject('m-1')).toBe(false)
    expect(h.restarts).toHaveLength(0)
    h.st.status = 'idle'
    expect(h.gate.canInject('m-1')).toBe(false)
    expect(h.restarts).toHaveLength(1)
  })

  it('休眠的会话：先唤醒（本来就是新会话），之后不再多换一次', () => {
    const h = harness('dormant')
    h.gate.markInjected('m-1') // 休眠前收过批次
    expect(h.gate.canInject('m-1')).toBe(false)
    expect(h.woken).toEqual(['m-1'])
    h.st.status = 'idle'
    expect(h.gate.canInject('m-1')).toBe(true)
    expect(h.restarts).toHaveLength(0)
  })

  it('注入队列里还有排队消息时不注入；重启失败只报告、不抛出', async () => {
    const h = harness()
    h.st.pending = 1
    expect(h.gate.canInject('m-1')).toBe(false)
    h.st.pending = 0
    h.gate.markInjected('m-1')
    h.failNext()
    expect(h.gate.canInject('m-1')).toBe(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(h.errors).toHaveLength(1)
  })

  it('没有会话（undefined）或状态异常时不注入', () => {
    expect(harness(null).gate.canInject('m-1')).toBe(false)
    expect(harness('offline').gate.canInject('m-1')).toBe(false)
  })
})
