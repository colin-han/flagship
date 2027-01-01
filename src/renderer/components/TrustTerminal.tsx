import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { TrustTerminalEnd } from '@shared/types'
import { TERMINAL_FONT } from './TerminalView'

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

interface Props {
  repoPath: string
  /** 临时终端结束（进程已清理）：trusted = 仓库已被信任 */
  onEnd: (end: TrustTerminalEnd) => void
  onError: (message: string) => void
}

/**
 * 「去信任」临时终端（D-43 方案 A / TK-254）：在仓库里运行 `claude`，由用户在 Claude Code 自己的信任提示里确认。
 * 检测到信任 / 进程退出后主进程推送结束；组件卸载（用户关闭）时结束进程。
 */
export function TrustTerminal({ repoPath, onEnd, onError }: Props): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const cb = useRef({ onEnd, onError })
  useEffect(() => {
    cb.current = { onEnd, onError }
  }, [onEnd, onError])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const api = window.flagship
    const term = new Terminal({ scrollback: 1000, cursorBlink: true, ...TERMINAL_FONT, fontSize: 13, theme: { background: '#0f1115', foreground: '#d4d7dd' } })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    fit.fit()
    // 终端常出现在按钮下方、窗口之外：滚进可视区，否则用户看不到，xterm 在不可见时也不绘制（TK-746）
    host.scrollIntoView({ block: 'nearest' })

    let id: string | undefined
    let ended = false
    let disposed = false
    // start 返回前就可能有输出：先按编号缓冲，拿到编号后只取自己的
    const early: { id: string; chunk: string }[] = []
    const unData = api.onTrustTerminalData((tid, chunk) => {
      if (id === undefined) early.push({ id: tid, chunk })
      else if (tid === id) term.write(chunk)
    })
    let earlyEnd: { id: string; end: TrustTerminalEnd } | undefined
    const finish = (end: TrustTerminalEnd): void => {
      if (ended) return
      ended = true
      cb.current.onEnd(end)
    }
    const unEnd = api.onTrustTerminalEnd((tid, end) => {
      if (id === undefined) earlyEnd = { id: tid, end }
      else if (tid === id) finish(end)
    })
    const dataSub = term.onData((d) => {
      if (id && !ended) api.trustTerminalWrite(id, d).catch((e: unknown) => cb.current.onError(`写入终端失败：${errMsg(e)}`))
    })
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (id && !ended) api.trustTerminalResize(id, cols, rows).catch(() => undefined)
    })

    void (async () => {
      try {
        const r = await api.trustTerminalStart(repoPath, term.cols, term.rows)
        if ('trusted' in r) {
          finish({ trusted: true, reason: 'trusted' })
          return
        }
        id = r.id
        if (disposed) {
          void api.trustTerminalStop(r.id).catch(() => undefined)
          return
        }
        for (const e of early) if (e.id === r.id) term.write(e.chunk)
        early.length = 0
        const pendingEnd = earlyEnd
        if (pendingEnd?.id === r.id) finish(pendingEnd.end)
        else term.focus()
      } catch (e) {
        ended = true
        cb.current.onError(`启动 claude 失败：${errMsg(e)}`)
      }
    })()

    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (!disposed && host.clientWidth > 0 && host.clientHeight > 0) fit.fit()
      })
    })
    observer.observe(host)

    return () => {
      disposed = true
      // 用户关闭（或面板卸载）：结束临时进程
      if (id && !ended) void api.trustTerminalStop(id).catch(() => undefined)
      cancelAnimationFrame(frame)
      observer.disconnect()
      unData()
      unEnd()
      dataSub.dispose()
      resizeSub.dispose()
      term.dispose()
    }
  }, [repoPath])

  return <div className="trust-terminal" data-testid="trust-terminal" ref={hostRef} />
}
