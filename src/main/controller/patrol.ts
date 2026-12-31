import { join } from 'node:path'
import { findNestedRepos, realDeps } from '../git/gitStatus'
import { DEFAULT_WATCHDOG, STUCK_USER_LABEL, WATCHDOG_PREFIX } from '../watchdog'
import { defaultGit } from '../update/selfUpdate'
import { errMsg } from './constants'
import { integrationLocationOfCtx } from './integration'
import type { ProjectContext } from './types'
import type { AppController } from '../appController'

/** PatrolService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type PatrolServiceHost = Pick<AppController, 'contexts' | 'deps' | 'watchdog'>

type Git = (cwd: string, args: string[]) => Promise<string>

interface Repo {
  dir: string
  mainBranch: string
  /** 登记过的子仓库：查不出结果时整体结论是「不确定」，不能当作它没有参与 */
  registered?: boolean
}

const exitCode = (e: unknown): unknown => (e as { code?: unknown }).code

/** 单个仓库里：是主工作分支的祖先 true；否则 false；没有这个分支 'absent'；查不出 'unknown'。 */
async function repoBranchMerged(git: Git, dir: string, branch: string, mainBranch: string): Promise<boolean | 'absent' | 'unknown'> {
  try {
    await git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  } catch (e) {
    return exitCode(e) === 1 ? 'absent' : 'unknown'
  }
  try {
    await git(dir, ['merge-base', '--is-ancestor', branch, mainBranch])
    return true
  } catch (e) {
    // 退出码 1 = 不是祖先；其他（如主工作分支不存在）查不出
    return exitCode(e) === 1 ? false : 'unknown'
  }
}

/** 会话异常巡检（TK-36）与任务状态一致性（TK-49）的 app 侧：分支判定、定时与上报 */
export class PatrolService {
  watchdogTimer: ReturnType<typeof setInterval> | undefined

  private readonly h: PatrolServiceHost

  constructor(h: PatrolServiceHost) {
    this.h = h
  }

  /**
   * 项目的所有仓库目录：根仓库 + 嵌套子仓库（多仓库项目的代码改动常只在子仓库里，TK-166）。
   * 嵌套子仓库要到主工作目录（检出主工作分支的目录）的工作区里找——它是主工作分支检出后才有的目录结构，仓库目录 repoPath
   * 检出的可能是别的分支（本机看板 TK-48），不读它的工作区。主工作目录还没创建时只剩根仓库：对它只跑 git 对象层面的命令
   * （log / rev-parse / merge-base / cat-file），在哪个目录执行结果都一样。
   * unknown = 有登记的子仓库查不了（TK-689）。
   */
  private async repoDirs(ctx: ProjectContext): Promise<{ repos: Repo[]; unknown: boolean }> {
    const main = ctx.cfg.mainBranch
    const loc = await integrationLocationOfCtx(ctx)
    const root = loc.exists ? loc.dir : ctx.cfg.repoPath
    // 登记过的子仓库按它自己的工作分支查，主工作目录里挂没挂上都能查到（TK-667）
    const registered = ctx.cfg.subRepos?.length ? await ctx.subRepos.repoDirs().catch(() => undefined) : []
    const paths = new Set((ctx.cfg.subRepos ?? []).map((r) => r.path))
    const nested = loc.exists ? await findNestedRepos(loc.dir, this.h.deps.gitDeps ?? realDeps).catch(() => []) : []
    return {
      repos: [
        { dir: root, mainBranch: main },
        ...nested.filter((rel) => !paths.has(rel)).map((rel) => ({ dir: join(loc.dir, rel), mainBranch: main })),
        ...(registered ?? []).flatMap((r) => (r.dir ? [{ dir: r.dir, mainBranch: r.branch, registered: true }] : []))
      ],
      unknown: registered === undefined || registered.some((r) => r.dir === undefined)
    }
  }

