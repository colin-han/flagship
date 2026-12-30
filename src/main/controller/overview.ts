import { visibleRuntimes } from '../../shared/roleSwitches'
import type { Discussion, Phase, Scheduler, SessionRuntime, Task } from '../../shared/types'
import type { MonitorView } from '../../shared/monitor'
import { IPC_PUSH } from '../../shared/ipc'
import type { DiscussionReads } from '@flagship/board-core'
import { buildOverviewProject, type OverviewArchivedProject, type OverviewProject, type OverviewSnapshot } from '../../shared/overview'
import { promises as fs } from 'node:fs'
import { readArchiveInfo } from '../git/projectArchive'
import { BoardStore } from '../store/boardStore'
import { EventLog } from '../store/eventLog'
import { validateSlug } from '../store/projectStore'
import { errMsg } from './constants'
import { sessionNamesOf } from '../project/createProject'
import { sessionLabel } from '../../shared/workerIdentity'
import type { AppController } from '../appController'

/** OverviewService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type OverviewServiceHost = Pick<AppController, 'backgroundProjects' | 'contexts' | 'deps' | 'openProject' | 'pendingDetail' | 'quota' | 'resources' | 'store' | 'taskCycle' | 'windowsOf'>

/** 状态变化后合并推送的等待时间：同一轮里的多次变化只推一次。 */
export const OVERVIEW_PUSH_DEBOUNCE_MS = 300

/**
 * 跨项目总览（TK-211）：只读汇总所有（未归档）项目的看板、会话与 Monitor 状态。
 * 不轮询：项目事件、会话状态、派单等待原因、项目开关变化时调用 {@link changed}，合并后广播 overviewChanged，界面再来取快照。
 */
export class OverviewService {
  private readonly h: OverviewServiceHost
  private timer: ReturnType<typeof setTimeout> | undefined
  /** 退出后不再推送：收尾中仍在写入的事件会再次触发 changed() */
  private disposed = false
  /** 主进程内的订阅者（后台项目空闲检查）：与广播同一时机触发 */
  private readonly listeners = new Set<() => void>()

  constructor(h: OverviewServiceHost) {
    this.h = h
  }

  /** 某个项目的状态变了：合并后通知所有窗口。 */
  changed(): void {
    if (this.timer || this.disposed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.h.deps.host.broadcast(IPC_PUSH.overviewChanged)
      for (const l of this.listeners) l()
    }, OVERVIEW_PUSH_DEBOUNCE_MS)
  }

  /** 订阅变化（合并后触发）；返回取消订阅函数。 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  dispose(): void {
    this.disposed = true
    this.listeners.clear()
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  async snapshot(): Promise<OverviewSnapshot> {
    const projects: OverviewProject[] = []
    const archived: OverviewArchivedProject[] = []
    const waits = this.h.taskCycle.allWaits()
    const resources = this.h.resources.snapshot()
    const background = new Set(this.h.backgroundProjects())
    for (const cfg of await this.h.store.list()) {
      if (cfg.archived) {
        archived.push(await this.archivedEntry(cfg.slug, cfg.name))
        continue
      }
      const ctx = this.h.contexts.get(cfg.slug)
      let discussions: Discussion[] = []
      let phases: Phase[] = []
      let tasks: Task[] = []
      let monitors: MonitorView[] = []
      let sessions: SessionRuntime[] = []
      let schedulers: Scheduler[] = []
      let discussionReads: DiscussionReads = {}
      const expectedOffline = new Set<string>()
      const labels: Record<string, string> = {}
      try {
        if (ctx) {
          ;[discussions, tasks, monitors, phases, schedulers, discussionReads] = await Promise.all([ctx.board.listDiscussions(), ctx.board.listTasks(), ctx.monitors.list(), ctx.board.listPhases(), ctx.schedulers.list(), ctx.board.discussionReads()])
          sessions = visibleRuntimes(ctx.cfg, ctx.sessions.list())
          for (const name of ctx.manuallyStopped) expectedOffline.add(name)
          for (const s of ctx.cfg.sessions) if (s.disabled !== undefined && ctx.sessionNames[s.role]) expectedOffline.add(ctx.sessionNames[s.role])
        } else {
          // 已关闭的项目：只读看板文件（BoardStore 只在写入时用到事件日志）
          const dir = this.h.deps.paths.projectDir(cfg.slug)
          const board = new BoardStore(dir, new EventLog(dir))
          ;[discussions, tasks, phases, discussionReads] = await Promise.all([board.listDiscussions(), board.listTasks(), board.listPhases(), board.discussionReads()])
        }
      } catch (e) {
        console.error(`[总览] 读取项目 ${cfg.slug} 失败：`, errMsg(e))
      }
      const names = ctx?.sessionNames ?? sessionNamesOf(this.h.deps.paths, cfg)
      for (const sc of cfg.sessions) {
        const n = names[sc.role]
        if (n !== undefined && sc.workerId !== undefined) labels[n] = sessionLabel(sc)
      }
      projects.push(
        buildOverviewProject({
          slug: cfg.slug,
          name: cfg.name,
          loaded: ctx !== undefined,
          background: background.has(cfg.slug),
          schedulers,
          discussions,
          discussionReads,
          tasks,
          sessions,
          expectedOffline,
          labels,
          monitors,
          phases,
          waits: waits[cfg.slug] ?? {},
          resources,
          now: this.h.deps.now?.() ?? Date.now()
        })
      )
    }
    void this.h.quota.usage.refresh() // 节流读取；读到新数字后 onChange 会再推送 overviewChanged
    archived.sort((a, b) => a.name.localeCompare(b.name))
    return { projects, archived, quota: this.h.quota.usage.get() }
  }

  /** 已归档项目的轻量信息（TK-523）：归档时间与压缩包大小取自 archive.json；读不到（旧式归档、压缩包被移走）就缺省。 */
  private async archivedEntry(slug: string, name: string): Promise<OverviewArchivedProject> {
    const entry: OverviewArchivedProject = { slug, name }
    try {
      const info = await readArchiveInfo(this.h.deps.paths.projectDir(slug))
      if (info) {
        entry.archivedAt = info.archivedAt
        entry.archiveBytes = (await fs.stat(info.archivePath).catch(() => undefined))?.size
        if (entry.archiveBytes === undefined) delete entry.archiveBytes
      }
    } catch (e) {
      console.error(`[总览] 读取已归档项目 ${slug} 的归档记录失败：`, errMsg(e))
    }
    return entry
  }

  /**
   * 从总览窗口跳到某个项目的详情（TK-252）：项目已在某个主窗口打开 → 聚焦那个窗口并打开详情（返回 'focused'）；
   * 没有打开 → 新开一个该项目的主窗口，详情引用暂存，窗口里的 renderer 项目就绪后取走（返回 'opened'）。
   * 不切换任何已有窗口当前的项目；总览窗口本身保持打开。
   */
  async jump(slug: string, ref: string): Promise<'focused' | 'opened'> {
    validateSlug(slug)
    const host = this.h.deps.host
    const open = this.h.windowsOf(slug).find((id) => host.exists(id))
    if (open !== undefined) {
      host.focus(open)
      host.send(open, IPC_PUSH.openDetail, ref)
      return 'focused'
    }
    const windowId = host.createWindow()
    this.h.pendingDetail.set(windowId, ref)
    try {
      await this.h.openProject(windowId, slug)
    } catch (e) {
      this.h.pendingDetail.delete(windowId)
      throw e
    }
    return 'opened'
  }
}
