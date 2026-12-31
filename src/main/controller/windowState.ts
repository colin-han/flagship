
import { isTaskClosed } from '@flagship/board-core'
import { isBusyStatus } from '../../shared/sessionState'
import { fullTestLine } from '../../shared/fullTest'
import type { Task } from '../../shared/types'
import { writeFileAtomic } from '../store/atomicFile'
import { loadAppState, serializeAppState, type AppState } from '../store/appState'
import { STOP_TIMEOUT_MS, type CloseInfo } from '../closeFlow'
import { validateSlug } from '../store/projectStore'
import { errMsg } from './constants'
import type { WindowId, WindowGeometry, RestoreWindow, ProjectContext } from './types'
import type { AppController } from '../appController'

/** WindowStateService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type WindowStateServiceHost = Pick<AppController, 'backgroundProjects' | 'bindings' | 'contexts' | 'deps' | 'opChain' | 'reportAppError' | 'restartBlocked' | 'revealProject' | 'stateFile'>

/** 窗口状态（位置 / 焦点 / 状态窗口）、state.json 持久化、关闭 / 退出流程（TK-46 / TK-73） */
export class WindowStateService {
  lastProject: string | undefined
  /** 窗口位置 / 大小等（由 main 的窗口事件上报）；有记录时才写进 state.json 的 windows */
  private readonly windowGeo = new Map<WindowId, WindowGeometry>()
  /** 窗口最近一次获得焦点的序号：越大越靠前，写入 state.json 时按它排序 */
  private readonly focusSeq = new Map<WindowId, number>()
  private focusCounter = 0
  /** 上次关闭时未能停止的会话（持久化到 state.json，下次启动时提示） */
  private unstopped: string[] = []
  /** 退出过程中窗口会被逐个关闭，此时不能再把"窗口都关了"写进 state.json。 */
  private quitting = false
  private stateChain: Promise<unknown> = Promise.resolve()
  private costGeo: WindowGeometry | undefined
  private overviewGeo: WindowGeometry | undefined

  private readonly h: WindowStateServiceHost

  constructor(h: WindowStateServiceHost) {
    this.h = h
  }

  /** 窗口移动 / 缩放 / 最大化等：记下几何信息并保存（调用方防抖）。 */
  setWindowGeometry(windowId: WindowId, geometry: WindowGeometry): void {
    this.windowGeo.set(windowId, geometry)
    this.saveState()
  }

  /** 窗口获得焦点：更新前后顺序（只在内存里记，随下一次保存写出）。 */
  noteWindowFocus(windowId: WindowId): void {
    this.focusSeq.set(windowId, ++this.focusCounter)
  }

  /** 候选窗口里最近获得焦点的那个（没有焦点记录的排最前面的位置）；候选为空返回 undefined。 */
  mostRecentlyFocused(ids: readonly WindowId[]): WindowId | undefined {
    let best: WindowId | undefined
    let bestSeq = -1
    for (const id of ids) {
      const seq = this.focusSeq.get(id) ?? 0
      if (seq > bestSeq) {
        best = id
        bestSeq = seq
      }
    }
    return best
  }

  /** 窗口销毁后清掉它的几何信息（项目窗口移除出 state.json）。 */
  forgetWindow(windowId: WindowId): void {
    this.windowGeo.delete(windowId)
    this.focusSeq.delete(windowId)
  }

  openCostWindow(): void {
    this.h.deps.host.openCostWindow?.()
  }

  setCostWindowGeometry(geometry: WindowGeometry): void {
    this.costGeo = geometry
    this.saveState()
  }

  /** 上次状态窗口的位置 / 大小（没有记录为 undefined）。 */
  async costWindowToRestore(): Promise<WindowGeometry | undefined> {
    try {
      const w = (await loadAppState(this.h.stateFile)).costWindow
      if (!w) return undefined
      this.costGeo = { bounds: w.bounds, isMaximized: w.isMaximized, isFullScreen: w.isFullScreen, ...(w.displayId === undefined ? {} : { displayId: w.displayId }) }
      return this.costGeo
    } catch {
      return undefined
    }
  }

  openOverviewWindow(): void {
    this.h.deps.host.openOverviewWindow?.()
  }

  openNewProjectWindow(): void {
    this.h.deps.host.openNewProjectWindow?.()
  }

  setOverviewWindowGeometry(geometry: WindowGeometry): void {
    this.overviewGeo = geometry
    this.saveState()
  }

  /** 上次总览窗口的位置 / 大小（没有记录为 undefined）。 */
  async overviewWindowToRestore(): Promise<WindowGeometry | undefined> {
    try {
      const w = (await loadAppState(this.h.stateFile)).overviewWindow
      if (!w) return undefined
      this.overviewGeo = { bounds: w.bounds, isMaximized: w.isMaximized, isFullScreen: w.isFullScreen, ...(w.displayId === undefined ? {} : { displayId: w.displayId }) }
      return this.overviewGeo
    } catch {
      return undefined
    }
  }

