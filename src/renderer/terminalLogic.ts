import type { SessionStatus } from '@shared/types'

export interface TerminalBanner {
  text: string
  /** 横幅上的按钮：action 对应 sessionAction */
  button?: { label: string; action: 'wake' | 'start' }
}

const hhmm = (at: number): string => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * 终端顶部的状态横幅（TK-167）：会话休眠 / 已结束时没有进程重绘，终端显示的是最后画面，须明说；
 * `at` 是最后画面的时间，没有保存过画面（hasScreen=false）时只显示横幅。
 */
export function terminalBanner(status: SessionStatus | undefined, at: number | undefined, hasScreen: boolean): TerminalBanner | null {
  if (status === 'dormant') {
    const since = at === undefined ? '' : `（${hhmm(at)} 起）`
    return { text: `会话休眠中${since}${hasScreen ? ' · 以下为休眠前的最后画面' : ''}`, button: { label: '唤醒', action: 'wake' } }
  }
  if (status === 'offline') {
    return { text: `会话已结束${hasScreen ? ' · 以下为最后画面' : ''}`, button: { label: '启动', action: 'start' } }
  }
  return null
}
