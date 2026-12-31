import path from 'node:path'
import { withExecScope } from '../execStats'
import type { StartNowResult, TaskDispatchPatch, TaskTimingPatch } from '../../shared/ipc'
import { checkReleases } from '../project/releaseTracking'
import { effectiveReleaseBranch } from '../../shared/release'
import { DELIVERY_PENDING, deliveredTo, unassignedCommentMessage, userCommentMessage } from '../../shared/comments'
import { compareBranches, fetchRemote, listBranches, snapshotProject, type GitDeps } from '../git/gitStatus'
import type { BranchCompare, GitSnapshot, TaskChanges } from '../../shared/git'
import { getTaskChanges, taskChangesKey } from '../git/taskChanges'

import { GIT_CACHE_MS, USER, errMsg } from './constants'
import { startTaskNow } from './startNow'
import type { ProjectContext, WindowId } from './types'
import { inputKey } from '../project/directInput'
import type { MainInput } from '../store/boardStore'
import type { AppController } from '../appController'
import { FLAGSHIP_EVENT, inputPrefix } from '../../shared/messagePrefix'

/** ReleaseGitService 依赖的 AppController 成员（显式列出，其余一律不可见）。 */
export type ReleaseGitServiceHost = Pick<AppController, 'checkDispatch' | 'contexts' | 'deps' | 'deliver' | 'requireBound' | 'resources' | 'taskCycle'>

/** 待发布 / 已发布判定（TK-67）与 Git 状态段（TK-66） */
export class ReleaseGitService {
  private checkingReleased = false
  releasedTimer: ReturnType<typeof setInterval> | undefined
  /** 发布判定里已查过、还没进发布分支的提交（TK-577） */
  private readonly releaseMemo = new Map<string, string>()
  /** 项目 → 上次自动 fetch 的时间 */
  private readonly lastAutoFetch = new Map<string, number>()
  /** 项目:任务 → 改动摘要缓存（TK-213） */
  private readonly changesCache = new Map<string, { key: string; value: TaskChanges }>()

  /** 定期检查已合并任务是否已发布（约 15 秒，只检查 merged 任务，开销小）。 */
  startReleasedChecks(): void {
    this.releasedTimer ??= setInterval(() => void withExecScope('发布判定', () => this.checkReleased()), 15_000)
  }

  private readonly h: ReleaseGitServiceHost

  constructor(h: ReleaseGitServiceHost) {
    this.h = h
  }

  /**
   * 对设置了发布分支的正在使用的项目：merged 任务的合并提交已进入发布分支时改为 released（批量、一条事件）。
   * 发布分支引用变化（fetch、release.sh 之后）也会立即调用。
   */
  async checkReleased(): Promise<void> {
    if (this.checkingReleased) return
    this.checkingReleased = true
    try {
      for (const ctx of this.h.contexts.values()) {
        if (!ctx.activated) continue
        const releaseBranch = effectiveReleaseBranch(ctx.cfg)
        if (!releaseBranch) continue
        try {
          await checkReleases({ repo: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch, releaseBranch, tasks: await ctx.board.listTasks(), board: ctx.board, deps: this.gitDeps(), memo: this.releaseMemo })
        } catch (e) {
          console.error(`[发布判定] 项目 ${ctx.cfg.slug} 失败：`, errMsg(e))
        }
      }
    } finally {
      this.checkingReleased = false
    }
  }