  /** 点击状态窗口里的任务号：在对应项目的窗口里打开任务详情（项目窗口未打开就先打开）。 */
  async openTaskInProject(slug: string, taskId: string): Promise<void> {
    validateSlug(slug)
    await this.h.revealProject(slug, taskId)
  }

  /** 状态窗口里点某条消息：在对应项目窗口打开任务 / 话题，或滚动到主入口的那条消息（`#seq`）。 */
  async openRunStatMessage(slug: string, ref: string): Promise<void> {
    validateSlug(slug)
    await this.h.revealProject(slug, ref)
  }

  /** 立即把窗口状态写盘并等待完成（重启 / 退出前调用）。 */
  async saveWindowStateNow(): Promise<void> {
    this.saveState()
    await this.stateChain
  }

  /** 是否有窗口存在未提交输入（用户主动重启前据此确认）。 */
  hasUncommittedInput(): boolean {
    return this.h.restartBlocked.size > 0
  }

  /** 窗口的关闭信息：打开的项目与在忙的会话（见 isBusyStatus）及其当前任务；窗口没有项目时为 null。 */
  async closeInfo(windowId: WindowId): Promise<CloseInfo | null> {
    const slug = this.h.bindings.get(windowId)
    const ctx = slug === undefined ? undefined : this.h.contexts.get(slug)
    return ctx ? this.infoOf(ctx, windowId) : null
  }

  /** 后台运行（已启动、没有窗口，D-57）的各项目的关闭信息：退出时一并停止、忙碌的计入确认框。 */
  async backgroundCloseInfos(): Promise<CloseInfo[]> {
    const out: CloseInfo[] = []
    for (const slug of this.h.backgroundProjects()) {
      const ctx = this.h.contexts.get(slug)
      if (ctx) out.push(await this.infoOf(ctx))
    }
    return out
  }

  private async infoOf(ctx: ProjectContext, windowId?: WindowId): Promise<CloseInfo> {
    const busy = ctx.sessions.list().filter((s) => isBusyStatus(s.status))
    const merging = ctx.appMerge.activity
    let tasks: Task[] = []
    if (busy.length > 0) {
      try {
        tasks = await ctx.board.listTasks()
      } catch {
        // 取不到任务只是少一行说明
      }
    }
    return {
      ...(windowId === undefined ? {} : { windowId }),
      slug: ctx.cfg.slug,
      projectName: ctx.cfg.name,
      busy: [
        ...busy.map((s) => {
          const t = tasks.find((x) => x.assignee === s.name && !isTaskClosed(x))
          return { session: s.name, ...(t ? { task: `${t.id} ${t.title}` } : {}) }
        }),
        ...(await ctx.research.view()).items.map((r) => ({ session: '调研助手', task: `${r.id} ${r.question.slice(0, 60)}` })),
        ...(merging !== undefined ? [{ session: 'app 合并', task: merging }] : []),
        ...(ctx.checkSetup.working ? [{ session: '合并检查', task: '正在试跑' }] : []),
        ...(ctx.fullTest.working ? [{ session: '全量测试', task: fullTestLine(await ctx.fullTest.view()) }] : [])
      ]
    }
  }

  /**
   * 停止窗口项目的全部会话（worktree 与分支保留；下次打开项目时用已保存的 sessionId 恢复）。
   * "No job matching" 视为已停止；超时后不再等待，返回未能停止的会话名。
   */
  async stopProject(windowId: WindowId, timeoutMs = STOP_TIMEOUT_MS): Promise<{ failed: string[] }> {
    const slug = this.h.bindings.get(windowId)
    const ctx = slug === undefined ? undefined : this.h.contexts.get(slug)
    if (!ctx) return { failed: [] }
    return this.stopContext(ctx, timeoutMs)
  }

