import type { MainWorkDirSetupView } from '../../shared/mainWorkDirSetup'
import { ensureWorktree } from '../git/gitService'
import type { MainWorkDirLocation } from '../git/mainWorkDir'
import { setupEventText, type SetupResult } from '../git/worktreeSetup'
import type { AppController } from '../appController'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { ProjectContext } from './types'

export type MainWorkDirSetupOpsHost = Pick<AppController, 'setup' | 'requireBound' | 'deps'>

/**
 * 主工作目录的 worktree 初始化在项目上的接线（TK-607）：新建后执行、打开项目时补跑、设置里手动重跑，
 * 结果写事件（失败为 error，会通知用户）。会话启动流程新建的由 SessionManager 记事件。
 */
export class MainWorkDirSetupOps {
  constructor(private readonly h: MainWorkDirSetupOpsHost) {}

  /** 建出主工作目录；是这次新建的就执行初始化。wait = 等它结束（随后要写这个目录时用）。 */
  async ensureCreated(ctx: ProjectContext, loc: MainWorkDirLocation, wait: boolean): Promise<void> {
    if ((await ensureWorktree(ctx.cfg.repoPath, loc.dir, { branch: loc.branch })) !== 'created') return
    const done = this.start(ctx, loc.dir, 'run').catch((e: unknown) => console.error('[主工作目录初始化]', errMsg(e))).then(() => ctx.subRepos.syncMounts())
    if (wait) await done
  }

  /** 打开项目时：主工作目录已经在、还没执行过的，后台补跑一次。 */
  async catchUp(ctx: ProjectContext): Promise<void> {
    if (!ctx.cfg.worktreeSetup || !ctx.mainWorkDirLocation) return
    const loc = await ctx.mainWorkDirLocation()
    if (loc.checkedOut && loc.exists) await this.start(ctx, loc.dir, 'catchUp')
  }

  async view(windowId: number): Promise<MainWorkDirSetupView> {
    const ctx = this.h.requireBound(windowId)
    return this.h.setup.mainWorkDirSetup.view(ctx.cfg, (await this.location(ctx)).dir)
  }

  /** 手动重新运行；失败以结果返回。 */
  async rerun(windowId: number): Promise<{ ok: boolean; error?: string }> {
    const ctx = this.h.requireBound(windowId)
    const loc = await this.location(ctx)
    if (!ctx.cfg.worktreeSetup) throw new Error('项目未配置 worktree 初始化命令')
    if (!loc.exists) throw new Error('主工作目录尚未创建')
    const r = await this.start(ctx, loc.dir, 'run')
    await ctx.subRepos.syncMounts()
    return !r || r.ok ? { ok: true } : { ok: false, error: r.error }
  }

  /** 在文件管理器里定位上次执行的日志 */
  async revealLog(windowId: number): Promise<void> {
    const file = (await this.view(windowId)).logFile
    if (file) this.h.deps.host.revealPath?.(file)
  }

  private location(ctx: ProjectContext): Promise<MainWorkDirLocation> {
    if (!ctx.mainWorkDirLocation) throw new Error('无法解析主工作目录')
    return ctx.mainWorkDirLocation()
  }

  private async start(ctx: ProjectContext, dir: string, mode: 'run' | 'catchUp'): Promise<SetupResult | undefined> {
    const mainWorkDirSetup = this.h.setup.mainWorkDirSetup
    // 已经在跑：拿同一个结果，事件由发起的一方记
    const joined = mainWorkDirSetup.isRunning(dir)
    const r = await (mode === 'run' ? mainWorkDirSetup.run(ctx.cfg, dir) : mainWorkDirSetup.catchUp(ctx.cfg, dir))
    if (!r || joined) return r
    await ctx.events.append({ actor: APP_EVENT_ACTOR, kind: r.ok ? 'worktree_setup' : 'error', text: setupEventText('主工作目录', r), ...(r.ok ? {} : { action: { type: 'failure', what: 'integration_setup' } as const }) })
    // 初始化期间挡住的快进不用等下一轮定时重试
    void ctx.mergeDefer.tick().catch((e: unknown) => console.error('[主工作目录初始化] 检查暂缓合并失败：', errMsg(e)))
    return r
  }
}
