import type { PtyProcess } from '../session/ptyHub'
import type { TrustTerminalEnd, TrustTerminalStart } from '../../shared/types'

/** 终端有输出后多久复查一次信任（节流，不做高频轮询）。 */
export const OUTPUT_CHECK_MS = 300
/** ~/.claude.json 所在目录变化后多久复查（合并连续的写入事件）。 */
export const WATCH_CHECK_MS = 100
/** SIGHUP 后仍未退出时补发 SIGKILL 的等待时间。 */
export const KILL_GRACE_MS = 1000

type Timer = ReturnType<typeof setTimeout>

export interface TrustTerminalDeps {
  /** 解析信任判定用的目录（主仓库真实路径，见 trust.ts trustRoot）；失败抛错 */
  resolveRoot: (dir: string) => Promise<string>
  /** 只读检查该目录是否已被 Claude Code 信任（ensureTrusted 不抛即信任）；绝不写 ~/.claude.json */
  isTrusted: (root: string) => Promise<boolean>
  /** 在 cwd 拉起交互式 `claude`（实现方负责二进制路径与会话环境，不额外注入 token） */
  spawn: (cwd: string, cols: number, rows: number) => PtyProcess
  /** 监视 ~/.claude.json 的变化（实现方监视所在目录，兼容原子改名写入）；返回停止函数 */
  watchConfig: (onChange: () => void) => () => void
  onData: (windowId: number, id: string, chunk: string) => void
  onEnd: (windowId: number, id: string, end: TrustTerminalEnd) => void
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (t: Timer) => void
}

interface TrustSession {
  id: string
  windowId: number
  root: string
  pty: PtyProcess
  exited: boolean
  ended: boolean
  checkTimer?: Timer
  checking: boolean
  stopWatch: () => void
}

/**
 * 「去信任」临时终端（D-43 方案 A / TK-254）：在仓库里拉起交互式 `claude`，由用户在 Claude Code 自己的信任提示里确认；
 * app 只读复查 ~/.claude.json（文件变化 / 终端输出后节流复查），一旦信任即结束临时进程并通知界面重新预检。
 * 每个窗口至多一个；窗口关闭、app 退出时清理进程。
 */
export class TrustTerminalService {
  private readonly sessions = new Map<string, TrustSession>()
  private seq = 0
  private readonly setTimer: (fn: () => void, ms: number) => Timer
  private readonly clearTimer: (t: Timer) => void

  constructor(private readonly deps: TrustTerminalDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t))
  }

  /** 开始：已信任直接返回 trusted（不拉起进程）；否则结束本窗口旧的临时终端并拉起新的。 */
  async start(windowId: number, dir: string, cols: number, rows: number): Promise<TrustTerminalStart> {
    const root = await this.deps.resolveRoot(dir)
    if (await this.deps.isTrusted(root).catch(() => false)) return { trusted: true }
    for (const s of this.sessions.values()) if (s.windowId === windowId) this.finish(s, { trusted: false, reason: 'closed' })
    const id = `trust-${++this.seq}`
    const pty = this.deps.spawn(root, cols, rows)
    const s: TrustSession = { id, windowId, root, pty, exited: false, ended: false, checking: false, stopWatch: () => undefined }
    this.sessions.set(id, s)
    pty.onData((chunk) => {
      if (s.ended) return
      this.deps.onData(windowId, id, chunk)
      this.schedule(s, OUTPUT_CHECK_MS)
    })
    pty.onExit(() => {
      s.exited = true
      if (s.ended) return
      // 用户拒绝信任 / 在终端里退出：最后复查一次（可能刚接受就退出了）
      void this.check(s).then((trusted) => this.finish(s, { trusted, reason: trusted ? 'trusted' : 'exited' }))
    })
    try {
      s.stopWatch = this.deps.watchConfig(() => this.schedule(s, WATCH_CHECK_MS))
    } catch (e) {
      // 监视失败不影响流程：仍按终端输出复查
      console.warn(`[去信任] 无法监视 ~/.claude.json：${e instanceof Error ? e.message : String(e)}`)
    }
    return { id }
  }

  write(windowId: number, id: string, data: string): void {
    const s = this.own(windowId, id)
    if (!s || s.exited) return
    s.pty.write(data)
  }

  resize(windowId: number, id: string, cols: number, rows: number): void {
    const s = this.own(windowId, id)
    if (!s || s.exited) return
    s.pty.resize(cols, rows)
  }

  /** 用户关闭终端：结束进程；关闭前复查一次，刚接受信任就关掉也算成功。 */
  async stop(windowId: number, id: string): Promise<void> {
    const s = this.own(windowId, id)
    if (!s) return
    const trusted = await this.check(s)
    this.finish(s, { trusted, reason: trusted ? 'trusted' : 'closed' })
  }

  /** 窗口关闭：结束该窗口的临时终端（不再通知）。 */
  windowClosed(windowId: number): void {
    for (const s of [...this.sessions.values()]) if (s.windowId === windowId) this.finish(s, undefined)
  }

  /** app 退出：结束全部临时进程。 */
  dispose(): void {
    for (const s of [...this.sessions.values()]) this.finish(s, undefined)
  }

  /** 进行中的临时终端数（测试用）。 */
  activeCount(): number {
    return this.sessions.size
  }

  private own(windowId: number, id: string): TrustSession | undefined {
    const s = this.sessions.get(id)
    return s && s.windowId === windowId && !s.ended ? s : undefined
  }

  /** 节流复查：已有待执行的复查就不再追加（持续输出不会推迟复查）。 */
  private schedule(s: TrustSession, ms: number): void {
    if (s.ended || s.checkTimer) return
    s.checkTimer = this.setTimer(() => {
      s.checkTimer = undefined
      if (s.ended || s.checking) return
      void this.check(s).then((trusted) => {
        if (trusted) this.finish(s, { trusted: true, reason: 'trusted' })
      })
    }, ms)
  }

  private async check(s: TrustSession): Promise<boolean> {
    s.checking = true
    try {
      return await this.deps.isTrusted(s.root)
    } catch {
      return false
    } finally {
      s.checking = false
    }
  }

  /** 结束：停监视、清定时器、结束进程（SIGHUP，1 秒后仍在则 SIGKILL）；end 为 undefined 时不通知界面。 */
  private finish(s: TrustSession, end: TrustTerminalEnd | undefined): void {
    if (s.ended) return
    s.ended = true
    this.sessions.delete(s.id)
    if (s.checkTimer) this.clearTimer(s.checkTimer)
    s.checkTimer = undefined
    s.stopWatch()
    if (!s.exited) this.kill(s)
    if (end) this.deps.onEnd(s.windowId, s.id, end)
  }

  private kill(s: TrustSession): void {
    try {
      s.pty.kill('SIGHUP')
    } catch {
      return // 进程已不存在
    }
    const t = this.setTimer(() => {
      if (s.exited) return
      try {
        s.pty.kill('SIGKILL')
      } catch {
        // 进程已不存在
      }
    }, KILL_GRACE_MS)
    ;(t as { unref?: () => void }).unref?.()
  }
}