  /** 按项目停止全部会话（退出时用，含后台运行的项目）；项目没有上下文时为空操作。 */
  async stopProjectBySlug(slug: string, timeoutMs = STOP_TIMEOUT_MS): Promise<{ failed: string[] }> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx) return { failed: [] }
    return this.stopContext(ctx, timeoutMs)
  }

  /** 停止项目上下文的全部会话（关窗与关闭项目 TK-209 共用）；超时后不再等待，返回未能停止的会话名。 */
  async stopContext(ctx: ProjectContext, timeoutMs = STOP_TIMEOUT_MS): Promise<{ failed: string[] }> {
    const pending = new Set<string>()
    const failed: string[] = []
    const jobs = ctx.sessions.list().map(async (s) => {
      pending.add(s.name)
      try {
        await ctx.sessions.stop(s.role)
      } catch (e) {
        failed.push(s.name)
        console.error(`[关闭] 停止会话 ${s.name} 失败：`, errMsg(e))
      } finally {
        pending.delete(s.name)
      }
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    })
    await Promise.race([Promise.allSettled(jobs), timeout])
    clearTimeout(timer)
    return { failed: [...new Set([...failed, ...pending])] }
  }

  /** 记下未能停止的会话（写进 state.json，下次启动时提示）。 */
  async recordUnstopped(names: string[]): Promise<void> {
    this.unstopped = [...new Set([...this.unstopped, ...names])]
    this.saveState()
    await this.stateChain
  }

  /** 应用开始退出：此后窗口的关闭不再改写 state.json（保证下次启动能恢复各项目窗口）。 */
  prepareQuit(): void {
    this.quitting = true
  }

  serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.h.opChain.then(fn, fn)
    this.h.opChain = run.catch(() => undefined)
    return run
  }

  /** 状态保存串行执行、失败只上报，不阻塞业务。 */
  saveState(): void {
    if (this.quitting) return
    const state: AppState = { openProjects: [...new Set(this.h.bindings.values())], lastProject: this.lastProject }
    if (this.windowGeo.size > 0) {
      // 按前后顺序（最后一个在最前）；没有焦点记录的排在最后面。
      const ids = [...this.windowGeo.keys()].sort((a, b) => (this.focusSeq.get(a) ?? 0) - (this.focusSeq.get(b) ?? 0))
      state.windows = ids.map((id) => ({ slug: this.h.bindings.get(id) ?? null, ...(this.windowGeo.get(id) as WindowGeometry) }))
    }
    const background = this.h.backgroundProjects()
    if (background.length > 0) state.backgroundProjects = background
    if (this.unstopped.length > 0) state.unstopped = this.unstopped
    if (this.costGeo) state.costWindow = this.costGeo
    if (this.overviewGeo) state.overviewWindow = this.overviewGeo
    this.stateChain = this.stateChain
      .then(() => writeFileAtomic(this.h.stateFile, serializeAppState(state)))
      .catch((e: unknown) => this.h.reportAppError(`保存 ${this.h.stateFile} 失败：${errMsg(e)}`))
  }

  /** 启动时需要恢复的项目：上次各窗口打开的项目；全部窗口都关闭过则恢复最后一个项目。读取失败只记录日志。 */
  async projectsToRestore(): Promise<string[]> {
    try {
      const state = await loadAppState(this.h.stateFile)
      if (state.openProjects.length > 0) return state.openProjects
      return state.lastProject ? [state.lastProject] : []
    } catch (e) {
      this.h.reportAppError(`读取 ${this.h.stateFile} 失败：${errMsg(e)}`)
      return []
    }
  }

  /** 启动时要以后台方式恢复的项目（D-57：上次退出 / 重启时在后台运行、没有窗口）；已有窗口要恢复的项目不重复。读取失败只记录日志。 */
  async backgroundToRestore(): Promise<string[]> {
    try {
      const state = await loadAppState(this.h.stateFile)
      const windowed = new Set([...(state.windows ?? []).map((w) => w.slug), ...state.openProjects])
      return (state.backgroundProjects ?? []).filter((slug) => !windowed.has(slug))
    } catch {
      return [] // windowsToRestore 已上报读取失败
    }
  }

  /**
   * 启动时要恢复的窗口：state.json 的 windows（带位置，按前后顺序）；旧文件只有项目列表时按项目各开一个窗口。
   * 同时提示上次未能停止的会话。读取失败只记录日志。
   */
  async windowsToRestore(): Promise<RestoreWindow[]> {
    try {
      const state = await loadAppState(this.h.stateFile)
      if (state.unstopped && state.unstopped.length > 0) {
        this.h.reportAppError(`上次关闭时以下会话未能停止，请用 claude agents 检查是否仍在运行：${state.unstopped.join('、')}`)
        this.unstopped = []
        this.saveState()
      }
      if (state.windows && state.windows.length > 0) {
        return state.windows.map((w) => ({ slug: w.slug, geometry: { bounds: w.bounds, isMaximized: w.isMaximized, isFullScreen: w.isFullScreen, ...(w.displayId === undefined ? {} : { displayId: w.displayId }) } }))
      }
      // 最后一个项目在后台运行（D-57）时它会以后台方式恢复，不再为它开窗口
      const bg = new Set(state.backgroundProjects ?? [])
      const slugs = state.openProjects.length > 0 ? state.openProjects : state.lastProject && !bg.has(state.lastProject) ? [state.lastProject] : []
      return slugs.map((slug) => ({ slug }))
    } catch (e) {
      this.h.reportAppError(`读取 ${this.h.stateFile} 失败：${errMsg(e)}`)
      return []
    }
  }
}
