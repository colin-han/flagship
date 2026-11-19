import { describe, expect, it } from 'vitest'
import { blockerIndex, describeBlocker, openBlocker, type BlockerActions, describeUpdate, isRestartPending } from '../../src/renderer/updateLogic'

describe('describeUpdate', () => {
  const sha = 'abcdef1234567890'

  it('热更新（TK-181）：构建中 / 已就绪 / 已生效的文案；完整安装时写明原因', () => {
    expect(describeUpdate({ phase: 'building', branch: 'main', head: sha, hot: true }, false)?.text).toBe('正在构建界面更新 abcdef1（热更新，不重启 app）…')
    expect(describeUpdate({ phase: 'building', branch: 'main', head: sha, fullReason: '含 src/main 改动' }, false)?.text).toBe('正在构建新版本 abcdef1…（完整安装：含 src/main 改动）')
    const ready = { phase: 'installed', head: sha, logFile: '/l', hot: { version: '0.5.1' }, autoRestart: true } as const
    expect(describeUpdate(ready, true)).toEqual({ tone: 'info', text: '界面更新已就绪，提交当前输入后将自动刷新（不重启 app）', logFile: '/l', actions: [] })
    expect(describeUpdate(ready, false)?.text).toBe('界面更新已就绪，正在刷新…')
    expect(describeUpdate({ phase: 'installed', head: sha, logFile: '/l', hot: { version: '0.5.1' } }, false)).toEqual({ tone: 'info', text: '界面更新已就绪，刷新后生效（不重启 app）', logFile: '/l', actions: ['reloadNow'] })
    expect(describeUpdate({ phase: 'hotUpdated', head: sha, version: '0.5.1' }, false)).toEqual({ tone: 'info', text: '界面已更新到 v0.5.1（热更新）', actions: ['dismiss'] })
  })

  it('idle 不显示横幅', () => {
    expect(describeUpdate({ phase: 'idle' }, false)).toBeNull()
  })

  it('available：提示新提交数，可安装', () => {
    expect(describeUpdate({ phase: 'available', behind: 3, branch: 'main', head: sha }, false)).toEqual({
      tone: 'info',
      text: 'main 有 3 个新提交，可安装新版本',
      actions: ['install']
    })
  })

  it('building：显示短 sha 与日志路径，无操作', () => {
    expect(describeUpdate({ phase: 'building', branch: 'main', head: sha, logFile: '/l/a.log' }, false)).toEqual({
      tone: 'info',
      text: '正在构建新版本 abcdef1…',
      logFile: '/l/a.log',
      actions: []
    })
  })

  it('installed（自动重启）：只显示状态，没有按钮；输入框未提交时提示等待', () => {
    const st = { phase: 'installed', head: sha, logFile: '/l', autoRestart: true } as const
    expect(describeUpdate(st, true)).toEqual({ tone: 'info', text: '新版本已安装，提交当前输入后将自动重启', logFile: '/l', actions: [] })
    expect(describeUpdate(st, false)).toMatchObject({ text: '新版本已安装，正在重启…', actions: [] })
  })

  it('installed（手动安装）：等用户点击重启', () => {
    expect(describeUpdate({ phase: 'installed', head: sha, logFile: '/l' }, false)).toMatchObject({
      text: '已安装，重启 app 生效',
      actions: ['restartNow']
    })
  })

  it('failed / rolledBack：警示色，带原因、日志与关闭操作', () => {
    expect(describeUpdate({ phase: 'failed', head: sha, error: '安装脚本退出码 2', logFile: '/l/b.log' }, false)).toEqual({
      tone: 'error',
      text: '新版本 abcdef1 构建失败：安装脚本退出码 2',
      logFile: '/l/b.log',
      actions: ['retry', 'dismiss']
    })
    expect(describeUpdate({ phase: 'rolledBack', commit: sha, reason: '启动超时' }, false)).toEqual({
      tone: 'error',
      text: '新版本 abcdef1 启动失败，已回滚到上一版（启动超时）',
      actions: ['dismiss']
    })
  })
})

describe('isRestartPending', () => {
  it('只有已安装且需要自动重启时才在输入框上方提示', () => {
    expect(isRestartPending({ phase: 'installed', head: 'x', logFile: 'l', autoRestart: true })).toBe(true)
    expect(isRestartPending({ phase: 'installed', head: 'x', logFile: 'l' })).toBe(false)
    expect(isRestartPending({ phase: 'building', branch: 'main', head: 'x' })).toBe(false)
    expect(isRestartPending({ phase: 'idle' })).toBe(false)
  })
})

