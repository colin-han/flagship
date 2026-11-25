import { describe, expect, it, vi } from 'vitest'
import { buildCloseDialog, CloseCoordinator, policyOf, type CloseChoice, type CloseInfo, type CoordinatorDeps } from '../../src/main/closeFlow'
import { waitFor } from '../helpers/waitFor'

const info = (windowId: number | undefined, slug: string, busy: string[] = []): CloseInfo => ({
  ...(windowId === undefined ? {} : { windowId }),
  slug,
  projectName: slug.toUpperCase(),
  busy: busy.map((session) => ({ session, task: `TK-${windowId ?? 0} 做事` }))
})

function setup(infos: Record<number, CloseInfo | null>, choice: CloseChoice = 'stop', overrides: Partial<CoordinatorDeps> = {}, background: CloseInfo[] = []) {
  const log: string[] = []
  const confirm = vi.fn<CoordinatorDeps['confirm']>(async () => choice)
  const deps: CoordinatorDeps = {
    windowIds: () => Object.keys(infos).map(Number),
    closeInfo: async (id) => infos[id] ?? null,
    backgroundInfos: async () => background,
    hasBackground: () => background.length > 0,
    openOverview: () => void log.push('overview'),
    confirm,
    stopProject: async (slug) => {
      log.push(`stop:${slug}`)
      return { failed: [] }
    },
    setStopping: (id, on) => void log.push(`stopping:${id}:${on}`),
    closeWindow: (id) => void log.push(`close:${id}`),
    quit: () => void log.push('quit'),
    relaunch: () => void log.push('relaunch'),
    saveWindowState: async () => void log.push('save'),
    recordUnstopped: async (names) => void log.push(`unstopped:${names.join(',')}`),
    confirmRestartWithDrafts: async () => true,
    hasUncommittedInput: () => false,
    onError: (m) => void log.push(`error:${m}`),
    ...overrides
  }
  return { c: new CloseCoordinator(deps), log, confirm }
}

describe('policyOf：各来源是否停 agent / 是否弹窗', () => {
  it('只有退出停止 agent 且（忙碌时）确认；关窗（D-57 后台继续运行）、重启与更新重启都不停 agent、不弹窗', () => {
    expect(policyOf('close-window')).toEqual({ stopAgents: false, confirmWhenBusy: false })
    expect(policyOf('quit')).toEqual({ stopAgents: true, confirmWhenBusy: true })
    expect(policyOf('restart')).toEqual({ stopAgents: false, confirmWhenBusy: false })
    expect(policyOf('update-restart')).toEqual({ stopAgents: false, confirmWhenBusy: false })
  })
})

describe('关闭窗口（D-57：项目在后台继续运行）', () => {
  it('空窗口直接关闭，不弹窗不停 agent', async () => {
    const { c, log, confirm } = setup({ 1: null })
    await c.requestCloseWindow(1)
    expect(log).toEqual(['close:1'])
    expect(confirm).not.toHaveBeenCalled()
  })

  it('有忙碌 agent 也不弹窗、不停止，只关闭窗口', async () => {
    const { c, log, confirm } = setup({ 1: info(1, 'a', ['a-worker-1']), 2: info(2, 'b') })
    await c.requestCloseWindow(1)
    expect(confirm).not.toHaveBeenCalled()
    expect(log).toEqual(['close:1'])
  })

  it('关闭放行：closeWindow 触发的 close 事件不再被拦截', async () => {
    const { c } = setup({ 1: info(1, 'a') })
    expect(c.shouldIntercept(1)).toBe(true)
    await c.requestCloseWindow(1)
    expect(c.shouldIntercept(1)).toBe(false)
    expect(c.shouldIntercept(2)).toBe(true)
    expect(c.current).toBeNull()
  })

  it('最后一个项目窗口关闭且仍有后台项目：自动打开总览', async () => {
    const { c, log } = setup({ 1: info(1, 'a') }, 'stop', {}, [info(undefined, 'a')])
    await c.requestCloseWindow(1)
    expect(log).toEqual(['close:1', 'overview'])
  })

  it('还有其他窗口、或没有后台项目时不打开总览', async () => {
    const other = setup({ 1: info(1, 'a'), 2: info(2, 'b') }, 'stop', {}, [info(undefined, 'c')])
    await other.c.requestCloseWindow(1)
    expect(other.log).toEqual(['close:1'])
    const none = setup({ 1: null })
    await none.c.requestCloseWindow(1)
    expect(none.log).toEqual(['close:1'])
  })

  it('退出确认框未关闭时再次关窗 / 退出不会重复处理', async () => {
    let release: (c: CloseChoice) => void = () => undefined
    const slowConfirm = vi.fn(() => new Promise<CloseChoice>((r) => (release = r)))
    const { c, log } = setup({ 1: info(1, 'a', ['x']), 2: info(2, 'b', ['y']) }, 'stop', { confirm: slowConfirm })
    const quitting = c.requestQuit()
    await waitFor(() => expect(slowConfirm).toHaveBeenCalledTimes(1))
    await c.requestCloseWindow(2)
    await c.requestQuit()
    expect(slowConfirm).toHaveBeenCalledTimes(1)
    release('cancel')
    await quitting
    expect(log).toEqual([])
    expect(c.current).toBeNull()
  })
})

