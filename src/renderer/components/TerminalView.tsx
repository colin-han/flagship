import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { useStore } from '../store'
import { terminalFontOf } from '../settingsLogic'

/** 终端字体与行距；以后放进设置页（D5）时从这里取默认值。 */
export const TERMINAL_FONT = {
  fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  fontSize: 14,
  lineHeight: 1.35,
  letterSpacing: 0.2
} as const

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** 会话的真实终端：挂载时回放快照，再接实时输出；父组件用 key={name} 保证切换会话时重建。 */
export function TerminalView({ name }: { name: string }): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<{ term: Terminal; fit: FitAddon } | null>(null)
  // 设置页里改字号 / 行高：立即应用到已打开的终端并重新 fit。
  const fontSize = useStore((s) => terminalFontOf(s.settings, TERMINAL_FONT).fontSize)
  const lineHeight = useStore((s) => terminalFontOf(s.settings, TERMINAL_FONT).lineHeight)

  useEffect(() => {
    const t = termRef.current
    if (!t) return
    t.term.options.fontSize = fontSize
    t.term.options.lineHeight = lineHeight
    t.fit.fit()
  }, [fontSize, lineHeight])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const api = window.flagship
    const reportError = useStore.getState().reportError
    const warn = (what: string) => (e: unknown) => reportError(`终端${what}失败（${name}）：${errMsg(e)}`)

    // 备用屏幕的 TUI 不产生 scrollback；保留少量即可。
    const term = new Terminal({
      scrollback: 1000,
      cursorBlink: true,
      ...TERMINAL_FONT,
      ...terminalFontOf(useStore.getState().settings, TERMINAL_FONT),
      macOptionClickForcesSelection: true,
      theme: { background: '#0f1115', foreground: '#d4d7dd' }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    fit.fit()
    termRef.current = { term, fit }

    let disposed = false
    let replayed = false
    const pending: string[] = []

    // 先订阅并缓冲，快照写完再冲刷，避免回放期间的输出丢失。
    const unsubscribe = api.onPtyData((n, chunk) => {
      if (n !== name) return
      if (replayed) term.write(chunk)
      else pending.push(chunk)
    })

    const dataSub = term.onData((data) => {
      api.ptyWrite(name, data).catch(warn('写入'))
    })
    // pty 尺寸变化做 100ms 尾部防抖；终端本身逐帧 fit。
    let resizeTimer: ReturnType<typeof setTimeout> | undefined
    const resizeSub = term.onResize(({ cols, rows }) => {
      clearTimeout(resizeTimer)
      resizeTimer = setTimeout(() => {
        api.ptyResize(name, cols, rows).catch(warn('调整尺寸'))
      }, 100)
    })

    void (async () => {
      try {
        const snapshot = await api.ptySnapshot(name)
        if (disposed) return
        if (snapshot) term.write(snapshot)
      } catch (e) {
        warn('回放')(e)
      }
      if (disposed) return
      for (const chunk of pending) term.write(chunk)
      pending.length = 0
      replayed = true
      // TUI 整屏重绘：回放可能从序列中间开始，rows-1 再恢复以触发整屏重绘（见探针笔记）。
      // 无论中途是否切走会话，都必须把 pty 还原到真实尺寸（finally）。
      const { cols, rows } = term
      let nudged = false
      try {
        await api.ptyResize(name, cols, Math.max(1, rows - 1))
        nudged = true
      } catch (e) {
        warn('调整尺寸')(e)
      } finally {
        if (nudged) await api.ptyResize(name, cols, rows).catch(warn('调整尺寸'))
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
    term.focus()

    return () => {
      disposed = true
      termRef.current = null
      clearTimeout(resizeTimer)
      cancelAnimationFrame(frame)
      observer.disconnect()
      unsubscribe()
      dataSub.dispose()
      resizeSub.dispose()
      term.dispose()
    }
  }, [name])

  return (
    <div className="terminal-pane">
      <div className="terminal-host" ref={hostRef} />
      <div className="terminal-hint">
        这是会话的真实终端：在输入框为空时按 ← 或连按两次 Ctrl+C 会进入 Claude 的后台会话管理界面，请谨慎操作。
      </div>
    </div>
  )
}
