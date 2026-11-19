import { describe, expect, it } from 'vitest'
import { terminalBanner } from '../../src/renderer/terminalLogic'

describe('终端状态横幅', () => {
  const at = new Date(2026, 10, 19, 3, 12, 15).getTime()
  it('休眠：带起始时间、说明是最后画面，按钮为唤醒', () => {
    expect(terminalBanner('dormant', at, true)).toEqual({ text: '会话休眠中（03:12 起） · 以下为休眠前的最后画面', button: { label: '唤醒', action: 'wake' } })
  })
  it('没有保存过画面：只显示横幅', () => {
    expect(terminalBanner('dormant', undefined, false)).toEqual({ text: '会话休眠中', button: { label: '唤醒', action: 'wake' } })
  })
  it('已结束：显示最后画面说明与启动按钮', () => {
    expect(terminalBanner('offline', at, true)).toEqual({ text: '会话已结束 · 以下为最后画面', button: { label: '启动', action: 'start' } })
    expect(terminalBanner('offline', undefined, false)?.text).toBe('会话已结束')
  })
  it('其他状态没有横幅', () => {
    for (const st of ['busy', 'idle', 'waiting', 'starting', 'failed', undefined] as const) expect(terminalBanner(st, at, true)).toBeNull()
  })
})