describe('关闭总览窗口（D-57 补充）', () => {
  it('项目窗口都已关闭、仍有后台项目：拦截，等同 Cmd+Q（总是确认，列出后台项目）', async () => {
    const { c, log, confirm } = setup({}, 'stop', {}, [info(undefined, 'a'), info(undefined, 'b', ['b-w'])])
    expect(c.shouldInterceptOverviewClose()).toBe(true)
    await c.requestQuit({ alwaysConfirm: true })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[0][0].map((i) => i.slug)).toEqual(['a', 'b'])
    expect(log).toEqual(['save', 'stop:a', 'stop:b', 'quit'])
    expect(c.shouldInterceptOverviewClose()).toBe(false) // 退出中放行
  })

  it('取消：不停止不退出，总览保留（之后仍拦截）', async () => {
    const { c, log } = setup({}, 'cancel', {}, [info(undefined, 'a')])
    await c.requestQuit({ alwaysConfirm: true })
    expect(log).toEqual([])
    expect(c.shouldInterceptOverviewClose()).toBe(true)
  })

  it('还有项目窗口开着、或没有后台项目时只关总览本身', () => {
    expect(setup({ 1: info(1, 'a') }, 'stop', {}, [info(undefined, 'b')]).c.shouldInterceptOverviewClose()).toBe(false)
    expect(setup({}).c.shouldInterceptOverviewClose()).toBe(false)
  })
})

describe('退出 app（Cmd+Q）', () => {
  it('没有窗口 / 没有忙碌 agent：不弹窗，停止所有项目的 agent 后退出，之前先保存窗口状态', async () => {
    const { c, log, confirm } = setup({ 1: info(1, 'a'), 2: info(2, 'b'), 3: null })
    await c.requestQuit()
    expect(confirm).not.toHaveBeenCalled()
    expect(log[0]).toBe('save')
    expect(log).toContain('stop:a')
    expect(log).toContain('stop:b')
    expect(log.filter((l) => l.startsWith('stop:'))).toHaveLength(2)
    expect(log.at(-1)).toBe('quit')
  })

  it('有忙碌 agent：汇总成一个确认框（只列忙碌项目）', async () => {
    const { c, confirm } = setup({ 1: info(1, 'a', ['a-w']), 2: info(2, 'b'), 3: info(3, 'c', ['c-w']) }, 'stop')
    await c.requestQuit()
    expect(confirm).toHaveBeenCalledTimes(1)
    const [infos] = confirm.mock.calls[0]
    expect(infos.map((i) => i.slug)).toEqual(['a', 'c'])
  })

  it('后台运行的项目（没有窗口）一并停止，忙碌的计入确认框（D-57）', async () => {
    const { c, log, confirm } = setup({ 1: info(1, 'a') }, 'stop', {}, [info(undefined, 'bg', ['bg-w']), info(undefined, 'idle')])
    await c.requestQuit()
    expect(confirm.mock.calls[0][0].map((i) => i.slug)).toEqual(['bg'])
    expect(log).toEqual(expect.arrayContaining(['stop:a', 'stop:bg', 'stop:idle']))
    expect(log.filter((l) => l.startsWith('stopping:'))).toEqual(['stopping:1:true', 'stopping:1:false']) // 后台项目没有窗口
    expect(log.at(-1)).toBe('quit')
  })

  it('选"取消"：不停止、不退出，之后仍可拦截 before-quit', async () => {
    const { c, log } = setup({ 1: info(1, 'a', ['a-w']) }, 'cancel')
    await c.requestQuit()
    expect(log).toEqual([])
    expect(c.shouldInterceptQuit()).toBe(true)
  })

  it('选"保留 agent"：不停止，保存状态后退出；确认退出后所有窗口的 close 与 before-quit 都放行', async () => {
    const { c, log } = setup({ 1: info(1, 'a', ['a-w']) }, 'keep')
    await c.requestQuit()
    expect(log).toEqual(['save', 'quit'])
    expect(c.shouldInterceptQuit()).toBe(false)
    expect(c.shouldIntercept(1)).toBe(false)
    expect(c.shouldIntercept(99)).toBe(false)
  })

  it('未能停止的会话（含多个项目）合并记录一次', async () => {
    const { c, log } = setup({ 1: info(1, 'a'), 2: info(2, 'b') }, 'stop', {
      stopProject: async (slug) => ({ failed: [`s-${slug}`] })
    })
    await c.requestQuit()
    expect(log.filter((l) => l.startsWith('unstopped:'))).toEqual(['unstopped:s-a,s-b'])
    expect(log.at(-1)).toBe('quit')
  })
})

