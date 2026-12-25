import type { PtyProcess } from './ptyHub'

/** 退出前最多等多久 */
export const PTY_DRAIN_MS = 2_000
const KILL_AFTER_MS = 500

/**
 * 记录全部打开着的终端，退出前先结束它们并等退出通知送达（TK-564）。
 * node-pty 用独立线程等子进程退出，再回到主线程调回调；这时 JS 环境若正在销毁，回调抛出的 C++ 异常没人接，进程直接 abort，
 * 系统弹「意外退出」并留下崩溃报告。
 */
export class PtyDrain {
  private readonly live = new Set<PtyProcess>()
  private waiter: (() => void) | undefined

  get size(): number {
    return this.live.size
  }

  track<T extends PtyProcess>(pty: T): T {
    this.live.add(pty)
    pty.onExit(() => {
      this.live.delete(pty)
      if (this.live.size === 0) this.waiter?.()
    })
    return pty
  }

  private killAll(signal: string): void {
    for (const p of this.live) {
      try {
        p.kill(signal)
      } catch {
        // 已退出
      }
    }
  }

  /** 结束全部终端并等它们退出；到上限就不再等。 */
  async drain(maxMs: number = PTY_DRAIN_MS): Promise<void> {
    if (this.live.size === 0) return
    this.killAll('SIGHUP')
    const force = setTimeout(() => this.killAll('SIGKILL'), Math.min(KILL_AFTER_MS, maxMs / 2))
    let limit: NodeJS.Timeout | undefined
    await new Promise<void>((resolve) => {
      this.waiter = resolve
      limit = setTimeout(resolve, maxMs)
    })
    clearTimeout(force)
    clearTimeout(limit)
    this.waiter = undefined
  }
}
