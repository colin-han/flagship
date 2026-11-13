/** 关闭来源：用户关窗、退出 app、用户主动重启、自动更新重启。 */
export type CloseReason = 'close-window' | 'quit' | 'restart' | 'update-restart'
export type CloseChoice = 'stop' | 'cancel' | 'keep'

/** 一个项目窗口的关闭信息：忙碌的会话及其当前任务。 */
export interface CloseInfo {
  windowId: number
  slug: string
  projectName: string
  /** busy / starting 的会话 */
  busy: Array<{ session: string; task?: string }>
}

/** 各来源的处理：是否停止 agent、是否需要（在有忙碌 agent 时）确认。重启类绝不停止 agent。 */
export function policyOf(reason: CloseReason): { stopAgents: boolean; confirmWhenBusy: boolean } {
  return reason === 'restart' || reason === 'update-restart' ? { stopAgents: false, confirmWhenBusy: false } : { stopAgents: true, confirmWhenBusy: true }
}

export const STOP_TIMEOUT_MS = 20_000

/** 确认框文案：列出忙碌的会话及其当前任务。三个按钮顺序固定：停止并关闭 / 取消（默认）/ 保留 agent。 */
export function buildCloseDialog(reason: 'close-window' | 'quit', infos: readonly CloseInfo[]): { message: string; detail: string; buttons: [string, string, string]; defaultId: number; cancelId: number } {
  const lines = infos.flatMap((i) => [`${i.projectName}：`, ...i.busy.map((b) => `  • ${b.session}${b.task ? `（${b.task}）` : ''}`)])
  const what = reason === 'quit' ? '退出 Flagship' : `关闭项目 ${infos[0]?.projectName ?? ''}`
  return {
    message: `${what}前，还有 agent 正在工作`,
    detail: `${lines.join('\n')}\n\n“停止并关闭”会停止${reason === 'quit' ? '这些项目' : '该项目'}的全部 agent（worktree 与分支保留，下次打开项目时恢复上下文）；“${reason === 'quit' ? '退出但保留 agent 运行' : '关闭窗口但保留 agent 运行'}”会让 agent 在后台继续，下次打开项目时直接挂回。`,
    buttons: ['停止并关闭', '取消', reason === 'quit' ? '退出但保留 agent 运行' : '关闭窗口但保留 agent 运行'],
    defaultId: 1,
    cancelId: 1
  }
}

export interface CoordinatorDeps {
  /** 当前所有窗口的 id */
  windowIds(): number[]
  /** 窗口的关闭信息；窗口没有打开项目时返回 null */
  closeInfo(windowId: number): Promise<CloseInfo | null>
  confirm(reason: 'close-window' | 'quit', infos: CloseInfo[]): Promise<CloseChoice>
  /** 停止窗口项目的全部会话（内部有超时）；返回未能停止的会话名 */
  stopProject(windowId: number): Promise<{ failed: string[] }>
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
        this.deps.setStopping(i.windowId, true)
        try {
          failed.push(...(await this.deps.stopProject(i.windowId)).failed)
        } catch (e) {
          failed.push(...i.busy.map((b) => b.session))
          this.deps.onError(`停止项目 ${i.projectName} 的 agent 失败：${e instanceof Error ? e.message : String(e)}`)
        }
      })
    )
    if (failed.length > 0) await this.deps.recordUnstopped(failed)
    for (const i of infos) this.deps.setStopping(i.windowId, false)
  }

  /** 用户关闭一个窗口。 */
  async requestCloseWindow(windowId: number): Promise<void> {
    if (!this.begin('close-window')) return
    try {
      const info = await this.deps.closeInfo(windowId)
      if (info === null) {
        this.allowed.add(windowId)
        this.deps.closeWindow(windowId)
        return
      }
      const choice = info.busy.length > 0 ? await this.deps.confirm('close-window', [info]) : 'stop'
      if (choice === 'cancel') return
      if (choice === 'stop') await this.stopAll([info])
      this.allowed.add(windowId)
      this.deps.closeWindow(windowId)
    } catch (e) {
      this.deps.onError(`关闭窗口失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      this.end()
    }
  }

  /** 退出 app（Cmd+Q / 系统退出）：对所有打开项目的窗口执行同样的流程，忙碌时汇总成一个确认框。 */
  async requestQuit(): Promise<void> {
    if (!this.begin('quit')) return
    let proceed = false
    try {
      const infos = (await Promise.all(this.deps.windowIds().map((id) => this.deps.closeInfo(id)))).filter((i): i is CloseInfo => i !== null)
      // 同一个项目只会被一个窗口打开，这里仍按 slug 去重以防万一。
      const unique = infos.filter((i, idx) => infos.findIndex((o) => o.slug === i.slug) === idx)
      const busy = unique.filter((i) => i.busy.length > 0)
      const choice = busy.length > 0 ? await this.deps.confirm('quit', busy) : 'stop'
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
