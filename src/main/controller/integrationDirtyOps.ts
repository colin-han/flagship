import { stat } from 'node:fs/promises'
import { type IntegrationDirtyView, type QuarantineBatch, type QuarantineResult } from '../../shared/integrationDirty'
import { realGit } from '../artifacts/artifactGit'
import { collectDirtyDetail, listBatches, quarantineUntracked, restoreBatch, type GitFn } from '../git/integrationDirty'
import { branchCheckedOutAt, resolveSessionCwd } from '../git/gitService'
import type { AppController } from '../appController'
import { errMsg, USER } from './constants'
import type { ProjectContext } from './types'

export type IntegrationDirtyOpsHost = Pick<AppController, 'deps' | 'requireBound' | 'baseEnv'>

/**
 * 集成目录不干净的处理（TK-487 / D-102）：明细、把未跟踪文件移到隔离区、恢复。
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
   * 集成目录：检出主工作分支的目录（TK-514 起 reviewer 在自己的 worktree 合并，不再是 reviewer 的工作目录）；
   * 主工作分支没有检出时：旧项目的 reviewer 仍在集成目录（cwd=integration）就用它的目录，否则用仓库目录。
   */
  private async integrationDir(ctx: ProjectContext): Promise<string> {
    const checkedOut = await branchCheckedOutAt(ctx.cfg.repoPath, ctx.cfg.mainBranch).catch(() => undefined)
    if (checkedOut) return checkedOut
    const reviewer = ctx.cfg.sessions.find((s) => s.role === 'reviewer' && s.cwd === 'integration')
    return reviewer ? (await resolveSessionCwd(ctx.cfg, reviewer, { worktreeBranch: (role) => this.h.deps.paths.worktreeBranch(ctx.cfg.slug, role) })).dir : ctx.cfg.repoPath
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

  /** 把集成目录里的未跟踪文件移到隔离区；移动后重新检查，变干净就走「暂缓原因已解除」流程唤醒 reviewer。 */
  async quarantine(windowId: number): Promise<QuarantineResult> {
    const ctx = this.h.requireBound(windowId)
    const dir = await this.integrationDir(ctx)
    const git = this.git()
    const detail = await collectDirtyDetail(git, dir, ctx.cfg.mainBranch)
    if (detail.untrackedCount === 0) throw new Error('集成目录里没有未跟踪文件')
    if (!detail.canQuarantine) throw new Error(detail.advice ?? '当前状态不能移到隔离区')
    const batch = await quarantineUntracked({ git, dir, commonDir: await this.commonDir(dir), actor: USER, now: Date.now(), paths: detail.untracked })
    const after = await collectDirtyDetail(git, dir, ctx.cfg.mainBranch)
    const files = batch.entries.map((e) => e.path)
    await this.note(ctx, `用户把集成目录的 ${files.length} 个未跟踪文件移到隔离区（批次 ${batch.id}）：${files.slice(0, 20).join('、')}${files.length > 20 ? ` 等 ${files.length} 个` : ''}`)
    const clean = after.total === 0
    if (clean) void ctx.mergeDefer.tick().catch((e: unknown) => console.error('[隔离区] 检查暂缓合并失败：', errMsg(e)))
    return { batch, clean }
  }

  async restore(windowId: number, batchId: string): Promise<QuarantineBatch> {
    const ctx = this.h.requireBound(windowId)
    const common = await this.commonDir(await this.integrationDir(ctx))
    const batch = await restoreBatch(common, batchId)
    await this.note(ctx, `用户从隔离区恢复了批次 ${batch.id} 的 ${batch.entries.length} 个文件：${batch.entries.slice(0, 20).map((e) => e.path).join('、')}`)
    return batch
  }

}
