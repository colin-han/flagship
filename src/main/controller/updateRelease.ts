import { releaseHint } from '../../shared/fullTest'
import { IDLE_UPDATE, IPC_PUSH, type InstallOutcome, type ReleaseLevel, type ReleaseOutcome, type ReleaseState, type UpdateState } from '../../shared/ipc'
import type { AppLocationInfo, ProjectConfig } from '../../shared/types'
import { DEFAULT_RELEASE_BRANCH } from '../settings'

import { describeLocation } from '../update/appLocation'
import { inspectSigning } from '../update/signing'
import type { SigningInfo } from '../../shared/signing'
import type { GateView } from '../../shared/restartGate'
import { RELEASE_CHECK_MS, APP_EVENT_ACTOR, errMsg } from './constants'
import type { WindowId } from './types'
import type { AppController } from '../appController'
import { withExecScope } from '../execStats'

/** UpdateReleaseService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type UpdateReleaseServiceHost = Pick<AppController, 'bindings' | 'contexts' | 'deps' | 'openProject' | 'pendingDetail' | 'releaseTimer' | 'releaser' | 'reportAppError' | 'restartBlocked' | 'restartGate' | 'selfProject' | 'settingsOps' | 'store' | 'updater' | 'windowsOf'>

/** 自更新（A1）、一键发布（D-2）、重启闸门与发布分支 */
export class UpdateReleaseService {
  private readonly h: UpdateReleaseServiceHost

  constructor(h: UpdateReleaseServiceHost) {
    this.h = h
  }

  /** 开始定期检查新版本（仅 enabled 时生效）。 */
  startUpdateChecks(): void {
    // 待发布内容（develop 领先 main）的检查不区分打包 / 开发模式。
    void withExecScope('发布状态', () => this.h.releaser.refresh())
    this.h.releaseTimer ??= setInterval(() => void withExecScope('发布状态', () => this.h.releaser.refresh()), RELEASE_CHECK_MS)

    void withExecScope('自动更新', () => this.h.updater.start()).catch((e: unknown) => console.error('[更新] 启动更新检查失败：', errMsg(e)))
  }

  getAppLocation(): AppLocationInfo {
    const loc = this.h.deps.update?.location
    if (!loc) return { official: true }
    const message = describeLocation(loc)
    return { official: loc.official, ...(message ? { message } : {}), ...(loc.installedPath ? { installedPath: loc.installedPath } : {}) }
  }

  private signing?: Promise<Omit<SigningInfo, 'dismissed'>>

  /** 签名状态：本进程只检查一次（app 更新后重启是新进程，会重新检查新 bundle）；dismissed 每次读最新设置。 */
  async getSigningStatus(): Promise<SigningInfo> {
    const u = this.h.deps.update
    this.signing ??= inspectSigning(u?.appBundlePath, false, u?.codesign).then(({ kind, authority }) => ({ kind, ...(authority ? { authority } : {}) }))
    return { ...(await this.signing), dismissed: this.h.deps.settings.signingNoticeDismissed === true }
  }

  async dismissSigningNotice(): Promise<SigningInfo> {
    await this.h.settingsOps.updateSettings({ signingNoticeDismissed: true })
    return this.getSigningStatus()
  }

  async switchToInstalled(): Promise<void> {
    const path = this.h.deps.update?.location?.installedPath
    if (!path) throw new Error('没有找到已安装的正式版本')
    if (!this.h.deps.host.switchTo) throw new Error('当前环境不支持切换')
    this.h.deps.host.switchTo(path)
  }

  async getUpdateStatus(windowId: WindowId): Promise<UpdateState> {
    return this.h.bindings.get(windowId) === this.h.selfProject ? this.h.updater.state : IDLE_UPDATE
  }

  async confirmInstall(state: Extract<UpdateState, { phase: 'available' | 'failed' }>): Promise<boolean> {
    const windowId = this.h.windowsOf(this.h.selfProject)[0]
    if (windowId === undefined) return false
    return this.h.deps.host.confirm(windowId, {
      message:
        state.phase === 'available'
          ? `${state.branch} 有 ${state.behind} 个新提交，确认安装新版本？`
          : `重试构建提交 ${state.head.slice(0, 7)}？`,
      detail: '将在仓库目录运行 scripts/install-local.sh 构建并覆盖安装，输出写入数据目录的 logs/ 下；安装完成后需重启 app 生效。',
      confirmLabel: '安装'
    })
  }

  async getReleaseStatus(windowId: WindowId): Promise<ReleaseState> {
    return this.h.bindings.get(windowId) === this.h.selfProject ? this.h.releaser.state : { phase: 'idle' }
  }

  async listUnreleased(windowId: WindowId): Promise<string[]> {
    this.requireSelfWindow(windowId)
    return this.h.releaser.list()
  }

  async startRelease(windowId: WindowId, level: ReleaseLevel): Promise<ReleaseOutcome> {
    this.requireSelfWindow(windowId)
    return this.h.releaser.release(level)
  }

  async dismissRelease(windowId: WindowId): Promise<void> {
    this.requireSelfWindow(windowId)
    await this.h.releaser.dismiss()
  }

  private requireSelfWindow(windowId: WindowId): void {
    if (this.h.bindings.get(windowId) !== this.h.selfProject) throw new Error('此窗口不是 app 自身项目，无法发布')
  }

