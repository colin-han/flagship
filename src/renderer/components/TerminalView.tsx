import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { useStore } from '../store'
import { terminalFontOf } from '../settingsLogic'
import { escLeavesReadonlyTerminal, interventionBar, isInterveneShortcut, shouldEndInterveneOnKey, terminalFocusRef } from '../interventionLogic'
import { terminalBanner } from '../terminalLogic'
import { KbdHint } from './KbdHint'
import { shortcutKeys } from '@shared/shortcutRegistry'

/** 终端字体与行距；以后放进设置页（D5）时从这里取默认值。 */
export const TERMINAL_FONT = {
  fontFamily: '"Maple Mono NF CN", ui-monospace, "SF Mono", Menlo, Consolas, monospace',
  fontSize: 14,
  lineHeight: 1.35,
  letterSpacing: 0.2
} as const

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

function BannerButton({ label, onClick }: { label: string; onClick: () => void }): React.JSX.Element {
  return (
    <button type="button" className="btn small primary" onClick={onClick}>
      {label}
    </button>
  )
}

/** 会话的真实终端：挂载时回放快照，再接实时输出；父组件用 key={name} 保证切换会话时重建。 */
export function TerminalView({ name }: { name: string }): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<{ term: Terminal; fit: FitAddon } | null>(null)
  const intervening = useStore((s) => s.intervening === name)
  const startIntervene = useStore((s) => s.startIntervene)
  const endIntervene = useStore((s) => s.endIntervene)
  const interveningRef = useRef(false)
  const status = useStore((s) => s.sessions.find((x) => x.name === name)?.status)
  const sessionAction = useStore((s) => s.sessionAction)
  const role = useStore((s) => s.sessions.find((x) => x.name === name)?.role)
  // 最后画面的时间与是否有画面（休眠 / 已结束横幅用）
  const [screenInfo, setScreenInfo] = useState<{ at?: number; has: boolean }>({ has: false })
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

  // 干预状态：默认只读（disableStdin 同时挡住键盘与粘贴 / 拖放）；进入干预才解除并聚焦。选择、复制、滚动、resize 不受影响。
  useEffect(() => {
    interveningRef.current = intervening
    const t = termRef.current
    if (!t) return
    t.term.options.disableStdin = !intervening
    t.term.options.cursorBlink = intervening
    if (intervening) t.term.focus()
  }, [intervening])

  // 离开该会话（切到其他会话 / 主入口 / 其他视图都会卸载本组件）或关闭窗口时自动恢复只读；窗口失焦不退出。
  useEffect(
    () => () => {
      if (useStore.getState().intervening === name) useStore.getState().endIntervene()
    },
    [name]
  )

  // Esc 收起详情面板后焦点回到干预中的终端（TK-322）
  const focusRequest = useStore((s) => s.focusRequest)
  const clearFocus = useStore((s) => s.clearFocus)
  useEffect(() => {
    const ref = terminalFocusRef(name)
    if (focusRequest?.ref !== ref) return
    termRef.current?.term.focus()
    clearFocus(ref)
  }, [focusRequest, name, clearFocus])

  // 只读终端里按 Esc：切回主入口并聚焦输入框（详情面板开没开都一样；干预中的 Esc 照常发给 claude）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target instanceof Element ? e.target : null
      const editable = t !== null && t.closest('textarea, input, [contenteditable="true"]') !== null && t.closest('.xterm') === null
      const intervening = useStore.getState().intervening === name
      if (!escLeavesReadonlyTerminal({ intervening, key: e.key, defaultPrevented: e.defaultPrevented, editableOutsideTerminal: editable, dialogOpen: document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]') !== null })) return
      const st = useStore.getState()
      st.select('main')
      st.requestFocus('main')
    }
    // 捕获阶段：xterm 会吞掉终端内的 Esc keydown（stopPropagation），冒泡阶段收不到
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [name])

  // Cmd+Shift+I：进入 / 结束干预
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!isInterveneShortcut(e)) return
      e.preventDefault()
      if (useStore.getState().intervening === name) useStore.getState().endIntervene()
      else void useStore.getState().startIntervene(name)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [name])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const api = window.flagship
    const reportError = useStore.getState().reportError
    const warn = (what: string) => (e: unknown) => reportError(`终端${what}失败（${name}）：${errMsg(e)}`)

    // 备用屏幕的 TUI 不产生 scrollback；保留少量即可。
    const term = new Terminal({
      scrollback: 1000,
      cursorBlink: false,
      disableStdin: true,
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

    // 只有可见的终端才会建立 claude attach（TK-116）：先登记，再取快照（快照是缓存的最近输出，立即可显示）。
    api.setTerminalViewed(name).catch(warn('登记可见'))

    let disposed = false
    let replayed = false
    const pending: string[] = []

    // 先订阅并缓冲，快照写完再冲刷，避免回放期间的输出丢失。
    const unsubscribe = api.onPtyData((n, chunk) => {
      if (n !== name) return
      if (replayed) term.write(chunk)
      else pending.push(chunk)
    })

    // ⌃C：干预中结束干预，在按键交给 xterm 处理（发给 pty）之前拦截（TK-322）；立即恢复只读，避免随后的 keypress 把 \x03 写出去
    term.attachCustomKeyEventHandler((e) => {
      if (!shouldEndInterveneOnKey(interveningRef.current, e)) return true
      if (e.type === 'keydown') {
        e.preventDefault()
        interveningRef.current = false
        term.options.disableStdin = true
        if (useStore.getState().intervening === name) useStore.getState().endIntervene()
      }
      return false
    })
    const dataSub = term.onData((data) => {
      if (!interveningRef.current) return // 只读：不写入 PTY（主进程另有校验兜底）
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
        setScreenInfo({ at: snapshot?.at, has: snapshot !== undefined })
        if (snapshot) {
          // 屏幕状态与尺寸绑定：先把 xterm 调成快照尺寸再写入，然后 fit 回视图尺寸（TK-167，避免错位 / 重叠）
          term.resize(snapshot.cols, snapshot.rows)
          await new Promise<void>((resolve) => term.write(snapshot.data, resolve))
          if (disposed) return
          fit.fit()
        }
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

    return () => {
      disposed = true
      api.setTerminalViewed(null).catch(() => undefined)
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

  const bar = interventionBar(name, intervening)
  const banner = terminalBanner(status, screenInfo.at, screenInfo.has)
  return (
    <div className={`terminal-pane${intervening ? ' intervening' : ''}`} data-testid="terminal-pane" data-mode={intervening ? 'intervene' : 'readonly'}>
      {banner ? (
        <div className="terminal-banner" role="status" data-testid="terminal-banner">
          <span>{banner.text}</span>
          {banner.button && role ? <BannerButton label={banner.button.label} onClick={() => void sessionAction(role, banner.button?.action ?? 'wake')} /> : null}
        </div>
      ) : null}
      <div className="terminal-host" ref={hostRef} />
      <div className={`terminal-bar${intervening ? ' on' : ''}`} role="status">
        <span className="terminal-bar-text">{bar.text}</span>
        <span className="kbd-host">
          <button type="button" className={`btn small${intervening ? '' : ' primary'}`} onClick={() => (intervening ? endIntervene() : void startIntervene(name))} title={intervening ? '快捷键 Ctrl+C 或 Cmd+Shift+I' : '快捷键 Cmd+Shift+I'}>
            {bar.button}
            {intervening ? <KbdHint keys={shortcutKeys('endIntervene')} className="kbd-hint-inline" /> : null}
          </button>
        </span>
      </div>
      {intervening ? (
        <div className="terminal-hint">这是会话的真实终端：在输入框为空时按 ← 会进入 Claude 的后台会话管理界面，请谨慎操作。按 Ctrl+C 结束干预（不会发给会话；要打断生成请按 Esc）。</div>
      ) : null}
    </div>
  )
}