  /**
   * 任务分支上、主工作分支没有的最新提交时间（毫秒），取根仓库与各嵌套子仓库中的最大值；
   * 都没有自己的提交或分支不存在返回 undefined（TK-146 / TK-166）。
   * 有登记的子仓库查不了时抛错：漏掉的仓库里可能有更新的提交。
   */
  async branchCommitAt(slug: string, branch: string): Promise<number | undefined> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx) return undefined
    const git = this.h.deps.update?.git ?? defaultGit
    let latest: number | undefined
    const { repos, unknown } = await this.repoDirs(ctx)
    if (unknown) throw new Error('有登记的子仓库查不了，分支最新提交时间不确定')
    for (const { dir, mainBranch } of repos) {
      try {
        const out = (await git(dir, ['log', '-1', '--format=%ct', `${mainBranch}..${branch}`])).trim()
        const sec = Number(out)
        if (out !== '' && Number.isFinite(sec) && (latest === undefined || sec * 1000 > latest)) latest = sec * 1000
      } catch {
        // 该仓库没有这个分支（或主工作分支）：跳过
      }
    }
    return latest
  }

  /**
   * 任务分支是否已合入项目主工作分支（TK-166：多仓库项目要看全部仓库）：
   * 只检查存在该任务分支的仓库（根仓库 + 嵌套子仓库）；任一仓库里的任务分支还不是同名主工作分支的祖先 → false；
   * 有登记的子仓库查不了 → undefined（TK-689）；都已合入 → true；所有仓库都没有该分支（或无法判断）→ undefined。
   */
  async branchMerged(slug: string, branch: string): Promise<boolean | undefined> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx) return undefined
    const git = this.h.deps.update?.git ?? defaultGit
    const { repos, unknown } = await this.repoDirs(ctx)
    let merged = false
    let unsure = unknown
    for (const { dir, mainBranch, registered } of repos) {
      const r = await repoBranchMerged(git, dir, branch, mainBranch)
      if (r === false) return false
      if (r === true) merged = true
      else if (r === 'unknown' && registered) unsure = true
    }
    return merged && !unsure ? true : undefined
  }

  /** 任一仓库（根仓库 + 嵌套子仓库）里是否已有该本地分支（TK-202：接受任务时检测分支撞名）。 */
  async branchExists(slug: string, branch: string): Promise<boolean> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx) return false
    const git = this.h.deps.update?.git ?? defaultGit
    for (const { dir } of (await this.repoDirs(ctx)).repos) {
      try {
        await git(dir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
        return true
      } catch {
        // 该仓库没有这个分支
      }
    }
    return false
  }

  /**
   * 合并提交是否已在项目主工作分支里（TK-202）：任一仓库里该提交存在且是主工作分支的祖先 → true；
   * 否则有登记的子仓库查不了 → undefined（TK-689）；存在但都不是祖先 → false；所有仓库都没有这个提交（或无法判断）→ undefined。
   */
  async commitMerged(slug: string, commit: string): Promise<boolean | undefined> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx) return undefined
    const git = this.h.deps.update?.git ?? defaultGit
    const { repos, unknown } = await this.repoDirs(ctx)
    let unmerged = false
    let unsure = unknown
    for (const { dir, mainBranch, registered } of repos) {
      try {
        await git(dir, ['cat-file', '-e', `${commit}^{commit}`])
      } catch {
        continue
      }
      try {
        await git(dir, ['merge-base', '--is-ancestor', commit, mainBranch])
        return true
      } catch (e) {
        if (exitCode(e) === 1) unmerged = true
        else if (registered) unsure = true
      }
    }
    return unmerged && !unsure ? false : undefined
  }

  startWatchdog(): void {
    const sec = { ...DEFAULT_WATCHDOG, ...this.h.deps.settings.watchdog }.intervalSec
    this.watchdogTimer ??= setInterval(() => void this.runWatchdog(), sec * 1000)
  }

  /** 立即巡检一轮（测试 / 手动触发）。 */
  async runWatchdog(): Promise<void> {
    try {
      await this.h.watchdog.tick()
    } catch (e) {
      console.error('[巡检] 巡检失败：', errMsg(e))
    }
  }

  /**
   * 巡检发现的问题（本机看板 TK-27）：巡检是提示类检查，用户不必立刻动手——一律 notice（任务一致性
   * 提示 info、会话 / 环境异常 warn，需要用户亲自处理的按 Problem.level 显式给 error），同一问题
   * （issueKey = 巡检去重键）重复出现由统一出口合并累计；文本里带 TK-n 时由出口查看板状态，未结束的
   * 任务自动标注「已由 TK-n 跟踪」。ref 为出问题的会话，TK-8 的 notifier 据此发系统通知。
   */
  reportWatchdog(r: { slug: string; session: string; label: string; detail: string; key?: string; level?: 'error' | 'warn' | 'info'; trackedBy?: string[] }): void {
    const ctx = this.h.contexts.get(r.slug)
    if (!ctx) return
    const level = r.level ?? (r.key?.startsWith('task-') ? 'info' : 'warn')
    ctx.issues
      .report({ text: `${WATCHDOG_PREFIX}${r.label}：${r.detail}`, ref: r.session, ...(r.key ? { issueKey: `${r.slug}:${r.key}` } : {}), ...(r.trackedBy ? { trackedBy: r.trackedBy } : {}), level, action: { type: 'watchdog', label: r.label, ...(r.label === STUCK_USER_LABEL ? { stuckUser: true } : {}) } })
      .catch((e: unknown) => console.error('[巡检] 写入告警事件失败：', errMsg(e)))
  }
}
