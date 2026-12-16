import { describe, expect, it } from 'vitest'
import { RestoreWatchdog, type RestoreScene } from '../../../src/main/controller/restoreWatchdog'

const SCENE: RestoreScene = {
  stage: 'restoring',
  locks: ['/data/demo.lock（持有进程：123 git status）'],
  processes: ['456 claude -p --input-format stream-json', '789 ssh git@example.com']
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r))
}

function harness(collect: (stage: string) => RestoreScene | Promise<RestoreScene> = () => SCENE) {
  const timers: { fn: () => void; ms: number; id: number }[] = []
  const cleared: unknown[] = []
  const notes: string[] = []
  const reports: string[] = []
  const collectCalls: string[] = []
  const wd = new RestoreWatchdog({
    slug: 'alpha',
    timeoutMs: 60_000,
    collect: (stage) => {
      collectCalls.push(stage)
      return collect(stage)
    },
    note: (l) => void notes.push(l),
    report: (d) => void reports.push(d),
    setTimer: (fn, ms) => {
      const t = { fn, ms, id: timers.length + 1 }
      timers.push(t)
      return t
    },
    clearTimer: (t) => void cleared.push(t)
  })
  return { wd, timers, cleared, notes, reports, collectCalls }
}

describe('RestoreWatchdog（TK-24：恢复卡住时的现场记录）', () => {
  it('长时间没有新的阶段标记：触发一次，写出现场（阶段 / 锁 / 进程）并上报；之后不再重复触发', async () => {
    const h = harness()
    h.wd.start()
    h.wd.feed('restoring')
    // feed 重置计时：clear 旧定时器、装新定时器
    expect(h.cleared).toHaveLength(1)
    const t = h.timers.at(-1)
    expect(t?.ms).toBe(60_000)
    t?.fn()
    await flush()
    expect(h.collectCalls).toEqual(['restoring'])
    expect(h.notes).toEqual([
      expect.stringContaining(`[恢复看门狗] 项目 alpha 在阶段「restoring」停留超过 60 秒`),
      expect.stringContaining('锁文件（1）：/data/demo.lock（持有进程：123 git status）'),
      expect.stringContaining('相关进程（2）：456 claude -p --input-format stream-json；789 ssh git@example.com')
    ])
    expect(h.reports).toHaveLength(1)
    expect(h.reports[0]).toContain('卡住')
    // 之后的时间流逝不再触发（一次就够，不杀进程、不跳过恢复）
    const t2 = h.timers.at(-1)
    t2?.fn()
    await flush()
    expect(h.reports).toHaveLength(1)
    expect(h.collectCalls).toEqual(['restoring'])
  })

  it('阶段有推进就重置计时：旧定时器被取消，不触发', async () => {
    const h = harness()
    h.wd.start()
    h.wd.feed('restoring')
    h.wd.feed('buildContext（构建项目上下文）')
    h.wd.feed('writePromptFiles（写提示词）')
    // 每次都重装定时器：start 之外的三次 feed 各 clear 一次
    expect(h.cleared).toHaveLength(3)
    expect(h.timers).toHaveLength(4)
    // 已被 clear 的旧定时器即使被调用也不触发（真实运行时它们根本不会到点）
    for (const t of h.timers.slice(0, -1)) t.fn()
    await flush()
    expect(h.reports).toEqual([])
    expect(h.collectCalls).toEqual([])
  })

  it('stop 之后不触发；正常恢复（stop 前没有超时）不上报', async () => {
    const h = harness()
    h.wd.start()
    h.wd.feed('restoring')
    h.wd.stop()
    expect(h.cleared).toHaveLength(2)
    expect(h.timers).toHaveLength(2)
    // stop 后没有任何在跑的定时器；被 clear 的旧定时器（真实运行时不会到点）被调用也不触发
    h.timers[0]?.fn()
    await flush()
    expect(h.reports).toEqual([])
    expect(h.collectCalls).toEqual([])
  })

  it('现场收集是异步的：等结果再写日志与上报；收集失败也上报原因', async () => {
    const h = harness(async (stage) => {
      await new Promise<void>((r) => setImmediate(r))
      return { ...SCENE, stage }
    })
    h.wd.start()
    h.wd.feed('store.get（读项目配置）')
    h.timers.at(-1)?.fn()
    await flush()
    expect(h.collectCalls).toEqual(['store.get（读项目配置）'])
    expect(h.notes[0]).toContain('store.get（读项目配置）')
    expect(h.reports).toHaveLength(1)

    const bad = harness(async () => {
      throw new Error('lsof 不可用')
    })
    bad.wd.start()
    bad.timers.at(-1)?.fn()
    await flush()
    expect(bad.reports).toHaveLength(1)
    expect(bad.reports[0]).toContain('lsof 不可用')
  })
})
