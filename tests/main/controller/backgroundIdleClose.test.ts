import { describe, expect, it } from 'vitest'
import { BACKGROUND_IDLE_GRACE_MS, BackgroundIdleCloser, isBackgroundIdle, type BackgroundActivity } from '../../../src/main/controller/backgroundIdleClose'
import { manualClock } from '../../helpers/clock'

const IDLE: BackgroundActivity = { openTasks: 0, schedulers: 0, monitors: 0, busySessions: 0 }

function setup(): {
  closer: BackgroundIdleCloser
  clock: ReturnType<typeof manualClock>
  state: { background: string[]; activity: Record<string, BackgroundActivity | undefined> }
  closed: string[]
} {
  const clock = manualClock()
  const state = { background: ['alpha'] as string[], activity: { alpha: { ...IDLE } } as Record<string, BackgroundActivity | undefined> }
  const closed: string[] = []
  const closer = new BackgroundIdleCloser({
    backgroundSlugs: () => state.background,
    inspect: async (slug) => state.activity[slug],
    close: async (slug) => void closed.push(slug),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer
  })
  return { closer, clock, state, closed }
}

/** 推进时间后让异步的 fire（再判一次 + 关闭）跑完 */
const advance = async (clock: ReturnType<typeof manualClock>, ms: number): Promise<void> => {
  clock.advance(ms)
  await new Promise((r) => setImmediate(r))
}

describe('isBackgroundIdle', () => {
  it('四类活动都为 0 才算无事可做', () => {
    expect(isBackgroundIdle(IDLE)).toBe(true)
    expect(isBackgroundIdle({ ...IDLE, openTasks: 1 })).toBe(false)
    expect(isBackgroundIdle({ ...IDLE, schedulers: 1 })).toBe(false)
    expect(isBackgroundIdle({ ...IDLE, monitors: 1 })).toBe(false)
    expect(isBackgroundIdle({ ...IDLE, busySessions: 1 })).toBe(false)
  })
})

describe('BackgroundIdleCloser（TK-331）', () => {
  it('后台项目无事可做：宽限期到期后关闭', async () => {
    const { closer, clock, closed } = setup()
    await closer.check()
    expect(closer.pendingSlugs()).toEqual(['alpha'])
    await advance(clock, BACKGROUND_IDLE_GRACE_MS - 1)
    expect(closed).toEqual([])
    await advance(clock, 1)
    expect(closed).toEqual(['alpha'])
    expect(closer.pendingSlugs()).toEqual([])
  })

  it('宽限期内出现新任务：取消关闭', async () => {
    const { closer, clock, state, closed } = setup()
    await closer.check()
    state.activity.alpha = { ...IDLE, openTasks: 1 }
    await closer.check()
    expect(closer.pendingSlugs()).toEqual([])
    await advance(clock, BACKGROUND_IDLE_GRACE_MS * 2)
    expect(closed).toEqual([])
  })

  it('宽限期内会话变为 busy：取消；结束这一轮后重新计时', async () => {
    const { closer, clock, state, closed } = setup()
    await closer.check()
    state.activity.alpha = { ...IDLE, busySessions: 1 }
    await closer.check()
    await advance(clock, BACKGROUND_IDLE_GRACE_MS)
    expect(closed).toEqual([])
    state.activity.alpha = { ...IDLE }
    await closer.check()
    await advance(clock, BACKGROUND_IDLE_GRACE_MS)
    expect(closed).toEqual(['alpha'])
  })

  it('到期那一刻条件已变（没来得及 check）：再判一次，不关闭', async () => {
    const { closer, clock, state, closed } = setup()
    await closer.check()
    state.activity.alpha = { ...IDLE, schedulers: 1 }
    await advance(clock, BACKGROUND_IDLE_GRACE_MS)
    expect(closed).toEqual([])
  })

  it('有启用中的 scheduler 或 Monitor：不关闭、不起计时', async () => {
    const { closer, clock, state, closed } = setup()
    state.activity.alpha = { ...IDLE, schedulers: 1 }
    await closer.check()
    state.activity.alpha = { ...IDLE, monitors: 1 }
    await closer.check()
    expect(closer.pendingSlugs()).toEqual([])
    await advance(clock, BACKGROUND_IDLE_GRACE_MS * 2)
    expect(closed).toEqual([])
  })

  it('有窗口的项目（不在后台列表）不关闭；宽限期内重新打开窗口则取消', async () => {
    const { closer, clock, state, closed } = setup()
    state.background = []
    await closer.check()
    expect(closer.pendingSlugs()).toEqual([])
    state.background = ['alpha']
    await closer.check()
    expect(closer.pendingSlugs()).toEqual(['alpha'])
    state.background = [] // 重新打开了窗口
    await closer.check()
    expect(closer.pendingSlugs()).toEqual([])
    await advance(clock, BACKGROUND_IDLE_GRACE_MS * 2)
    expect(closed).toEqual([])
  })

  it('到期时项目已有窗口（check 还没跑）也不关闭', async () => {
    const { closer, clock, state, closed } = setup()
    await closer.check()
    state.background = []
    await advance(clock, BACKGROUND_IDLE_GRACE_MS)
    expect(closed).toEqual([])
  })

  it('重复 check 不重置宽限期；dispose 后不再关闭', async () => {
    const { closer, clock, closed } = setup()
    await closer.check()
    await advance(clock, 30_000)
    await closer.check()
    await advance(clock, 30_000)
    expect(closed).toEqual(['alpha']) // 从第一次 check 起算 60 秒
    const s2 = setup()
    await s2.closer.check()
    s2.closer.dispose()
    await advance(s2.clock, BACKGROUND_IDLE_GRACE_MS)
    expect(s2.closed).toEqual([])
  })
})
