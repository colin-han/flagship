import type { SleepGuardInfo } from '../shared/types'
import type { Task, TaskStatus } from '../shared/types'

/**
 * 有未完成任务时阻止系统空闲休眠（TK-98）。
 *
 * Claude Code 在执行一轮时自己会运行 caffeinate，但轮次之间（任务未完成、会话都在 idle：等 review、等派单、等 notBefore）
 * 没有任何断言，系统会按空闲设置休眠，flagship 的轮询、watchdog、调度与自动更新随之全部暂停。
 * 这里用 powerSaveBlocker（prevent-app-suspension = PreventUserIdleSystemSleep，不阻止显示器休眠）补上这个缺口。
 * 注意：普通电源断言无法阻止合盖休眠（接电源 + 外接显示器的 clamshell 模式除外），界面上会提示。
 */

/** 未完成的任务状态（claimed 为历史兼容）。 */
const UNFINISHED: ReadonlySet<TaskStatus> = new Set(['todo', 'claimed', 'in_progress', 'review', 'rejected'])

/**
 * 未完成任务数：todo / in_progress / review / rejected；
 * 排除被释放（暂停）且 notBefore 距现在超过 notBeforeMaxMs 的任务（不为了今晚的任务整天不休眠）。
 */
export function countUnfinishedForSleep(tasks: readonly Task[], now: number, notBeforeMaxMs: number): number {
  return tasks.filter((t) => {
    if (!UNFINISHED.has(t.status)) return false
    if (t.status === 'todo' && t.notBefore !== undefined) {
      const at = Date.parse(t.notBefore)
      if (Number.isFinite(at) && at - now > notBeforeMaxMs) return false
    }
    return true
  }).length
}

/** powerSaveBlocker 的最小接口（Electron 的 powerSaveBlocker 满足它；测试注入假的）。 */
export interface SleepBlocker {
  start(type: 'prevent-app-suspension'): number
  stop(id: number): void
}

export interface SleepGuardDeps {
  blocker: SleepBlocker
  /** 设置：有未完成任务时阻止空闲休眠（默认开） */
  enabled: () => boolean
  /** 所有已加载项目的未完成任务数 */
  count: () => Promise<number>
  /** 是否使用电池供电（界面据此提示合盖休眠的限制） */
  onBattery?: () => boolean
  /** 状态变化时通知（推给界面） */
  onChange: (info: SleepGuardInfo) => void
  /** 状态变化的去抖（毫秒），默认 10 秒 */
  debounceMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
  onError?: (message: string) => void
}

export const SLEEP_GUARD_DEBOUNCE_MS = 10_000

/** 阻止休眠的开关：状态变化去抖，start / stop 严格配对，dispose 时释放。 */
export class SleepGuard {
  private blockerId: number | undefined
  private lastCount = 0
  private timer: unknown
  private lastInfo: SleepGuardInfo | undefined

  constructor(private readonly deps: SleepGuardDeps) {}

  get info(): SleepGuardInfo {
    return { active: this.blockerId !== undefined, count: this.lastCount, onBattery: this.deps.onBattery?.() === true }
  }

  /** 重新判定：任务变化、设置变化、定时检查都调用它。返回的 Promise 在本次判定完成后 resolve。 */
  async refresh(): Promise<void> {
    let count: number
    try {
      count = await this.deps.count()
    } catch (e) {
      this.deps.onError?.(`统计未完成任务失败：${e instanceof Error ? e.message : String(e)}`)
      return
    }
    this.lastCount = count
    const desired = this.deps.enabled() && count > 0
    const active = this.blockerId !== undefined
    if (desired === active) {
      this.cancelTimer() // 在去抖期间恢复原状：不切换
    } else if (this.timer === undefined) {
      this.timer = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => {
        this.timer = undefined
        void this.settle()
      }, this.deps.debounceMs ?? SLEEP_GUARD_DEBOUNCE_MS)
    }
    this.notify()
  }

  /** 去抖计时到点：重新计数后按最新判定切换 blocker。 */
  private async settle(): Promise<void> {
    try {
      this.lastCount = await this.deps.count()
    } catch (e) {
      this.deps.onError?.(`统计未完成任务失败：${e instanceof Error ? e.message : String(e)}`)
      return
    }
    this.applyNow()
  }

  private applyNow(): void {
    const desired = this.deps.enabled() && this.lastCount > 0
    if (desired && this.blockerId === undefined) this.blockerId = this.deps.blocker.start('prevent-app-suspension')
    else if (!desired && this.blockerId !== undefined) {
      this.deps.blocker.stop(this.blockerId)
      this.blockerId = undefined
    }
    this.notify()
  }

  private cancelTimer(): void {
    if (this.timer === undefined) return
    ;(this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer)
    this.timer = undefined
  }

  private notify(): void {
    const info = this.info
    const last = this.lastInfo
    if (last && last.active === info.active && last.count === info.count && last.onBattery === info.onBattery) return
    this.lastInfo = info
    this.deps.onChange(info)
  }

  /** app 退出时释放 blocker 并取消定时器。 */
  dispose(): void {
    this.cancelTimer()
    if (this.blockerId !== undefined) {
      this.deps.blocker.stop(this.blockerId)
      this.blockerId = undefined
    }
  }
}
