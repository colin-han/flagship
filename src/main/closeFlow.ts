/** 关闭来源：用户关窗、退出 app、用户主动重启、自动更新重启。 */
export type CloseReason = 'close-window' | 'quit' | 'restart' | 'update-restart'
export type CloseChoice = 'stop' | 'cancel' | 'keep'

/** 一个已启动项目的关闭信息：忙碌的会话及其当前任务。后台运行的项目（D-57）没有窗口，windowId 为 undefined。 */
export interface CloseInfo {
  windowId?: number
  slug: string
  projectName: string
  /** busy / starting 的会话 */
  busy: Array<{ session: string; task?: string }>
}

/**
 * 各来源的处理：是否停止 agent、是否需要（在有忙碌 agent 时）确认。
 * 关窗（D-57）只关窗口，项目在后台继续运行；重启类绝不停止 agent；只有退出停止 agent。
 */
export function policyOf(reason: CloseReason): { stopAgents: boolean; confirmWhenBusy: boolean } {
  return reason === 'quit' ? { stopAgents: true, confirmWhenBusy: true } : { stopAgents: false, confirmWhenBusy: false }
}

export const STOP_TIMEOUT_MS = 20_000

/** 退出确认框文案：列出忙碌的会话及其当前任务（含后台运行的项目）。三个按钮顺序固定：停止并退出 / 取消（默认）/ 退出但保留 agent 运行。 */
export function buildCloseDialog(infos: readonly CloseInfo[]): { message: string; detail: string; buttons: [string, string, string]; defaultId: number; cancelId: number } {
  const lines = infos.flatMap((i) => [`${i.projectName}${i.windowId === undefined ? '（后台运行中）' : ''}${i.busy.length > 0 ? '：' : ''}`, ...i.busy.map((b) => `  • ${b.session}${b.task ? `（${b.task}）` : ''}`)])
  const busy = infos.some((i) => i.busy.length > 0)
  return {
    message: busy ? '退出 Flagship 前，还有 agent 正在工作' : '退出 Flagship 将停止以下项目',
    detail: `${lines.join('\n')}\n\n“停止并退出”会停止这些项目（含后台运行的项目）的全部 agent（worktree 与分支保留，下次启动时恢复上下文）；“退出但保留 agent 运行”会让 agent 在后台继续，下次启动时直接挂回。`,
    buttons: ['停止并退出', '取消', '退出但保留 agent 运行'],
    defaultId: 1,
    cancelId: 1
  }
}

export interface CoordinatorDeps {
  /** 当前所有窗口的 id */
  windowIds(): number[]
  /** 窗口的关闭信息；窗口没有打开项目时返回 null */
  closeInfo(windowId: number): Promise<CloseInfo | null>
  /** 后台运行（已启动、没有窗口）的项目的关闭信息（D-57），退出时一并停止 */
  backgroundInfos(): Promise<CloseInfo[]>
  /** 是否有后台运行中（已启动、没有窗口，D-57）的项目；closingWindowId 视为已关闭（它的绑定要到 closed 事件才解除） */
  hasBackground(closingWindowId?: number): boolean
  /** 打开（或聚焦）总览窗口 */
  openOverview(): void
  /** 退出确认（有忙碌 agent 时；关闭最后的总览窗口时总是确认） */
  confirm(infos: CloseInfo[]): Promise<CloseChoice>
  /** 停止项目的全部会话（内部有超时）；返回未能停止的会话名 */
  stopProject(slug: string): Promise<{ failed: string[] }>
  /** 窗口显示 / 隐藏"正在停止 agent…" */
  setStopping(windowId: number, on: boolean): void
  /** 真正关闭窗口（绕过拦截） */
  closeWindow(windowId: number): void
  /** 真正退出 app（绕过拦截） */
  quit(): void
  /** 重启 app（不停止 agent） */
  relaunch(): void
  /** 把各窗口当前位置 / 大小 / 项目写入 state.json（等待写完） */
  saveWindowState(): Promise<void>
  recordUnstopped(names: string[]): Promise<void>
  /** 用户主动重启时：有未提交输入则确认是否仍要重启；返回 false 取消 */
  confirmRestartWithDrafts(): Promise<boolean>
  hasUncommittedInput(): boolean
  onError(message: string): void
}

type Phase = 'idle' | 'busy' | 'exiting'

/**
 * main 里统一的关闭 / 退出 / 重启流程（quit-reason 状态机）：同一时刻只处理一个请求，避免重复弹窗；
 * 一旦进入 exiting（确认退出或重启），所有窗口的 close 都直接放行。
 */
export class CloseCoordinator {
  private phase: Phase = 'idle'
  private reason: CloseReason | null = null
  private readonly allowed = new Set<number>()

  constructor(private readonly deps: CoordinatorDeps) {}

  /** 当前处理中的来源（测试 / 调试用） */
  get current(): CloseReason | null {
    return this.reason
  }

  /** BrowserWindow 的 close 事件是否需要拦截（false 表示放行）。 */
  shouldIntercept(windowId: number): boolean {
    return this.phase !== 'exiting' && !this.allowed.has(windowId)
  }