  /** 手动把"无法判定合并提交"的 merged 任务标为已完成（released）。 */
  async markTaskReleased(windowId: WindowId, taskId: string): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const releaseBranch = effectiveReleaseBranch(ctx.cfg)
    if (!releaseBranch) throw new Error('项目没有设置发布分支')
    const task = await ctx.board.getTask(taskId)
    if (task.status !== 'merged' || !task.mergeUnknown) throw new Error(`任务 ${taskId} 不是"无法判定合并提交"的已合并任务，不能手动标为已完成`)
    await ctx.board.markReleased([taskId], USER, releaseBranch, '手动标记')
  }

  /** 用户在任务详情里修改每天时段 / notBefore（TK-106）：不受角色限制；校验与写进展 / 事件由 BoardStore 负责。 */
  async updateTaskTiming(windowId: WindowId, taskId: string, patch: TaskTimingPatch): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    // 负责人接手时会读进展：不写明就可能按原来的等待条件再次暂停（D-146）
    const release = patch.notBefore === null ? '用户解除了定时限制，要求现在就执行：不要再按之前进展里的等待时间或等待条件暂停' : undefined
    await ctx.board.updateTask(taskId, USER, {
      ...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
      ...(patch.notBefore !== undefined ? { notBefore: patch.notBefore ?? '' } : {}),
      ...(release ? { note: release } : {})
    })
  }

  /** 「现在就做」（D-150）：只有用户能用，不提供 MCP 工具。开始后立即触发一轮派单。 */
  async startTaskNow(windowId: WindowId, taskId: string, seen: readonly string[]): Promise<StartNowResult> {
    const ctx = this.h.requireBound(windowId)
    const { slug } = ctx.cfg
    const result = await startTaskNow(
      { board: ctx.board, project: slug, resources: () => this.h.resources.snapshot(), dispatch: (id) => this.h.taskCycle.waits.get(slug)?.[id], now: () => this.h.deps.now?.() ?? Date.now() },
      taskId,
      seen
    )
    if (result.status === 'started') void this.h.checkDispatch()
    return result
  }

  /** 用户在任务详情里修改难度级别（D-40）：校验与写进展由 BoardStore 负责；改完立即触发一轮派单。 */
  async updateTaskDispatch(windowId: WindowId, taskId: string, patch: TaskDispatchPatch): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const t = await ctx.board.getTask(taskId)
    if (t.status === 'merged' || t.status === 'released' || t.status === 'done' || t.status === 'cancelled') throw new Error(`任务 ${taskId} 已收尾（${t.status}），不能再改级别`)
    await ctx.board.updateTask(taskId, USER, {
      ...(patch.level !== undefined ? { level: patch.level } : {}),
      ...(patch.tentative !== undefined ? { tentative: patch.tentative } : {})
    })
  }

  /**
   * 用户在任务详情让任务先等着（TK-159）：挂起并记录等什么。
   * 进行中（in_progress / rejected）的任务被挂起时，同时通知原负责人提交进度、去领别的任务。
   */
  async setTaskBlocked(windowId: WindowId, taskId: string, waitFor: { discussions?: string[]; reason?: string; note?: string }): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const before = await ctx.board.getTask(taskId)
    await ctx.board.updateTask(taskId, USER, { status: 'blocked', waitFor })
    const owner = before.assignee
    if (owner && (before.status === 'in_progress' || before.status === 'rejected')) {
      this.h.deliver(
        ctx,
        owner,
        `task-blocked:${taskId}:${Date.now()}`,
        `${FLAGSHIP_EVENT} 用户把 ${taskId} 挂起了（等待：${waitFor.reason ?? waitFor.discussions?.join('、') ?? waitFor.note ?? '见任务详情'}）：任务已不再归你，请提交现有进度到任务分支后去领别的任务；解除挂起后会沿用原分支。`,
        'notice'
      )
    }
  }

  /**
   * 用户在任务详情留言（TK-130）：按任务当前状态路由。
   * in_progress / rejected 且有负责人 → 立即注入给负责人（休眠由注入队列唤醒）；
   * 其余可留言的状态（todo 含已暂停、blocked、没有负责人的 in_progress / rejected）→ 立即注入给 architect（TK-508），
   * 项目里没有 architect 会话时退回「只记录，认领时在 task_claim 的返回里提示」；review 及之后 → 拒绝（留言已关闭）。
   */
  async addTaskComment(windowId: WindowId, taskId: string, body: string, input?: MainInput): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    const task = await ctx.board.getTask(taskId)
    const target = task.assignee && (task.status === 'in_progress' || task.status === 'rejected') ? task.assignee : undefined
    const architect = target ? undefined : ctx.sessionNames['architect']
    const to = target ?? architect
    const { comment, seq } = await ctx.board.addComment(taskId, USER, body, { delivery: to ? deliveredTo(to) : DELIVERY_PENDING, ...(input ? { input } : {}) })
    // 用户的话：忙碌时也立即写出并落盘（与讨论回复一致，TK-724）
    if (to) this.h.deliver(ctx, to, inputKey(seq), `${inputPrefix(seq)}\n${target ? userCommentMessage(taskId, comment) : unassignedCommentMessage(taskId, task.status, comment)}`, 'user')
  }

  gitDeps(): GitDeps | undefined {
    return this.h.deps.gitDeps
  }

  /** 当前项目的 Git 快照：各会话 worktree、主工作分支与远端、与 git 主分支的差异。 */
  async getGitSnapshot(windowId: WindowId): Promise<GitSnapshot> {
    const ctx = this.h.requireBound(windowId)
    const sessions = ctx.cfg.sessions
      .filter((s) => s.cwd === 'worktree' || s.cwd === 'integration')
      .map((s) => ({
        session: ctx.sessionNames[s.role] ?? s.role,
        role: s.role,
        cwdKind: s.cwd as 'worktree' | 'integration',
        cwd: ctx.sessions.list().find((r) => r.role === s.role)?.cwd ?? ''
      }))
    return withExecScope('Git 段', () => snapshotProject({ repoPath: ctx.cfg.repoPath, mainBranch: ctx.cfg.mainBranch, releaseBranch: ctx.cfg.releaseBranch, sessions, cacheMs: GIT_CACHE_MS }, this.gitDeps()))
  }

  /** 任务改动摘要（TK-213）：按任务缓存到分支 / 合并提交变化；git 只读，打开详情时才取。 */
  async getTaskChanges(windowId: WindowId, taskId: string): Promise<TaskChanges | null> {
    const ctx = this.h.requireBound(windowId)
    const task = await ctx.board.getTask(taskId)
    // 子任务的改动相对父任务的分支算
    const base = task.parentId === undefined ? undefined : (await ctx.board.getTask(task.parentId)).branch
    const input = { repoPath: ctx.cfg.repoPath, mainBranch: base ?? ctx.cfg.mainBranch, status: task.status, branch: task.branch, mergeCommit: task.mergeCommit }
    const run = this.gitDeps()?.run
    const key = await taskChangesKey(input, run)
    if (key === null) return null
    const cacheKey = `${ctx.cfg.slug}:${taskId}`
    const hit = this.changesCache.get(cacheKey)
    if (hit?.key === key) return hit.value
    const value = await getTaskChanges(input, run)
    if (value && !value.error) {
      this.changesCache.set(cacheKey, { key, value })
      if (this.changesCache.size > 200) this.changesCache.delete(this.changesCache.keys().next().value as string)
    }
    return value
  }

  async listRepoBranches(repoPath: string): Promise<string[]> {
    return listBranches(repoPath, this.gitDeps())
  }

  /** dir 必须是项目仓库、或某个会话 worktree（含其子目录）。 */
  private gitDirOf(ctx: ProjectContext, dir: string | null): string {
    if (dir === null) return ctx.cfg.repoPath
    const allowed = [ctx.cfg.repoPath, ...ctx.sessions.list().map((r) => r.cwd).filter((p) => p !== '')]
    const resolved = path.resolve(dir)
    if (!allowed.some((a) => resolved === path.resolve(a) || !path.relative(path.resolve(a), resolved).startsWith('..'))) throw new Error(`目录不属于当前项目：${dir}`)
    return resolved
  }

  async compareGitBranches(windowId: WindowId, dir: string | null, a: string, b: string): Promise<BranchCompare> {
    const ctx = this.h.requireBound(windowId)
    return compareBranches(this.gitDirOf(ctx, dir), a, b, this.gitDeps())
  }

  /** `git fetch --prune`：只更新远端跟踪引用。 */
  async gitFetch(windowId: WindowId): Promise<void> {
    const ctx = this.h.requireBound(windowId)
    await fetchRemote(ctx.cfg.repoPath, 'origin', this.gitDeps())
    void this.checkReleased()
  }

  /** 设置 gitAutoFetchMin > 0 时，对正在使用的项目按间隔自动 fetch；失败只记日志。 */
  async checkAutoFetch(now: number = Date.now()): Promise<void> {
    const min = this.h.deps.settings.gitAutoFetchMin ?? 0
    if (min <= 0) return
    for (const ctx of this.h.contexts.values()) {
      if (!ctx.activated) continue
      const last = this.lastAutoFetch.get(ctx.cfg.slug)
      if (last !== undefined && now - last < min * 60_000) continue
      this.lastAutoFetch.set(ctx.cfg.slug, now)
      try {
        await fetchRemote(ctx.cfg.repoPath, 'origin', this.gitDeps())
        void this.checkReleased()
      } catch (e) {
        console.error(`[Git] 项目 ${ctx.cfg.slug} 自动 fetch 失败：`, errMsg(e))
      }
    }
  }
}
