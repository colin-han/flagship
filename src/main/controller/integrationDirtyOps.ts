import { stat } from 'node:fs/promises'
import { type IntegrationDirtyView, type QuarantineBatch, type QuarantineResult } from '../../shared/integrationDirty'
import { realGit } from '../artifacts/artifactGit'
import { collectDirtyDetail, listBatches, quarantineUntracked, restoreBatch, type GitFn } from '../git/integrationDirty'
import { gitFnRunner, integrationDirOf } from '../git/integrationDir'
import { integrationDirMissing } from '../../shared/integrationDir'
import type { AppController } from '../appController'
import { errMsg, USER } from './constants'
import type { ProjectContext } from './types'

export type IntegrationDirtyOpsHost = Pick<AppController, 'deps' | 'requireBound' | 'baseEnv'> & Partial<Pick<AppController, 'setup'>>

/**
 * 主工作目录不干净的处理（TK-487 / D-102）：明细、把未跟踪文件移到隔离区、恢复。
 * 只由界面（用户确认后）经 IPC 调用；没有对应的 MCP 工具，agent 无法触发。
 */
export class IntegrationDirtyOps {
  constructor(
    private readonly h: IntegrationDirtyOpsHost,
    private readonly gitOverride?: GitFn
  ) {}

  private git(): GitFn {
    return this.gitOverride ?? this.h.deps.artifactGit?.git ?? realGit(() => this.h.baseEnv)
  }

  /**
   * 主工作目录：检出主工作分支的目录（TK-514 起 reviewer 在自己的 worktree 合并，不再是 reviewer 的工作目录），与文件树 / 预览 / 讨论入库同一个解析；
   * 主工作分支没有检出时是它应该在的位置（`<worktreeRoot>/integration`），目录还没创建时这些操作都做不了，直接说明原因。
   */
  private async integrationDir(ctx: ProjectContext): Promise<string> {
    const dir = await integrationDirOf(ctx.cfg, gitFnRunner(this.git()))
    if (!(await stat(dir).then((s) => s.isDirectory(), () => false))) throw new Error(integrationDirMissing({ dir, branch: ctx.cfg.mainBranch }))
    return dir
  }

  /** 初始化期间不往主工作目录写 */
  private assertIdle(dir: string): void {
    if (this.h.setup?.integration.isRunning(dir)) throw new Error('主工作目录正在执行 worktree 初始化，结束后再试')
  }

  private async commonDir(dir: string): Promise<string> {
    const r = await this.git()(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (r.code !== 0) throw new Error(`读取 git 目录失败：${r.stderr.trim()}`)
    return r.stdout.trim()
  }

  async view(windowId: number): Promise<IntegrationDirtyView> {
    const ctx = this.h.requireBound(windowId)
    const dir = await this.integrationDir(ctx)
    const common = await this.commonDir(dir)
    const detail = await collectDirtyDetail(this.git(), dir, ctx.cfg.mainBranch, (p) => stat(p).then(() => true, () => false))
    return { ...(detail.total > 0 ? { detail } : {}), batches: await listBatches(common) }
  }

  async batches(windowId: number): Promise<QuarantineBatch[]> {
    const ctx = this.h.requireBound(windowId)
    return listBatches(await this.commonDir(await this.integrationDir(ctx)))
  }

  private async note(ctx: ProjectContext, text: string): Promise<void> {
    console.log(`[隔离区] ${text}`)
    await ctx.events.append({ actor: USER, kind: 'session_status', text }).catch((e: unknown) => console.error('[隔离区] 写入时间线失败：', errMsg(e)))
  }

  /** 把主工作目录里的未跟踪文件移到隔离区；移动后重新检查，变干净就走「暂缓原因已解除」流程唤醒 reviewer。 */
  async quarantine(windowId: number): Promise<QuarantineResult> {
    const ctx = this.h.requireBound(windowId)
    const dir = await this.integrationDir(ctx)
    this.assertIdle(dir)
    const git = this.git()
    const detail = await collectDirtyDetail(git, dir, ctx.cfg.mainBranch)
    if (detail.untrackedCount === 0) throw new Error('主工作目录里没有未跟踪文件')
    if (!detail.canQuarantine) throw new Error(detail.advice ?? '当前状态不能移到隔离区')
    const batch = await quarantineUntracked({ git, dir, commonDir: await this.commonDir(dir), actor: USER, now: Date.now(), paths: detail.untracked })
    const after = await collectDirtyDetail(git, dir, ctx.cfg.mainBranch)
    const files = batch.entries.map((e) => e.path)
    await this.note(ctx, `用户把主工作目录的 ${files.length} 个未跟踪文件移到隔离区（批次 ${batch.id}）：${files.slice(0, 20).join('、')}${files.length > 20 ? ` 等 ${files.length} 个` : ''}`)
    const clean = after.total === 0
    if (clean) void ctx.mergeDefer.tick().catch((e: unknown) => console.error('[隔离区] 检查暂缓合并失败：', errMsg(e)))
    return { batch, clean }
  }

  async restore(windowId: number, batchId: string): Promise<QuarantineBatch> {
    const ctx = this.h.requireBound(windowId)
    const dir = await this.integrationDir(ctx)
    this.assertIdle(dir)
    const common = await this.commonDir(dir)
    const batch = await restoreBatch(common, batchId)
    await this.note(ctx, `用户从隔离区恢复了批次 ${batch.id} 的 ${batch.entries.length} 个文件：${batch.entries.slice(0, 20).map((e) => e.path).join('、')}`)
    return batch
  }

}