  /** app 的 before-quit 是否需要拦截。 */
  shouldInterceptQuit(): boolean {
    return this.phase !== 'exiting'
  }

  private begin(reason: CloseReason): boolean {
    if (this.phase !== 'idle') return false
    this.phase = 'busy'
    this.reason = reason
    return true
  }

  private end(): void {
    this.phase = 'idle'
    this.reason = null
  }

  private async stopAll(infos: CloseInfo[]): Promise<void> {
    const failed: string[] = []
    await Promise.all(
      infos.map(async (i) => {
        if (i.windowId !== undefined) this.deps.setStopping(i.windowId, true)
        try {
          failed.push(...(await this.deps.stopProject(i.slug)).failed)
        } catch (e) {
          failed.push(...i.busy.map((b) => b.session))
          this.deps.onError(`停止项目 ${i.projectName} 的 agent 失败：${e instanceof Error ? e.message : String(e)}`)
        }
      })
    )
    if (failed.length > 0) await this.deps.recordUnstopped(failed)
    for (const i of infos) if (i.windowId !== undefined) this.deps.setStopping(i.windowId, false)
  }

  /**
   * 用户关闭一个窗口（关闭按钮 / ⌘W）：D-57 起只关窗口，不确认、不停止 agent；项目在后台继续运行
   * （派单、scheduler、Monitor、消息注入照常），之后从项目菜单 / Dock 菜单 / 总览重新打开即直接挂回。
   * 要停止项目用「停止项目并关闭窗口」（不经过这里）。
   */
  async requestCloseWindow(windowId: number): Promise<void> {
    if (!this.begin('close-window')) return
    try {
      this.allowed.add(windowId)
      this.deps.closeWindow(windowId)
      // 最后一个项目窗口关闭、仍有后台项目：自动打开总览，提示还有哪些在后台跑（D-57 补充）
      if (this.deps.windowIds().every((id) => id === windowId) && this.deps.hasBackground(windowId)) this.deps.openOverview()
    } catch (e) {
      this.deps.onError(`关闭窗口失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      this.end()
    }
  }

  /**
   * 总览窗口的 close 是否需要拦截（D-57 补充）：项目窗口都已关闭、仍有后台项目时，关闭总览等同 Cmd+Q
   * （总是确认，确认后停止全部项目并退出，取消则保留总览）；还有项目窗口开着时只关总览本身。
   */
  shouldInterceptOverviewClose(): boolean {
    return this.phase !== 'exiting' && this.deps.windowIds().length === 0 && this.deps.hasBackground()
  }

  /** 退出 app（Cmd+Q / 系统退出）：停止所有已启动项目（有窗口的与后台运行的）的 agent，忙碌时汇总成一个确认框。 */
  async requestQuit(opts: { alwaysConfirm?: boolean; stopWithoutConfirm?: boolean } = {}): Promise<void> {
    if (!this.begin('quit')) return
    let proceed = false
    try {
      const windowed = (await Promise.all(this.deps.windowIds().map((id) => this.deps.closeInfo(id)))).filter((i): i is CloseInfo => i !== null)
      const infos = [...windowed, ...(await this.deps.backgroundInfos())]
      // 同一个项目只会被一个窗口打开（后台项目没有窗口），这里仍按 slug 去重以防万一。
      const unique = infos.filter((i, idx) => infos.findIndex((o) => o.slug === i.slug) === idx)
      const busy = unique.filter((i) => i.busy.length > 0)
      const ask = opts.alwaysConfirm ? unique : busy
      // stopWithoutConfirm：用户已在别处明确选择终止并退出（如智能 Profile 网络确认被取消，TK-333）
      const choice = opts.stopWithoutConfirm ? 'stop' : ask.length > 0 ? await this.deps.confirm(ask) : 'stop'
      if (choice === 'cancel') return
      await this.deps.saveWindowState()
      if (choice === 'stop') await this.stopAll(unique)
      proceed = true
    } catch (e) {
      this.deps.onError(`退出前处理失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      if (proceed) {
        this.phase = 'exiting'
        this.reason = 'quit'
      } else this.end()
    }
    if (proceed) this.deps.quit()
  }

  /** 重启 app，不停止任何 agent：先保存窗口状态。用户主动重启时，有未提交输入先确认。 */
  async requestRestart(kind: 'restart' | 'update-restart'): Promise<void> {
    if (!this.begin(kind)) return
    let proceed = false
    try {
      if (kind === 'restart' && this.deps.hasUncommittedInput() && !(await this.deps.confirmRestartWithDrafts())) return
      await this.deps.saveWindowState()
      proceed = true
    } catch (e) {
      this.deps.onError(`重启前保存窗口状态失败：${e instanceof Error ? e.message : String(e)}`)
      proceed = true // 状态保存失败不应阻止重启（崩溃恢复同样依赖上一次保存的状态）
    } finally {
      if (proceed) {
        this.phase = 'exiting'
        this.reason = kind
      } else this.end()
    }
    if (proceed) this.deps.relaunch()
  }
}