describe('重启 Flagship / 更新重启：绝不停止 agent，不弹确认框（用户主动重启有未提交输入除外）', () => {
  it('重启：忙碌 agent 也不弹窗、不停止，保存窗口状态后重启', async () => {
    const { c, log, confirm } = setup({ 1: info(1, 'a', ['a-w']) })
    await c.requestRestart('restart')
    expect(confirm).not.toHaveBeenCalled()
    expect(log).toEqual(['save', 'relaunch'])
    expect(c.current).toBe('restart')
    expect(c.shouldIntercept(1)).toBe(false)
    expect(c.shouldInterceptQuit()).toBe(false)
  })

  it('更新重启：同样不停 agent，走同一条保存 + 重启路径', async () => {
    const { c, log } = setup({ 1: info(1, 'a', ['a-w']) })
    await c.requestRestart('update-restart')
    expect(log).toEqual(['save', 'relaunch'])
    expect(c.current).toBe('update-restart')
  })

  it('用户主动重启且有未提交输入：先确认，取消则不重启；更新重启不确认', async () => {
    const decline = setup({}, 'stop', { hasUncommittedInput: () => true, confirmRestartWithDrafts: async () => false })
    await decline.c.requestRestart('restart')
    expect(decline.log).toEqual([])
    expect(decline.c.shouldInterceptQuit()).toBe(true)
    const accept = setup({}, 'stop', { hasUncommittedInput: () => true, confirmRestartWithDrafts: async () => true })
    await accept.c.requestRestart('restart')
    expect(accept.log).toEqual(['save', 'relaunch'])
    const update = setup({}, 'stop', { hasUncommittedInput: () => true, confirmRestartWithDrafts: async () => false })
    await update.c.requestRestart('update-restart')
    expect(update.log).toEqual(['save', 'relaunch'])
  })

  it('窗口状态保存失败不阻止重启', async () => {
    const { c, log } = setup({}, 'stop', {
      saveWindowState: async () => {
        throw new Error('disk full')
      }
    })
    await c.requestRestart('restart')
    expect(log.some((l) => l.startsWith('error:') && l.includes('disk full'))).toBe(true)
    expect(log.at(-1)).toBe('relaunch')
  })

  it('已有请求处理中时忽略新的重启请求', async () => {
    let release: (c: CloseChoice) => void = () => undefined
    const confirm = vi.fn(() => new Promise<CloseChoice>((r) => (release = r)))
    const { c, log } = setup({ 1: info(1, 'a', ['x']) }, 'stop', { confirm })
    const quitting = c.requestQuit()
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1))
    await c.requestRestart('update-restart')
    expect(log).toEqual([])
    release('cancel')
    await quitting
  })
})

describe('buildCloseDialog（退出确认）', () => {
  it('列出忙碌会话与当前任务；三个按钮顺序固定，取消为默认', () => {
    const d = buildCloseDialog([info(1, 'alpha', ['alpha-worker-1'])])
    expect(d.buttons).toEqual(['停止并退出', '取消', '退出但保留 agent 运行'])
    expect(d.defaultId).toBe(1)
    expect(d.cancelId).toBe(1)
    expect(d.message).toContain('退出 Flagship')
    expect(d.detail).toContain('alpha-worker-1（TK-1 做事）')
  })
  it('汇总多个项目；后台运行的项目标注“后台运行中”；都不忙时换一句提示', () => {
    const d = buildCloseDialog([info(1, 'a', ['a-w']), info(undefined, 'b', ['b-w'])])
    expect(d.detail).toContain('A：')
    expect(d.detail).toContain('B（后台运行中）：')
    const idle = buildCloseDialog([info(undefined, 'c')])
    expect(idle.message).toBe('退出 Flagship 将停止以下项目')
    expect(idle.detail).toContain('C（后台运行中）')
  })
})
