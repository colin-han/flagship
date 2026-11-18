import { DEFAULT_WATCHDOG, WATCHDOG_PREFIX } from '../watchdog'
import { defaultGit } from '../update/selfUpdate'
import { APP_EVENT_ACTOR, errMsg } from './constants'
import type { AppController } from '../appController'

/** PatrolService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type PatrolServiceHost = Pick<AppController, 'contexts' | 'deps' | 'watchdog'>

/** 会话异常巡检（TK-36）与任务状态一致性（TK-49）的 app 侧：分支判定、定时与上报 */
export class PatrolService {
  watchdogTimer: ReturnType<typeof setInterval> | undefined

  private readonly h: PatrolServiceHost

  constructor(h: PatrolServiceHost) {
    this.h = h
  }

  /** 任务分支上、主工作分支没有的最新提交时间（毫秒）；没有自己的提交或分支不存在返回 undefined（TK-146）。 */
  async branchCommitAt(slug: string, branch: string): Promise<number | undefined> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx) return undefined
    const git = this.h.deps.update?.git ?? defaultGit
    try {
      const out = (await git(ctx.cfg.repoPath, ['log', '-1', '--format=%ct', `${ctx.cfg.mainBranch}..${branch}`])).trim()
      const sec = Number(out)
      return out !== '' && Number.isFinite(sec) ? sec * 1000 : undefined
    } catch {
      return undefined
    }
  }

  /** 分支是否已是项目主工作分支的祖先；分支不存在（或其他 git 错误）返回 undefined。 */
  async branchMerged(slug: string, branch: string): Promise<boolean | undefined> {
    const ctx = this.h.contexts.get(slug)
    if (!ctx) return undefined
    const git = this.h.deps.update?.git ?? defaultGit
    try {
      await git(ctx.cfg.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    } catch {
      return undefined // 分支已不存在：无法判断
    }
    try {
      await git(ctx.cfg.repoPath, ['merge-base', '--is-ancestor', branch, ctx.cfg.mainBranch])
      return true
    } catch (e) {
      // 退出码 1 = 不是祖先；其他（如主工作分支不存在）无法判断
      return (e as { code?: unknown }).code === 1 ? false : undefined
    }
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

  /** 巡检发现的问题：写 error 事件（ref 为出问题的会话，TK-8 的 notifier 据此发系统通知）。 */
  reportWatchdog(r: { slug: string; session: string; label: string; detail: string }): void {
    const ctx = this.h.contexts.get(r.slug)
    if (!ctx) return
    ctx.events
      .append({ actor: APP_EVENT_ACTOR, kind: 'error', ref: r.session, text: `${WATCHDOG_PREFIX}${r.label}：${r.detail}` })
      .catch((e: unknown) => console.error('[巡检] 写入告警事件失败：', errMsg(e)))
  }
}
