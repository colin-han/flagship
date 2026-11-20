import type { Discussion, SessionRuntime, Task } from '../../shared/types'
import type { WatcherView } from '../../shared/watcher'
import { IPC_PUSH } from '../../shared/ipc'
import { buildOverviewProject, type OverviewProject, type OverviewSnapshot } from '../../shared/overview'
import { BoardStore } from '../store/boardStore'
import { EventLog } from '../store/eventLog'
import { validateSlug } from '../store/projectStore'
import { errMsg } from './constants'
import type { WindowId } from './types'
import type { AppController } from '../appController'

/** OverviewService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type OverviewServiceHost = Pick<AppController, 'bindings' | 'contexts' | 'deps' | 'openProject' | 'pendingDetail' | 'store' | 'taskCycle' | 'windowsOf'>

/** 状态变化后合并推送的等待时间：同一轮里的多次变化只推一次。 */
export const OVERVIEW_PUSH_DEBOUNCE_MS = 300

/**
 * 跨项目总览（TK-211）：只读汇总所有（未归档）项目的看板、会话与 watcher 状态。
 * 不轮询：项目事件、会话状态、派单等待原因、项目开关变化时调用 {@link changed}，合并后广播 overviewChanged，界面再来取快照。
 */
export class OverviewService {
  private readonly h: OverviewServiceHost
  private timer: ReturnType<typeof setTimeout> | undefined
  /** 退出后不再推送：收尾中仍在写入的事件会再次触发 changed() */
  private disposed = false

  constructor(h: OverviewServiceHost) {
    this.h = h
  }

  /** 某个项目的状态变了：合并后通知所有窗口。 */
  changed(): void {
    if (this.timer || this.disposed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.h.deps.host.broadcast(IPC_PUSH.overviewChanged)
    }, OVERVIEW_PUSH_DEBOUNCE_MS)
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  async snapshot(): Promise<OverviewSnapshot> {
    const projects: OverviewProject[] = []
    const waits = this.h.taskCycle.allWaits()
    for (const cfg of await this.h.store.list()) {
      if (cfg.archived) continue
      const ctx = this.h.contexts.get(cfg.slug)
      let discussions: Discussion[] = []
      let tasks: Task[] = []
      let watchers: WatcherView[] = []
      let sessions: SessionRuntime[] = []
      const expectedOffline = new Set<string>()
      try {
        if (ctx) {
          ;[discussions, tasks, watchers] = await Promise.all([ctx.board.listDiscussions(), ctx.board.listTasks(), ctx.watchers.list()])
          sessions = ctx.sessions.list()
          for (const name of ctx.manuallyStopped) expectedOffline.add(name)
          for (const s of ctx.cfg.sessions) if (s.disabled !== undefined && ctx.sessionNames[s.role]) expectedOffline.add(ctx.sessionNames[s.role])
        } else {
          // 已关闭的项目：只读看板文件（BoardStore 只在写入时用到事件日志）
          const dir = this.h.deps.paths.projectDir(cfg.slug)
          const board = new BoardStore(dir, new EventLog(dir))
          ;[discussions, tasks] = await Promise.all([board.listDiscussions(), board.listTasks()])
        }
      } catch (e) {
        console.error(`[总览] 读取项目 ${cfg.slug} 失败：`, errMsg(e))
      }
      projects.push(
        buildOverviewProject({
          slug: cfg.slug,
          name: cfg.name,
          loaded: ctx !== undefined,
          discussions,
          tasks,
          sessions,
          expectedOffline,
          watchers,
          waits: waits[cfg.slug] ?? {}
        })
      )
    }
    return { projects }
  }

  /**
   * 从总览跳到某个项目的详情：本窗口已是该项目 → 直接打开详情；项目在别的窗口 → 聚焦那个窗口并打开；
   * 否则在本窗口打开（切换）该项目，详情引用暂存，renderer 项目就绪后取走。返回 'here' / 'other'（是否在本窗口打开）。
   */
  async jump(windowId: WindowId, slug: string, ref: string): Promise<'here' | 'other'> {
    validateSlug(slug)
    const host = this.h.deps.host
    if (this.h.bindings.get(windowId) === slug) {
      host.send(windowId, IPC_PUSH.openDetail, ref)
      return 'here'
    }
    const other = this.h.windowsOf(slug).find((id) => id !== windowId && host.exists(id))
    if (other !== undefined) {
      host.focus(other)
      host.send(other, IPC_PUSH.openDetail, ref)
      return 'other'
    }
    this.h.pendingDetail.set(windowId, ref)
    try {
      await this.h.openProject(windowId, slug)
    } catch (e) {
      this.h.pendingDetail.delete(windowId)
      throw e
    }
    return 'here'
  }
}
