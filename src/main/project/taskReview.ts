import type { EventKind, FlagshipEvent, Phase, SessionStatus, Task } from '../../shared/types'
import { isHeldByPhase } from '@flagship/board-core'
import { sanitizeInput, StartupHold, wrapInput } from './triageBridge'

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
   * 持久化钩子（TK-140）：用于 wake=false 的条目（"等收件人醒来再投递"）与 immediate 的用户消息（TK-555），app 重启不能丢。
   * 入队时 add、投递成功后 remove；返回的 Promise 失败由钩子自己处理，不影响队列。
   */
  persist?: {
    add: (entry: { key: string; text: string; createdAt: number; immediate?: true; why?: string }) => void
    remove: (key: string) => void
  }
  /** 入队后、写出前回调 */
  onQueued?: (key: string) => void
  /** 一条消息成功写出后回调（跨项目沟通据此确认对方已接收，TK-361） */
  onDelivered?: (key: string, info: { busy: boolean; immediate: boolean; why?: string }) => void | Promise<void>
  /** 暂存的内容随某条消息写出后回调 */
  onParkedDelivered?: (key: string) => void
  now?: () => number
}

interface QueuedInjection {
  key: string
  text: string
  wake: boolean
  /** 用户消息：会话忙碌时也立即写出，并且一律落盘（TK-555） */
  immediate: boolean
  /** app 事件，但要落盘：app 重启后仍要送达（重启后不为它唤醒） */
  durable: boolean
  /** 由调用方自己落盘并在重启后补送（调研报告） */
  managed: boolean
  createdAt: number
  why?: string
}

const persisted = (q: QueuedInjection): boolean => !q.managed && (q.immediate || q.durable || !q.wake)

/** 随后一条消息一起写出的内容（调研报告）与那条消息之间的分隔行。 */
export const PARKED_SEPARATOR = '===== 以下是新消息 ====='

/**
 * 向某个会话的 PTY 注入 app 事件（如走查）。与 TriageBridge 的区别：只在会话**空闲**时写出
 * （忙碌时排队，等空闲再发，不打断它手上的活）；同一 key 的消息排队中不重复入队。
 * 例外是直接送达的用户消息（immediate）：忙碌时也写出。
 */
export class SessionInjector {
  private readonly queue: QueuedInjection[] = []
  /** 不单独叫醒会话的内容：等下一条消息写出时拼在它前面，一次写出 */
  private parked: { key: string; text: string }[] = []
  private flushing = false
  private readonly hold: StartupHold

  constructor(private readonly opts: SessionInjectorOptions) {
    this.hold = new StartupHold(() => this.flush(), opts.now)
  }

  /** 入队（同 key 已在队列中则忽略）并尝试写出；返回是否入队。 */
  enqueueOnce(key: string, text: string, opts: { wake?: boolean; immediate?: boolean; durable?: boolean; managed?: boolean; why?: string } = {}): boolean {
    if (this.queue.some((q) => q.key === key)) return false
    // wake=false：会话休眠时不为它唤醒，留在队列里，等会话因别的原因醒来（变 idle）后随 flush 一并投递
    const entry: QueuedInjection = { key, text: sanitizeInput(text), wake: opts.wake !== false, immediate: opts.immediate === true, durable: opts.durable === true, managed: opts.managed === true, createdAt: (this.opts.now ?? Date.now)(), ...(opts.why !== undefined ? { why: opts.why } : {}) }
    this.push(entry)
    this.opts.onQueued?.(key)
    if (persisted(entry)) this.opts.persist?.add({ key, text: entry.text, createdAt: entry.createdAt, ...(entry.immediate ? { immediate: true } : {}), ...(entry.why !== undefined ? { why: entry.why } : {}) })
    this.flush()
    return true
  }

  /**
   * 暂存一段内容：不唤醒会话、不算排队，随写给它的下一条消息送达，并且排在那条前面。落盘由调用方负责。
   */
  park(key: string, text: string): void {
    if (this.parked.some((p) => p.key === key) || this.queue.some((q) => q.key === key)) return
    this.parked.push({ key, text: sanitizeInput(text) })
  }