  async confirmRelease(info: { level: ReleaseLevel; ahead: number; branch: string; releaseBranch: string }): Promise<boolean> {
    const windowId = this.h.windowsOf(this.h.selfProject)[0]
    if (windowId === undefined) return false
    const hint = releaseHint(await this.h.contexts.get(this.h.selfProject)?.fullTest.view())
    return this.h.deps.host.confirm(windowId, {
      message: `确认发布（${info.level}）？${info.branch} 有 ${info.ahead} 个提交不在 ${info.releaseBranch} 中。`,
      detail: `${hint !== undefined ? `${hint}。\n\n` : ''}将运行 scripts/release.sh ${info.level}：从 ${info.releaseBranch} 建发布临时分支、合并 ${info.branch}、升版本号、运行全部检查，通过后 ${info.releaseBranch} 快进到发布临时分支并打本地 tag（不 push）。成功后 app 会自动更新；失败时 ${info.releaseBranch} 不会改动。`,
      confirmLabel: '发布'
    })
  }

  /** 发布成功：在 app 自身项目的时间线上记一条 release 事件。 */
  recordRelease(info: { version: string; level: ReleaseLevel; ahead: number; releaseBranch: string }): void {
    const ctx = this.h.contexts.get(this.h.selfProject)
    if (!ctx) return
    ctx.events
      .append({
        actor: APP_EVENT_ACTOR,
        kind: 'release',
        text: `已发布 v${info.version}（${info.level}，合入 ${info.ahead} 个提交），${info.releaseBranch} 已快进；app 随后自动更新`
      })
      .catch((e: unknown) => console.error('[发布] 写入 release 事件失败：', errMsg(e)))
  }

  /**
   * 通知点击：聚焦该项目的窗口并打开详情；项目没有窗口时新建窗口并打开项目，
   * 详情引用先暂存，待窗口里的 renderer 项目就绪后取走（getPendingDetail）。
   */
  async revealProject(slug: string, ref: string): Promise<void> {
    const open = this.h.windowsOf(slug).find((id) => this.h.deps.host.exists(id))
    if (open !== undefined) {
      this.h.deps.host.focus(open)
      this.h.deps.host.send(open, IPC_PUSH.openDetail, ref)
      return
    }
    const windowId = this.h.deps.host.createWindow()
    this.h.pendingDetail.set(windowId, ref)
    try {
      await this.h.openProject(windowId, slug)
    } catch (e) {
      this.h.pendingDetail.delete(windowId)
      this.h.reportAppError(`打开项目 ${slug} 失败：${errMsg(e)}`)
    }
  }

  /** 取走并清除本窗口暂存的详情引用。 */
  async getPendingDetail(windowId: WindowId): Promise<string | null> {
    const ref = this.h.pendingDetail.get(windowId) ?? null
    this.h.pendingDetail.delete(windowId)
    return ref
  }

  async installUpdate(windowId: WindowId): Promise<InstallOutcome> {
    if (this.h.bindings.get(windowId) !== this.h.selfProject) throw new Error('此窗口不是 app 自身项目，无法安装更新')
    return this.h.updater.install()
  }

  /** 立即重启；有待切换的新版本时先启动回滚守护。 */
  async relaunchApp(): Promise<void> {
    await this.h.updater.restartNow()
  }

  /** 取消本次自动重启（TK-444）：写日志与自身项目时间线，闸门随更新状态变化同步到所有窗口。 */
  async cancelAutoRestart(): Promise<void> {
    const head = this.h.updater.state.phase === 'installed' ? this.h.updater.state.head : undefined
    if (!this.h.updater.cancelAutoRestart() || head === undefined) return
    const ctx = this.h.contexts.get(this.h.selfProject)
    ctx?.events
      .append({ actor: APP_EVENT_ACTOR, kind: 'release', text: `用户取消了本次自动重启（${head.slice(0, 7)}）；新版本保持已就绪，顶部栏可随时手动重启` })
      .catch((e: unknown) => console.error('[更新] 写入取消事件失败：', errMsg(e)))
  }

  async dismissUpdateNotice(): Promise<void> {
    await this.h.updater.dismissNotice()
  }

  /** 窗口上报是否有未提交输入 / 进行中提交；全部干净时，等待中的自动重启立即执行。 */
  async reportRestartBlocked(windowId: WindowId, blocked: boolean): Promise<void> {
    if (blocked) this.h.restartBlocked.add(windowId)
    else this.h.restartBlocked.delete(windowId)
    // 无论是出现还是解除阻塞都重新判定：blocked / countdown / restart 的迁移与窗口提示都由闸门统一处理。
    this.h.restartGate.evaluate()
    await this.h.updater.recheck()
  }

  /** 当前重启闸门状态（新开的窗口启动时拉取）。 */
  async getRestartGate(): Promise<GateView> {
    return this.h.restartGate.view
  }

  /** 发布分支：项目配置优先，未设置时回退全局设置，再回退默认值（自更新与发布脚本共用）。 */
  releaseBranchOf(project: ProjectConfig): string {
    return project.releaseBranch?.trim() || this.h.deps.settings.releaseBranch || DEFAULT_RELEASE_BRANCH
  }

  /**
   * 迁移（TK-66）：app 自身项目没有 releaseBranch 而全局设置有时，写入项目配置一次；之后以项目配置为准。
   * 全局设置不删除（只作为回退）。
   */
  async migrateReleaseBranch(cfg: ProjectConfig): Promise<ProjectConfig> {
    const global = this.h.deps.settings.releaseBranch
    if (cfg.slug !== this.h.selfProject || cfg.releaseBranch || !global) return cfg
    return this.h.store.update(cfg.slug, (c) => (c.releaseBranch ? c : { ...c, releaseBranch: global }))
  }
}
