/**
 * 恢复看门狗（TK-24）：项目恢复（restoreProject）过程中，超过 timeoutMs 没有新的阶段标记就收集一次现场
 * （当前阶段、数据目录与 git 目录下的锁文件及持有进程、git / claude / ssh 等相关进程），
 * 写进启动日志并上报 reportAppError。**只加可观测性**：不杀进程、不跳过恢复，行为与原来一致；
 * 触发一次后不再重复（后续恢复继续时由 feed 推进阶段，但不会再报第二次）。
 */
import { errMsg } from './constants'

/** 恢复卡住时收集的现场。 */
export interface RestoreScene {
  stage: string
  /** 每项一个锁文件的说明（路径 + 持有进程） */
  locks: string[]
  /** 相关进程的 ps 行 */
  processes: string[]
}

export interface RestoreWatchdogOpts {
  slug: string
  /** 现场收集（真实实现见 restoreDiagnostics.ts；测试注入） */
  collect: (stage: string) => RestoreScene | Promise<RestoreScene>
  /** 写一行到启动日志（不更新 Δ 时间线） */
  note?: (line: string) => void
  /** 上报给用户（reportAppError） */
  report: (detail: string) => void
  /** 超时阈值（默认 60 秒） */
  timeoutMs?: number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (t: unknown) => void
}

const LIST_CAP = 20

export class RestoreWatchdog {
  private stage = '（尚未标记）'
  private timer: unknown
  private fired = false
  /** 当前计时的代数：重装 / stop 后 +1，旧代数的到点回调直接作废 */
  private gen = 0
  private readonly timeoutMs: number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (t: unknown) => void

  constructor(private readonly opts: RestoreWatchdogOpts) {
    this.timeoutMs = opts.timeoutMs ?? 60_000
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  }

  /** 开始看护（装入第一轮计时；此后的每个阶段标记用 feed 推进）。 */
  start(): void {
    this.arm()
  }

  /** 阶段推进：重置计时（长时间停在一步就会触发）。 */
  feed(stage: string): void {
    if (this.fired) return
    this.stage = stage
    this.arm()
  }

  /** 恢复结束（正常或失败）：不再看护。 */
  stop(): void {
    this.gen++
    if (this.timer !== undefined) {
      this.clearTimer(this.timer)
      this.timer = undefined
    }
  }

  private arm(): void {
    if (this.timer !== undefined) this.clearTimer(this.timer)
    const gen = ++this.gen
    const t = this.setTimer(() => {
      if (gen !== this.gen) return // 已被重装 / stop：这轮计时作废
      this.timer = undefined
      this.fire()
    }, this.timeoutMs)
    if (typeof t === 'object' && t !== null && 'unref' in t) (t as { unref: () => void }).unref()
    this.timer = t
  }

  private fire(): void {
    if (this.fired) return
    this.fired = true
    const stage = this.stage
    const seconds = Math.round(this.timeoutMs / 1000)
    void Promise.resolve(this.opts.collect(stage))
      .then((scene) => {
        const lines = [
          `[恢复看门狗] 项目 ${this.opts.slug} 在阶段「${stage}」停留超过 ${seconds} 秒（只记录现场，不中断恢复）：`,
          `  锁文件（${scene.locks.length}）：${scene.locks.slice(0, LIST_CAP).join('；') || '无'}`,
          `  相关进程（${scene.processes.length}）：${scene.processes.slice(0, LIST_CAP).join('；') || '无'}`
        ]
        for (const l of lines) this.opts.note?.(l)
        this.opts.report(`项目 ${this.opts.slug} 恢复在阶段「${stage}」停留超过 ${seconds} 秒，疑似卡住；现场已写入启动日志（恢复未中断，继续等待）`)
      })
      .catch((e: unknown) => this.opts.report(`项目 ${this.opts.slug} 恢复在阶段「${stage}」停留超过 ${seconds} 秒，疑似卡住；现场收集失败：${errMsg(e)}`))
  }
}