  /** 不再等下一条消息：把暂存的改为普通 app 事件，会话空闲时写出（休眠时不为它唤醒）。 */
  unpark(): void {
    const all = this.parked
    this.parked = []
    for (const p of all) this.enqueueOnce(p.key, p.text, { wake: false, managed: true })
  }

  /** 用户消息排在 app 事件前面，彼此之间保持先后。 */
  private push(entry: QueuedInjection): void {
    const at = entry.immediate ? this.queue.findIndex((q) => !q.immediate) : -1
    if (at < 0) this.queue.push(entry)
    else this.queue.splice(at, 0, entry)
  }

  /** 启动时把落盘的待投递条目放回队列（不重复落盘；同 key 已在队列中则忽略）。app 事件不唤醒收件人，用户消息（immediate）照常唤醒。 */
  restore(entry: { key: string; text: string; createdAt: number; immediate?: boolean; why?: string }): void {
    if (this.queue.some((q) => q.key === entry.key)) return
    const immediate = entry.immediate === true
    this.push({ key: entry.key, text: entry.text, wake: immediate, immediate, durable: false, managed: false, createdAt: entry.createdAt, ...(entry.why !== undefined ? { why: entry.why } : {}) })
    this.flush()
  }

  /** 排队中的 key；immediateOnly = 只要用户消息（未送达检测据此判断是否还没写出）。 */
  keys(opts: { immediateOnly?: boolean } = {}): string[] {
    return this.queue.filter((q) => !opts.immediateOnly || q.immediate).map((q) => q.key)
  }

  /** 撤回一条还没写出的条目（含落盘的那份）；已写出 / 不存在返回 undefined。 */
  cancel(key: string): { key: string; text: string } | undefined {
    const i = this.queue.findIndex((q) => q.key === key)
    if (i < 0) return undefined
    const [q] = this.queue.splice(i, 1)
    if (persisted(q)) this.opts.persist?.remove(q.key)
    return { key: q.key, text: q.text }
  }

  get pending(): number {
    return this.queue.length
  }

  /** 按序写出队列；不会抛出。app 事件只在 idle 时写出；用户消息（immediate）忙碌时也写出——claude 在两次工具调用之间读到它（TK-555 实测）。 */
  flush(): void {
    if (this.flushing) return
    this.flushing = true
    try {
      this.hold.observe(this.opts.getStatus())
      while (this.queue.length > 0) {
        const status = this.opts.getStatus()
        if (status === 'dormant' && this.queue[0].wake) this.opts.wake?.()
        const busyOk = this.queue[0].immediate && status === 'busy' && !this.hold.active(status)
        if (status !== 'idle' && !busyOk) return
        if (this.opts.isReady && !this.opts.isReady()) return
        const parked = this.parked
        try {
          this.opts.write(this.opts.sessionName, wrapInput(parked.length === 0 ? this.queue[0].text : `${parked.map((p) => p.text).join('\n\n')}\n\n${PARKED_SEPARATOR}\n${this.queue[0].text}`))
        } catch (e) {
          try {
            this.opts.onError?.(e)
          } catch {
            // 上报回调自身出错不能影响队列
          }
          return
        }
        this.parked = []
        for (const p of parked) {
          try {
            void this.opts.onParkedDelivered?.(p.key)
          } catch {
            // 回调出错不能影响队列
          }
        }
        const done = this.queue.shift()
        if (done) {
          // 用户消息先记账（写 routed）再删落盘的那份：两步之间退出 app，重启后能查出它已经送达
          const forget = (): void => {
            if (persisted(done)) this.opts.persist?.remove(done.key)
          }
          let noted: void | Promise<void> = undefined
          try {
            noted = this.opts.onDelivered?.(done.key, { busy: status === 'busy', immediate: done.immediate, ...(done.why !== undefined ? { why: done.why } : {}) })
          } catch {
            // 回调出错不能影响队列
          }
          if (done.immediate && noted) void noted.then(forget, forget)
          else forget()
        }
      }
    } finally {
      this.flushing = false
    }
  }
}
