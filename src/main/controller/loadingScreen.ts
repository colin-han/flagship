import { visibleRuntimes } from '../../shared/roleSwitches'
import { join } from 'node:path'
import { IPC_PUSH } from '../../shared/ipc'
import type { SessionRuntime } from '../../shared/types'
import { connectedCount, type LoadingState } from '../../shared/loading'
import type { ProjectContext, WindowId } from './types'
import type { AppController } from '../appController'

/** LoadingScreenService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type LoadingScreenServiceHost = Pick<AppController, 'deps' | 'restoreProject'>

/** 启动加载界面（TK-60） */
export class LoadingScreenService {
  /** 窗口 → 启动加载状态（ready 后删除；失败时保留供重试） */
  readonly loading = new Map<WindowId, LoadingState>()

  private readonly h: LoadingScreenServiceHost

  constructor(h: LoadingScreenServiceHost) {
    this.h = h
  }

  /** 更新窗口的加载状态并推送；ready 推送后清除记录。 */
  setLoading(windowId: WindowId, patch: Partial<LoadingState> & { stage: LoadingState['stage'] }, base?: LoadingState): void {
    const prev = this.loading.get(windowId) ?? base
    if (!prev) return
    const next: LoadingState = { ...prev, ...patch }
    if (patch.error === undefined) delete next.error
    this.h.deps.host.send(windowId, IPC_PUSH.loadingStage, next)
    if (next.stage === 'ready') this.loading.delete(windowId)
    else this.loading.set(windowId, next)
  }

  /** 会话状态变化：加载页上的"已连接 n/总数"随之更新。 */
  refreshLoadingProgress(slug: string, list: SessionRuntime[]): void {
    for (const [windowId, st] of this.loading) {
      if (st.slug !== slug || st.stage !== 'reconciling-sessions' || st.error !== undefined) continue
      this.setLoading(windowId, { stage: 'reconciling-sessions', total: list.length, connected: connectedCount(list.map((s) => s.status)) })
    }
  }

  async getLoadingState(windowId: WindowId): Promise<LoadingState | null> {
    return this.loading.get(windowId) ?? null
  }

  /** 失败后重试：沿用同一 slug 重新走一遍启动恢复。 */
  async retryLoading(windowId: WindowId): Promise<void> {
    const st = this.loading.get(windowId)
    if (!st) return
    await this.h.restoreProject(windowId, st.slug)
  }

  /** 放弃加载（失败页【打开其他项目】）。 */
  async dismissLoading(windowId: WindowId): Promise<void> {
    this.loading.delete(windowId)
  }

  stageSessions(ctx: ProjectContext, onStage: (patch: Partial<LoadingState>) => void): void {
    const list = visibleRuntimes(ctx.cfg, ctx.sessions.list())
    onStage({ stage: 'reconciling-sessions', total: list.length, connected: connectedCount(list.map((s) => s.status)) })
  }

  async openLogs(): Promise<void> {
    this.h.deps.host.openPath?.(join(this.h.deps.paths.dataDir, 'logs'))
  }
}
