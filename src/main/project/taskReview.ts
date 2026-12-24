import type { EventKind, FlagshipEvent, Phase, SessionStatus, Task } from '../../shared/types'
import { isHeldByPhase } from '@flagship/board-core'
import { sanitizeInput, wrapInput } from './triageBridge'

/** 默认走查间隔（分钟）；settings.taskReviewIntervalMin 可改，0 = 关闭。 */
export const DEFAULT_TASK_REVIEW_INTERVAL_MIN = 30

/** 看板上的任务变化（走查只关心这些事件）。 */
export const TASK_CHANGE_KINDS: ReadonlySet<EventKind> = new Set(['task_created', 'task_updated', 'merge_requested', 'merge_result'])

/** 未完成的任务状态（走查对象）。 */
const UNFINISHED: ReadonlySet<Task['status']> = new Set(['todo', 'in_progress', 'review', 'rejected'])

/** 未完成任务数；属于未来阶段（planned，P0 除外）的 todo 不算（TK-182：它们本就不派单，不该触发走查）。 */
export const countUnfinished = (tasks: readonly Task[], phases?: readonly Pick<Phase, 'id' | 'status'>[]): number =>
  tasks.filter((t) => UNFINISHED.has(t.status) && !isHeldByPhase(t, phases)).length

/** 自 afterSeq 以来的任务变化数。 */
export function countTaskChanges(events: readonly FlagshipEvent[], afterSeq: number): number {
  return events.filter((e) => e.seq > afterSeq && TASK_CHANGE_KINDS.has(e.kind)).length
}

export interface ReviewInput {
  now: number
  /** 上次走查（或开始跟踪）的时间 */
  lastAt: number
  /** 间隔（分钟）；0 = 关闭 */
  intervalMin: number
  /** 自上次走查以来的任务变化数 */
  changes: number
  unfinished: number
  hasTaskManager: boolean
}

/** 是否该发走查事件：开启、有 task-manager、到了间隔、期间看板有变化、且存在未完成任务（避免空转）。 */
export function shouldReview(i: ReviewInput): boolean {
  if (i.intervalMin <= 0 || !i.hasTaskManager) return false
  if (i.now - i.lastAt < i.intervalMin * 60_000) return false
  return i.changes > 0 && i.unfinished > 0
}

/**
 * 走查事件文本。since = 上次走查时间（毫秒）：带上时 task-manager 可直接 task_list(updatedSince) 只看变化；
 * 缺省（app 重启后的第一次走查，无法确定上次时间）时不带，task-manager 查全部未完成任务。
 */
export function reviewMessage(changes: number, since?: number): string {
  if (since === undefined) return `[flagship-event] 例行走查：请检查未完成任务是否存在冲突（上次走查后看板有 ${changes} 处变化）。`
  return `[flagship-event] 例行走查：请检查未完成任务是否存在冲突（上次走查时间 ${new Date(since).toISOString()}，之后看板有 ${changes} 处变化）。`
}

export interface SessionInjectorOptions {
  write: (sessionName: string, text: string) => void
  sessionName: string
  getStatus: () => SessionStatus | undefined
  /** 终端是否已可输入（attach 进入 bracketed paste，见 PtyHub.isReady）；未就绪时保留队列，就绪后由 'attached' 触发 flush。缺省视为就绪。 */
  isReady?: () => boolean
  /** 写入失败时回调（该条保留在队首，待下次 flush 重试） */
  onError?: (e: unknown) => void
  /** 会话休眠（空闲被守护进程回收）时唤醒它；唤醒后状态变 idle，由 flush 再次触发写出（TK-125） */
  wake?: () => void
  /**
   * 持久化钩子（TK-140）：只用于 wake=false 的条目（"等收件人醒来再投递"，app 重启不能丢）。
   * 入队时 add、投递成功后 remove；返回的 Promise 失败由钩子自己处理，不影响队列。
   */
  persist?: {
    add: (entry: { key: string; text: string; createdAt: number }) => void
    remove: (key: string) => void
  }
  /** 一条消息成功写出后回调（跨项目沟通据此确认对方已接收，TK-361） */
  onDelivered?: (key: string) => void
  now?: () => number
}

/**
 * 向某个会话的 PTY 注入 app 事件（如走查）。与 TriageBridge 的区别：只在会话**空闲**时写出
 * （忙碌时排队，等空闲再发，不打断它手上的活）；同一 key 的消息排队中不重复入队。
 */
export class SessionInjector {
  private readonly queue: { key: string; text: string; wake: boolean; createdAt: number }[] = []
  private flushing = false

  constructor(private readonly opts: SessionInjectorOptions) {}

  /** 入队（同 key 已在队列中则忽略）并尝试写出；返回是否入队。 */
  enqueueOnce(key: string, text: string, opts: { wake?: boolean } = {}): boolean {
    if (this.queue.some((q) => q.key === key)) return false
    // wake=false：会话休眠时不为它唤醒，留在队列里，等会话因别的原因醒来（变 idle）后随 flush 一并投递
    const entry = { key, text: sanitizeInput(text), wake: opts.wake !== false, createdAt: (this.opts.now ?? Date.now)() }
    this.queue.push(entry)
    if (!entry.wake) this.opts.persist?.add({ key, text: entry.text, createdAt: entry.createdAt })
    this.flush()
    return true
  }

  /** 启动时把落盘的待投递条目放回队列（不唤醒、不重复落盘；同 key 已在队列中则忽略）。 */
  restore(entry: { key: string; text: string; createdAt: number }): void {
    if (this.queue.some((q) => q.key === entry.key)) return
    this.queue.push({ key: entry.key, text: entry.text, wake: false, createdAt: entry.createdAt })
    this.flush()
  }

  get pending(): number {
    return this.queue.length
  }

  /** 按序写出队列；不会抛出。会话不是 idle 时保留在队列里。 */
  flush(): void {
    if (this.flushing) return
    this.flushing = true
    try {
      while (this.queue.length > 0) {
        const status = this.opts.getStatus()
        if (status === 'dormant' && this.queue[0].wake) this.opts.wake?.()
        if (status !== 'idle') return
        if (this.opts.isReady && !this.opts.isReady()) return
        try {
          this.opts.write(this.opts.sessionName, wrapInput(this.queue[0].text))
        } catch (e) {
          try {
            this.opts.onError?.(e)
          } catch {
            // 上报回调自身出错不能影响队列
          }
          return
        }
        const done = this.queue.shift()
        if (done && !done.wake) this.opts.persist?.remove(done.key)
        if (done) {
          try {
            this.opts.onDelivered?.(done.key)
          } catch {
            // 回调出错不能影响队列
          }
        }
      }
    } finally {
      this.flushing = false
    }
  }
}
