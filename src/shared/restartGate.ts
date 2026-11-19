/** 新版本装好后的重启闸门（TK-52）：被未提交输入阻塞 → 清空后倒计时 → 重启。main 判定，renderer 只显示。 */

export const COUNTDOWN_MS = 10_000

export type GateState =
  | { kind: 'idle' }
  /** 新版本已就绪，但有输入框占用（任一窗口任一输入框非空 / 有进行中的提交） */
  | { kind: 'blocked' }
  /** 阻塞已全部解除，endsAt（毫秒时间戳）到时若仍无阻塞就重启 */
  | { kind: 'countdown'; endsAt: number }
  /** 判定为可以重启（交给"重启 Flagship"路径执行） */
  | { kind: 'restart' }

export const IDLE_GATE: GateState = { kind: 'idle' }

/** 推给窗口的视图：状态 + 新版本提交（短哈希在界面里取）。 */
/** hot：待生效的是热更新（各窗口刷新，不重启 app；TK-181） */
export type GateView = { gate: GateState; head?: string; hot?: boolean }

export interface GateInput {
  /** 新版本已安装并等待自动重启 */
  pending: boolean
  /** 任一窗口有阻塞 */
  blocked: boolean
  now: number
  countdownMs?: number
}

/**
 * 状态迁移（纯函数）：
 * - 没有待重启的更新 → idle；
 * - 待重启且有阻塞 → blocked（倒计时中再出现阻塞也回到 blocked，倒计时取消）；
 * - 每次重启前都要先倒计时（用户决定）：进入待重启时本来就没有阻塞（idle → 无阻塞）也先进入 countdown；
 * - blocked 且阻塞全部解除 → countdown；倒计时到点且仍无阻塞 → restart。
 */
export function stepGate(prev: GateState, input: GateInput): GateState {
  if (!input.pending) return IDLE_GATE
  if (input.blocked) return prev.kind === 'blocked' ? prev : { kind: 'blocked' }
  switch (prev.kind) {
    case 'idle':
    case 'blocked':
      return { kind: 'countdown', endsAt: input.now + (input.countdownMs ?? COUNTDOWN_MS) }
    case 'restart':
      return prev
    case 'countdown':
      return input.now >= prev.endsAt ? { kind: 'restart' } : prev
  }
}

export const sameGate = (a: GateState, b: GateState): boolean => a.kind === b.kind && (a.kind !== 'countdown' || (b.kind === 'countdown' && a.endsAt === b.endsAt))

/** 倒计时剩余秒数（向上取整，最少 0）。 */
export const secondsLeft = (endsAt: number, now: number): number => Math.max(0, Math.ceil((endsAt - now) / 1000))

/** 右上角提示文案；idle / restart 不显示。 */
export function gateNotice(view: GateView, now: number): { text: string; countdown: boolean } | null {
  const short = view.head ? view.head.slice(0, 7) : ''
  if (view.hot) {
    switch (view.gate.kind) {
      case 'blocked':
        return { text: `界面更新${short ? ` ${short}` : ''} 已就绪，提交或清空输入后将刷新（不重启 app）`, countdown: false }
      case 'countdown':
        return { text: `${secondsLeft(view.gate.endsAt, now)} 秒后刷新界面以更新到${short ? ` ${short}` : '新版本'}（不重启 app）`, countdown: true }
      default:
        return null
    }
  }
  switch (view.gate.kind) {
    case 'blocked':
      return { text: `新版本${short ? ` ${short}` : ''} 已就绪，提交或清空输入后将重启`, countdown: false }
    case 'countdown':
      return { text: `${secondsLeft(view.gate.endsAt, now)} 秒后重启以更新到${short ? ` ${short}` : '新版本'}`, countdown: true }
    default:
      return null
  }
}
