import { describe, expect, it, vi } from 'vitest'
import { buildCloseDialog, CloseCoordinator, policyOf, type CloseChoice, type CloseInfo, type CoordinatorDeps } from '../../src/main/closeFlow'
import { waitFor } from '../helpers/waitFor'

const info = (windowId: number, slug: string, busy: string[] = []): CloseInfo => ({
  windowId,
  slug,
  projectName: slug.toUpperCase(),
  busy: busy.map((session) => ({ session, task: `TK-${windowId} 做事` }))
})

function setup(infos: Record<number, CloseInfo | null>, choice: CloseChoice = 'stop', overrides: Partial<CoordinatorDeps> = {}) {
  const log: string[] = []
  const confirm = vi.fn<CoordinatorDeps['confirm']>(async () => choice)
  const deps: CoordinatorDeps = {
    windowIds: () => Object.keys(infos).map(Number),
    closeInfo: async (id) => infos[id] ?? null,
    confirm,
    stopProject: async (id) => {
      log.push(`stop:${id}`)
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
  it('关窗与退出停止 agent 且（忙碌时）确认；重启与更新重启绝不停 agent、不弹窗', () => {
    expect(policyOf('close-window')).toEqual({ stopAgents: true, confirmWhenBusy: true })
    expect(policyOf('quit')).toEqual({ stopAgents: true, confirmWhenBusy: true })
    expect(policyOf('restart')).toEqual({ stopAgents: false, confirmWhenBusy: false })
    expect(policyOf('update-restart')).toEqual({ stopAgents: false, confirmWhenBusy: false })
  })
})

describe('关闭窗口', () => {
  it('空窗口（没有项目）直接关闭，不弹窗不停 agent', async () => {
    const { c, log, confirm } = setup({ 1: null })
    await c.requestCloseWindow(1)
    expect(log).toEqual(['close:1'])
    expect(confirm).not.toHaveBeenCalled()
  })

  it('项目没有忙碌 agent：不弹窗，停止全部 agent 后关闭，期间显示"正在停止"', async () => {
    const { c, log, confirm } = setup({ 1: info(1, 'a') })
    await c.requestCloseWindow(1)
    expect(confirm).not.toHaveBeenCalled()
    expect(log).toEqual(['stopping:1:true', 'stop:1', 'stopping:1:false', 'close:1'])
  })

  it('有忙碌 agent：弹窗；选"停止并关闭"→ 停止后关闭', async () => {
    const { c, log, confirm } = setup({ 1: info(1, 'a', ['a-worker-1']) }, 'stop')
    await c.requestCloseWindow(1)
    expect(confirm).toHaveBeenCalledWith('close-window', [expect.objectContaining({ slug: 'a' })])
    expect(log).toEqual(['stopping:1:true', 'stop:1', 'stopping:1:false', 'close:1'])
  })

  it('选"取消"：什么都不做，窗口保持打开，之后可再次发起', async () => {
    const { c, log } = setup({ 1: info(1, 'a', ['a-worker-1']) }, 'cancel')
    await c.requestCloseWindow(1)
    expect(log).toEqual([])
    expect(c.shouldIntercept(1)).toBe(true)
    expect(c.current).toBeNull()
  })

  it('选"关闭窗口但保留 agent"：不停止，直接关闭', async () => {
    const { c, log } = setup({ 1: info(1, 'a', ['a-worker-1']) }, 'keep')
    await c.requestCloseWindow(1)
    expect(log).toEqual(['close:1'])
  })

  it('关闭放行：closeWindow 触发的 close 事件不再被拦截', async () => {
    const { c } = setup({ 1: info(1, 'a') })
    expect(c.shouldIntercept(1)).toBe(true)
    await c.requestCloseWindow(1)
    expect(c.shouldIntercept(1)).toBe(false)
    expect(c.shouldIntercept(2)).toBe(true)
  })

  it('停不掉的会话记入 unstopped，仍然关闭窗口', async () => {
    const { c, log } = setup({ 1: info(1, 'a', ['a-w']) }, 'stop', { stopProject: async () => ({ failed: ['a-w'] }) })
    await c.requestCloseWindow(1)
    expect(log).toEqual(['stopping:1:true', 'unstopped:a-w', 'stopping:1:false', 'close:1'])
  })

  it('停止抛错：上报错误、记入 unstopped，仍然关闭', async () => {
    const { c, log } = setup({ 1: info(1, 'a', ['a-w']) }, 'stop', {
      stopProject: async () => {
        throw new Error('boom')
      }
    })
    await c.requestCloseWindow(1)
    expect(log.some((l) => l.startsWith('error:') && l.includes('boom'))).toBe(true)
    expect(log).toContain('unstopped:a-w')
    expect(log.at(-1)).toBe('close:1')
  })

  it('同一时刻只处理一个请求：确认框未关闭时再次关窗 / 退出不会重复弹窗', async () => {
    let release: (c: CloseChoice) => void = () => undefined
    const slowConfirm = vi.fn(() => new Promise<CloseChoice>((r) => (release = r)))
    const { c, log } = setup({ 1: info(1, 'a', ['x']), 2: info(2, 'b', ['y']) }, 'stop', { confirm: slowConfirm })
    const first = c.requestCloseWindow(1)
    await waitFor(() => expect(slowConfirm).toHaveBeenCalledTimes(1))
    await c.requestCloseWindow(2)
    await c.requestQuit()
    expect(slowConfirm).toHaveBeenCalledTimes(1)
    release('cancel')
    await first
    expect(log).toEqual([])
    expect(c.current).toBeNull()
  })
})

describe('退出 app（Cmd+Q）', () => {
  it('没有窗口 / 没有忙碌 agent：不弹窗，停止所有项目的 agent 后退出，之前先保存窗口状态', async () => {
    const { c, log, confirm } = setup({ 1: info(1, 'a'), 2: info(2, 'b'), 3: null })
    await c.requestQuit()
    expect(confirm).not.toHaveBeenCalled()
    expect(log[0]).toBe('save')
    expect(log).toContain('stop:1')
    expect(log).toContain('stop:2')
    expect(log).not.toContain('stop:3')
    expect(log.at(-1)).toBe('quit')
  })

  it('有忙碌 agent：汇总成一个确认框（只列忙碌项目）', async () => {
    const { c, confirm } = setup({ 1: info(1, 'a', ['a-w']), 2: info(2, 'b'), 3: info(3, 'c', ['c-w']) }, 'stop')
    await c.requestQuit()
    expect(confirm).toHaveBeenCalledTimes(1)
    const [reason, infos] = confirm.mock.calls[0]
    expect(reason).toBe('quit')
    expect(infos.map((i) => i.slug)).toEqual(['a', 'c'])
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
      stopProject: async (id) => ({ failed: [`s${id}`] })
    })
    await c.requestQuit()
    expect(log.filter((l) => l.startsWith('unstopped:'))).toEqual(['unstopped:s1,s2'])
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
    const { c, log } = setup({ 1: info(1, 'a', ['x']) }, 'stop', { confirm: () => new Promise<CloseChoice>((r) => (release = r)) })
    const closing = c.requestCloseWindow(1)
    await waitFor(() => expect(c.current).toBe('close-window'))
    await c.requestRestart('update-restart')
    expect(log).toEqual([])
    release('cancel')
    await closing
  })
})

describe('buildCloseDialog', () => {
  it('列出忙碌会话与当前任务；三个按钮顺序固定，取消为默认', () => {
    const d = buildCloseDialog('close-window', [info(1, 'alpha', ['alpha-worker-1'])])
    expect(d.buttons).toEqual(['停止并关闭', '取消', '关闭窗口但保留 agent 运行'])
    expect(d.defaultId).toBe(1)
    expect(d.cancelId).toBe(1)
    expect(d.message).toContain('ALPHA')
    expect(d.detail).toContain('alpha-worker-1（TK-1 做事）')
  })
  it('退出时汇总多个项目，按钮文案改为"退出但保留 agent 运行"', () => {
    const d = buildCloseDialog('quit', [info(1, 'a', ['a-w']), info(2, 'b', ['b-w'])])
    expect(d.message).toContain('退出 Flagship')
    expect(d.buttons[2]).toBe('退出但保留 agent 运行')
    expect(d.detail).toContain('A：')
    expect(d.detail).toContain('B：')
  })
})
