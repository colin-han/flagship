import { describe, expect, it } from 'vitest'
import { describeUpdate, isRestartPending, RESTART_HINT } from '../../src/renderer/updateLogic'

describe('describeUpdate', () => {
  const sha = 'abcdef1234567890'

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

describe('isRestartPending / RESTART_HINT', () => {
  it('只有已安装且需要自动重启时才在输入框上方提示', () => {
    expect(isRestartPending({ phase: 'installed', head: 'x', logFile: 'l', autoRestart: true })).toBe(true)
    expect(isRestartPending({ phase: 'installed', head: 'x', logFile: 'l' })).toBe(false)
    expect(isRestartPending({ phase: 'building', branch: 'main', head: 'x' })).toBe(false)
    expect(isRestartPending({ phase: 'idle' })).toBe(false)
    expect(RESTART_HINT).toBe('新版本已就绪，提交后将自动重启')
  })
})
