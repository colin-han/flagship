import { IDLE_GATE, sameGate, stepGate, type GateState, type GateView } from '../shared/restartGate'

export interface RestartGateDeps {
  /** 新版本已安装并等待自动重启（返回提交，没有则 undefined） */
  pendingHead: () => string | undefined
  /** 待生效的更新是热更新（刷新界面，不重启 app） */
  pendingHot?: () => boolean
  /** 任一窗口有输入阻塞 */
  blocked: () => boolean
  /** 状态变化（推给所有窗口） */
  onChange: (view: GateView) => void
  /** 倒计时到点：重新判定并重启 */
  onCountdownEnd: () => void
  /** 倒计时长度（毫秒），默认 10 秒（测试可缩短） */
  countdownMs?: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

/** main 里的重启闸门：把状态机接到更新状态、窗口阻塞汇总与定时器上。 */
export class RestartGate {
  private state: GateState = IDLE_GATE
  private timer: unknown

  constructor(private readonly deps: RestartGateDeps) {}

  get view(): GateView {
    const head = this.deps.pendingHead()
    return { gate: this.state, ...(head ? { head } : {}), ...(head && this.deps.pendingHot?.() ? { hot: true } : {}) }
  }

  /** 重新判定一次；返回当前是否可以重启。状态变化时通知窗口，倒计时期间安排到点复查。 */
  evaluate(): boolean {
    const now = (this.deps.now ?? Date.now)()
    const next = stepGate(this.state, { pending: this.deps.pendingHead() !== undefined, blocked: this.deps.blocked(), now, countdownMs: this.deps.countdownMs })
    const changed = !sameGate(this.state, next)
    this.state = next
    this.clear()
    if (next.kind === 'countdown') {
      const delay = Math.max(0, next.endsAt - now) + 20
      this.timer = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => {
        this.timer = undefined
        this.deps.onCountdownEnd()
      }, delay)
    }
    if (changed) this.deps.onChange(this.view)
    return next.kind === 'restart'
  }

  dispose(): void {
    this.clear()
  }

  private clear(): void {
    if (this.timer === undefined) return
    ;(this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer)
    this.timer = undefined
  }
}
