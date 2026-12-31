import { isBusyStatus } from '../../shared/sessionState'
import type { ProjectContext } from './types'
import { errMsg } from './constants'
import type { TaskStatus } from '../../shared/types'

/** 后台项目满足“无事可做”后的宽限期：期间任一条件不再满足就取消（TK-331）。 */
export const BACKGROUND_IDLE_GRACE_MS = 60_000

/** 视为“未结束”的任务状态（done / merged / released / cancelled 之外都算）。 */
const OPEN_TASK: ReadonlySet<TaskStatus> = new Set(['todo', 'in_progress', 'review', 'rejected', 'blocked'])

/** 一个后台项目当前还有多少“活”。 */
export interface BackgroundActivity {
  /** 未结束的任务数 */
  openTasks: number
  /** 启用中的 scheduler 数（停用、归档的不算）；打开了每晚全量测试加一 */
  schedulers: number
  /** 启用中的 Monitor 数（停用、归档的不算） */
  monitors: number
  /** 正在忙（见 isBusyStatus）的会话数；app 自己在合并、跑全量测试时各加一 */
  busySessions: number
}

/** 无事可做：四类都为 0。 */
export function isBackgroundIdle(a: BackgroundActivity): boolean {
  return a.openTasks === 0 && a.schedulers === 0 && a.monitors === 0 && a.busySessions === 0
}

/** 读取项目当前的活动情况。 */
export async function inspectBackground(ctx: ProjectContext): Promise<BackgroundActivity> {
  const [tasks, schedulers, monitors] = await Promise.all([ctx.board.listTasks(), ctx.schedulers.list(), ctx.monitors.list()])
  return {
    openTasks: tasks.filter((t) => OPEN_TASK.has(t.status)).length,
    schedulers: schedulers.filter((x) => x.enabled && !x.archived).length + (ctx.cfg.mergeChecks?.full?.nightly ? 1 : 0),
    monitors: monitors.filter((m) => m.config.enabled && !m.config.archived).length,
    busySessions: ctx.sessions.list().filter((s) => isBusyStatus(s.status)).length + (ctx.appMerge.working ? 1 : 0) + (ctx.fullTest.working ? 1 : 0) + (ctx.checkSetup.working ? 1 : 0) + (ctx.research.working ? 1 : 0)
  }
}

export interface BackgroundIdleCloserDeps {
  /** 当前后台运行的项目（已激活、没有窗口） */
  backgroundSlugs(): string[]
  /** 读取项目的活动情况；项目不存在返回 undefined */
  inspect(slug: string): Promise<BackgroundActivity | undefined>
  /** 停止项目（先写时间线事件，再走「停止项目」流程） */
  close(slug: string): Promise<void>
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  graceMs?: number
}

/**
 * 后台项目无事可做时自动关闭（TK-331）。
 * 不轮询：{@link check} 挂在总览的“状态变化”通知上（任务 / scheduler / Monitor / 会话 / 窗口开关变化都会触发）；
 * 满足条件后起一个宽限期定时器，期间条件被打破（check 再次判定为忙，或项目重新有窗口）就取消，到期再判一次才关闭。
 */
export class BackgroundIdleCloser {
  private readonly timers = new Map<string, unknown>()
  private checking = false
  private again = false
  private disposed = false

  constructor(private readonly d: BackgroundIdleCloserDeps) {}

  /** 对全部后台项目重新判定（并发调用合并成一次追加判定）。 */
  async check(): Promise<void> {
    if (this.disposed) return
    if (this.checking) {
      this.again = true
      return
    }
    this.checking = true
    try {
      do {
        this.again = false
        await this.checkOnce()
      } while (this.again && !this.disposed)
    } finally {
      this.checking = false
    }
  }

  private async checkOnce(): Promise<void> {
    const background = new Set(this.d.backgroundSlugs())
    for (const slug of [...this.timers.keys()]) if (!background.has(slug)) this.cancel(slug)
    for (const slug of background) {
      try {
        const idle = await this.idle(slug)
        if (idle) this.arm(slug)
        else this.cancel(slug)
      } catch (e) {
        console.error(`[后台自动关闭] 项目 ${slug} 判定失败：`, errMsg(e))
      }
    }
  }

  private async idle(slug: string): Promise<boolean> {
    const a = await this.d.inspect(slug)
    return a !== undefined && isBackgroundIdle(a)
  }

  private arm(slug: string): void {
    if (this.timers.has(slug)) return
    this.timers.set(slug, this.d.setTimer(() => void this.fire(slug), this.d.graceMs ?? BACKGROUND_IDLE_GRACE_MS))
  }

  private cancel(slug: string): void {
    if (!this.timers.has(slug)) return
    this.d.clearTimer(this.timers.get(slug))
    this.timers.delete(slug)
  }

  /** 宽限期到：再判一次（仍是后台且仍无事可做）才关闭。 */
  private async fire(slug: string): Promise<void> {
    this.timers.delete(slug)
    if (this.disposed) return
    try {
      if (!this.d.backgroundSlugs().includes(slug) || !(await this.idle(slug))) return
      // 判定与关闭之间可能有窗口打开 / 新活动：关闭前同步再确认一次后台状态
      if (!this.d.backgroundSlugs().includes(slug)) return
      await this.d.close(slug)
    } catch (e) {
      console.error(`[后台自动关闭] 停止项目 ${slug} 失败：`, errMsg(e))
    }
  }

  dispose(): void {
    this.disposed = true
    for (const slug of [...this.timers.keys()]) this.cancel(slug)
  }

  /** 测试用：当前处于宽限期的项目。 */
  pendingSlugs(): string[] {
    return [...this.timers.keys()]
  }
}