describe('describeBlocker', () => {
  it('主入口 / 讨论回复框 / 收起面板里的草稿：给出名称与定位目标', () => {
    expect(describeBlocker('main-entry')).toEqual({ label: '主入口的输入框', target: { kind: 'main' }, focusKey: 'main-entry' })
    expect(describeBlocker('discussion-reply:D-3')).toEqual({ label: '讨论 D-3 的回复框', target: { kind: 'detail', ref: 'D-3' }, focusKey: 'discussion-reply:D-3' })
    expect(describeBlocker('main-draft:alpha')).toMatchObject({ label: '主入口里未发送的草稿', target: { kind: 'main', slug: 'alpha' }, focusKey: 'main-entry' })
    expect(describeBlocker('discussion-draft:D-3')).toMatchObject({ label: '讨论 D-3 里未发送的草稿', target: { kind: 'detail', ref: 'D-3' }, focusKey: 'discussion-reply:D-3' })
  })
  it('worker-detail / memory / 设置 / 新建项目也能打开对应视图；表单编辑无目标；未知键原样显示', () => {
    expect(describeBlocker('worker-detail:worker-2').target).toEqual({ kind: 'detail', ref: 'session:worker-2' })
    expect(describeBlocker('memory-save:architect')).toMatchObject({ target: { kind: 'detail', ref: 'memory:architect' } })
    expect(describeBlocker('memory-save:architect').focusKey).toBeUndefined()
    expect(describeBlocker('app-settings')).toMatchObject({ target: { kind: 'settings' }, focusKey: 'app-settings' })
    expect(describeBlocker('new-project')).toMatchObject({ target: { kind: 'new-project' }, focusKey: 'new-project' })
    expect(describeBlocker('worker-form:new').target).toEqual({ kind: 'detail', ref: 'new-worker' })
    expect(describeBlocker('worker-form:edit').target).toBeUndefined()
    expect(describeBlocker('whatever')).toEqual({ label: 'whatever' })
  })
})

describe('blockerIndex：点击轮转', () => {
  it('单个始终第 0 个；多个依次循环；没有返回 -1', () => {
    expect(blockerIndex(0, 1)).toBe(0)
    expect(blockerIndex(5, 1)).toBe(0)
    expect([0, 1, 2, 3, 4].map((c) => blockerIndex(c, 3))).toEqual([0, 1, 2, 0, 1])
    expect(blockerIndex(2, 0)).toBe(-1)
  })
})

describe('openBlocker：先打开视图，再给出要聚焦的键', () => {
  const rec = (): { calls: string[]; actions: BlockerActions } => {
    const calls: string[] = []
    return {
      calls,
      actions: {
        selectMain: (slug) => calls.push(`main${slug ? `:${slug}` : ''}`),
        openDetail: (ref) => calls.push(`detail:${ref}`),
        openSettings: () => calls.push('settings'),
        openNewProject: () => calls.push('new-project')
      }
    }
  }
  it('收起面板里的讨论草稿：先打开该讨论，再聚焦其回复框', () => {
    const { calls, actions } = rec()
    expect(openBlocker('discussion-draft:D-7', actions)).toBe('discussion-reply:D-7')
    expect(calls).toEqual(['detail:D-7'])
  })
  it('主入口草稿 / 设置 / 新建项目', () => {
    const a = rec()
    expect(openBlocker('main-draft:alpha', a.actions)).toBe('main-entry')
    expect(a.calls).toEqual(['main:alpha'])
    const b = rec()
    expect(openBlocker('app-settings', b.actions)).toBe('app-settings')
    expect(b.calls).toEqual(['settings'])
    const c = rec()
    expect(openBlocker('new-project', c.actions)).toBe('new-project')
    expect(c.calls).toEqual(['new-project'])
  })
  it('只有"保存中"的来源（memory）：打开面板即可，不聚焦', () => {
    const { calls, actions } = rec()
    expect(openBlocker('memory-save:architect', actions)).toBeUndefined()
    expect(calls).toEqual(['detail:memory:architect'])
  })
  it('多个阻塞依次定位：按轮转下标逐个打开', () => {
    const keys = ['main-entry', 'discussion-draft:D-1', 'app-settings']
    const { calls, actions } = rec()
    for (let c = 0; c < 4; c++) openBlocker(keys[blockerIndex(c, keys.length)] as string, actions)
    expect(calls).toEqual(['main', 'detail:D-1', 'settings', 'main'])
  })
})
